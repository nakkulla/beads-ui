import { activeVerifyRepairHold } from '../../app/protocol.js';
import {
  isImplementationAttempt,
  isUserPausedAttempt
} from '../../app/utils/active-attempts.js';
import {
  RECOVERY_WAIT_SENTENCES,
  providerWaitResumeSentence
} from '../../app/utils/failure-sentences.js';
import { timingLadder } from '../timing-settings.js';
import { discardOperationActive } from './discard-phase.js';
import {
  effectiveObservation,
  jobIntervalSeconds
} from './external-wait/observation.js';
import {
  TAKEOVER_SETTLE_MS,
  takeoverTarget
} from './external-wait/takeover.js';
import { latestImplementationSources } from './implementation-attempt.js';
import { liveRetry } from './queue-hold.js';
import { conditionWaitPolicy } from './repo-operation-policy.js';
import {
  FIX_WAIT_LIMIT_MS,
  conditionWaitSchedule,
  conditionWaitState
} from './resolution-ladder.js';
import {
  hasInquiryConversation,
  isOpenInquiry,
  refTail,
  sessionInquiryRowKey
} from './session-inquiry/contract.js';
import { isSessionStalledRecovery } from './session-stall.js';
import { workRecoveryReady } from './work-recovery-policy.js';

/** All display/notification thresholds live here (UI-n99w §5.2). */
export const WAIT_THRESHOLDS = Object.freeze({
  interval_ms: 15 * 60_000,
  check_cycles: 1,
  settle_cycles: 2,
  observation_errors: 3,
  grace_ms: 5 * 60_000,
  unknown_reset_ms: 6 * 60 * 60_000
});

/**
 * @typedef {'external_job'|'prerequisite'|'prerequisite_foreign'|'provider_hold'|'awaiting_user'|'retry_wait'|'recovery'} WaitKind
 * @typedef {'check_overdue'|'settle_overdue'|'observe_failing'|'service_down'|'monitor_stopped'|'reset_passed'|'probe_stalled'|'retry_stalled'|'decision'|'resume_failed'|'wait_key_missing'|'wait_record_missing'|'takeover_unresolved'} VerdictCode
 * @typedef {{ code: VerdictCode, message: string }} VerdictReason
 * @typedef {Object} WaitReason
 * @property {WaitKind} kind
 * @property {{ bead_id: string, root_dir: string }} subject
 * @property {string} headline
 * @property {string} release
 * @property {string} [error]
 * @property {number} [completed_at]
 * @property {number} [since]
 * @property {number} [next_check_at]
 * @property {{attempt_id: string, resume: {number: number, total: number}|null}} [provider_wait]
 * @property {number} [resets_at]
 * @property {'normal'|'overdue'|'action_required'} verdict
 * @property {VerdictReason} [verdict_reason]
 * @property {string} [resolution] - An `action_required` reason's sentence
 * naming the button that resolves it and where it stands (UI-9w5l §3.1).
 * @property {string} [subject_label] - What a summary list shows in place of
 * a Bead-less subject's row key (`보관 <ref 끝부분>`, UI-gske §3.4).
 * @property {Array<{ id: string, rig?: string, status?: string, kind: 'gate'|'issue' }>} targets
 * @property {WaitAction[]} actions
 * @property {{ on_complete: 'discord'|'none', on_overdue: 'discord'|'none' }} notify_plan
 * @typedef {Object} WaitAction
 * @property {string} op
 * @property {string} label
 * @property {string} [title]
 * @property {'card'|'detail'} [placement]
 * @property {string} [confirm]
 * @property {Record<string, any>} payload
 * @typedef {{ settle_observed_at?: Record<string, number> }} ObservationTimes
 * @typedef {Object} WaitJudgmentInput
 * @property {string} root_dir
 * @property {Record<string, any>} queue - Includes `interactive_sessions`,
 * whose live inquiry record judges a session-stalled wait.
 * @property {Record<string, any>[]} [external_waits]
 * @property {Record<string, string[]>} [bead_blocked_by]
 * @property {Record<string, any>} [blocker_facts]
 * @property {Record<string, any>} [foreign_readback]
 * @property {Record<string, any>} [account_catalog]
 * @property {ObservationTimes} [observed_at]
 * @property {number} now
 * @property {import('./resolution-ladder.js').ConditionWaitPolicy|null} [condition_wait_policy]
 * The `[deploy]` exit-75 recheck interval and deadline; defaults to the pinned
 * repo-operation policy, which is read once per process.
 */

const STOP_OBSERVING_CONFIRM =
  'beads-ui가 이 작업을 더 지켜보지 않고 대기 키를 지웁니다. 잡은 그대로이고 Worker가 이 Bead를 다시 집을 수 있게 됩니다. 계속할까요?';
const RELEASE_CONFIRM =
  '이어가지 않고 대기 키를 지웁니다. 잡은 그대로이고 이 대기의 표시는 카드와 상세에서 사라집니다. 계속할까요?';

/**
 * The `resolution` sentence of each `action_required` producer (UI-9w5l
 * §3.2). Each names the button that resolves the reason and, for a
 * detail-only button, says so.
 */
const RESOLUTIONS = Object.freeze({
  session: '[이어하기]로 같은 세션과 대화해 답한다',
  stop: '⋯ 다른 작업에서 [Worker에 작업 재개 요청]으로 막힌 곳부터 다시 확인하게 하거나, [이어하기]로 대화해 정한다',
  resume_held: '재개가 예약되어 있다 — 막고 있는 사유를 풀면 Worker가 이어간다',
  live_answer:
    '열린 대화에서 답한다 — Discord 스레드, 또는 [이어하기]로 맥의 대화 세션 창을 앞으로 부른다',
  takeover:
    '[세션에서 해결]로 해결 세션을 열어 서버의 바로 실행 기록을 확인·정리한다 — 정리되면 다음 관측에서 대기가 풀린다',
  resume_failed:
    '[새 세션으로] 또는 [Worker에 작업 재개 요청]으로 다시 이어간다',
  resume_failed_session:
    '[이어하기], [새 세션으로] 또는 [Worker에 작업 재개 요청]으로 다시 이어간다',
  running_stop: '[관찰 중단]으로 어긋난 대기를 정리한다',
  completing_release: '상세 패널의 [대기 해제]로 어긋난 대기를 정리한다',
  orphan_key: '[관찰 중단]으로 남은 대기 키를 지운다',
  session_inquiry:
    '[이어하기]로 답을 기다리던 해소 세션을 같은 세션으로 다시 열어 답한다'
});

/** The release of a session-owned human-needed row (UI-gske §3.3). */
const SESSION_INQUIRY_RELEASE =
  '해소 세션에서 답하면 그 세션이 착지·폐기·보류를 끝낸다';

/** The release of an unresolved takeover: the observation clears it. */
const TAKEOVER_RELEASE =
  '서버의 바로 실행 기록이 정리되면 다음 관측에서 대기가 풀린다';

/** The release of a closed stop whose resume a person already reserved. */
const RESERVED_RELEASE =
  '재개가 예약되어 있어 자리가 나면 Worker가 같은 세션을 이어갑니다';

const TAKEOVER_SESSION_TITLE =
  '해결 세션을 열어 서버의 바로 실행 기록을 확인·정리합니다 — 정리되면 다음 관측에서 대기가 풀립니다';

const LIVE_ANSWER_SESSION_TITLE =
  '열린 대화 창을 앞으로 부릅니다 — 새 세션을 띄우지 않습니다';

/**
 * The shared unheld provider-wait predicate for leaf-limit judgment, timed
 * continuation and card clocks. Runtime ownership supplements persisted state.
 *
 * @param {Record<string, any>} q
 * @param {Record<string, any>} attempt
 * @param {{ claimed?: Set<string>, resume_in_flight?: Set<string>, running?: Map<string, any>, settling?: Set<string>, read_leaf_evidence?: boolean }} [runtime]
 * @returns {boolean}
 */
export function providerWaitResumeCandidate(q, attempt, runtime = {}) {
  const { attempt_id, bead_id } = attempt;
  return (
    attempt.status === 'waiting' &&
    attempt.cause === 'session_recovery_wait' &&
    attempt.cause_detail?.recovery?.reason === 'provider' &&
    !attempt.agy_review_launch_id &&
    (runtime.read_leaf_evidence === true ||
      !attempt.cause_detail?.agy_review) &&
    !attempt.withdrawn &&
    attempt.dismissed_at == null &&
    latestImplementationSources(q.attempts || {}).get(bead_id)?.attempt_id ===
      attempt_id &&
    !(q.done || []).some(
      (/** @type {any} */ entry) => entry.bead_id === bead_id
    ) &&
    !Object.hasOwn(q.provider_hold_members || {}, attempt_id) &&
    !Object.values(q.provider_hold || {}).some((/** @type {any} */ hold) =>
      (hold.targets || []).some((/** @type {any} */ target) =>
        target.attempt_ids.includes(attempt_id)
      )
    ) &&
    !Object.values(q.discard_operations || {}).some(
      (/** @type {any} */ operation) =>
        discardOperationActive(operation) &&
        (operation.bead_id === bead_id || operation.attempt_id === attempt_id)
    ) &&
    !runtime.claimed?.has(bead_id) &&
    !runtime.resume_in_flight?.has(attempt_id) &&
    !Object.values(q.attempts || {}).some(
      (/** @type {any} */ sibling) =>
        sibling.resumed_from === attempt_id ||
        (sibling.bead_id === bead_id &&
          (['running', 'pending'].includes(sibling.status) ||
            runtime.running?.has(sibling.attempt_id) ||
            runtime.settling?.has(sibling.attempt_id)))
    )
  );
}

/**
 * The stops a person may continue inside the original authorization. A live
 * window also stops on the bare `실패`/`환경` result lines; a closed one
 * settles those as failures, which keep their own resume.
 */
const HUMAN_RESUME_REASONS = new Set([
  'authority',
  'credential',
  'no_progress',
  'unclassified',
  'verification',
  'reconcile'
]);
const OPEN_ONLY_RESUME_REASONS = new Set(['failure', 'environment']);

/**
 * Whether an open window stopped on `wait` is one a person may continue.
 *
 * @param {any} wait
 */
export function personResumesWait(wait) {
  return HUMAN_RESUME_REASONS.has(wait) || OPEN_ONLY_RESUME_REASONS.has(wait);
}

/**
 * @typedef {{ stop_id: string, reason: string, window: 'open'|'closed', grant: boolean, pending?: 'slot_wait'|'delivery' }} HumanResume
 * `grant` says whether text written for this stop is a permission. `pending`
 * stands while a person's resume of it is reserved: `slot_wait` until a slot
 * and its lane are free, `delivery` for everything after or beside that.
 */

/**
 * The one judgment of whether a person may continue this stop now: the offer,
 * or the token that refuses it. The queue summary, the request handler and
 * the scheduler all read it. The recorded wait reason decides, never the
 * negotiated action, so an authority wait stored as `reconcile` still counts.
 *
 * @param {any} attempt
 * @param {{ attempts?: Record<string, any> }} [queue] - Omitted where the
 * caller already knows this is the live attempt.
 * @returns {HumanResume|string}
 */
export function judgeHumanResume(attempt, queue) {
  if (!attempt || !isImplementationAttempt(attempt)) {
    return 'not_resumable';
  }
  if (attempt.withdrawn || attempt.dismissed_at != null) {
    return 'withdrawn';
  }
  const control = attempt.continuity;
  const recovery = attempt.cause_detail?.recovery;
  const closed = attempt.status === 'waiting' && !!recovery;
  // Once every issue that fixes an open stop is closed, nothing is left to
  // wait for but the stop itself.
  const reason = closed
    ? recovery.reason
    : control?.fixed
      ? control.original_wait
      : control?.wait;
  const ended = closed ? attempt.cause_detail.conversation : null;
  if (
    !closed &&
    (!control?.stop_id ||
      !['running', 'paused'].includes(attempt.status) ||
      attempt.hub_phase === 'closed' ||
      !['waiting', 'resuming', 'paused'].includes(control.phase))
  ) {
    return 'not_resumable';
  }
  if (
    reason === 'prerequisite' &&
    (!closed || attempt.cause_detail.blockers?.length)
  ) {
    return 'prerequisite_unmet';
  }
  if (
    !(closed ? HUMAN_RESUME_REASONS.has(reason) : personResumesWait(reason)) ||
    attempt.worker_decision?.outcome?.action === 'ask' ||
    ended?.ended_by === 'hold' ||
    // The person said they would finish it themselves.
    (ended?.ended_by === 'takeover' && ended.handback_allowed !== true) ||
    (!closed &&
      (control.question ||
        ['hold', 'awaiting_answer'].includes(control.disposition)))
  ) {
    return closed ? 'recovery_requires_inquiry' : 'not_resumable';
  }
  const attempts = queue?.attempts;
  if (
    attempts &&
    Object.values(attempts).some(
      (row) => row?.resumed_from === attempt.attempt_id
    )
  ) {
    return 'already_resumed';
  }
  if (
    attempts &&
    latestImplementationSources(attempts).get(attempt.bead_id)?.attempt_id !==
      attempt.attempt_id
  ) {
    return 'continuation_source_stale';
  }
  // A window that stopped before stops had ids has only its attempt to name.
  const stop_id = control?.stop_id || attempt.attempt_id;
  const reserved = closed
    ? attempt.resume_reserved?.stop_id === stop_id
    : control.reserved === true;
  const room = closed
    ? !attempt.resume_reserved?.spent_at && !attempt.resume_refused
    : control.reason === 'slot_wait';
  return {
    stop_id,
    reason,
    window: closed ? 'closed' : 'open',
    grant: reason === 'authority',
    ...(reserved ? { pending: room ? 'slot_wait' : 'delivery' } : {})
  };
}

/**
 * The offer of {@link judgeHumanResume}, or null for readers that need no
 * refusal token.
 *
 * @param {any} attempt
 * @param {{ attempts?: Record<string, any> }} [queue]
 * @returns {HumanResume|null}
 */
export function humanResumeOf(attempt, queue) {
  const judged = judgeHumanResume(attempt, queue);
  return typeof judged === 'string' ? null : judged;
}

/**
 * Derive a provider wait's next continuation from its existing ending only.
 * Read the ladder on each judgment so settings changes reach saved waits.
 *
 * @param {Record<string, any>} attempt
 * @returns {{ at: number, step: number, total: number }|null}
 */
export function providerWaitResumeSchedule(attempt) {
  const step = attempt.cause_detail?.recovery?.no_progress?.count ?? 0;
  const ladder = timingLadder('provider_wait_resume_delays_seconds');
  if (
    !Number.isInteger(step) ||
    step < 0 ||
    step >= ladder.length ||
    typeof attempt.finished_at !== 'number' ||
    !Number.isFinite(attempt.finished_at)
  ) {
    return null;
  }
  return {
    at: attempt.finished_at + ladder[step] * 1000,
    step,
    total: ladder.length
  };
}

/**
 * A row's slurm job whose takeover marker outlived the settle window
 * (UI-qbgj §3.4), or undefined. The wait judgment and the
 * `[세션에서 이어가기]` routing share this one reading. An unparseable request
 * time counts as settled, as in recovery.
 *
 * @param {{ stage?: unknown, jobs?: unknown }|null|undefined} row
 * @param {number} now
 * @returns {Record<string, any>|undefined}
 */
export function unresolvedTakeoverJob(row, now) {
  if (!row || !['hold', 'detached'].includes(/** @type {any} */ (row.stage))) {
    return undefined;
  }
  const jobs = Array.isArray(row.jobs) ? row.jobs : [];
  return jobs.find(
    (job) =>
      job?.adapter === 'slurm' &&
      !!job.takeover &&
      !(now - Date.parse(job.takeover.requested_at) < TAKEOVER_SETTLE_MS)
  );
}

/**
 * The resolution of an external row's final `action_required` code.
 *
 * @param {Record<string, any>} row
 * @param {VerdictCode} code
 * @returns {string}
 */
function externalResolution(row, code) {
  if (code === 'takeover_unresolved') {
    return RESOLUTIONS.takeover;
  }
  if (code === 'resume_failed') {
    return row.owner_kind === 'session'
      ? RESOLUTIONS.resume_failed_session
      : RESOLUTIONS.resume_failed;
  }
  return row.stage === 'completing'
    ? RESOLUTIONS.completing_release
    : RESOLUTIONS.running_stop;
}

/** @type {Record<VerdictCode, string>} */
const VERDICT_MESSAGES = {
  resume_failed: '재개 실패',
  wait_key_missing: '키 없음',
  wait_record_missing: '대기 레코드 없음',
  check_overdue: '다음 확인 시각에서 한 주기가 지나도 관측이 갱신되지 않음',
  settle_overdue: '종료 확인 후 두 주기가 지나도 대기가 해제되지 않음',
  observe_failing: '자동 확인이 연속 3회 이상 실패함',
  service_down: '자동 확인 서비스가 등록되지 않았거나 설치된 명령과 다름',
  monitor_stopped: '외부 작업 감시가 중단됨',
  reset_passed: '한도 리셋 후 5분이 지나도 보류가 유지됨',
  probe_stalled: '다음 프로브 시각에서 5분이 지나도 갱신되지 않음',
  retry_stalled: '재시도 시각에서 5분이 지나도 실행되지 않음',
  decision: '사용자의 답변이 필요함',
  takeover_unresolved: '바로 실행 결과 확인 필요'
};

/**
 * Preserve the session's first blocker sentence without folding later lines in.
 *
 * @param {unknown} summary
 * @param {string} token
 * @returns {string}
 */
function recoveryHeadline(summary, token) {
  const first = typeof summary === 'string' ? summary.split(/\r?\n/, 1)[0] : '';
  return (
    line(first.replace(/^.*?blocker:\s*/, '')) ||
    (Object.hasOwn(RECOVERY_WAIT_SENTENCES, token)
      ? RECOVERY_WAIT_SENTENCES[token]
      : token)
  );
}

/** The one click that opens a Worker session conversation (UI-18a5 §3.2). */
export const SESSION_CONTINUE_OP = 'worker-resolve-in-session';

/**
 * The `[워커로 이어가기]` that continues the preserved session unattended.
 *
 * @param {WaitReason} result
 * @param {string|undefined} attempt_id
 * @returns {WaitAction}
 */
function workerResumeAction(result, attempt_id) {
  return {
    op: 'worker-attempt-resume',
    label: '[Worker에 작업 재개 요청]',
    title: '보존된 작업 공간에서 Worker가 같은 세션을 이어갑니다',
    payload: { ...result.subject, attempt_id }
  };
}

/**
 * Put `[워커로 이어가기]` beside the session exit of a closed stop that
 * {@link judgeHumanResume} offers, whatever line it closed on. A conversation
 * open on the stop holds the session, so it is offered after that one ends.
 *
 * @param {WaitReason} result
 * @param {Record<string, any>} queue
 * @param {string} bead_id
 * @param {Record<string, any>} attempt
 */
function offerWorkerResume(result, queue, bead_id, attempt) {
  const inquiry = queue.interactive_sessions?.[`${bead_id}:inquiry`];
  if (
    humanResumeOf(attempt, queue) &&
    (!inquiry || inquiry.settled_at !== null)
  ) {
    result.actions.splice(1, 0, workerResumeAction(result, attempt.attempt_id));
  }
}

/**
 * The same interactive exits serve parked and recovery sessions.
 *
 * @param {WaitReason} result
 * @param {string} [attempt_id]
 */
function sessionActions(result, attempt_id) {
  const payload = { ...result.subject, ...(attempt_id ? { attempt_id } : {}) };
  result.actions.push(
    { op: SESSION_CONTINUE_OP, label: '[이어하기]', payload },
    { op: 'worker-discard', label: '폐기', payload }
  );
}

/**
 * Where a live Worker session conversation stands, whatever its kind
 * (UI-nuwy §3.3 표, UI-18a5 §3.4): `answer` is the person's turn — a
 * question or limit prompt, or an idle turn after a processed non-result
 * message — `working` is any other live turn, and `ended` means a result line
 * already decided it. Null for a record that is not an open conversation.
 *
 * @param {Record<string, any>|null|undefined} record - An interactive record.
 * @returns {'answer'|'working'|'ended'|null}
 */
export function conversationVerdict(record) {
  const conversation = record?.conversation;
  if (!record || record.settled_at !== null || !conversation) {
    return null;
  }
  if (conversation.handoff || conversation.result) {
    return 'ended';
  }
  if (record.state !== 'live') {
    return 'working';
  }
  const turn = record.turn_state;
  return turn === 'question' ||
    turn === 'limit' ||
    (turn === 'idle' && typeof conversation.processed_message_at === 'number')
    ? 'answer'
    : 'working';
}

/**
 * Inputs use epoch milliseconds or ISO strings; absent clocks stay absent.
 *
 * @param {unknown} value
 * @returns {number|undefined}
 */
function timestamp(value) {
  const parsed = typeof value === 'string' ? Date.parse(value) : value;
  return typeof parsed === 'number' && Number.isFinite(parsed)
    ? parsed
    : undefined;
}

/**
 * Format a supplied timestamp in the server's local timezone without reading now.
 *
 * @param {number} at
 * @returns {string}
 */
function localClock(at) {
  const date = new Date(at);
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

/**
 * `MM/DD HH:MM` in the server's local timezone, for a clock that may fall on
 * another day.
 *
 * @param {number} at
 * @returns {string}
 */
function localDateClock(at) {
  const date = new Date(at);
  return `${String(date.getMonth() + 1).padStart(2, '0')}/${String(date.getDate()).padStart(2, '0')} ${localClock(at)}`;
}

/**
 * The release sentence of a `[deploy]` condition wait (dotfiles-rnyd9): when
 * the Worker looks again and when it stops, or — past the deadline — the two
 * exits a person has. Shared by the wait row and the chain's one wait comment.
 *
 * @param {import('./resolution-ladder.js').ConditionWaitSchedule} schedule
 * @param {boolean} expired
 * @returns {string}
 */
export function conditionWaitRelease(schedule, expired) {
  return expired
    ? '기한 지남 — [세션에서 해결]로 원인을 보거나 [정리 재시도]'
    : `다음 자동 재확인 ${localClock(schedule.next_at)} · 기한 ${localDateClock(schedule.deadline_at)} — 지금 다시 돌리려면 [정리 재시도]`;
}

/**
 * @param {unknown} value
 * @returns {string}
 */
function line(value) {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
}

/**
 * @param {unknown} at
 * @param {number} delay
 * @param {number} now
 */
function elapsed(at, delay, now) {
  const time = timestamp(at);
  return time !== undefined && now >= time + delay;
}

/**
 * @param {WaitKind} kind
 * @param {string} bead_id
 * @param {string} root_dir
 * @param {string} headline
 * @param {string} release
 * @returns {WaitReason}
 */
function reason(kind, bead_id, root_dir, headline, release) {
  return {
    kind,
    subject: { bead_id, root_dir },
    headline,
    release,
    verdict: 'normal',
    targets: [],
    actions: [],
    notify_plan: { on_complete: 'none', on_overdue: 'discord' }
  };
}

/**
 * @param {WaitReason} result
 * @param {'overdue'|'action_required'} verdict
 * @param {VerdictCode} code
 */
function judge(result, verdict, code) {
  result.verdict = verdict;
  result.verdict_reason = { code, message: VERDICT_MESSAGES[code] };
}

/**
 * Release sentences for an operation recovery whose schema-2 entry carries no
 * reason: the disposition alone says what the person decides.
 *
 * @type {Record<string, string>}
 */
const OPERATION_RECOVERY_RELEASE = {
  repair:
    '검증 실패를 세션에서 고친 뒤 ⋯ 다른 작업에서 [Worker에 작업 재개 요청] — 이어갈 지시 또는 폐기를 결정합니다.',
  reconcile: RECOVERY_WAIT_SENTENCES.reconcile
};

const INQUIRY_WAITING_MESSAGE =
  '대화 세션이 답을 기다림 — Discord 스레드 또는 대화 세션 창에서 답';
const CONVERSATION_WAITING_MESSAGE =
  '확인 필요 — Discord 스레드 또는 대화 세션 창에서 답';
const CONVERSATION_LIMIT_MESSAGE =
  '한도 — 한도가 풀리거나 계정을 바꾸면 이어짐';

/** The `[Worker에 작업 재개 요청]` op for a conversation-stop wait (UI-nuwy §3.6). */
export const CONVERSATION_HANDOFF_OP = 'worker-conversation-handoff';

/**
 * @param {WaitReason} result
 * @param {string|undefined} attempt_id
 */
function handoffAction(result, attempt_id) {
  result.actions.push({
    op: CONVERSATION_HANDOFF_OP,
    label: '[Worker에 작업 재개 요청]',
    title:
      '대화 창을 닫고 Worker가 같은 세션을 무인으로 이어간다 — 결과 줄 자리에 "사용자가 [Worker에 작업 재개 요청]으로 넘김"을 싣는다',
    payload: { ...result.subject, ...(attempt_id ? { attempt_id } : {}) }
  });
}

/**
 * @param {WaitReason} result
 * @param {string|undefined} attempt_id
 */
function discardAction(result, attempt_id) {
  const payload = { ...result.subject, ...(attempt_id ? { attempt_id } : {}) };
  result.actions.push({ op: 'worker-discard', label: '폐기', payload });
}

/**
 * Judge a conversation-stop wait by its inquiry record (UI-nuwy §3.3 표,
 * §3.6, §3.8). Without a live conversation the human decision stands. A
 * conversation record (`conversation` present) follows the message-unit
 * table: a working or starting turn is `normal`, a turn that ended with a
 * non-result-line message is the person's turn (`action_required`). A legacy
 * fork record keeps the UI-ri8n rule it was launched under.
 *
 * @param {WaitReason} result
 * @param {Record<string, any>} queue
 * @param {string} bead_id
 * @param {Record<string, any>|undefined} attempt
 */
function judgeStalledSession(result, queue, bead_id, attempt) {
  const attempt_id = attempt?.attempt_id;
  const inquiry = queue.interactive_sessions?.[`${bead_id}:inquiry`];
  const unsettled = !!inquiry && inquiry.settled_at === null;
  const conversation = unsettled ? inquiry.conversation : null;
  if (conversation && (conversation.handoff || conversation.result)) {
    const kind = conversation.handoff ? 'handoff' : conversation.result.kind;
    if (kind === 'handoff' || kind === 'takeover') {
      discardAction(result, attempt_id);
      return;
    }
  }
  const live = unsettled && inquiry.state === 'live' && !conversation?.result;
  if (!live) {
    judge(result, 'action_required', 'decision');
    result.resolution = RESOLUTIONS.session;
    const refusal = line(attempt?.cause_detail?.conversation?.refusal);
    if (refusal) {
      result.verdict_reason = {
        code: 'decision',
        message: `${VERDICT_MESSAGES.decision} · 이어가기 거절: ${refusal}`
      };
    }
    const payload = {
      ...result.subject,
      ...(attempt_id ? { attempt_id } : {})
    };
    result.actions.push({
      op: SESSION_CONTINUE_OP,
      label: '[이어하기]',
      payload
    });
    const offer = humanResumeOf(attempt, queue);
    // A window closed without a result line, or after `이 대화에서 마무리`
    // while the server last read the Bead as `open` (UI-3713 §3.3).
    const ended = attempt?.cause_detail?.conversation;
    if (
      ended?.ended_by === 'pane_gone' ||
      (ended?.ended_by === 'takeover' && ended.handback_allowed === true)
    ) {
      handoffAction(result, attempt_id);
    } else if (offer?.window === 'closed') {
      result.actions.push(workerResumeAction(result, attempt_id));
      result.resolution = RESOLUTIONS[offer.pending ? 'resume_held' : 'stop'];
    }
    if (offer?.window === 'closed' && offer.pending === 'slot_wait') {
      // The person did their part. What else can hold a resume up usually
      // needs one again, so only waiting for room reads as ordinary.
      result.verdict = 'normal';
      delete result.verdict_reason;
      delete result.resolution;
      result.release = RESERVED_RELEASE;
    }
    discardAction(result, attempt_id);
    return;
  }
  if (!conversation) {
    if (inquiry.turn_state === 'question' || inquiry.turn_state === 'limit') {
      result.verdict = 'action_required';
      result.verdict_reason = {
        code: 'decision',
        message: INQUIRY_WAITING_MESSAGE
      };
      liveAnswerAction(result, attempt_id);
    }
    discardAction(result, attempt_id);
    return;
  }
  if (conversationVerdict(inquiry) === 'answer') {
    result.verdict = 'action_required';
    result.verdict_reason = {
      code: 'decision',
      message:
        inquiry.turn_state === 'limit'
          ? CONVERSATION_LIMIT_MESSAGE
          : CONVERSATION_WAITING_MESSAGE
    };
    liveAnswerAction(result, attempt_id);
    handoffAction(result, attempt_id);
  }
  discardAction(result, attempt_id);
}

/**
 * The `[세션에서 이어가기]` of a live conversation waiting for the person's
 * answer (UI-9w5l §3.5): the server focuses that conversation's own window
 * instead of launching, so the reason carries a resolving op even though the
 * card draws it only without a Discord link.
 *
 * @param {WaitReason} result
 * @param {string|undefined} attempt_id
 */
function liveAnswerAction(result, attempt_id) {
  result.resolution = RESOLUTIONS.live_answer;
  result.actions.push({
    op: SESSION_CONTINUE_OP,
    label: '[이어하기]',
    title: LIVE_ANSWER_SESSION_TITLE,
    payload: { ...result.subject, ...(attempt_id ? { attempt_id } : {}) }
  });
}

/**
 * @param {WaitReason} result
 * @param {{ since?: unknown, next_check_at?: unknown, resets_at?: unknown, completed_at?: unknown }} clocks
 */
function addClocks(result, clocks) {
  for (const field of /** @type {const} */ ([
    'since',
    'next_check_at',
    'resets_at',
    'completed_at'
  ])) {
    const at = timestamp(clocks[field]);
    if (at !== undefined) {
      result[field] = at;
    }
  }
}

/**
 * Compose the external-job headline from public record fields.
 *
 * @param {Record<string, any>|null|undefined} row
 * @param {number} [now]
 * @returns {string}
 */
export function externalJobHeadline(row, now) {
  const jobs = Array.isArray(row?.jobs) ? row.jobs : [];
  if (jobs.length > 1) {
    const completed = jobs.filter((job) => job.terminal).length;
    return `잡 ${jobs.length}건 · 완료 ${completed} · 실행 ${jobs.length - completed}`;
  }
  const job = jobs[0];
  if (!job) {
    return '';
  }
  const submitted = timestamp(job.submitted_at);
  const minutes =
    now !== undefined && submitted !== undefined
      ? Math.max(0, Math.floor((now - submitted) / 60_000))
      : null;
  return [
    [line(job.ssh_host), `작업 ${job.job_id ?? job.local_id ?? job.pid}`]
      .filter(Boolean)
      .join(' '),
    line(job.state),
    minutes === null
      ? ''
      : `경과 ${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, '0')}m`
  ]
    .filter(Boolean)
    .join(' · ');
}

/**
 * Pure workspace wait projection. No queue mutation, I/O or wall-clock reads.
 *
 * @param {WaitJudgmentInput} input
 * @returns {{ wait_reasons: WaitReason[], observed_at: ObservationTimes }}
 */
export function judgeWaitReasons(input) {
  const { root_dir, queue, now } = input;
  /** @type {WaitReason[]} */
  const wait_reasons = [];
  /** @type {Record<string, number>} */
  const settle_observed_at = {};
  const blocked_by = input.bead_blocked_by || {};
  const facts = input.blocker_facts || {};
  const foreign = input.foreign_readback || {};
  const attempts = latestImplementationSources(queue.attempts || {});
  const admission = queue.admission || {};
  const entries = [
    ...(queue.queue || []),
    ...(queue.serial_lanes || []).flatMap(
      (/** @type {any} */ lane) => lane.entries || []
    )
  ];
  const excluded = new Set(
    [...(queue.pr_wait || []), ...(queue.done || [])].map(
      (/** @type {any} */ entry) => entry.bead_id
    )
  );
  /** @type {Map<string, string>} */
  const active_repairs = new Map();
  for (const attempt of Object.values(queue.attempts || {})) {
    if (isImplementationAttempt(attempt) && attempt.status === 'running') {
      excluded.add(attempt.bead_id);
      const hold = activeVerifyRepairHold(queue, attempt);
      if (hold) {
        active_repairs.set(hold.operation_id, attempt.bead_id);
      }
    }
  }
  const pending_ids = [
    ...new Set(entries.map((/** @type {any} */ entry) => entry.bead_id))
  ].filter(
    (id) =>
      typeof id === 'string' &&
      !excluded.has(id) &&
      facts[id]?.status !== 'closed'
  );
  const subject_ids = new Set([...pending_ids, ...attempts.keys()]);

  const live_rows = (input.external_waits || []).filter(
    (row) =>
      row.root_dir === root_dir &&
      row.bead_id &&
      facts[row.bead_id]?.status !== 'closed' &&
      ['hold', 'detached', 'completing'].includes(row.stage)
  );
  for (const row of live_rows) {
    const jobs = Array.isArray(row.jobs) ? row.jobs : [];
    const result = reason(
      'external_job',
      row.bead_id,
      root_dir,
      externalJobHeadline(row, now),
      row.stage === 'completing'
        ? row.owner_kind === 'worker'
          ? '재개 중'
          : '완료 · [이어하기] 또는 [Worker에 작업 재개 요청]'
        : '완료되면 같은 세션을 이어간다'
    );
    result.notify_plan.on_complete =
      row.owner_kind === 'session' ? 'discord' : 'none';
    if (row.error_count > 0) {
      result.error = `관찰 오류 ${row.error_count}회 · ${line(row.last_error)}`;
    }
    const payload = { root_dir, wait_id: row.wait_id };
    if (row.stage === 'hold' || row.stage === 'detached') {
      const next_at = timestamp(row.next_observation_at);
      result.actions.push({
        op: 'external_wait_check',
        label: '[지금 확인]',
        title:
          next_at === undefined
            ? '관찰을 지금 한 번 더 한다'
            : `관찰을 지금 한 번 더 한다 (다음 예정 ${localClock(next_at)})`,
        placement: 'card',
        payload
      });
      // `▶ 바로 실행` (UI-qbgj §3.4) stands only on a single pending slurm job
      // without a takeover marker. The payload carries what the confirm dialog
      // shows; the click sends `{ root_dir, wait_id, cpus, mem_gb }`.
      const target = takeoverTarget(row);
      if (target) {
        result.actions.push({
          op: 'external_wait_takeover',
          label: '▶ 바로 실행',
          title: `Slurm ${target.job_id} 대기를 멈추고 같은 서버에서 바로 실행한다 · 원 Slurm 작업은 취소된다`,
          placement: 'card',
          payload: {
            ...payload,
            job_id: target.job_id,
            ssh_host: target.ssh_host,
            ...(target.capacity ? { capacity: target.capacity } : {})
          }
        });
      }
      result.actions.push({
        op: 'external_wait_stop',
        label: '[관찰 중단]',
        title:
          'beads-ui가 이 작업을 더 지켜보지 않고 대기 키를 지운다 · 잡은 그대로',
        placement: 'card',
        confirm: STOP_OBSERVING_CONFIRM,
        payload
      });
    }
    if (
      row.stage === 'completing' &&
      (row.owner_kind === 'session' || row.resume?.error)
    ) {
      const retry_allowed = !row.resume || Boolean(row.resume.error);
      if (row.owner_kind === 'session' && retry_allowed) {
        // 외부 작업 완료 자격 (UI-18a5 §3.2): the card's `[세션에서 이어가기]`
        // is the one session click every row shares — `tileResolveFields`
        // reads this projection and the server routes the click to the
        // session resume launcher. The detail panel keeps the external op.
        result.actions.push(
          {
            op: SESSION_CONTINUE_OP,
            label: '[이어하기]',
            title:
              '보존 세션을 같은 워크트리의 대화 세션 창에서 대화로 다시 엽니다 — Worker로 넘기면 Worker가 그 세션에서 attempt를 시작합니다',
            placement: 'card',
            payload: { root_dir, bead_id: row.bead_id, wait_id: row.wait_id }
          },
          {
            op: 'external_wait_resume',
            label: '[이어하기]',
            title:
              '보존 세션을 같은 워크트리의 대화 세션 창에서 대화로 다시 엽니다 · 열리면 대기 키가 풀린다 · 원래 세션이 살아 있거나 확인되지 않으면 열지 않고 재개 명령을 복사한다',
            placement: 'detail',
            payload: { ...payload, mode: 'session' }
          }
        );
      }
      if (retry_allowed) {
        result.actions.push({
          op: 'external_wait_resume',
          label: '[Worker에 작업 재개 요청]',
          title: 'Worker가 보존 세션을 fork해 이어간다 — 이후 소유는 Worker',
          placement: 'card',
          payload: { ...payload, mode: 'fork' }
        });
      }
      if (row.resume?.error) {
        result.actions.push({
          op: 'external_wait_resume',
          label: '[새 세션으로]',
          title: 'fork 없이 완료 페이로드로 새 Worker 세션을 연다',
          placement: 'card',
          payload: { ...payload, mode: 'fresh' }
        });
      }
    }
    if (row.stage === 'completing') {
      result.actions.push({
        op: 'external_wait_stop',
        label: '[대기 해제]',
        title:
          '이어가지 않고 대기 키를 지운다 · 잡은 그대로 · 이 대기의 표시는 카드와 상세에서 사라진다',
        placement: 'detail',
        confirm: RELEASE_CONFIRM,
        payload
      });
    }
    addClocks(result, {
      since: row.registered_at,
      next_check_at: row.completion ? undefined : row.next_observation_at,
      completed_at: row.completion?.completed_at
    });
    const effective_observation = effectiveObservation();
    const intervals = jobs
      .filter((job) => !job.terminal)
      .map((job) => jobIntervalSeconds(job, effective_observation));
    const interval =
      row.error_count > 0
        ? effective_observation.error_backoff_seconds[
            Math.min(
              row.error_count - 1,
              effective_observation.error_backoff_seconds.length - 1
            )
          ]
        : intervals.length
          ? Math.min(...intervals)
          : effective_observation.slurm_interval_seconds;
    if (
      ['hold', 'detached'].includes(row.stage) &&
      now >
        (timestamp(row.next_observation_at) ?? Infinity) + 2 * interval * 1000
    ) {
      judge(result, 'overdue', 'check_overdue');
    }
    if (row.error_count >= WAIT_THRESHOLDS.observation_errors) {
      judge(result, 'overdue', 'observe_failing');
    }
    // A marker that outlives the settle window means recovery found a state
    // that needs a person or could not read the outcome (UI-qbgj §3.4).
    const unresolved = unresolvedTakeoverJob(row, now);
    if (unresolved) {
      judge(result, 'action_required', 'takeover_unresolved');
      result.verdict_reason = {
        code: 'takeover_unresolved',
        message: `${VERDICT_MESSAGES.takeover_unresolved}(sjob takeover ${line(unresolved.job_id)} --result)`
      };
      // The held job does not resume by itself, so the resume release would
      // be false here (UI-9w5l §3.3); the observation clears the marker.
      result.release = TAKEOVER_RELEASE;
      // The resolve session reads and cleans the server's takeover record
      // (UI-9w5l §3.4); the server routes this click to the takeover row.
      result.actions.push({
        op: SESSION_CONTINUE_OP,
        label: '[세션에서 해결]',
        title: TAKEOVER_SESSION_TITLE,
        placement: 'card',
        payload: { root_dir, bead_id: row.bead_id, wait_id: row.wait_id }
      });
    }
    if (row.stage === 'completing' && row.resume?.error) {
      judge(result, 'action_required', 'resume_failed');
      result.verdict_reason = {
        code: 'resume_failed',
        message: `재개 실패 · ${line(row.resume.error)}`
      };
    }
    // A key set/unset still in flight is not yet a missing key or record;
    // only its settled outcome, including a recorded write failure, is judged.
    if (
      !row.key_write_pending &&
      ['detached', 'completing'].includes(row.stage)
    ) {
      if (!Object.hasOwn(facts[row.bead_id] || {}, 'external_wait')) {
        judge(result, 'action_required', 'wait_key_missing');
      } else if (facts[row.bead_id].external_wait !== row.wait_id) {
        judge(result, 'action_required', 'wait_record_missing');
      }
    }
    // Several judgments can stack on one row; the last one owns the verdict,
    // so the resolution follows that final code.
    if (result.verdict === 'action_required' && result.verdict_reason) {
      result.resolution = externalResolution(row, result.verdict_reason.code);
    }
    wait_reasons.push(result);
  }
  const key_write_pending = new Set(
    (input.external_waits || [])
      .filter((row) => row.root_dir === root_dir && row.key_write_pending)
      .map((row) => row.bead_id)
  );
  for (const [bead_id, fact] of Object.entries(facts)) {
    if (
      fact.status === 'closed' ||
      !Object.hasOwn(fact, 'external_wait') ||
      live_rows.some((row) => row.bead_id === bead_id) ||
      key_write_pending.has(bead_id)
    ) {
      continue;
    }
    const result = reason(
      'external_job',
      bead_id,
      root_dir,
      '',
      '관찰 중단으로 대기 키를 해제한다'
    );
    judge(result, 'action_required', 'wait_record_missing');
    result.resolution = RESOLUTIONS.orphan_key;
    result.actions.push({
      op: 'external_wait_stop',
      label: '[관찰 중단]',
      title: '레코드가 없는 대기 키를 지운다',
      placement: 'card',
      confirm: '레코드가 없는 대기 키를 지웁니다. 계속할까요?',
      payload: { root_dir, wait_id: fact.external_wait, bead_id }
    });
    wait_reasons.push(result);
  }

  for (const bead_id of subject_ids) {
    if (excluded.has(bead_id) || facts[bead_id]?.status === 'closed') {
      continue;
    }
    const attempt = attempts.get(bead_id);
    const record = admission[bead_id];
    const agy_wait =
      record?.reason ?? (attempt?.status === 'waiting' ? attempt.cause : null);
    if (agy_wait === 'agy_account_unready' || agy_wait === 'agy_account_turn') {
      const ready = agy_wait === 'agy_account_unready';
      wait_reasons.push(
        reason(
          'recovery',
          bead_id,
          root_dir,
          ready
            ? '계정 준비 필요 · agy 계정 목록에서 재로그인'
            : 'agy 계정 순서 대기',
          ready
            ? '계정 준비 상태가 확인되면 시작합니다'
            : '앞선 실행과 세션이 끝나면 시작합니다'
        )
      );
      continue;
    }
    const recovery = attempt?.cause_detail?.recovery;
    const recovery_blockers = Array.isArray(attempt?.cause_detail?.blockers)
      ? attempt.cause_detail.blockers
      : [];
    if (
      attempt?.status === 'waiting' &&
      recovery &&
      (recovery.reason !== 'prerequisite' || recovery_blockers.length === 0)
    ) {
      const token = line(recovery.reason);
      const result = reason(
        'recovery',
        bead_id,
        root_dir,
        line(attempt.cause_detail.prerequisite_blocker) ||
          recoveryHeadline(attempt.cause_detail.summary, token),
        Object.hasOwn(RECOVERY_WAIT_SENTENCES, token)
          ? RECOVERY_WAIT_SENTENCES[token]
          : token
      );
      const schedule =
        queue.auto_advance === true &&
        workRecoveryReady() &&
        attempt.auto_resume_refused !== 'retry_model_request_unconfirmed' &&
        providerWaitResumeCandidate(queue, attempt)
          ? providerWaitResumeSchedule(attempt)
          : null;
      if (token === 'provider') {
        result.provider_wait = {
          attempt_id: attempt.attempt_id,
          resume: schedule
            ? { number: schedule.step + 1, total: schedule.total }
            : null
        };
        if (
          !attempt.cause_detail.summary ||
          result.headline === '대기 · recovery:provider'
        ) {
          result.headline = '모델 서비스 또는 사용량 한도 회복을 기다립니다';
        }
      }
      if (schedule !== null) {
        result.release = providerWaitResumeSentence(
          schedule.step,
          schedule.total
        );
      }
      addClocks(result, {
        since: attempt.finished_at,
        next_check_at: schedule?.at
      });
      if (
        attempt.worker_decision &&
        !['ask', 'approval'].includes(
          attempt.worker_decision.outcome?.action
        ) &&
        isSessionStalledRecovery(recovery, recovery_blockers)
      ) {
        result.release =
          attempt.worker_decision.outcome?.action === 'reconcile'
            ? '원래 실행의 결과와 권한을 확인한 뒤 이어갑니다'
            : '원인 해소와 관련 검사 통과를 확인한 뒤 이어갑니다';
        if (!attempt.cause_detail.summary) {
          result.headline = '복구 대기 · ' + token;
        }
        sessionActions(result, attempt.attempt_id);
        offerWorkerResume(result, queue, bead_id, attempt);
      } else if (isSessionStalledRecovery(recovery, recovery_blockers)) {
        judgeStalledSession(result, queue, bead_id, attempt);
      } else {
        sessionActions(result, attempt.attempt_id);
        if (token === 'provider') {
          result.actions.splice(
            1,
            0,
            workerResumeAction(result, attempt.attempt_id)
          );
        } else {
          offerWorkerResume(result, queue, bead_id, attempt);
        }
      }
      wait_reasons.push(result);
      continue;
    }
    /** @type {Map<string, Record<string, any>>} */
    const blockers = new Map();
    const held =
      attempt?.status === 'waiting' &&
      Array.isArray(attempt.cause_detail?.blockers);
    const admitted =
      record?.reason === 'prerequisite_unmet' && Array.isArray(record.blockers);
    const recorded = [
      ...(held ? attempt.cause_detail.blockers : []),
      ...(admitted ? record.blockers : [])
    ];
    // 선행과 무관한 admission 기록은 선행 사유를 막지 않는다 (UI-0bvr §6.1):
    // attempt도 admission도 blocker를 싣지 않았으면 `blocked_by`를 읽는다.
    // `!attempt`는 남는다 — 실행 이력이 있는 bead의 대기 사유는 그 attempt의
    // `cause_detail`이 소유하고 그 경로는 `held`가 이미 판정한다.
    const bare =
      !attempt && recorded.length === 0 && pending_ids.includes(bead_id);
    const sources = [
      ...recorded,
      ...(bare && Array.isArray(blocked_by[bead_id]) ? blocked_by[bead_id] : [])
    ];
    for (const source of sources) {
      const blocker = typeof source === 'string' ? { id: source } : source;
      if (blocker && typeof blocker.id === 'string' && blocker.id) {
        blockers.set(blocker.id, { ...blockers.get(blocker.id), ...blocker });
      }
    }
    /** @type {Map<WaitKind, WaitReason>} */
    const groups = new Map();
    for (const [id, blocker] of blockers) {
      const foreign_fact = foreign[id];
      const self_rig = queue.rig || bead_id.slice(0, bead_id.lastIndexOf('-'));
      const blocker_rig = blocker.rig || id.slice(0, id.lastIndexOf('-'));
      const is_foreign =
        !!foreign_fact?.rig || (!!blocker_rig && blocker_rig !== self_rig);
      const current = is_foreign ? foreign_fact || {} : facts[id] || blocker;
      const status = line(current.status);
      const open =
        status !== 'closed' &&
        (!Array.isArray(blocked_by[bead_id]) ||
          blocked_by[bead_id].includes(id));
      if (!open) {
        continue;
      }
      const kind = is_foreign ? 'prerequisite_foreign' : 'prerequisite';
      let result = groups.get(kind);
      if (!result) {
        // 선행 대기는 headline을 싣지 않는다 (UI-0bvr §4.2): 슬롯 1 배지와 4a
        // 칩이 이미 말하는 사실이라 본문 줄이 되풀이가 된다. 빈 문자열이면
        // 카드가 본문을 그리지 않는다 (fail-quiet).
        result = reason(
          kind,
          bead_id,
          root_dir,
          '',
          is_foreign
            ? '다른 저장소 선행이 닫히면 자동 복귀'
            : '선행이 닫히면 bd ready 재스캔으로 자동 복귀'
        );
        addClocks(result, {
          since: attempt?.finished_at || record?.at
        });
        groups.set(kind, result);
      }
      const rig = line(
        foreign_fact?.rig || blocker.rig || (is_foreign ? blocker_rig : '')
      );
      // 선행 대기는 선행의 상태·라벨과 무관하게 normal이다 (UI-9w5l §3.2):
      // beads-ui 버튼으로 풀 수 없는 기다림이라 action_required가 아니다.
      result.targets.push({
        id,
        kind: 'issue',
        ...(rig ? { rig } : {}),
        ...(status ? { status } : {})
      });
    }
    wait_reasons.push(...groups.values());
    if (attempt?.status === 'parked' && !attempt.parked_resumed_at) {
      const value = line(attempt.cause_detail?.awaiting_user);
      if (value) {
        const technical =
          attempt.worker_decision &&
          !['ask', 'approval'].includes(
            attempt.worker_decision.outcome?.action
          );
        const result = reason(
          technical ? 'recovery' : 'awaiting_user',
          bead_id,
          root_dir,
          technical ? '복구 대기 · ' + value : `사용자 결정 대기 · ${value}`,
          technical
            ? '미결 조건과 원래 권한을 대조합니다'
            : '같은 세션과의 대화에서 답하고 Worker로 넘기면 Worker가 이어간다'
        );
        if (technical) {
          sessionActions(result, attempt.attempt_id);
        } else {
          judgeStalledSession(result, queue, bead_id, attempt);
        }
        addClocks(result, { since: attempt.finished_at });
        wait_reasons.push(result);
      }
    }
    // A paused row's conversation (UI-6kj0 §3.2) carries its Worker exit only
    // while it waits for the person's answer: that is when the tile's
    // `▶ 재개` sends this handoff instead of opening the resume dialog. A
    // pause alone or a working turn projects nothing — the tile reads the
    // conversation record for those.
    if (
      isUserPausedAttempt(attempt) &&
      conversationVerdict(
        queue.interactive_sessions?.[`${bead_id}:inquiry`]
      ) === 'answer'
    ) {
      const result = reason(
        'awaiting_user',
        bead_id,
        root_dir,
        '일시정지한 세션의 대화가 답을 기다림',
        '대화에서 답하거나 ▶ 재개로 Worker에 넘기면 Worker가 같은 세션을 이어간다'
      );
      judgeStalledSession(result, queue, bead_id, attempt);
      addClocks(result, { since: attempt.finished_at });
      wait_reasons.push(result);
    }
    if (
      (attempt?.status === 'retry_wait' && !attempt.late_delivery) ||
      (attempt?.status === 'waiting' &&
        attempt.cause === 'base_moved' &&
        timestamp(attempt.retry?.next_at) !== undefined)
    ) {
      const next_at = timestamp(
        attempt.status === 'retry_wait'
          ? liveRetry(queue, attempt)?.next_at
          : attempt.retry?.next_at
      );
      const cause = line(attempt.retry?.cause || attempt.cause);
      const result = reason(
        'retry_wait',
        bead_id,
        root_dir,
        /^[a-z0-9_:-]+$/i.test(cause) ? `${cause} 재시도 대기` : '재시도 대기',
        next_at === undefined ? '' : `${localClock(next_at)}에 자동 재시도`
      );
      addClocks(result, { since: attempt.finished_at, next_check_at: next_at });
      if (elapsed(next_at, WAIT_THRESHOLDS.grace_ms, now)) {
        judge(result, 'overdue', 'retry_stalled');
      }
      wait_reasons.push(result);
    }
  }

  const condition_wait_policy =
    input.condition_wait_policy === undefined
      ? conditionWaitPolicy()
      : input.condition_wait_policy;
  for (const [operation_id, operation] of Object.entries(
    queue.repo_operations || {}
  )) {
    const recovery = operation?.recovery;
    if (
      operation?.state !== 'failed' ||
      !recovery ||
      operation.dismissed ||
      operation.superseded_by
    ) {
      continue;
    }
    for (const subject of operation.subjects || []) {
      const bead_id = subject.bead_id;
      if (
        !bead_id ||
        (operation.kind === 'verify' &&
          active_repairs.get(operation_id) === bead_id) ||
        facts[bead_id]?.status === 'closed' ||
        (queue.done || []).some(
          (/** @type {any} */ row) => row.bead_id === bead_id
        ) ||
        wait_reasons.some(
          (row) =>
            row.subject.bead_id === bead_id &&
            ['recovery', 'prerequisite', 'prerequisite_foreign'].includes(
              row.kind
            )
        )
      ) {
        continue;
      }
      const handoff = recovery.handoff;
      const handoff_bead_id = handoff?.handoff_bead_id;
      if (handoff_bead_id) {
        const result = reason(
          'recovery',
          bead_id,
          root_dir,
          `수정 작업 대기 · ${handoff_bead_id} · 원인 ${line(operation.failure?.code)}`,
          '수정 Bead의 PR·배포 뒤 [정리 재시도]'
        );
        result.targets.push({ id: handoff_bead_id, kind: 'issue' });
        addClocks(result, { since: handoff.recorded_at });
        wait_reasons.push(result);
      } else if (
        recovery.reason === 'condition' &&
        operation.failure?.code === 'condition_wait'
      ) {
        // A `[deploy]` exit 75 (dotfiles-rnyd9): inside its deadline nothing
        // is asked of a person — the Worker reruns it on the contract
        // interval. Past the deadline, or on a Bead-less manual run nothing
        // rechecks, it asks like any other wait.
        const schedule = conditionWaitSchedule(
          queue.repo_operations,
          operation_id,
          condition_wait_policy
        );
        const summary = line(operation.failure?.summary);
        const expired =
          schedule === null || conditionWaitState(schedule, now) === 'expired';
        const result = reason(
          'recovery',
          bead_id,
          root_dir,
          `배포 조건 대기${summary ? ` · ${summary}` : ''}`,
          schedule === null
            ? RECOVERY_WAIT_SENTENCES.condition
            : conditionWaitRelease(schedule, expired)
        );
        addClocks(result, {
          since:
            schedule === null
              ? operation.finished_at
              : queue.repo_operations[schedule.head_id].finished_at,
          ...(expired || schedule === null
            ? {}
            : { next_check_at: schedule.next_at })
        });
        if (expired) {
          judge(result, 'action_required', 'decision');
          result.resolution = RESOLUTIONS.session;
          sessionActions(result);
        }
        wait_reasons.push(result);
      } else if (
        ['wait', 'reconcile'].includes(recovery.disposition) ||
        (recovery.disposition === 'repair' && recovery.code_defect !== true)
      ) {
        // Schema 2 reads `verification_failure` as a `repair` with no reason
        // and `unknown_outcome`/`ownership_uncertain` as a reasonless
        // `reconcile`: without a handoff Bead nothing repairs them
        // automatically, so the row still asks a person.
        const token = line(recovery.reason);
        const result = reason(
          'recovery',
          bead_id,
          root_dir,
          recoveryHeadline(operation.failure?.summary, token) ||
            line(operation.failure?.code),
          Object.hasOwn(RECOVERY_WAIT_SENTENCES, token)
            ? RECOVERY_WAIT_SENTENCES[token]
            : token || OPERATION_RECOVERY_RELEASE[recovery.disposition] || ''
        );
        addClocks(result, { since: operation.finished_at });
        judge(result, 'action_required', 'decision');
        result.resolution = RESOLUTIONS.session;
        sessionActions(result);
        wait_reasons.push(result);
      }
    }
  }

  for (const [runner, hold] of Object.entries(queue.provider_hold || {})) {
    for (const target of hold.targets || []) {
      if (!['usage_limit', 'outage'].includes(target.kind)) {
        continue;
      }
      const target_ids = new Set(
        (target.attempt_ids || [])
          .map((/** @type {string} */ id) => queue.attempts?.[id]?.bead_id)
          .filter(Boolean)
      );
      for (const bead_id of target_ids) {
        const attempt = attempts.get(bead_id);
        if (
          !attempt ||
          attempt.status !== 'paused' ||
          !attempt.cause?.startsWith('provider_outage:') ||
          !target.attempt_ids.includes(attempt.attempt_id) ||
          excluded.has(bead_id)
        ) {
          continue;
        }
        const credential = target.detail === 'credential';
        const outage = target.kind === 'outage';
        const limited = !credential && !outage;
        const account = input.account_catalog?.[target.account];
        const alias =
          line(account?.alias || account?.email) ||
          (runner === 'agy' ? line(attempt.agy_account) : '') ||
          line(target.account).slice(0, 8);
        const plan = line(account?.plan || account?.plan_type);
        const limited_window = account?.windows?.find(
          (/** @type {any} */ entry) => entry.pct >= 100
        );
        const window = line(
          target.window || account?.window || limited_window?.key
        );
        const resets_at = timestamp(target.resets_at);
        const next_at = timestamp(target.next_probe_at);
        // A delegated leaf's bridge names a spent workspace credit pool
        // (UI-3ozw); a usage window does not apply to it.
        const credits = target.limit_kind === 'workspace_credits';
        const account_label = `${alias}${plan ? `(${plan})` : ''}`;
        /** @type {string} */
        let headline;
        /** @type {string} */
        let release;
        if (credential) {
          headline = [runner, account_label, '로그인 풀림 · 재로그인 필요']
            .filter(Boolean)
            .join(' ');
          release = '사용량 [관리]에서 재로그인 뒤 자동 프로브';
        } else if (outage) {
          headline = `${runner} 공급자 장애${target.detail ? ` · ${line(target.detail)}` : ''}`;
          release = `${next_at === undefined ? '' : `${localClock(next_at)}에 `}자동 프로브 (상한 없음, ADR UI-o5ll)`;
        } else {
          headline = [
            runner,
            account_label,
            ...(credits ? ['크레딧 소진'] : [window, '한도 초과'])
          ]
            .filter(Boolean)
            .join(' ');
          release = `리셋 ${resets_at === undefined ? '미상' : localClock(resets_at)} 뒤 자동 프로브 (상한 없음)`;
        }
        const result = reason(
          'provider_hold',
          bead_id,
          root_dir,
          headline,
          release
        );
        addClocks(result, {
          since: hold.since,
          next_check_at: next_at,
          ...(limited ? { resets_at } : {})
        });
        result.actions.push({
          op: 'probe_now',
          label: '↻ 지금 프로브',
          payload: { root_dir, runner }
        });
        if (outage && elapsed(next_at, WAIT_THRESHOLDS.grace_ms, now)) {
          judge(result, 'overdue', 'probe_stalled');
        }
        if (limited && elapsed(resets_at, WAIT_THRESHOLDS.grace_ms, now)) {
          judge(result, 'overdue', 'reset_passed');
        }
        wait_reasons.push(result);
      }
    }
  }
  // 세션 소유 사람 필요 행 (UI-gske §3.3): 열린 행 하나가 확인 필요 사유 하나를
  // 낸다. 등록 세션이 죽었고 그 행의 대화도 없는 `waiting`만 조치 필요다 —
  // 살아 있거나 확인 불가거나 대화가 열려 있거나 `held`면 답할 자리가 이미 있다.
  for (const row of Object.values(queue.session_inquiries || {})) {
    if (!isOpenInquiry(row)) {
      continue;
    }
    const tail = refTail(row.ref);
    const result = reason(
      'awaiting_user',
      sessionInquiryRowKey(row.id),
      root_dir,
      `사람 필요 · 보관 ${tail}`,
      SESSION_INQUIRY_RELEASE
    );
    result.subject_label = `보관 ${tail}`;
    addClocks(result, { since: row.created_at });
    if (
      row.state === 'waiting' &&
      row.liveness?.state === 'dead' &&
      !hasInquiryConversation(queue, row.id)
    ) {
      judge(result, 'action_required', 'decision');
      result.resolution = RESOLUTIONS.session_inquiry;
      result.actions.push({
        op: SESSION_CONTINUE_OP,
        label: '[이어하기]',
        payload: { inquiry_id: row.id }
      });
    }
    wait_reasons.push(result);
  }
  for (const [bead_id, wait] of Object.entries(queue.fix_waits || {})) {
    if (!['waiting', 'rerunning'].includes(wait.state)) {
      continue;
    }
    for (let index = wait_reasons.length - 1; index >= 0; index -= 1) {
      if (wait_reasons[index].subject.bead_id === bead_id) {
        wait_reasons.splice(index, 1);
      }
    }
    const remaining = Math.max(
      0,
      Math.ceil((wait.entered_at + FIX_WAIT_LIMIT_MS - now) / 60000)
    );
    const result = reason(
      'recovery',
      bead_id,
      root_dir,
      `수정 대기 · ${wait.bead_id}`,
      // An observed entry (UI-8ufc) waits by the same rules; the release
      // line only says no result line put it there.
      `${wait.source === 'observed' ? 'discovered-from 관찰 · ' : ''}48시간 상한까지 ${Math.floor(remaining / 60)}시간 ${remaining % 60}분`
    );
    addClocks(result, { since: wait.entered_at });
    wait_reasons.push(result);
  }
  // 자동 진행 꺼짐(`queue.auto_advance === false`)은 사유를 내지 않는다
  // (UI-3pu9 §3): 저장소 자동화 토글이 이미 말하는 사실이고, 읽는 화면이 없다.
  return {
    wait_reasons,
    observed_at: { settle_observed_at }
  };
}
