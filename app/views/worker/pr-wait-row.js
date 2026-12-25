/**
 * PR 대기 줄 투영 (UI-f2sy §4). Worker 탭과 Monitor 탭이 저장소마다 이 모듈의
 * `prWaitRowsOf`를 불러 같은 PR 대기 줄 — 상태 배지(머지 대기 #N·충돌·리뷰
 * 세션·자동 제외·정리 멈춤 등), 세션·워커 이어가기 짝, 이어하기·권한·게이트 버튼
 * 라벨 — 을 얻는다. 입력은 그 저장소의 장식 스냅샷, 그 저장소 그룹의 머지
 * 재료, 그리고 `(root_dir, bead_id)`로 키를 단 뷰 로컬 진행 중 집합이다.
 *
 * 탭 뷰는 여기에 뷰 로컬 상태(판정 팝업 열림)와 Monitor의 저장소 좌표만
 * 덧씌운다 — 줄의 칩·배지·버튼을 다시 조립하지 않는다.
 */
import { html } from 'lit-html';
import {
  completionMetadataWaitReason,
  completionReviewWaitReason
} from '../../../server/worker/completion-wait-reason.js';
import { shelvedByPerson } from '../../data/pr-counts.js';
import {
  isImplementationAttempt,
  latestImplementationAttempts
} from '../../utils/active-attempts.js';
import {
  DRAFT_WAIT_SENTENCE,
  FAILURE_SENTENCES,
  FOREIGN_HANDOFF_SENTENCES,
  MERGE_SEND_SENTENCES,
  SEAT_WAIT_EXPIRED,
  mergeRefusalSentence,
  reportedFailureSummary
} from '../../utils/failure-sentences.js';
import {
  GITHUB_FAILURE_CLASS_LABELS,
  GITHUB_FAILURE_PHRASES,
  GITHUB_UNREACHABLE,
  GITHUB_WAIT_LABEL,
  GITHUB_WAIT_POINT_LABELS,
  githubFailurePhrase,
  githubFailurePoint,
  isGithubHold,
  isGithubWaitHold
} from '../../utils/github-wait.js';
import { formatTimestampLocal } from '../../utils/relative-time.js';
import { cleanupRetryStands } from '../../utils/stopped-cleanup.js';
import { sumAttemptUsage } from '../../utils/token-usage.js';
import { failureSentence } from './failure-labels.js';
import { providerClock } from './gate-labels.js';
import {
  BEAD_ATTRIBUTE_KEYS,
  baseException,
  prWaitLaneOriginFields,
  resolvesConflict
} from './lane-model.js';
import { discardProjection, reviewSessionRowState } from './lanes.js';
import { cardText, deploymentFailure } from './merge-live-progress.js';
import {
  MERGE_STEPS,
  cleanupStalledReason,
  cleanupStepLabel
} from './merge-steps.js';
import { mergeTrackView } from './merge-track.js';
import {
  isMergeSha,
  isPrWaitCleanupActive,
  prWaitBaseVerifyProgress,
  prWaitFailedOperation,
  prWaitProgress,
  prWaitProgressDetail,
  prWaitVerifyProgress
} from './pr-wait-progress.js';
import { operationLabel } from './repo-ops-timeline.js';
import { resolveRowKey, tileResolveFields } from './tile-resolve.js';

/**
 * @import { LaneItem, LaneMergeQueue, LaneModel, LaneQueueGroup } from './lane-model.js'
 * @import { DependencyChips } from './lanes.js'
 * @typedef {{ cause: string, links: string[], next: string, deadline: string }} FollowupReason
 */

/**
 * The `foreign_handoff` cause a reason token names (`foreign_handoff:<cause>`),
 * or null (UI-k467 §3.7).
 *
 * @param {unknown} reason
 * @returns {string|null}
 */
function foreignHandoffCause(reason) {
  if (typeof reason !== 'string' || !reason.startsWith('foreign_handoff:')) {
    return null;
  }
  const cause = reason.slice('foreign_handoff:'.length);
  return Object.hasOwn(FOREIGN_HANDOFF_SENTENCES, cause) ? cause : null;
}

/** The badge a `foreign_handoff` row wears — the contract's notify_label. */
const FOREIGN_HANDOFF_BADGE = '외부 PR · 사람 조치 필요';

/**
 * Labels of the merge button that get the target repository name
 * (`머지 ↗ <저장소>`, UI-k467 §3.8). The cleanup retry and the continuation
 * choice are not merges and keep their own words.
 *
 * @type {ReadonlySet<string>}
 */
const FOREIGN_LABELLED_MERGE = new Set([
  '머지',
  '충돌 해소 후 머지',
  'base 갱신 후 머지'
]);

/**
 * A plain-object view of an optional snapshot record; anything else reads as
 * empty (fail-quiet).
 *
 * @param {unknown} value
 * @returns {Record<string, any>}
 */
function objectOf(value) {
  return value && typeof value === 'object'
    ? /** @type {Record<string, any>} */ (value)
    : {};
}

/**
 * Korean text for a review session's termination reason (UI-d7fy §5.4).
 *
 * Three shapes end one: the receipt was re-judged and is still not current, the
 * session process itself failed, and the launch never happened.
 * An unknown cause travels through verbatim —
 * a server that grew one must not blank the reason.
 *
 * @param {string} cause
 * @returns {string}
 */
export function reviewSessionFailureText(cause) {
  if (cause === 'receipt_not_current') {
    return '리뷰 후에도 영수증이 최종 head에 유효하지 않음';
  }
  if (cause === 'cancelled') {
    return '리뷰 세션 취소됨';
  }
  if (cause.startsWith('launch_failed:')) {
    return `리뷰 세션 시작 실패(${cause.slice('launch_failed:'.length)})`;
  }
  if (cause.startsWith('session_failed:')) {
    return `리뷰 세션 비정상 종료(${cause.slice('session_failed:'.length)})`;
  }
  return `리뷰 세션 실패(${cause})`;
}

/**
 * Korean text for a merge-queue skip reason (UI-5v7d §4). The driver's
 * vocabulary is machine-readable; an unknown value travels through verbatim
 * rather than being swallowed — a server that grew a reason must not blank the
 * badge.
 *
 * @param {string} reason
 * @returns {string}
 */
export function mergeFailureText(reason) {
  // Every receipt hold is lifted by the person's own [머지] click (UI-bu6d §4:
  // the click IS the waiving authority), so the label must say that next step
  // — the raw code alone reads as a dead end. The code stays in the tooltip.
  if (reason.startsWith('receipt_unbacked:')) {
    const code = reason.slice('receipt_unbacked:'.length);
    return `실행 영수증 자동 검증 불가(${code}) — [머지] 클릭으로 수동 진행 가능`;
  }
  // A permanent GitHub failure or a moved candidate reads by its class phrase
  // (UI-aui8 §3.9); the raw reason and its failure point stay in the tooltip.
  const github = githubFailurePhrase(reason);
  if (github !== null) {
    return github;
  }
  switch (reason) {
    case 'not_in_pr_wait':
      return 'PR 대기 상태 동기화 실패';
    case 'resolution_round_cap':
      return '충돌 해소 2회 초과';
    case 'resolution_rebase_cap':
      return '큐 재충돌 3회 초과';
    case 'resolution_timeout':
      return '충돌 해소 대기 시간 초과';
    case 'resolution_refused':
      return '해소 세션 디스패치 거부';
    // The external row's own refusal is `worktree_missing` now (UI-w0hi §2):
    // the dispatch itself is no longer external-specific, only the worktree it
    // needs to run in is, and that is the one thing this path cannot recreate.
    case 'worktree_missing':
      return '워크트리 없음 — 세션에서 해소 필요';
    // The restore that now precedes that refusal (UI-p49g §5.1) names WHICH
    // safety check stopped it, because each one asks for a different fix.
    case 'worktree_restore_branch_mismatch':
      return '워크트리 복원 실패 — 브랜치 이름 불일치';
    case 'worktree_restore_path_exists':
      return '워크트리 복원 실패 — 경로 이미 있음';
    case 'worktree_restore_branch_missing':
      return '워크트리 복원 실패 — origin에 브랜치 없음';
    case 'worktree_restore_branch_diverged':
      return '워크트리 복원 실패 — 로컬 브랜치가 origin과 다름';
    case 'worktree_restore_failed':
      return '워크트리 복원 실패';
    case 'merge_unconfirmed_timeout':
      return '머지 확인 시간 초과';
    case 'pr_closed_unmerged':
      return 'PR 닫힘';
    case 'merge_error':
      return '머지 오류';
    case 'shared_spec_changed':
      return '공유 스펙 재검토 대기';
    case 'shared_spec_unavailable':
      return '공유 스펙 원본 확인 대기';
    case 'shared_spec_result':
      return '공유 스펙 인수 기록 확인 필요';
    case 'spec_id_missing':
      return '스펙 ID 기록 없음';
    case 'session_base_unreadable':
      return '기준 브랜치의 최신 커밋을 읽지 못함 — 읽히면 자동으로 등록';
    case 'attempt_base_missing':
      return '구현 실행에 기준 커밋 기록이 없음 — [머지] 클릭으로 진행 가능';
    default:
      return mergeRefusalSentence(reason) ?? reason;
  }
}

/**
 * Human text for a rejected manual merge-queue placement — the one notice
 * both the Worker tab and the monitor tab raise for a refused `[머지]` click
 * (UI-aui8 §3.10).
 *
 * @param {unknown} reason
 * @param {unknown} [failure_class] - The GitHub failure class the reply
 * carries with a GitHub refusal.
 * @returns {string}
 */
export function mergeQueueRefusalText(reason, failure_class = null) {
  if (reason === 'direct_target_changed') {
    return 'PR 대상 또는 대기열 상태가 바뀌었습니다. 현재 카드를 확인하세요.';
  }
  if (reason === 'direct_target_unreadable') {
    return 'PR 정보를 확인할 수 없어 병합을 요청하지 않았습니다.';
  }
  if (reason === 'lane_occupied') {
    return '실행 레인에 남아 있어 머지 대상이 아닙니다';
  }
  if (reason === 'shelved') {
    return '보관된 PR이라 머지 큐에 넣지 않습니다 — [보관 해제] 뒤 다시 누르세요';
  }
  if (reason === GITHUB_UNREACHABLE) {
    return 'GitHub에 연결되지 않아 머지 큐에 넣지 못했습니다 — 연결이 돌아오면 다시 눌러 주세요';
  }
  const refusal = mergeRefusalSentence(reason);
  if (refusal !== null) {
    return refusal;
  }
  const github = githubFailurePhrase(reason, failure_class);
  if (github !== null) {
    return `머지 큐에 넣지 못했습니다 — ${github} (${String(reason)})`;
  }
  const base = '머지 큐에 넣지 못했습니다 (이미 대기 중이거나 대상 아님)';
  return typeof reason === 'string' && reason.length > 0
    ? `${base}: ${reason}`
    : base;
}

/** The slot-1 word of each {@link prWaitRow} merge hold (UI-yvny §6). */
const MERGE_HOLD_LABELS = /** @type {const} */ ({
  draft: '초안 PR',
  decision: '병합 결정 대기'
});

/** What is left for a draft that does not come back by itself. */
const DRAFT_MERGE_NEXT = '초안을 푼 뒤 [머지]를 누르세요';

/** What [머지] and [보관 해제] do on a PR waiting for the decision. */
const DECISION_MERGE_TITLE =
  '보관을 풀고 이 커밋을 바로 병합합니다. 다른 카드의 [머지]처럼 리뷰 보류와 머지 전 검증을 넘습니다. 평소 검사를 거쳐 병합하려면 [보관 해제]를 누르세요';

/**
 * How a merge a person asked for ended, for the reasons only that request has.
 *
 * @type {Readonly<Record<string, string>>}
 */
const MERGE_REQUEST_ENDS = Object.freeze({
  'merge_failed:conflict': 'base와 충돌합니다',
  'merge_failed:base_behind': '최신 base를 먼저 반영해야 합니다',
  'merge_failed:refused': 'GitHub이 병합을 거절했습니다',
  merge_withdrawn: '병합 요청이 취소됐습니다',
  target_changed: '병합하려던 PR이나 커밋이 바뀌었습니다',
  selection_changed: '누른 뒤 대기열이나 설정이 바뀌었습니다'
});

/**
 * Whether a reason ended the merges of one commit for good (UI-yvny §4): only
 * a new [머지] takes that commit again.
 *
 * @param {unknown} reason
 * @returns {reason is string}
 */
function endedMerge(reason) {
  return typeof reason === 'string' && reason.startsWith('retry_exhausted:');
}

/**
 * Why a merge ended, in words and without a closing period. An unknown reason
 * travels through verbatim, as in {@link mergeFailureText}.
 *
 * @param {string} reason
 * @returns {string}
 */
function mergeEndText(reason) {
  const token = reason.replace(/^retry_exhausted:/, '');
  const text =
    githubFailurePhrase(token) ??
    (Object.hasOwn(MERGE_REQUEST_ENDS, token)
      ? MERGE_REQUEST_ENDS[token]
      : (failureSentence(token) ?? mergeFailureText(token)));
  return text.replace(/\.$/, '');
}

/**
 * The slot-3 line of a commit whose merges ended.
 *
 * @param {string} reason
 * @returns {string}
 */
function endedMergeLine(reason) {
  const next =
    reason === 'retry_exhausted:pr_draft'
      ? DRAFT_MERGE_NEXT
      : '[머지]를 누르면 다시 시도합니다';
  return `${mergeEndText(reason)} — 이 커밋은 자동으로 다시 병합하지 않습니다. ${next}`;
}

/**
 * The slot-3 line of a sent merge that needs a person (UI-yvny §4), or '' for
 * one that settles by itself. A command written on a shared turn is released
 * by a session that settles the turn; one without a turn has a deadline.
 *
 * @param {Record<string, any>|null|undefined} send - A `merge_sends` record.
 * @returns {string}
 */
function mergeSendLine(send) {
  if (!send || !Object.hasOwn(MERGE_SEND_SENTENCES, send.wait)) {
    return '';
  }
  const deadline = formatTimestampLocal(send.deadline_at);
  const due = deadline
    ? `확인 기한(${deadline})이 지나면`
    : '확인 기한이 지나면';
  const next =
    typeof send.turn_id === 'string'
      ? '세션에 요청해 병합 차례를 정리하면 다시 병합할 수 있습니다'
      : send.wait === 'commit_changed'
        ? `${due} Worker가 이전 명령을 정리합니다`
        : `${due} [머지]로 다시 병합할 수 있습니다`;
  return `${MERGE_SEND_SENTENCES[send.wait]} ${next}`;
}

/**
 * The tooltip of an exclusion badge: the raw reason, after the failure point
 * of a GitHub exclusion (UI-aui8 §3.9).
 *
 * @param {string} reason
 * @returns {string}
 */
function exclusionTitle(reason) {
  const point = githubFailurePoint(reason);
  return point === null
    ? reason
    : `마지막 실패 지점: ${GITHUB_WAIT_POINT_LABELS[point]}\n${reason}`;
}

/**
 * The status badge of a merge-queue GitHub hold (UI-aui8 §3.9). The connection
 * wait is a live wait with no warning colour; the permanent hold is a warning
 * named by its class phrase. The tooltip says when the hold started, where it
 * last failed, and the failure class.
 *
 * @param {Record<string, any>} hold - A merge-queue entry's GitHub hold.
 * @returns {{ label: string, title: string, live: boolean, alert: boolean }}
 */
function githubHoldView(hold) {
  const waiting = isGithubWaitHold(hold);
  const since = formatTimestampLocal(hold.since);
  const point = String(hold.wait_point);
  const failure_class = String(hold.failure_class);
  return {
    label: waiting
      ? GITHUB_WAIT_LABEL
      : githubFailurePhrase(hold.reason, hold.failure_class) ||
        GITHUB_FAILURE_PHRASES.unknown,
    title: [
      since ? `${waiting ? '대기' : '보류'} 시작 ${since}` : '',
      Object.hasOwn(GITHUB_WAIT_POINT_LABELS, point)
        ? `마지막 실패 지점: ${GITHUB_WAIT_POINT_LABELS[point]}`
        : '',
      Object.hasOwn(GITHUB_FAILURE_CLASS_LABELS, failure_class)
        ? `분류: ${GITHUB_FAILURE_CLASS_LABELS[failure_class]}`
        : ''
    ]
      .filter(Boolean)
      .join('\n'),
    live: waiting,
    alert: !waiting
  };
}

/**
 * Distinguish failed verification code from a command that could not run.
 *
 * @param {string|null|undefined} reason
 * @returns {string}
 */
function verifyHoldBadgeText(reason) {
  if (reason === 'repo_operation_cancelled') {
    return '검증 취소됨';
  }
  if (reason === SEAT_WAIT_EXPIRED) {
    return FAILURE_SENTENCES[SEAT_WAIT_EXPIRED];
  }
  return typeof reason === 'string' &&
    /spawn|timeout|timed_out|script_materialize/.test(reason)
    ? '검증 실행 실패 · 환경 확인'
    : '검증 실패 · 수정 대기';
}

/**
 * Project a known nonterminal resolver wait reason; unknown values fail quiet.
 *
 * @param {unknown} reason
 * @param {string|null} [hold_reason]
 * @returns {string|null}
 */
export function mergeWaitingText(reason, hold_reason = null) {
  if (reason === 'worker_sessions_busy') {
    return '충돌 해결 차례 대기';
  }
  if (typeof reason !== 'string' || !reason.startsWith('completion_waiting:')) {
    return null;
  }
  const phase = reason.slice('completion_waiting:'.length);
  if (phase.length === 0) {
    return null;
  }
  switch (phase) {
    case 'holding':
      return verifyHoldBadgeText(hold_reason);
    case 'paused':
      return '자동 머지 일시정지';
    case 'needs_human':
      return '조치 필요';
    default:
      return null;
  }
}

/**
 * Turn the optional durable merge-queue wait into one nonterminal badge.
 * Unknown and malformed states stay invisible: the server owns fail-closed
 * execution, while this projection must remain compatible with older snapshots.
 *
 * @param {import('../../data/worker-queue-store.js').ResolutionProjection|null|undefined} resolution
 * @returns {{ badge: string, live: boolean }|null}
 */
function resolutionView(resolution) {
  if (!resolution || typeof resolution !== 'object') {
    return null;
  }
  switch (resolution.state) {
    case 'waiting':
      return { badge: '충돌 자동 해결 중', live: true };
    case 'yielded':
      return {
        badge: '충돌 해결 중 · 큐 양보',
        live: true
      };
    case 'ready':
      return { badge: '충돌 해결됨 · 다시 확인 대기', live: false };
    default:
      return null;
  }
}

/**
 * Completion phases that leave the row's own buttons clickable: the two that
 * are already settled for a person, the pre-merge hold, plus the three UI-hk74 §4 phases the
 * coordinator resolves on its own without owning the merge effect.
 *
 * @type {Set<string>}
 */
const UNLOCKED_COMPLETION_PHASES = new Set([
  'paused',
  'needs_human',
  'holding',
  'waiting_metadata',
  'reviewing',
  'retrying',
  'waiting_followup'
]);

/**
 * The phases the completion coordinator is resolving on its own (UI-hk74 §4,
 * and the red-base wait of UI-ty6k §4). Named apart from
 * {@link UNLOCKED_COMPLETION_PHASES} because §9 gives them an action a
 * `paused` or `needs_human` row does not have: the click ends the automatic
 * wait and hands the saga back to the gate.
 *
 * @type {Set<string>}
 */
const AUTO_RESOLUTION_PHASES = new Set([
  'waiting_metadata',
  'reviewing',
  'retrying',
  'waiting_followup'
]);

/**
 * Review holds eligible for the queue's automatic review session.
 *
 * @type {Set<string>}
 */
const REVIEW_AFTER_MERGE_GATE_REASONS = new Set([
  'review_receipt_missing',
  'review_receipt_stale',
  'review_receipt_invalid',
  'review_receipt_undetermined'
]);

/**
 * The badge for an intent the completion coordinator is resolving WITHOUT a
 * person (UI-hk74 §9). Null for every other phase, and null for one of the
 * three whose `auto_resolution` record did not travel — fail-quiet, because a
 * badge whose state cannot be read tells nobody anything.
 *
 * `reviewing` has no case any more (UI-d7fy §3.5): the automatic review lane
 * is gone, so the only phases a person can find a row parked in are the
 * metadata watch and the retry ladder.
 *
 * @param {import('../../data/worker-queue-store.js').CompletionStatus|null|undefined} completion
 * @returns {{ label: string, details: string[], live: boolean, followup?: FollowupReason }|null}
 */
export function autoResolutionBadge(completion) {
  const raw =
    completion && typeof completion === 'object'
      ? completion.auto_resolution
      : null;
  const resolution =
    raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : null;
  if (!resolution || !completion) {
    return null;
  }
  const origin =
    typeof resolution.origin_reason === 'string' &&
    resolution.origin_reason.length > 0
      ? `원 사유: ${resolution.origin_reason}`
      : '';
  switch (completion.phase) {
    case 'waiting_metadata': {
      // A receipt hold is a SPECIALIZATION of the metadata watch, not a new
      // slot: the same badge answers "why is this row stopped", and the generic
      // 「정정 대기」 hid the one thing a person needed — which receipt code
      // (spec §5.1). No `alert`, because nothing is asked of them yet.
      const wait_reason = completionMetadataWaitReason(completion);
      const receipt_code =
        wait_reason !== null && wait_reason.startsWith('receipt_unbacked:')
          ? wait_reason.slice('receipt_unbacked:'.length)
          : null;
      if (receipt_code !== null) {
        return {
          label: '실행 기록 수정 대기',
          details: [
            origin || receipt_code,
            '새 커밋·새 영수증·재관측이 오면 자동 재개'
          ].filter(Boolean),
          live: false
        };
      }
      return {
        label: '이슈 기록 수정 대기',
        details: [origin, '메타데이터 정정이 관측되면 자동 재개'].filter(
          Boolean
        ),
        live: false
      };
    }
    case 'retrying': {
      const attempts = Number.isInteger(resolution.attempts)
        ? Math.max(0, Number(resolution.attempts))
        : 0;
      const cap =
        Number.isInteger(resolution.attempt_cap) &&
        Number(resolution.attempt_cap) > 0
          ? Number(resolution.attempt_cap)
          : 0;
      const next_at =
        typeof resolution.next_at === 'number'
          ? formatTimestampLocal(resolution.next_at)
          : '';
      const last_error =
        typeof resolution.last_error === 'string' &&
        resolution.last_error.length > 0
          ? resolution.last_error
          : '';
      return {
        // 예산은 서버가 싣는다 — 클라이언트가 3을 다시 적으면 계약이 두 곳에
        // 생긴다. 값이 없으면 분모 없이 횟수만 보인다.
        label: next_at
          ? completion.failure_stage === 'verify'
            ? '검증 재시도 대기'
            : '재시도 대기'
          : completion.failure_stage === 'verify'
            ? '검증 실패'
            : '조치 필요',
        details: [
          origin,
          cap > 0
            ? `재시도 ${Math.min(attempts, cap)}/${cap}`
            : `재시도 ${attempts}`,
          next_at ? `다음 시각 ${next_at}` : '',
          last_error ? `마지막 오류: ${last_error}` : ''
        ].filter(Boolean),
        live: false
      };
    }
    case 'waiting_followup': {
      // The red-base wait (UI-ty6k §4.3): information, not a request — the
      // linked follow-up's landing is what moves the row. A record without
      // its follow-up ids names nobody to wait for and draws nothing.
      const wait = completion.followup_wait;
      const links =
        wait && Array.isArray(wait.links)
          ? wait.links.filter(
              (link) => typeof link === 'string' && link.trim().length > 0
            )
          : [];
      if (
        !wait ||
        links.length === 0 ||
        !['waiting', 'base_verifying'].includes(wait.stage)
      ) {
        return null;
      }
      const checking = wait.stage === 'base_verifying';
      const time =
        typeof wait.deadline_at === 'number' &&
        Number.isFinite(new Date(wait.deadline_at).getTime())
          ? formatTimestampLocal(wait.deadline_at)
          : '';
      const deadline = time ? `최대 대기 시각 ${time}` : '';
      const cause = checking
        ? 'PR 검증에 실패해 이 PR을 제외하고 대상 브랜치만 검증하도록 요청했습니다.'
        : '이 PR 없이도 대상 브랜치 검증에 실패했습니다.';
      const next = checking
        ? '검증 결과에 따라 후속 수정을 기다릴지 결정합니다.'
        : '후속 이슈가 모두 닫히고 대상 브랜치가 바뀌면 이 PR을 자동으로 재검증합니다. 대상 브랜치가 그대로이거나 기한이 지나면 보류합니다.';
      return {
        label: checking ? '대상 브랜치 검증 대기' : '후속 수정 반영 대기',
        details: [
          cause,
          `후속 ${links.join(', ')}`,
          next,
          deadline,
          origin
        ].filter(Boolean),
        followup: { cause, links, next, deadline },
        live: false
      };
    }
    default:
      return null;
  }
}

/**
 * The original terminal reason carried inside an exhausted automatic
 * resolution's `terminal_reason` (UI-hk74 §9), or `''` when there is none.
 *
 * @param {unknown} terminal_reason
 * @returns {string}
 */
function exhaustedOriginReason(terminal_reason) {
  if (typeof terminal_reason !== 'string') {
    return '';
  }
  for (const prefix of ['retry_exhausted:', 'auto_review_exhausted:']) {
    if (terminal_reason.startsWith(prefix)) {
      return terminal_reason.slice(prefix.length);
    }
  }
  return '';
}

/**
 * Turn the server's bounded completion projection into one root-card status.
 * Missing or unfamiliar optional projection stays invisible; malformed durable
 * intents are normalized server-side to the explicit `needs_human` phase.
 *
 * @param {import('../../data/worker-queue-store.js').CompletionStatus|null|undefined} completion
 * @param {{ label: string, details: string[], live: boolean }|null} [auto_resolution] - The
 * precomputed {@link autoResolutionBadge} for the same row.
 * @returns {{ badge: string, title: string, alert: boolean, lock_actions: boolean }|null}
 */
function completionView(completion, auto_resolution = null) {
  if (!completion || typeof completion !== 'object') {
    return null;
  }
  let badge = '';
  switch (completion.phase) {
    case 'gating':
    case 'merging':
    case 'cleaning':
      return { badge: '', title: '', alert: false, lock_actions: true };
    case 'holding':
      badge = verifyHoldBadgeText(completion.hold?.reason);
      break;
    // 자동 해소 phase (UI-hk74 §4)는 종결이 아니다: 라벨은 해소 배지가 정하고,
    // 읽을 수 없는 기록이면 이 행은 아무 것도 주장하지 않는다.
    case 'waiting_metadata':
    case 'reviewing':
    case 'retrying':
    case 'waiting_followup':
      if (!auto_resolution) {
        return null;
      }
      badge = auto_resolution.label;
      break;
    case 'paused':
      badge = '자동 머지 일시정지';
      break;
    case 'needs_human':
      badge = '조치 필요';
      break;
    case 'completed':
      return null;
    default:
      return null;
  }

  /** @type {string[]} */
  const details = [badge];
  const hold = completion.phase === 'holding' ? completion.hold : null;
  if (completion.phase === 'holding') {
    details.push(
      failureSentence(hold?.reason) || '머지 전 검증이 실패했습니다.'
    );
    if (hold?.summary) {
      details.push(hold.summary);
    }
    if (hold?.log_path) {
      details.push(`로그 ${hold.log_path}`);
    }
    details.push('수정 커밋을 push하면 자동으로 다시 검증합니다');
  }
  if (completion.head_sha) {
    details.push(`head ${completion.head_sha}`);
  }
  if (completion.base_sha) {
    details.push(`base ${completion.base_sha}`);
  }
  if (completion.failure_stage || completion.failure_reason) {
    details.push(
      `${completion.failure_stage || 'failure'} · ${completion.failure_reason || '원인 미상'}`
    );
  }
  // 소진되어 종결된 자동 해소는 원 사유를 함께 보인다 (§9): `retry_exhausted:`
  // 라는 껍데기만으로는 무엇이 세 번 실패했는지 읽을 수 없다.
  const exhausted_origin = exhaustedOriginReason(completion.terminal_reason);
  if (exhausted_origin) {
    details.push(`원 사유: ${exhausted_origin}`);
  }
  // needs_human 종단은 이제 자동 수리로 이어지지 않는다 (UI-8w4t §3), 그래서
  // 이 줄이 사람에게 남는 유일한 설명이다: raw 종단 코드(`verify_red`)만으로는
  // 무엇이 끝났는지 읽히지 않으므로 문장과 단계를 함께 싣는다. 문장을 모르는
  // 코드는 아무 것도 더하지 않는다 — 위의 원인 줄이 raw 토큰을 이미 싣는다.
  const terminal_sentence =
    completion.phase === 'needs_human' && !exhausted_origin
      ? failureSentence(completion.terminal_reason)
      : null;
  if (terminal_sentence) {
    details.push(
      completion.failure_stage
        ? `${completion.failure_stage} · ${terminal_sentence}`
        : terminal_sentence
    );
  }
  for (const line of auto_resolution ? auto_resolution.details : []) {
    details.push(line);
  }
  if (completion.active_attempt_id) {
    details.push(`attempt ${completion.active_attempt_id}`);
  }
  if (completion.evidence) {
    details.push(completion.evidence);
  }
  if (completion.log_path && completion.log_path !== hold?.log_path) {
    details.push(completion.log_path);
  }

  return {
    badge,
    title: details.join('\n'),
    alert: completion.phase === 'needs_human' || completion.phase === 'holding',
    // [머지] 클릭은 세 자동 해소 phase에서도 살아 있어야 한다 (§9): 수동
    // authority가 자동 해소보다 우선하고, 그 클릭이 `auto_resolution`을 비우는
    // 유일한 경로다. 잠기는 것은 되돌릴 수 없는 진행 중 단계뿐이다.
    lock_actions: !UNLOCKED_COMPLETION_PHASES.has(completion.phase)
  };
}

/**
 * The blocking receipt-violation codes a recorded observation carries.
 *
 * Fail-quiet (UI-bu6d §7): an absent summary, a malformed one, and a probe
 * error all yield an empty list, because the display layer creates no authority
 * and a warning nobody can act on is noise.
 *
 * @param {unknown} summary
 * @returns {string[]}
 */
export function receiptWarningCodes(summary) {
  if (!summary || typeof summary !== 'object') {
    return [];
  }
  const codes = /** @type {Record<string, unknown>} */ (summary).blocking_codes;
  return Array.isArray(codes)
    ? codes.filter((code) => typeof code === 'string' && code.length > 0)
    : [];
}

/**
 * The DISPLAY-ONLY receipt codes a recorded observation carries (UI-h6t1 §4.2)
 * — dotfiles 계약의 `badge` 등급이다. 머지 판정을 바꾸지 않으므로 상태 뱃지가
 * 아니라 슬롯 5 판정 칩 하나가 된다.
 *
 * Same fail-quiet posture as {@link receiptWarningCodes}: 부재·비배열·빈
 * 문자열은 전부 빈 목록이다.
 *
 * @param {unknown} summary
 * @returns {string[]}
 */
export function receiptBadgeCodes(summary) {
  if (!summary || typeof summary !== 'object') {
    return [];
  }
  const codes = /** @type {Record<string, unknown>} */ (summary).badge_codes;
  return Array.isArray(codes)
    ? codes.filter((code) => typeof code === 'string' && code.length > 0)
    : [];
}

/**
 * Resolve every PR-card status input to one priority-ordered badge. The first
 * match is the state the user must read or act on now; lower-grade failure
 * facts remain in its tooltip instead of stacking another badge (UI-vkk8 §3).
 *
 * @param {Record<string, any>} input
 * @returns {{ label: string, title: string, detail: string, live: boolean, alert: boolean, track: boolean, followup?: FollowupReason }|null}
 */
export function prStatusBadge(input) {
  const merged = input.merged || input.gate?.tier === 'merged';
  const check_label =
    PR_CHECK_LABELS[input.stage] ||
    (input.activity === 'checking' ? 'PR 상태 확인 중' : '');
  const stage_label = PR_STAGE_LABELS[input.stage];
  const review_cancelled = input.auto_skip === 'review_hold_cancelled';
  const cancelled_title = '취소한 커밋이라 자동 리뷰를 다시 띄우지 않습니다';
  const failure_title = input.queue_failure
    ? `머지 실패 원문: ${input.queue_failure}`
    : input.auto_skip && !review_cancelled
      ? `자동 머지 제외 코드: ${input.auto_skip}`
      : '';
  /**
   * @param {string} label
   * @param {{ title?: string, detail?: string, live?: boolean, alert?: boolean, track?: boolean, followup?: FollowupReason }} [options]
   */
  const badge = (label, options = {}) => {
    const details = [options.title || '', failure_title].filter(Boolean);
    return {
      label,
      title: details.join('\n'),
      detail: options.followup ? '' : (options.detail ?? (options.title || '')),
      ...(options.followup ? { followup: options.followup } : {}),
      live: options.live === true,
      alert: options.alert === true,
      track: options.track === true
    };
  };

  if (input.continuation_required) {
    return badge('이어갈 방식 선택 필요', { alert: true });
  }
  if (input.shelved) {
    return badge('보관됨');
  }
  if (input.gate?.tier === 'closed_unmerged') {
    return badge('PR 닫힘', { alert: true });
  }
  // A click can still be pending when the server has already placed or
  // merged the PR. Checks describe that window without replacing the status.
  if (input.queueing === 'cleanup' && input.deployment_retry) {
    return badge('배포 재시도 요청 중', { live: true });
  }
  if (
    input.queueing &&
    (input.queueing === 'cleanup' || (!merged && !input.queued)) &&
    !input.merge_step?.active &&
    !stage_label &&
    input.stage !== 'github_connection'
  ) {
    return input.queueing === 'cleanup'
      ? badge('정리 재시도 요청 중', {
          title: '서버 응답을 기다리는 중입니다',
          live: true
        })
      : badge('머지 대기열 등록 중', {
          title: '머지 큐에 넣는 중 — 서버 응답을 기다립니다',
          detail: check_label || undefined,
          live: true
        });
  }
  // A pinned foreign PR handed to a person (UI-k467 §3.7): the wall is the
  // row's state, the cause sentence its title, and no click releases it.
  if (input.foreign_handoff) {
    return badge(FOREIGN_HANDOFF_BADGE, {
      title: `${FOREIGN_HANDOFF_SENTENCES[input.foreign_handoff]} — [머지]로 풀리지 않습니다`,
      alert: true
    });
  }
  // A GitHub hold (UI-aui8 §3.9) ranks below 머지 중 and above every failure
  // or exclusion: the queue keeps the slot and re-checks on its own, so an
  // older failure fact is not the state to read now.
  if (input.github_hold) {
    const view = githubHoldView(input.github_hold);
    return badge(view.label, {
      title: view.title,
      live: view.live,
      alert: view.alert
    });
  }
  if (
    input.stage === 'github_connection' ||
    (input.observation_error &&
      ['network', 'rate_limit'].includes(input.observation_failure_class))
  ) {
    return badge(GITHUB_WAIT_LABEL, {
      title: [
        GITHUB_FAILURE_CLASS_LABELS[input.observation_failure_class],
        input.observation_error
      ]
        .filter(Boolean)
        .join(' · ')
    });
  }
  // A sent merge nobody can settle but a person (UI-yvny §4): the queue may
  // still call it under way, which is exactly what it no longer is.
  if (input.merge_send_stuck) {
    return badge('조치 필요', { alert: true });
  }
  // A held PR is a wait, never a failure (UI-yvny §6), and nothing below it is
  // judged or started while it lasts. Only work already running and a base that
  // keeps [머지] itself disabled say more.
  if (
    input.merge_hold &&
    !input.base_exception &&
    !(input.conflict_badge && input.conflict_live)
  ) {
    return badge(
      MERGE_HOLD_LABELS[
        /** @type {keyof typeof MERGE_HOLD_LABELS} */ (input.merge_hold)
      ]
    );
  }
  if (input.conflict_badge) {
    return badge(input.conflict_badge, {
      live: input.conflict_live === true
    });
  }
  if (input.base_verify_step && !input.base_verify_hold) {
    return badge(input.base_verify_step.label, {
      live: true,
      followup: input.auto_resolution?.followup,
      title: input.auto_resolution?.followup
        ? input.auto_resolution.details.join('\n')
        : ''
    });
  }
  // 자동 해소 중인 행 (UI-hk74 §9)은 아래의 `영수증 확인 필요`·`머지 실패 —
  // ... [머지] 클릭으로 수동 진행 가능`보다 먼저 이긴다: 그 문구들이 말하는
  // 사유가 바로 이 phase에 들어온 원인이고, "클릭으로만 풀린다"는 안내는 이미
  // 자동으로 재개를 기다리는 행에서 자기 모순이다. `리뷰 진행 중`보다도 먼저인
  // 것은 자동 리뷰가 그 저널의 소유자이기 때문이다 — 같은 사실을 두 번 말하지
  // 않고 어느 쪽 authority인지까지 말하는 배지가 이긴다.
  if (input.auto_resolution) {
    return badge(input.auto_resolution.label, {
      title: input.auto_resolution.details.join('\n'),
      followup: input.auto_resolution.followup,
      live: input.auto_resolution.live === true,
      alert: ['검증 실패', '조치 필요'].includes(input.auto_resolution.label)
    });
  }
  if (input.recovery?.badge && input.recovery.lock_actions) {
    return badge(input.recovery.badge, {
      title: input.recovery.title,
      live: true
    });
  }
  if (
    input.cleanup_failed &&
    !input.merge_step?.active &&
    input.merge_step?.failed !== false
  ) {
    const step = input.merge_step?.label || input.cleanup_stopped?.label;
    return badge(step || '조치 필요', {
      title: [
        '머지됨',
        input.cleanup_failed.deploy_operation_id
          ? input.cleanup_stopped?.summary
          : cardText(input.cleanup_failed.reason)
      ]
        .filter(Boolean)
        .join('\n'),
      alert: true
    });
  }
  if (input.base_exception) {
    return badge('대상 브랜치 다름', {
      title: input.base_exception,
      alert: true
    });
  }
  const receipt_codes = receiptWarningCodes(input.receipt_check);
  if (input.conflicting) {
    return badge('충돌 해결 필요', { alert: true });
  }
  // A direct merge bypasses old gate verdicts, but never a current stop or
  // post-merge operation. A queue position alone doesn't mean it has started.
  const stopped = input.recovery?.badge || input.queue_failure;
  if (!stopped && (!input.merge_step || input.merge_step.step === 'merge')) {
    if (merged) {
      return badge('머지됨', { detail: input.merge_step ? '' : check_label });
    }
    if (input.merge_step) {
      return badge('머지 진행 중', {
        live: input.merge_step.label !== PR_STAGE_LABELS.merge_confirmation,
        detail: input.verify_step?.operation ? input.merge_step.label : ''
      });
    }
    if (input.stage === 'merge_confirmation') {
      return badge('머지 진행 중', { detail: stage_label });
    }
    if (input.direct_calling || (input.direct_queued && input.queue_active)) {
      return badge('머지 진행 중', { live: true, detail: check_label });
    }
    if (input.direct_queued) {
      return badge(`머지 대기 #${input.queue_position}`, { track: true });
    }
  }
  if (
    input.gate?.reason === 'base_behind' &&
    input.stage !== 'base_update' &&
    !input.auto_pending
  ) {
    return badge('대상 브랜치 반영 필요', { alert: true });
  }
  const shared_reason = [input.review_hold_reason, input.gate?.reason].find(
    (reason) =>
      reason === 'shared_spec_changed' || reason === 'shared_spec_unavailable'
  );
  if (shared_reason) {
    return badge(
      shared_reason === 'shared_spec_changed'
        ? '공유 스펙 재검토 대기'
        : '공유 스펙 원본 확인 대기',
      {
        alert: true,
        title:
          '원래 이슈의 승인판과 해당 작업의 등록·검토 근거를 다시 확인합니다.'
      }
    );
  }
  const review_reason = [
    input.review_hold_reason,
    input.review_action?.reason
  ].find((reason) => REVIEW_AFTER_MERGE_GATE_REASONS.has(reason));
  if (review_reason) {
    // Head movement alone no longer lands here: the receipt is ancestry-bound,
    // so a base-sync merge or a queue base update keeps reading current
    // (UI-vzyh §2). What is left is abnormal — no receipt at all, a receipt the
    // observed head does not descend from (rewritten history, branch reset), a
    // malformed record, or an ancestry probe the gate could not take. 넷 다 같은
    // 보류다 (UI-qksl §4 1번): 리뷰 세션이 head에 정확히 쓴 새 영수증은 probe
    // 없이 판정되므로, 지속적 probe 오류의 출구도 리뷰 lineage다.
    const hold_title =
      review_reason === 'review_receipt_stale'
        ? '리뷰 영수증이 현재 head의 조상이 아닙니다 — 히스토리 재작성·브랜치 리셋 복구 경로입니다. [머지]는 이 보류를 건너뜁니다'
        : review_reason === 'review_receipt_invalid'
          ? '리뷰 영수증 기록이 성립하지 않습니다 — [머지]는 이 보류를 건너뜁니다'
          : review_reason === 'review_receipt_undetermined'
            ? '리뷰 영수증의 ancestry probe를 완료하지 못했습니다 — [머지]는 이 보류를 건너뜁니다'
            : '리뷰 영수증이 없습니다 — [머지]는 이 보류를 건너뜁니다';
    // §5.4의 종료 사유는 게이트 뱃지 옆 텍스트다. 실행 중인 세션이 우선한다 —
    // 지난 실패는 이미 다시 눌린 뒤이므로 지금 무슨 일이 일어나는지가 답이다.
    if (input.review_session?.active === true) {
      return badge(
        input.review_session.origin === 'auto' ? '자동 리뷰 중' : '리뷰 중',
        {
          title: `${hold_title}\n리뷰 세션이 실행 중입니다 — 끝나면 영수증을 다시 판정합니다`,
          live: true
        }
      );
    }
    // 슬롯이 비기를 기다리는 자동 dispatch (UI-qksl §4 5번)도 지금 일어나는
    // 일이므로 지난 실패보다 앞이다 — 큐가 스스로 띄울 것이고, 클릭은 그 대기를
    // 건너뛴다.
    if (input.auto_review_wait === 'slot') {
      return badge('자동 리뷰 차례 대기', {
        title: `${hold_title}\n실행 슬롯이 비면 자동으로 리뷰 세션을 띄웁니다. 지금 클릭하면 즉시 띄웁니다`
      });
    }
    // 사람이 취소한 head는 큐가 다시 띄우지 않는다 (UI-wgnb §4.4). 게이트가
    // 리뷰 보류일 때만 말한다 — 영수증이 current가 된 행에 남은 기록은 이유가 아니다.
    if (review_cancelled) {
      return badge('리뷰 필요', {
        title: cancelled_title,
        alert: true
      });
    }
    if (input.review_session?.failure) {
      // 자동 1회를 이미 쓴 head인가 (UI-qksl §7): 소진된 claim이 남아 있으면 큐는
      // 이 head에 다시 세션을 띄우지 않는다. 클릭 세션이 실패한 경우는 사람이
      // 방금 누른 결과이므로 접두를 붙이지 않는다.
      const auto_exhausted =
        input.review_dispatch?.state === 'exhausted' &&
        input.review_session.origin === 'auto';
      return badge(
        `리뷰 필요 · ${auto_exhausted ? '자동 리뷰 소진 · ' : ''}${reviewSessionFailureText(input.review_session.failure)}`,
        {
          title: `${hold_title}\n직전 리뷰 세션 종료 사유: ${input.review_session.failure}`,
          alert: true
        }
      );
    }
    return badge(
      input.review_dispatch?.state === 'exhausted'
        ? '수동 리뷰 대기'
        : '리뷰 필요',
      { title: hold_title, alert: true }
    );
  }
  if (input.gate?.reason === 'spec_id_missing') {
    // Not a review problem: only a Bead metadata write can repair it, so the
    // badge must not suggest a review will (UI-yqw9 incident).
    return badge('사양 연결 필요', {
      title: 'native spec_id 미기록 — bd update --spec-id 필요',
      alert: true
    });
  }
  if (input.merge_step && !stopped) {
    if (
      !input.cleanup_failed &&
      !input.merge_step.failed &&
      ['base', 'branch', 'close', 'job'].includes(input.merge_step.step)
    ) {
      return badge('머지됨');
    }
    return badge(input.merge_step.label, {
      title: [
        input.gate?.tier === 'merged' ? '머지됨' : '',
        input.merge_step.detail,
        !input.merge_step.active &&
          (input.cleanup_failed?.deploy_operation_id
            ? input.cleanup_stopped?.summary
            : cardText(
                input.cleanup_failed?.summary || input.cleanup_failed?.reason
              ))
      ]
        .filter(Boolean)
        .join('\n'),
      live: input.merge_step.operation
        ? input.merge_step.operation.state === 'running'
        : input.merge_step.active === true &&
          input.merge_step.condition_wait !== true,
      alert: input.merge_step.failed === true
    });
  }
  if (receipt_codes.length > 0 && !input.auto_pending) {
    // The recorded completion-time observation (UI-bu6d §7). The gate's own
    // live re-check runs on the click, so this badge EXPLAINS a refusal rather
    // than causing one. Fail-quiet by convention: no record and no probe error
    // ever reaches here, so an unobserved attempt shows nothing at all.
    //
    // The first code rides in the LABEL (UI-17mj §2.4): with the reason only in
    // the tooltip, the card alone never said what to repair, and the repair is
    // a metadata write nobody guesses. The tooltip still carries every code.
    return badge('실행 기록 확인 필요', {
      title: `성립하지 않는 실행 영수증 — ${receipt_codes.join(', ')}`,
      alert: true
    });
  }
  if (input.recovery?.badge) {
    return badge(input.recovery.badge, {
      title: input.recovery.title,
      alert: true
    });
  }
  if (
    input.gate?.tier === 'verify' &&
    input.gate.gate_badge === '검증 실패' &&
    !input.verify_step?.active
  ) {
    return badge(verifyHoldBadgeText(input.gate.reason), {
      title: input.gate.reason || '',
      alert: true
    });
  }
  if (input.queue_failure) {
    if (input.queue_failure === 'verify_candidate_moved') {
      return badge('변경이 계속돼 머지 보류', { alert: true });
    }
    if (
      /^resolution_(round_cap|rebase_cap|timeout|refused)$/.test(
        input.queue_failure
      )
    ) {
      return badge('충돌 해결 실패', {
        title: mergeFailureText(input.queue_failure),
        alert: true
      });
    }
    // The slot-3 line of an ended merge says why, in a sentence too long here.
    const ended =
      endedMerge(input.queue_failure) &&
      mergeRefusalSentence(input.queue_failure) !== null;
    return badge(
      ended
        ? '머지 실패'
        : `머지 실패 — ${mergeFailureText(input.queue_failure)}`,
      {
        title: exclusionTitle(input.queue_failure),
        ...(ended ? { detail: '' } : {}),
        alert: true
      }
    );
  }
  if (endedMerge(input.auto_skip)) {
    return badge('조치 필요', { alert: true });
  }
  if (input.auto_skip && !review_cancelled) {
    return badge('자동 머지 제외', {
      title: [
        mergeFailureText(input.auto_skip),
        exclusionTitle(input.auto_skip)
      ]
        .filter(Boolean)
        .join('\n'),
      alert: true
    });
  }
  if (input.verify_step) {
    return badge(input.verify_step.label, {
      title:
        input.queue_position > 0 ? `머지 대기 #${input.queue_position}` : '',
      live: input.verify_step.operation?.state === 'running'
    });
  }
  // 외부 저장소 PR은 관측 실패가 아니라 관측 대상이 아니다 (UI-kyky §6.2):
  // 일반 `상태 확인 실패`는 고칠 것이 있다고 읽히지만 이 행에는 고칠 것이 없다.
  if (input.gate?.reason === 'pr_repo_foreign') {
    return badge('외부 저장소 PR', {
      title:
        '다른 저장소의 PR입니다. 이 워크스페이스에서는 상태를 관측·머지·정리하지 않습니다.'
    });
  }
  if (
    input.gate?.tier === 'undecidable' ||
    (input.gate?.reason === 'mergeability_unknown' &&
      !input.queued &&
      !stage_label &&
      !check_label)
  ) {
    if (input.gate?.reason?.startsWith('verify_config_invalid')) {
      return badge('검증 설정 확인 필요', {
        title: input.gate.reason,
        alert: true
      });
    }
    return badge(
      input.gate?.reason === 'pr_ref_unknown'
        ? 'PR 미등록'
        : 'GitHub 확인 실패',
      {
        title: [
          GITHUB_FAILURE_CLASS_LABELS[input.observation_failure_class],
          input.gate.reason
        ]
          .filter(Boolean)
          .join(' · '),
        alert: true
      }
    );
  }
  if (stage_label) {
    return badge(stage_label, { live: input.stage === 'base_update' });
  }
  if (input.queued) {
    if (input.auto_paused) {
      return badge('자동 머지 일시정지', {
        title: `머지 대기 #${input.queue_position} · 다시 머지하면 진행합니다`
      });
    }
    // The six-step track (UI-c1qz) replaces the bare check sentence here.
    return badge(`머지 대기 #${input.queue_position}`, {
      detail: check_label,
      track: true
    });
  }
  if (input.gate?.enabled === true) {
    return badge('머지할 수 있음', { detail: check_label });
  }
  if (input.gate?.tier === 'verify') {
    return badge('검증 대기', { detail: check_label });
  }
  if (check_label) {
    return badge(check_label, { live: true });
  }
  if (
    !input.gate ||
    input.gate?.tier === 'unobserved' ||
    input.gate?.gate_badge === '관측 대기' ||
    input.gate?.reason === 'review_receipt_undetermined'
  ) {
    return badge('PR 상태 확인 대기');
  }
  // The gate keeps judging the hold a person's [머지] already passed.
  if (input.gate.tier === 'pr_hold') {
    return badge('머지 진행 중');
  }
  return input.gate?.gate_badge
    ? badge(input.gate.gate_badge, {
        title: input.gate.reason || '',
        alert: input.gate.enabled !== true
      })
    : null;
}

/** @type {Record<string, string>} */
const PR_CHECK_LABELS = {
  mergeability: '충돌 여부 확인 중',
  review_receipt: '리뷰 기록 확인 중',
  execution_receipt: '실행 기록 확인 중',
  candidate_recheck: '머지 직전 변경 확인 중'
};

/** @type {Record<string, string>} */
const PR_STAGE_LABELS = {
  base_update: '대상 브랜치 반영 중',
  merge_confirmation: 'GitHub 머지 확인 대기',
  verify_preparing: '검증 대기'
};

/**
 * Project one `pr_wait` bead into a lane row, carrying whatever the server's PR
 * poller has observed (worker-phase2 §4/§5): the PR link, the gate/base badges,
 * and the two actions (§6).
 *
 * The PR stays a LINK (`#N ↗`), never a button — putting a view affordance and
 * an execute affordance side by side at the same weight is how a misclick
 * merges something. [머지] is disabled whenever the gate refuses, and the
 * disabled tooltip carries the refusal reason so the badge is not the only
 * explanation. [폐기] is visually subordinate: a misclick there discards a PR.
 * It is withheld entirely on a merged tile — a landed merge cannot be discarded
 * (discard spec §2), and there the cleanup retry — the row's
 * [정리 재시도] — is the button.
 *
 * The gate shown here is ADVISORY. The click re-queries `gh` server-side and
 * decides again, so a badge that went stale between render and click cannot
 * merge anything the fresh gate would refuse.
 *
 * @param {string} bead_id
 * @param {string} title
 * @param {Record<string, any>} observations - Snapshot `pr_observations` map.
 * @param {{ step: string, reason: string, summary?: string, failure_code?: string, log_path?: string, deploy_operation_id?: string, retryable?: boolean, next_retry_at?: number }|null} cleanup_failed - Durable
 * post-merge cleanup failure for this bead, if any (§6).
 * @param {import('../../utils/token-usage.js').UsageRecord|import('../../utils/token-usage.js').UsageProjection|null} [usage] - Token usage of the
 * bead's last attempt (UI-raqh §1).
 * @param {{ activity: 'checking'|'verifying'|null, merge_progress: { step: string }|null, stage?: string, stage_context?: 'final', verification?: Record<string, any>, queueing?: 'merge'|'cleanup'|null }|null} [active]
 * What the server is doing to this bead right now (UI-raqh §3/§4). `queueing`
 * is the client's own click-to-reply window instead: the request is in flight
 * and the server has not answered, so nothing is merging yet and the row must
 * not claim a step of a sequence it has not entered.
 * @param {'running'|'paused'|'unknown'|null} [conflict_session] - State of this bead's own
 * conflict-resolution attempt, when one exists (UI-dxgz §1).
 * @param {boolean} [external] - Whether this row is an EXTERNAL PR — one a
 * normal session delivered, with no worker attempt behind it (UI-7agi §5).
 * Two affordances change: [폐기] disappears (the server's discard needs the
 * durable lane membership an external row does not have), and a MERGED row
 * becomes a cleanup-retry [정리 재시도] button because nothing auto-cleans it. 충돌 해소 is NOT one
 * of them any more — the attempt-less dispatch (UI-w0hi §1) runs it.
 * @param {{ position: number, active: boolean, failure: string|null, waiting?: string|null, resolution?: import('../../data/worker-queue-store.js').ResolutionProjection|null, continuation_action?: any, hold?: any, authority?: any, direct_result?:any, review_dispatch?: any }|null} [merge_queue]
 * This row's place in the sequential merge queue (UI-5v7d §4): a 1-based
 * `position` while it waits (0 = not queued), whether the driver is on it right
 * now, and the reason it was skipped, if any.
 * @param {boolean} [wt_present] - Whether the delivering session's worktree is
 * still there (UI-w0hi §3/§4), server-observed per external row. Defaults true
 * so a durable row — which carries no such field — is unaffected.
 * @param {string|null} [auto_skip] - Why the automatic enroller is passing this
 * row over (UI-yk55 §3.4), or null. A review cancellation applies to the
 * recorded head even when automatic merge is off.
 * @param {string|null} [base_exception] - `→ <target_base>` when the attempt
 * behind this row targets a base other than the declared one (UI-j6wa §3).
 * @param {import('../../data/worker-queue-store.js').CompletionStatus|null} [completion] - Bounded root completion status;
 * @param {Record<string, any>} [discard_operations] - UI-safe durable discard projection.
 * the durable journal itself never reaches the client (UI-x9tu §10).
 * @param {boolean} [auto_merge_on] - The workspace's global auto-merge toggle
 * (UI-58w8 §1). Read only to tell whether an AUTOMATIC enrolment still has a
 * driver behind it; it never gates a manual authority's continuation.
 * @param {{ merge_sha?: unknown, cleanup_cursor?: unknown, repo_operations?: unknown, deployment_retry?: ReturnType<typeof import('./cleanup-retry.js').cleanupRetryView> }} [progress_input]
 * @param {import('./lanes.js').DependencyChips|null} [dependency_chips] - 의존·
 * 겹침 칩 (UI-anna §5.3). PR 대기 행도 `⛓ blocked` · `⧉ 겹침` · `scope 없음`을
 * 받는다 — 레인이 바뀌어도 "이 이슈가 지금 무엇과 부딪히나"는 같은 질문이다.
 * 재료가 없으면 null이고 행은 그 줄을 그리지 않는다 (fail-quiet).
 * @param {{ active: boolean, failure: string|null, origin?: 'auto'|'click'|null }} [review_session] - 이 행의
 * 리뷰 세션 상태 (UI-d7fy §5.4). 마지막
 * 세션의 종료 사유는 게이트 뱃지 옆 텍스트가 된다. `origin`은 그 세션을 사람이
 * 눌렀는지 큐가 자동으로 띄웠는지다 (UI-qksl §7).
 * @param {{ foreign?: boolean, repo_slug?: string, pr_url?: string, pr_number?: number, foreign_target?: { slug: string, repo_name: string }|null }} [external_pr]
 * The four PR facts the external-PR registry owns (UI-kyky §6.1), carried on the
 * synthesized overlay row only. `foreign === true` means the url names ANOTHER
 * repository, which this workspace never observes — so that row's PR link is
 * built from these verified values instead of the (absent) observation, and a
 * same-repo row keeps preferring what the poller observed. `repo_slug` alone
 * never re-decides `foreign`. `foreign_target` is a PINNED foreign PR target
 * (UI-k467): that row is observed, merged and closed by this Worker, so its
 * label names the target and its handoff badge stands; the observation's own
 * `foreign` record wins over the registry's when both exist.
 * @param {{ shelved: boolean, decision: boolean }} [shelf] - 이 행의
 * `merge_shelved` 기록 (외부 행 포함 UI-8d8y). `shelved`는 사람의 보관이다
 * (UI-sd12 §3.4): [머지] 대신 [보관 해제]를 싣고 레인은 `보관 N` 묶음에
 * 그린다. `decision`은 병합 결정을 기다리는 PR에 Worker가 쓴 보관이고 행은
 * 레인에 남는다 (UI-yvny §6).
 * @param {Record<string, any>|null} [merge_send] - The `merge_sends` record of
 * this row's PR: a merge command without a known outcome (UI-yvny §4).
 * @returns {any}
 */
function prWaitRow(
  bead_id,
  title,
  observations,
  cleanup_failed,
  usage = null,
  active = null,
  conflict_session = null,
  external = false,
  merge_queue = null,
  wt_present = true,
  auto_skip = null,
  base_exception = null,
  completion = null,
  discard_operations = {},
  auto_merge_on = false,
  progress_input = {},
  dependency_chips = null,
  review_session = { active: false, failure: null, origin: null },
  external_pr = {},
  shelf = { shelved: false, decision: false },
  merge_send = null
) {
  const { shelved } = shelf;
  const queued = !!merge_queue && merge_queue.position > 0;
  const continuation_required =
    !!merge_queue?.continuation_action &&
    merge_queue.continuation_action.continuation === null;
  const queue_active = !!merge_queue && merge_queue.active === true;
  const queue_failure = (merge_queue && merge_queue.failure) || null;
  const queue_waiting = mergeWaitingText(
    merge_queue ? merge_queue.waiting : null,
    completion?.hold?.reason
  );
  const obs = observations[bead_id] || null;
  const status =
    obs?.resolution_status ??
    (conflict_session === 'unknown'
      ? {
          state: 'unknown',
          reason: '충돌 해소 상태 확인 대기',
          live: false,
          allowed: false
        }
      : null);
  const retry_wait = status?.state === 'retry_wait';
  const retry_allowed = retry_wait && status.allowed === true && !queue_active;
  const status_text =
    status &&
    [
      status.reason,
      typeof status.next_at === 'number'
        ? formatTimestampLocal(status.next_at)
        : null,
      status.history > 0 ? `이전 중단 ${status.history}회` : null
    ]
      .filter(Boolean)
      .join(' · ');
  const gate = obs && obs.gate ? obs.gate : null;
  const pr = obs && obs.pr ? obs.pr : null;
  // `foreign`은 서버가 origin과 대조해 판정한 사실이다 — `repo_slug`를 보고 다시
  // 판정하지 않는다 (UI-kyky §6.1).
  const foreign_pr = external_pr.foreign === true;
  const foreign_repo =
    foreign_pr && typeof external_pr.repo_slug === 'string'
      ? external_pr.repo_slug
      : '';
  const foreign_pr_url =
    foreign_pr && typeof external_pr.pr_url === 'string'
      ? external_pr.pr_url
      : '';
  const foreign_pr_number =
    foreign_pr && typeof external_pr.pr_number === 'number'
      ? external_pr.pr_number
      : null;
  // 핀이 있는 외부 PR 대상 (UI-k467 §3.8): 관측이 싣는 대상이 등록부의 것을
  // 이긴다. 핀 없는 외부 행(`foreign_pr`)과는 서로 배타다.
  const pinned_foreign =
    (obs && obs.foreign && typeof obs.foreign.slug === 'string'
      ? obs.foreign
      : null) ||
    (external_pr.foreign_target &&
    typeof external_pr.foreign_target.slug === 'string'
      ? external_pr.foreign_target
      : null);
  // 사람에게 넘긴 원인 (§3.7): 머지 전 원인은 관측이, 머지 뒤 deploy 원인은
  // 정리 기록이 싣는다.
  const foreign_handoff = pinned_foreign
    ? (typeof obs?.foreign?.handoff === 'string' &&
      Object.hasOwn(FOREIGN_HANDOFF_SENTENCES, obs.foreign.handoff)
        ? obs.foreign.handoff
        : null) || foreignHandoffCause(cleanup_failed?.reason)
    : null;
  const resolution = resolutionView(
    merge_queue ? merge_queue.resolution : null
  );
  const review_wait_reason = completionReviewWaitReason(completion);
  const current_review_wait =
    review_wait_reason &&
    pr?.state === 'OPEN' &&
    !!pr.head_sha &&
    completion?.head_sha === pr.head_sha &&
    REVIEW_AFTER_MERGE_GATE_REASONS.has(gate?.reason)
      ? review_wait_reason
      : null;
  const auto_resolution =
    review_wait_reason !== null ? null : autoResolutionBadge(completion);
  const recovery = completionView(completion, auto_resolution);
  const authority = (merge_queue && merge_queue.authority) || null;
  // 큐가 이 head에 쓴 자동 리뷰 dispatch claim과 그 앞의 슬롯 대기 (UI-qksl §3.1).
  // 둘 다 durable 행 필드이므로, 없는 행(구형 queue.json·아직 보류에 들어가지 않은
  // 행)은 아무것도 그리지 않는다 (fail-quiet).
  const review_dispatch = (merge_queue && merge_queue.review_dispatch) || null;
  const auto_review_wait =
    merge_queue?.hold?.auto_review_wait === 'slot' ? 'slot' : null;
  // The queue's GitHub hold (UI-aui8 §3.9) — the connection wait or the
  // permanent hold — rides on the same durable row field.
  const github_hold =
    merge_queue && isGithubHold(merge_queue.hold) ? merge_queue.hold : null;
  // A queued row the driver will NOT carry forward on its own: a legacy entry
  // with no authority, or an automatic enrolment sitting under a global toggle
  // that is off. For both the way forward is a fresh [머지] click, which the
  // server re-validates from a new authoritative observation before issuing a
  // new manual authority.
  // A row the coordinator is resolving without a person (§4). It IS queued —
  // the automatic review lane enrols it — so without this it falls into the
  // "queued rows have nothing to click but [취소]" branch and loses the button
  // §9 requires. Same shape as the three cases beside it: the click is the way
  // forward and the server re-validates before acting on it.
  const auto_resolution_phase =
    !!completion &&
    typeof completion === 'object' &&
    AUTO_RESOLUTION_PHASES.has(completion.phase);
  const needs_reclick =
    queued &&
    !queue_active &&
    (!authority ||
      auto_resolution_phase ||
      (authority.source === 'automatic' && !auto_merge_on));
  const conflict_badge =
    status_text ||
    (conflict_session === 'paused'
      ? '충돌 해결 일시정지'
      : resolution
        ? resolution.badge
        : conflict_session === 'running'
          ? '충돌 자동 해결 중'
          : queue_waiting);
  /** @param {Record<string, any>|undefined} pin */
  const matchesPr = (pin) =>
    !!pin &&
    !!pr &&
    pin.pr_url === pr.url &&
    pin.head_sha === pr.head_sha &&
    pin.target_base === pr.base_ref;
  const direct_queued =
    queued && pr?.state === 'OPEN' && matchesPr(authority?.direct);
  const last = merge_queue?.direct_result;
  const result = matchesPr(last) ? last.state : null;
  // Whether the PR waits for the user's merge decision (UI-yvny §3). The server
  // says so per card; its own shelf says so before the first observation.
  const decision_wait =
    !!obs?.merge_decision || (shelf.decision && (!pr || pr.state === 'OPEN'));
  const releasable = decision_wait || shelf.decision;
  // The server lifts a written shelf only, and only for the PR the click names.
  const can_release = shelf.decision && !!pr?.url;
  // A draft or a PR waiting for the decision takes no automatic merge work, not
  // even conflict resolution: its [머지] always names the shown commit.
  const auto_held = decision_wait || gate?.tier === 'pr_hold';
  const send_line = pr?.state === 'OPEN' ? mergeSendLine(merge_send) : '';
  const conflicting =
    !auto_held &&
    (gate?.base_badge === '충돌' ||
      pr?.mergeable === 'CONFLICTING' ||
      pr?.merge_state_status === 'DIRTY' ||
      result === 'conflict');
  const update_base = !auto_held && !conflicting && result === 'base_behind';
  const enabled = !!gate && gate.enabled === true;
  // A merge in flight owns the row: both buttons go quiet until it settles, so
  // a second click cannot land on an action the server would refuse anyway.
  const progress = {
    bead_id,
    merge_sha: progress_input.merge_sha,
    cleanup_cursor: progress_input.cleanup_cursor,
    merge_progress:
      active && active.merge_progress ? active.merge_progress : null,
    cleanup_failed,
    repo_operations: progress_input.repo_operations
  };
  const merge_step = prWaitProgress(progress);
  const deployment_retry = progress_input.deployment_retry;
  const queue_item_locked =
    queue_active &&
    (!review_session.active ||
      merge_step?.active === true ||
      (active?.stage &&
        !['github_connection', 'merge_confirmation'].includes(active.stage)));
  const cleanup_active = isPrWaitCleanupActive(merge_step);
  // 머지 전 candidate 검증의 진행 (UI-wl8x). `merge_step`과 따로 싣는다 — 그
  // 필드는 머지 중 배지·정리 진행·[폐기] 잠금을 함께 켠다.
  const verify_step = prWaitVerifyProgress({
    bead_id,
    pr,
    verification: active?.verification,
    repo_operations: progress_input.repo_operations
  });
  const base_verify_step = !verify_step
    ? prWaitBaseVerifyProgress({
        bead_id,
        wait: completion?.followup_wait,
        repo_operations: progress_input.repo_operations
      })
    : null;
  let cleanup_stopped = null;
  if (
    cleanup_failed &&
    merge_step?.active !== true &&
    merge_step?.failed !== false
  ) {
    const operation = prWaitFailedOperation({ ...progress, cleanup_failed });
    const label = operation
      ? MERGE_STEPS.find((step) => step.step === operation.kind)?.label ||
        operationLabel(operation)
      : '';
    const code = cleanup_failed.failure_code || cleanup_failed.reason;
    const cause =
      reportedFailureSummary(cleanup_failed.summary, code) ||
      reportedFailureSummary(
        operation?.failure?.detail,
        operation?.failure?.code
      ) ||
      failureSentence(code);
    const retry_clock =
      cleanup_failed.retryable === true
        ? providerClock(cleanup_failed.next_retry_at)
        : '';
    cleanup_stopped = {
      step: cleanup_failed.step,
      label: cleanupStalledReason(cleanup_failed.step),
      summary: cleanup_failed.deploy_operation_id
        ? deploymentFailure(operation, cleanup_failed.summary)
        : [
            label && `${label} 실패`,
            cardText(cause),
            retry_clock && `다음 재시도 ${retry_clock}`
          ]
            .filter(Boolean)
            .join(' · ')
            .replace(/\s+/g, ' ')
    };
  }
  // An already-merged PR whose cleanup stopped: the click re-runs the cleanup
  // from the top. Nothing retries automatically (§6), so this button is the
  // human's way back in once they have fixed whatever stopped it.
  // A repo_operations stall (verify/deploy script failed) is the same click:
  // the server re-runs the cleanup from the top, which re-runs the failed
  // script. Until UI-j2f0 the card hid the action for that step and left the
  // person guessing which drawer button would move the row (UI-q0uy §4.4
  // wanted the AI-repair ladder there; UI-s582 removed that ladder).
  // A `post_merge_jobs` stall is the same click again (UI-i60a §4): the resume
  // re-runs the cleanup, whose ledger reconcile decides whether the job is
  // re-adopted or re-run. UI-18a5 §3.2 puts [세션에서 이어가기] right in
  // front of this button, and UI-btsr §3.5 names it [정리 재시도]: a stopped
  // verify or deploy runs once more as a new run before the cleanup goes on.
  const cleanup_retry =
    cleanupRetryStands(cleanup_failed, foreign_handoff) &&
    (gate?.tier === 'merged' || !!deployment_retry);
  // Which script stopped the cleanup, for the label: the projected failed
  // operation names it; without one the generic resume label stands.
  const stalled_script =
    !!cleanup_failed &&
    cleanup_failed.step === 'repo_operations' &&
    merge_step?.failed === true &&
    (merge_step.step === 'deploy' || merge_step.step === 'verify')
      ? merge_step.step
      : null;
  // The click's own in-flight window. It locks the buttons exactly as a merge
  // step does — a second click has nothing to land on — but it is NOT a merge
  // step: the server is still taking the request, and drawing 머지 중 1/6 here
  // made the bar run forward and then fall back to a queue position the moment
  // the real snapshot arrived. A stalled script's failed step is not in flight,
  // so its resume click has the same window.
  const queueing =
    active &&
    (merge_step?.active !== true ||
      stalled_script !== null ||
      !!deployment_retry) &&
    (active.queueing ?? null)
      ? active.queueing
      : null;
  const external_cleanup =
    foreign_handoff === null &&
    external &&
    !!cleanup_failed &&
    !!gate &&
    gate.tier === 'merged';
  const queue_review_hold = merge_queue?.hold;
  const current_review_hold =
    pr?.state === 'OPEN' &&
    pr.head_sha &&
    queue_review_hold?.head_sha === pr.head_sha &&
    REVIEW_AFTER_MERGE_GATE_REASONS.has(queue_review_hold.reason)
      ? queue_review_hold.reason
      : null;
  const review_action =
    pr?.state === 'OPEN' &&
    !!obs?.review_action &&
    obs.review_action.head_sha === pr.head_sha &&
    obs.review_action.pr_number === pr.number &&
    REVIEW_AFTER_MERGE_GATE_REASONS.has(obs.review_action.reason)
      ? obs.review_action
      : null;
  const review_hold =
    !!review_action || !!current_review_hold || !!current_review_wait;
  const direct =
    !continuation_required &&
    !conflicting &&
    !update_base &&
    !cleanup_failed &&
    !status &&
    !foreign_pr &&
    !foreign_handoff &&
    !progress.merge_sha &&
    gate?.tier !== 'merged' &&
    gate?.tier !== 'closed_unmerged' &&
    (!pr?.state || pr.state === 'OPEN');
  const direct_available =
    direct &&
    (enabled ||
      review_hold ||
      gate?.reason === 'base_behind' ||
      ['verify', 'review', 'receipt', 'pr_hold'].includes(gate?.tier) ||
      !!send_line ||
      auto_resolution_phase);
  const busy =
    active?.stage === 'merge_request' ||
    active?.stage === 'base_update' ||
    !!resolution ||
    // A send only a person can settle keeps these set for good.
    (!send_line &&
      (!!authority?.direct ||
        active?.stage === 'merge_confirmation' ||
        result === 'calling'));
  // An external conflict WITHOUT a worktree has nowhere to run: the dispatch
  // never recreates one (UI-w0hi 제외), so the button would refuse every time.
  // The badge reports the conflict; the user resolves it in their own session.
  const external_conflict_unresolvable =
    external && conflicting && wt_present === false;
  const discard = discardProjection(discard_operations, bead_id, {
    // 핀이 있는 외부 행은 Worker가 대상 PR과 핀으로 폐기한다 (UI-k467 §3.9) —
    // `external` 숨김은 핀 없는 외부 행에만 남는다.
    external: external && !pinned_foreign,
    merge_active: queue_active || merge_step?.step === 'merge',
    merge_queued: queued,
    conflict_active: !!conflict_session,
    cleanup_active,
    merged: !!cleanup_failed || gate?.tier === 'merged'
  });
  const discard_blocks_merge = !!discard.operation;
  // 실패 행 재료 (UI-jw27 §4, UI-g0lk §5.1): 멈춘 머지 후 정리, needs_human
  // 종단, holding 보류. 실패한 폐기는 `discard` 투영이 싣는다. `[세션에서
  // 이어가기]`의 유무는 이 재료를 읽는 `tileResolveFields` 하나가 정한다
  // (UI-18a5 §3.2) — 이 행은 재료만 싣고 다시 판정하지 않는다.
  const failure_material = {
    cleanup: !!cleanup_failed,
    cleanup_retry: cleanup_retry || external_cleanup,
    // 외부 PR 사람 처리 필요 행 (UI-k467 §3.7): `tileResolveFields`가 이것을
    // 먼저 읽어 그 행 종류를 정한다.
    foreign_handoff,
    // 보류에서 든 대기의 base 검증 중(UI-nqbx §4.4)은 보류 배지만 남고
    // 보류 대화는 받지 않는다.
    completion_phase:
      completion?.phase === 'needs_human' ||
      (completion?.phase === 'holding' && !completion.hold_wait_verifying)
        ? completion.phase
        : null
  };
  // The queue will act on this row without a click (UI-kxhf): it is queued and
  // nothing terminal or choice-bound stands in the way.
  const auto_pending =
    queued &&
    !queue_failure &&
    !continuation_required &&
    !cleanup_retry &&
    !(recovery && recovery.lock_actions);
  // A poll can leave the queue position in place between cleanup steps.
  // Use this row's merge evidence, never a previous render keyed by Bead.
  const merged =
    gate?.tier === 'merged' ||
    pr?.state === 'MERGED' ||
    (result === 'merged' && isMergeSha(last.merge_sha)) ||
    isMergeSha(progress.merge_sha) ||
    (completion?.subject_bead_id === bead_id &&
      (!pr?.head_sha || completion.head_sha === pr.head_sha) &&
      isMergeSha(completion.merged_sha));
  const merge_under_way =
    merged ||
    !!queueing ||
    !!merge_step ||
    (!send_line &&
      (direct_queued ||
        result === 'calling' ||
        active?.stage === 'merge_request' ||
        active?.stage === 'merge_confirmation'));
  /** @type {'draft'|'decision'|null} */
  const merge_hold =
    merge_under_way || shelved
      ? null
      : decision_wait
        ? 'decision'
        : gate?.reason === 'pr_draft'
          ? 'draft'
          : null;
  // Why the merges of this commit ended for good (UI-yvny §4): the completion
  // root's own end, the driver's last failure, or the commit-bound exclusion.
  const ended_reason =
    [
      completion?.phase === 'needs_human' &&
      (!pr?.head_sha ||
        !completion.head_sha ||
        completion.head_sha === pr.head_sha)
        ? completion.terminal_reason
        : null,
      queue_failure,
      auto_skip
    ].find(endedMerge) ?? null;
  /** @type {string[]} */
  let progress_lines = [];
  if (merge_under_way || shelved || pr?.state === 'CLOSED') {
    progress_lines = [];
  } else if (send_line) {
    progress_lines = [send_line];
  } else if (merge_hold === 'decision') {
    const { reason, last_failure } = obs?.merge_decision ?? {};
    const failure = last_failure || ended_reason;
    progress_lines = [
      reason ? `사유: ${reason}` : '',
      pr?.is_draft === true
        ? '초안 PR — GitHub에서 초안을 풀어야 병합할 수 있습니다'
        : '',
      failure ? `마지막 병합 실패: ${mergeEndText(failure)}` : ''
    ].filter(Boolean);
  } else if (ended_reason) {
    progress_lines = [endedMergeLine(ended_reason)];
  } else if (merge_hold === 'draft') {
    progress_lines = [DRAFT_WAIT_SENTENCE];
  }
  const status_badge = prStatusBadge({
    merge_hold,
    merge_send_stuck: !merged && !merge_step && !!send_line,
    merged,
    direct_queued,
    direct_calling: result === 'calling' && pr?.state === 'OPEN',
    deployment_retry,
    auto_pending,
    continuation_required,
    queueing,
    shelved,
    foreign_handoff,
    merge_step,
    verify_step,
    base_verify_step,
    base_verify_hold: completion?.hold_wait_verifying === true,
    cleanup_stopped,
    github_hold,
    observation_error: obs?.error,
    observation_failure_class: obs?.failure_class,
    conflict_badge,
    conflict_live: status
      ? status.live === true
      : resolution?.live === true || conflict_session === 'running',
    auto_resolution,
    recovery,
    cleanup_failed,
    base_exception,
    conflicting,
    gate,
    receipt_check: obs && obs.receipt_check ? obs.receipt_check : null,
    queue_failure,
    auto_skip,
    auto_paused: !auto_merge_on && authority?.source === 'automatic',
    queued,
    queue_active,
    queue_position: merge_queue ? merge_queue.position : 0,
    review_session,
    review_hold_reason:
      (queue_review_hold?.reason?.startsWith('shared_spec_') &&
      (!queue_review_hold.head_sha ||
        queue_review_hold.head_sha === pr?.head_sha)
        ? queue_review_hold.reason
        : null) ||
      current_review_hold ||
      current_review_wait ||
      (!pr ? review_wait_reason : null),
    review_action,
    review_dispatch,
    auto_review_wait,
    activity: conflict_badge ? null : (active && active.activity) || null,
    stage: active?.stage || null
  });
  const merge_track =
    status_badge?.track ||
    (direct_queued && !merged && !merge_step && !send_line)
      ? mergeTrackView({
          gate,
          stage: active?.stage || null,
          direct: direct_queued,
          stage_context: active?.stage_context || null
        })
      : null;
  const rendered_status_badge =
    status_badge?.live === true && status_badge.title
      ? html`<span title=${status_badge.title}>${status_badge.label}</span>`
      : status_badge?.label || null;
  const receipt_badge_codes = receiptBadgeCodes(
    obs && obs.receipt_check ? obs.receipt_check : null
  );
  const review_text = /** @type {Record<string,string>} */ ({
    missing: '구현 리뷰 없음',
    invalid: '구현 리뷰 기록 오류',
    stale: '구현 리뷰 커밋 불일치',
    pending: '리뷰 확인 중',
    undetermined: '리뷰 확인 실패'
  })[obs?.implementation_review];
  const row = {
    id: bead_id,
    title: external ? html`${title}<span class="muted"> · 세션</span>` : title,
    deployment_retry,
    followup: status_badge?.followup,
    reason: [
      deployment_retry?.disabled_reason ||
        (cleanup_stopped || merge_track ? '' : status_badge?.detail || ''),
      // No review is judged for a held PR, so it would read 확인 중 for good.
      !merged && !auto_held && review_text,
      !merged &&
        !auto_held &&
        obs?.shared_review &&
        gate?.reason !== obs.shared_review &&
        (obs.shared_review === 'shared_spec_changed'
          ? '공유 스펙 재검토 대기'
          : '공유 스펙 원본 확인 대기')
    ]
      .filter(Boolean)
      .join(' · '),
    direct,
    ...(merge_track ? { merge_track } : {}),
    ...(progress_lines.length > 0 ? { progress_lines } : {}),
    ...(auto_held ? { auto_held } : {}),
    cleanup_stopped,
    draggable: false,
    done: true,
    lane: 'pr_wait',
    ...(dependency_chips ? { dependency_chips } : {}),
    // Card tone, not an affordance (UI-w0hi §4): an external row came from
    // somewhere else, and the lane reads better when that is visible before the
    // 세션 badge is read.
    external,
    // 외부 저장소 PR은 관측이 없으므로 (poller가 `pr_repo_foreign`으로 멈춘다)
    // 검증된 등록부 값이 링크의 유일한 재료다 (UI-kyky §6.1). 같은 저장소 행은
    // 기존 관측값이 그대로 우선한다.
    pr_number:
      foreign_pr_number ??
      (pr && typeof pr.number === 'number' ? pr.number : null),
    pr_url: foreign_pr_url || (pr && typeof pr.url === 'string' ? pr.url : ''),
    ...(foreign_repo ? { foreign_repo } : {}),
    // miniRow already owns a one-badge tooltip seam under these legacy field
    // names. Reuse it for every resolved status so raw failure codes and hidden
    // lower-grade facts stay inspectable without another badge (UI-vkk8 §3).
    completion_badge:
      status_badge?.live !== true && status_badge?.title
        ? status_badge.label
        : null,
    completion_title: status_badge?.title || '',
    // 종단한 완료 실패가 남긴 로그 경로 (UI-8w4t §4). `needs_human` 카드에만
    // 싣는다 — 진행 중인 완료의 로그는 아직 실패를 설명하지 않는다. 값이 없으면
    // (실행 전 실패) 필드 자체를 넘기지 않아 행이 요소를 그리지 않는다. 위
    // 툴팁 `세부`는 raw를 계속 싣는다.
    ...(completion?.phase === 'needs_human' &&
    typeof completion.log_path === 'string' &&
    completion.log_path.length > 0
      ? { log_path: completion.log_path }
      : {}),
    // 회계 잔여 판정 칩의 재료 (UI-h6t1 §4.2). 코드가 하나도 없으면 필드 자체를
    // 넘기지 않는다 — 빈 배열은 행이 그릴 것 없는 칩을 판정하게 만든다.
    ...(receipt_badge_codes.length > 0
      ? { receipt_badge: { codes: receipt_badge_codes } }
      : {}),
    badges: rendered_status_badge ? [rendered_status_badge] : [],
    // Which badge (if any) reports live server activity rather than a settled
    // state — the row draws that one with the breathing dot and no colour
    // emphasis, because nobody has to act on it.
    live_badge: status_badge?.live === true ? rendered_status_badge : null,
    usage,
    alert: status_badge?.alert === true,
    merge_action:
      shelved || pr?.state === 'CLOSED'
        ? false
        : gate?.tier === 'merged' && !cleanup_retry && !external_cleanup
          ? false
          : !!deployment_retry ||
            !queued ||
            continuation_required ||
            retry_wait ||
            needs_reclick ||
            review_hold ||
            !!send_line ||
            (direct_available &&
              !github_hold &&
              (authority?.source === 'automatic' ||
                gate?.tier === 'verify' ||
                gate?.tier === 'receipt' ||
                gate?.tier === 'review')),
    cancel_action: queued && !continuation_required,
    shelved,
    // [보관] stands on a row until its merge is observed; [보관 해제] on every
    // shelved row (UI-sd12 §3.4). A session-delivered external row is shelvable
    // too — only a foreign-repository row, which nothing here merges, is not
    // (UI-8d8y).
    shelve_action: foreign_pr
      ? null
      : shelved
        ? 'unshelve'
        : gate?.tier === 'merged' ||
            !!cleanup_failed ||
            (typeof progress_input.merge_sha === 'string' &&
              progress_input.merge_sha.length > 0)
          ? null
          : releasable
            ? 'unshelve'
            : 'shelve',
    // The PR an unshelving leaves to automatic merge (UI-yvny §3). The server
    // needs it wherever the issue asks for a decision, a person's shelf too.
    ...(pr?.url && (releasable || gate?.reason === 'merge_decision_pending')
      ? { shelve_pr_url: pr.url }
      : {}),
    // [⏸ 보류로 전환] (UI-0d9i §3.1): only on a shelved row, and only where
    // [보관] itself would stand — not once the merge is observed or cleaning.
    defer_action:
      (shelved || shelf.decision) &&
      !foreign_pr &&
      gate?.tier !== 'merged' &&
      !cleanup_failed &&
      !(
        typeof progress_input.merge_sha === 'string' &&
        progress_input.merge_sha.length > 0
      ),
    defer_enabled: !queued && !queue_active && merge_step?.active !== true,
    shelve_enabled:
      merge_step?.active !== true &&
      (shelved || (releasable ? can_release : !queue_item_locked)),
    shelve_title:
      releasable && !can_release
        ? '보관 기록이나 PR을 아직 확인하지 못했습니다 — 다음 관측 뒤 누르세요'
        : shelved || releasable
          ? '보관을 풉니다 — 자동 머지가 켜져 있으면 다음 관측에서 다시 머지 대상이 됩니다'
          : '자동 머지·일괄 머지에서 이 PR을 빼고 [보관 해제]까지 둡니다 (머지 큐에 있으면 빠집니다)',
    // 잠겨야 하는 것은 되돌릴 수 없는 머지 효과뿐이다 (UI-d7fy §5.6). A
    // completion root held on GitHub has yielded its turn, so no merge request
    // of its is running and [취소] stays its one control (UI-aui8 §3.9).
    cancel_enabled:
      !queue_item_locked &&
      (!!github_hold || review_session.active || !recovery?.lock_actions),
    cancel_title:
      recovery?.lock_actions && !github_hold && !review_session.active
        ? [recovery.badge, '중단하려면 상단 자동 머지 중단을 사용하세요']
            .filter(Boolean)
            .join(' — ')
        : queue_item_locked
          ? '머지 진행 중 — 취소할 수 없습니다'
          : '머지 큐에서 이 항목을 뺍니다 (다시 [머지]로 넣을 수 있습니다)',
    discard,
    discard_action: discard.action,
    failure_material,
    merge_step:
      cleanup_stopped || (merged && merge_step?.step === 'merge')
        ? null
        : prWaitProgressDetail(merge_step, status_badge?.label),
    ...(verify_step || base_verify_step
      ? { verify_step: verify_step || base_verify_step }
      : {}),
    discard_enabled: discard.enabled,
    discard_title: discard.title,
    // A conflicting PR keeps [머지] clickable on purpose: that click is what
    // dispatches the resolution session (§6), and it merges nothing. Once that
    // session exists, there is nothing left to dispatch until it settles.
    // A worktree-less external conflict vetoes even a GREEN gate: the
    // click-time branch order puts DIRTY before the gate, so the server refuses
    // a conflicting external PR whatever its cached eligibility says (UI-7agi §5).
    merge_enabled:
      // A stalled verify/deploy script leaves its failed step on the row; that
      // is the very state the `… 재시도 후 정리` click exists for, not a step in
      // flight.
      (!merge_step ||
        stalled_script !== null ||
        (merge_step.condition_wait === true && !!deployment_retry) ||
        merge_step.cleanup_pending === true) &&
      !deployment_retry?.disabled_reason &&
      // The click is still in flight. It used to be the fake merge step that
      // held the button; the lock has to survive that step going away.
      !queueing &&
      (status ? retry_allowed : !conflict_session) &&
      !discard_blocks_merge &&
      !base_exception &&
      (direct_available ||
        retry_allowed ||
        !(recovery && recovery.lock_actions)) &&
      !external_conflict_unresolvable &&
      (direct_available
        ? !busy
        : conflicting ||
          update_base ||
          cleanup_retry ||
          external_cleanup ||
          continuation_required ||
          retry_allowed),
    // The label says what the click DOES: on a conflicting gate it dispatches a
    // resolution session, and a button reading 머지 there is the misread that
    // put this bead here (UI-dxgz §2).
    // 해소만 하고 멈추는 것처럼 읽히던 라벨을 실제 동작에 맞춘다 (UI-yk55 §1):
    // 이 클릭이 띄우는 세션은 완료 후 자동으로 재머지된다 — 툴팁이 이미 그렇게
    // 말하고 있었고, 라벨만 어긋나 있었다.
    merge_label: continuation_required
      ? '이어하기 선택'
      : cleanup_retry || external_cleanup
        ? deployment_retry
          ? '배포 재시도'
          : '정리 재시도'
        : conflicting && !merge_step && !cleanup_retry
          ? '충돌 해소 후 머지'
          : update_base
            ? 'base 갱신 후 머지'
            : review_hold ||
                gate?.gate_badge === '검증 실패' ||
                needs_reclick ||
                completion?.phase === 'waiting_followup'
              ? '머지'
              : undefined,
    merge_title: discard_blocks_merge
      ? discard.error
        ? `폐기 실패: ${discard.error} — [워커로 이어가기]로 다시 시도하거나 상태를 확인하세요`
        : `폐기 진행 중 — ${discard.progress || '완료를 기다리세요'}`
      : continuation_required
        ? '실행 provider가 변경되었습니다 — 이어갈 방식을 선택하세요'
        : queueing
          ? '요청을 보내는 중 — 서버 응답을 기다립니다'
          : stalled_script || deployment_retry
            ? deployment_retry
              ? deployment_retry.disabled_reason ||
                '같은 커밋의 배포 조건을 다시 확인하고 성공하면 정리를 이어갑니다.'
              : `머지 완료 — ${stalled_script === 'deploy' ? '배포' : '검증'} 스크립트가 실패해 정리가 멈췄습니다. 클릭하면 Worker가 ${stalled_script === 'deploy' ? '배포를' : '검증을'} 새로 한 번 돌린 뒤 저장소 작업부터 정리를 잇습니다`
            : merge_step?.cleanup_pending
              ? '배포 성공 — 남은 정리를 이어갑니다'
              : merge_step
                ? `머지 진행 중 — ${merge_step.label}`
                : external_cleanup
                  ? '머지 완료 — 클릭하면 Worker가 실패한 정리를 다시 돌립니다'
                  : external_conflict_unresolvable
                    ? '워크트리 없음 — 세션에서 직접 해소하세요'
                    : conflict_session === 'running'
                      ? '충돌 해소 세션 실행 중 — 완료 후 다시 머지하세요'
                      : conflict_session === 'paused'
                        ? '충돌 해소 세션 일시정지 — 재개 후 완료되면 머지하세요'
                        : cleanup_retry
                          ? `머지 완료 — 클릭하면 Worker가 남은 정리를 ${cleanup_failed ? `${cleanupStepLabel(cleanup_failed.step)} 단계` : '실패 단계'}부터 다시 돌립니다`
                          : conflicting
                            ? '충돌 — 큐에 넣으면 해소 세션을 띄우고 완료 후 자동으로 재머지합니다'
                            : update_base
                              ? 'base를 자동 갱신한 뒤 머지합니다'
                              : direct_available && merge_hold
                                ? [
                                    pr?.is_draft === true
                                      ? `초안 PR이라 병합하지 않습니다. ${
                                          merge_hold === 'decision' ||
                                          ended_reason
                                            ? DRAFT_MERGE_NEXT
                                            : DRAFT_WAIT_SENTENCE
                                        }`
                                      : '',
                                    merge_hold === 'decision'
                                      ? DECISION_MERGE_TITLE
                                      : ''
                                  ]
                                    .filter(Boolean)
                                    .join('. ')
                                : direct_available
                                  ? [
                                      '리뷰·머지 전 검증 없이 바로 병합',
                                      review_session.active && '리뷰 실행 중',
                                      gate?.reason
                                    ]
                                      .filter(Boolean)
                                      .join(' · ')
                                  : gate && gate.tier === 'merged'
                                    ? // Already merged with no cleanup failure recorded: the cleanup
                                      // is running, so "머지 불가: 관측 대기" would be a lie about why.
                                      '머지됨 — 머지 후 정리 진행 중'
                                    : `머지 불가: ${(gate && gate.reason) || '관측 대기'}`
  };
  if (
    status_text &&
    !queueing &&
    !discard_blocks_merge &&
    !external_conflict_unresolvable
  ) {
    row.merge_title = status_text;
  }
  return pinned_foreign
    ? foreignPrRow(row, pinned_foreign, foreign_handoff)
    : row;
}

/**
 * Dress a pinned foreign PR row (UI-k467 §3.8): the target repository rides
 * slot 1 (`↗ owner/repo`, tooltip saying this Worker merges it) and the merge
 * button label (`머지 ↗ <저장소>`, truncated, full `owner/repo` in its title). A
 * `foreign_handoff` row keeps its button but disables it — `[머지]` does not
 * release that class (§3.7).
 *
 * @param {any} row
 * @param {{ slug: string, repo_name?: string }} target
 * @param {string|null} handoff
 * @returns {any}
 */
function foreignPrRow(row, target, handoff) {
  const repo_name =
    typeof target.repo_name === 'string' && target.repo_name.length > 0
      ? target.repo_name
      : target.slug.split('/').at(-1) || target.slug;
  const base_label =
    typeof row.merge_label === 'string' ? row.merge_label : '머지';
  const labelled = FOREIGN_LABELLED_MERGE.has(base_label);
  return {
    ...row,
    foreign_repo: target.slug,
    foreign_pinned: true,
    ...(labelled
      ? {
          merge_label: `${base_label} ↗ ${repo_name}`,
          merge_truncate: true
        }
      : {}),
    merge_title:
      handoff !== null
        ? `${target.slug} — ${FOREIGN_HANDOFF_SENTENCES[handoff]} [머지]로 풀리지 않습니다`
        : `${target.slug} — ${row.merge_title}`,
    ...(handoff !== null ? { merge_enabled: false } : {})
  };
}

/**
 * One entry key of a view-local in-flight set (UI-f2sy §4). Monitor draws many
 * repositories at once, so a bead id alone does not name the row a click was
 * made on — the `root_dir` goes in front.
 *
 * @param {string} root_dir
 * @param {string} bead_id
 * @returns {string}
 */
export function pendingKey(root_dir, bead_id) {
  return `${root_dir}\u0000${bead_id}`;
}

/**
 * The Bead attribute fields (`BEAD_ATTRIBUTE_KEYS`, UI-refs §3.3) one lane item
 * carries, copied key by key. A key the item does not carry stays absent, so a
 * row without the material draws no attribute chip (fail-quiet).
 *
 * @param {LaneItem|undefined} item
 * @returns {Partial<LaneItem>}
 */
function beadAttributesOf(item) {
  /** @type {Record<string, unknown>} */
  const out = {};
  if (!item) {
    return out;
  }
  for (const key of BEAD_ATTRIBUTE_KEYS) {
    if (item[key] !== undefined) {
      out[key] = item[key];
    }
  }
  return /** @type {Partial<LaneItem>} */ (out);
}

/**
 * The merge material of a repository that has no group in this model — every
 * row reads as unqueued (fail-quiet).
 *
 * @type {LaneMergeQueue}
 */
const EMPTY_MERGE = {
  positions: new Map(),
  resolutions: new Map(),
  continuations: new Map(),
  authorities: new Map(),
  state: { active: null, failures: {}, waiting: null },
  auto_excluded: [],
  running: false
};

/**
 * @typedef {'merge'|'cleanup'|'resolve'|'settle'} PrWaitPendingKind
 */

/**
 * @typedef {Object} PrWaitRowsInput
 * @property {string} root_dir - The repository whose PR 대기 rows to project.
 * @property {Record<string, any>} queue - That repository's decorated queue
 * snapshot (Worker: the queue store; Monitor: the pipeline entry, with a
 * mutation reply's queue adopted over it).
 * @property {LaneQueueGroup|null|undefined} group - That repository's group of
 * the lane model — the merge material, declared base, repository operations
 * and runner catalog. Absent reads as an empty merge queue.
 * @property {LaneModel} model - The lane model; only this repository's items
 * are read (title, chips, plan bundle, filter state, interactive sessions).
 * @property {(kind: PrWaitPendingKind, root_dir: string, bead_id: string) => boolean} isPending -
 * The view-local in-flight sets keyed by `(root_dir, bead_id)`: a [머지]
 * click, a cleanup retry, a `[세션에서 이어가기]` click, or a `[완료로 내리기]`
 * click still waiting for its reply.
 * @property {(item: LaneItem) => DependencyChips|null} dependencyChipsOf - The
 * tab's dependency/overlap chips for one lane item.
 */

/**
 * @param {FollowupReason} reason
 * @param {string} source_id
 * @param {string} root_dir
 * @param {Map<string, LaneItem>} item_by_id
 */
function followupReason(reason, source_id, root_dir, item_by_id) {
  const { cause, links, next, deadline } = reason;
  const chips = links.map((id) => {
    const target = item_by_id.get(id);
    const known = !!target && !!root_dir && id !== source_id;
    const automatic =
      known &&
      target.worker_created_from === source_id &&
      target.worker_created_from_root_dir === root_dir;
    return {
      id,
      root_dir,
      openable: known,
      label: `${automatic ? '워커 자동 생성' : '후속'} ${id}`,
      title: known
        ? `후속 이슈 ${id} 상세 열기`
        : '이 저장소에서 후속 이슈를 확인할 수 없습니다'
    };
  });
  return { cause, chips, next, deadline };
}

/**
 * Project one repository's PR 대기 rows (UI-f2sy §4). 열은 스냅샷 `pr_wait`
 * 전체다: 충돌 해소 세션이 도는 bead는 실행 중 타일과 PR 대기 행에 동시에 서고,
 * 그 두 카드가 같은 사실의 다른 면을 말한다 (UI-dxgz §1).
 *
 * @param {PrWaitRowsInput} input
 * @returns {any[]}
 */
export function prWaitRowsOf(input) {
  const { root_dir, model: m } = input;
  const q = objectOf(input.queue);
  const group = input.group || null;
  const merge = group ? group.merge : EMPTY_MERGE;
  const attempts = objectOf(q.attempts);
  const attempt_summary = objectOf(q.attempt_summary);
  const impl_attempts = /** @type {any[]} */ (
    Object.values(attempts).filter(isImplementationAttempt)
  );
  /** @type {Map<string, any>} */
  const attempt_by_id = new Map();
  for (const attempt of impl_attempts) {
    attempt_by_id.set(attempt.attempt_id, attempt);
  }
  /** @type {Map<string, LaneItem>} */
  const item_by_id = new Map();
  for (const item of [
    ...m.pr_wait,
    ...m.running,
    ...m.queue,
    ...m.runnable_all,
    ...m.done
  ]) {
    if (item.root_dir === root_dir && !item_by_id.has(item.id)) {
      item_by_id.set(item.id, item);
    }
  }
  /**
   * PR 대기 행이 비교 대상으로 삼을 attempt의 base (UI-j6wa §3): 충돌 해소
   * 세션은 제외하고 (그 세션의 base는 PR이 향하는 곳이 아니다), 남은 것 중
   * `started_at`이 가장 최신인 것을 쓴다.
   *
   * @param {string} bead_id
   * @returns {string|null}
   */
  const targetBase = (bead_id) => {
    /** @type {any|null} */
    let picked = null;
    for (const a of impl_attempts) {
      if (!a || a.bead_id !== bead_id || resolvesConflict(a, attempt_by_id)) {
        continue;
      }
      if (
        picked === null ||
        (typeof a.started_at === 'number' ? a.started_at : 0) >=
          (typeof picked.started_at === 'number' ? picked.started_at : 0)
      ) {
        picked = a;
      }
    }
    return picked && typeof picked.target_base === 'string'
      ? picked.target_base
      : null;
  };
  // 실행 중(leaf paused 포함) 충돌 해소 세션 (UI-dxgz §1): 살아 있는 세션만
  // 숨쉬는 배지를 얻고, 두 상태 모두 [머지]/[폐기]를 잠근다.
  /** @type {Map<string, 'running'|'paused'|'unknown'>} */
  const conflict_sessions = new Map();
  for (const tile of m.running) {
    if (
      tile.root_dir !== root_dir ||
      tile.run_state === 'failed' ||
      tile.conflict_resolution !== true
    ) {
      continue;
    }
    if (tile.run_state === 'running') {
      conflict_sessions.set(tile.id, 'running');
    } else if (!conflict_sessions.has(tile.id)) {
      conflict_sessions.set(
        tile.id,
        tile.run_state === 'paused' ? 'paused' : 'unknown'
      );
    }
  }
  const auto_merge_skips = objectOf(q.auto_merge_skips);
  // 보관 기록 (UI-sd12 §3.1). 키가 없는 구서버 스냅샷은 보관 행이 없다.
  const merge_shelved = objectOf(q.merge_shelved);
  /** @type {Set<string>} */
  const auto_excluded = new Set(merge.auto_excluded);
  const pr_obs = objectOf(q.pr_observations);
  const pr_activity = objectOf(q.pr_activity);
  const cleanup_failed = objectOf(q.cleanup_failed);
  const discard_operations = objectOf(q.discard_operations);
  const bead_workflow = objectOf(q.bead_workflow);
  const bead_titles = objectOf(q.bead_titles);
  const merge_state = q.merge_queue_state || { active: null, failures: {} };
  const merge_waiting = merge.state.waiting;
  // 큐 행이 그대로 싣고 오는 보류·자동 dispatch claim (UI-qksl §3.1). 레인
  // 모델은 이 둘을 투영하지 않으므로 스냅샷에서 직접 읽는다; 행이 없거나 필드가
  // 없으면 PR 대기 행은 아무것도 그리지 않는다 (fail-quiet).
  /** @type {Map<string, any>} */
  const merge_entries = new Map();
  for (const entry of Array.isArray(q.merge_queue) ? q.merge_queue : []) {
    if (entry && typeof entry === 'object' && entry.bead_id) {
      merge_entries.set(entry.bead_id, entry);
    }
  }
  // 레인 출처는 durable 항목에서 판정한다 (UI-us7l §3): 충돌 해소 세션이 도는
  // bead는 `item`이 실행 타일이라 그 attempt의 레인은 PR의 레인이 아니다.
  const last_impl_by_bead = latestImplementationAttempts(attempts);
  return (Array.isArray(q.pr_wait) ? q.pr_wait : []).map(
    (/** @type {any} */ e) => {
      const item = item_by_id.get(e.bead_id);
      const skip_reason = auto_excluded.has(e.bead_id)
        ? auto_merge_skips[e.bead_id]?.reason || ''
        : null;
      const server_activity = pr_activity[e.bead_id];
      const queueing =
        server_activity?.queueing ??
        (input.isPending('merge', root_dir, e.bead_id)
          ? 'merge'
          : input.isPending('cleanup', root_dir, e.bead_id)
            ? 'cleanup'
            : null);
      const pr_row = prWaitRow(
        e.bead_id,
        item?.title || bead_titles[e.bead_id] || e.bead_id,
        pr_obs,
        cleanup_failed[e.bead_id] || null,
        Object.hasOwn(attempt_summary, e.bead_id)
          ? attempt_summary[e.bead_id].usage
          : sumAttemptUsage(
              attempts,
              e.bead_id,
              /** @type {any} */ (group)?.runner_catalog || null
            ),
        queueing ? { ...server_activity, queueing } : server_activity || null,
        conflict_sessions.get(e.bead_id) || null,
        // Overlaid by the server (UI-7agi §2) — absent on every durable row.
        e.external === true,
        {
          position: merge.positions.get(e.bead_id) || 0,
          active: merge_state.active === e.bead_id,
          failure: objectOf(merge_state.failures)[e.bead_id] || null,
          waiting:
            merge_waiting && merge_waiting.bead_id === e.bead_id
              ? merge_waiting.reason
              : null,
          resolution: merge.resolutions.get(e.bead_id),
          continuation_action: merge.continuations.get(e.bead_id),
          authority: merge.authorities.get(e.bead_id) || null,
          direct_result: q.direct_merges?.[e.bead_id],
          hold: merge_entries.get(e.bead_id)?.hold || null,
          review_dispatch: merge_entries.get(e.bead_id)?.review_dispatch || null
        },
        // Also overlay-only (UI-w0hi §3): a durable row has no field here and
        // must keep the pre-existing behaviour, so absence reads as present.
        e.wt_present !== false,
        q.auto_merge === true ||
          skip_reason === 'review_hold_cancelled' ||
          endedMerge(skip_reason)
          ? skip_reason
          : null,
        baseException(
          group ? group.declared_base : null,
          targetBase(e.bead_id)
        ),
        objectOf(q.completion_status)[e.bead_id] || null,
        discard_operations,
        q.auto_merge === true,
        {
          merge_sha: e.merge_sha,
          cleanup_cursor: e.cleanup_cursor,
          deployment_retry: group?.cleanup_failures.find(
            (failure) => failure.bead_id === e.bead_id
          )?.deployment_retry,
          repo_operations: group ? group.repo_operations : []
        },
        item ? input.dependencyChipsOf(item) : null,
        reviewSessionRowState(attempts, e.bead_id),
        // 등록부가 소유한 네 필드 (UI-kyky §6.1). 합성 행에만 실리고, merge
        // queue만으로 합성한 행에는 없다 — 없으면 없는 대로 넘긴다.
        {
          ...(e.foreign === true ? { foreign: true } : {}),
          ...(typeof e.repo_slug === 'string'
            ? { repo_slug: e.repo_slug }
            : {}),
          ...(typeof e.pr_url === 'string' ? { pr_url: e.pr_url } : {}),
          ...(typeof e.pr_number === 'number'
            ? { pr_number: e.pr_number }
            : {}),
          ...(e.foreign_target && typeof e.foreign_target.slug === 'string'
            ? { foreign_target: e.foreign_target }
            : {})
        },
        // 세션이 배달한 외부 행도 보관된다 (UI-8d8y) — 기록이 곧 판정이다.
        {
          shelved: shelvedByPerson(q, e.bead_id),
          decision: merge_shelved[e.bead_id]?.source === 'merge_decision'
        },
        objectOf(q.merge_sends)[pr_obs[e.bead_id]?.pr?.url] || null
      );
      // 세션·워커 이어가기 짝은 `tileResolveFields` 하나가 정한다 (UI-18a5
      // §3.2): 이 행의 실패 재료와 Bead의 대화형 세션·거절 기록을 그 함수에
      // 넘기고, 그 답만 싣는다.
      if (
        q.interactive_sessions?.[e.bead_id + ':resolve']?.settled_by ===
        'merged'
      ) {
        pr_row.reason = ['해결 대화 · 병합됨', pr_row.reason]
          .filter(Boolean)
          .join(' · ');
      }
      if (pr_row.direct) {
        const pr = pr_obs[e.bead_id]?.pr;
        if (
          q.workspace_info?.repo_ops?.deploy &&
          !q.repo_ops_opt_out?.deploy &&
          pr?.is_draft !== true
        ) {
          pr_row.merge_title += ' · 검증하지 않은 코드가 배포될 수 있음';
        }
        pr_row.direct_request = {
          supported: q.merge_direct === true,
          payload: {
            bead_id: e.bead_id,
            pr_number: pr?.number,
            pr_url: pr?.url,
            target_base: pr?.base_ref,
            head_sha: pr?.head_sha
          }
        };
      }
      const failure = e.failure_skip;
      const skip =
        failure &&
        ['deploy', 'post_merge'].includes(failure.pin?.stage) &&
        !pr_row.shelved &&
        !pr_row.foreign_pinned &&
        !conflict_sessions.has(e.bead_id) &&
        !merge_entries.has(e.bead_id) &&
        merge_state.active !== e.bead_id &&
        !pr_row.discard?.operation &&
        !server_activity?.merge_progress &&
        !pr_row.verify_step?.active &&
        !pr_row.merge_step?.active &&
        !reviewSessionRowState(attempts, e.bead_id).active
          ? failure.pin
          : null;
      const deploy = skip?.stage === 'deploy';
      const opted_out =
        q.repo_ops_opt_out?.[deploy ? 'deploy' : 'verify'] === true;
      const row = {
        ...pr_row,
        ...tileResolveFields(
          {
            ...pr_row,
            interactive_sessions: item?.interactive_sessions,
            conversation_refusal: item?.conversation_refusal
          },
          input.isPending('resolve', root_dir, resolveRowKey(pr_row))
        )
      };
      return {
        ...row,
        ...(row.followup
          ? {
              followup_reason: followupReason(
                row.followup,
                e.bead_id,
                root_dir,
                item_by_id
              )
            }
          : {}),
        ...(skip && !row.pair_held
          ? {
              failure_skip: {
                pin: skip,
                revision: q.revision,
                pending: !!queueing,
                confirm: !opted_out,
                label: deploy ? '배포 없이 정리' : '검증 없이 정리'
              },
              merge_action: !opted_out,
              merge_label: deploy ? '배포 재시도' : '검증 재시도',
              merge_enabled:
                !queueing &&
                !opted_out &&
                (!deploy || !row.deployment_retry?.disabled_reason),
              merge_title: deploy
                ? '배포를 다시 실행합니다.'
                : '검증을 다시 실행합니다.',
              badges: [
                `머지 완료 · ${deploy ? '배포' : '검증'} ${failure.code === 'repo_operation_cancelled' ? '취소됨' : '실패'}`
              ],
              reason:
                cardText(
                  reportedFailureSummary(failure.cause, failure.code) ||
                    failureSentence(failure.code)
                ) ||
                row.cleanup_stopped?.summary ||
                '상세 로그 확인',
              cleanup_stopped: null,
              verify_step: null,
              merge_step: null,
              pr_url: skip.pr_url,
              pr_number: Number(skip.pr_url.split('/').at(-1))
            }
          : {}),
        // [완료로 내리기] 재료 (UI-sdcc): 정리가 멈춘 머지된 durable 행에만
        // 싣는다. 서버가 머지·base 포함을 다시 확인하므로 여기서는 표시 조건만
        // 본다 — 메모리에만 있는 외부 행은 서버가 내리지 않는다.
        ...(cleanup_failed[e.bead_id] &&
        typeof e.merge_sha === 'string' &&
        e.merge_sha.length > 0 &&
        e.external !== true
          ? {
              settle_action: {
                revision: q.revision,
                pending:
                  !!queueing || input.isPending('settle', root_dir, e.bead_id)
              }
            }
          : {}),
        ...(item?.deploy_card
          ? { deploy_card: item.deploy_card, root_dir }
          : {}),
        ...(row.merge_step?.operation || row.verify_step?.operation
          ? { root_dir }
          : {}),
        // 완료 실패 로그의 팝업 재료 (UI-i8cy §5.5): 서버가 같은 고르기 함수로
        // 경로를 다시 찾으므로 요청은 저장소·출처·루트 id만 싣는다. 두 탭이 이
        // 공유 투영에서 같은 재료를 얻고, 경로가 없으면 재료도 없다.
        ...(typeof row.log_path === 'string' &&
        row.log_path.length > 0 &&
        typeof root_dir === 'string' &&
        root_dir.length > 0
          ? {
              log_view: {
                workspace: root_dir,
                source: /** @type {const} */ ('completion'),
                id: e.bead_id
              }
            }
          : {}),
        ...(skip && !row.pair_held && failure.log_path
          ? {
              log_path: failure.log_path,
              log_view: {
                workspace: root_dir,
                source: /** @type {const} */ ('operation'),
                id: skip.operation_id
              }
            }
          : {}),
        ...prWaitLaneOriginFields(e, last_impl_by_bead),
        ...(item?.resource ? { resource: item.resource } : {}),
        // 우선순위·타입·라벨 필터의 흐림 판정은 레인 모델이 소유한다 (UI-p7s2
        // §6). PR 대기 행은 행 투영이 새로 만드는 객체라 그 키를 여기서 옮겨
        // 실어야 한다.
        ...(item?.filter_match === undefined
          ? {}
          : { filter_match: item.filter_match }),
        workflow: bead_workflow[e.bead_id] || null,
        // 대화 배지·진행 줄·`↗ Discord` 재료 (UI-vviq): 행 투영이 새 객체를
        // 만들므로 옮기지 않으면 PR 대기 카드만 이 대화를 그리지 못한다 — 판정
        // 입력으로만 넘기면 링크가 버튼을 숨기고 링크 자체는 사라진다.
        ...(item?.interactive_sessions
          ? { interactive_sessions: item.interactive_sessions }
          : {}),
        ...(item?.discord_delivery
          ? { discord_delivery: item.discord_delivery }
          : {}),
        ...(item?.conversation_refusal
          ? { conversation_refusal: item.conversation_refusal }
          : {}),
        // plan 묶음은 레인 모델이 얹은 것을 옮긴다 (UI-ruwu §2): PR 대기 행은 행
        // 투영이 새로 만드는 객체라 키를 여기서 실어야 하고, 없으면 옮길 것도
        // 없다 (fail-quiet).
        ...(item?.plan_group ? { plan_group: item.plan_group } : {}),
        // Bead 속성 칩 재료 (UI-refs §3.3): 레인 모델이 모든 항목에 실은 필드를
        // 그대로 옮긴다 — 행 투영이 새 객체를 만들므로 옮기지 않으면 PR 대기
        // 카드만 슬롯 1 속성 칩을 잃는다.
        ...beadAttributesOf(item),
        // `세션` exec 칩 재료 (UI-lbm5 §4.6): PR 대기 레인 항목이 마지막 구현
        // attempt에서 얻은 사실이다. 레인 항목이 충돌 해소 타일이면 그 attempt는
        // 이 PR의 것이 아니므로 같은 판정을 마지막 구현 attempt에서 다시 읽는다.
        ...(item?.exec === 'session' ||
        last_impl_by_bead.get(e.bead_id)?.exec === 'session'
          ? { exec: /** @type {const} */ ('session') }
          : {}),
        priority: item?.priority,
        from_id: item?.from_id,
        worker_created_from: item?.worker_created_from,
        worker_created_from_root_dir: item?.worker_created_from_root_dir,
        ...(item?.created_at === undefined
          ? {}
          : { created_at: item.created_at }),
        ...(item?.updated_at === undefined
          ? {}
          : { updated_at: item.updated_at })
      };
    }
  );
}

/**
 * The rows automatic and bulk merge may take (UI-sd12 §3.3, UI-yvny §6): not a
 * shelved one, not a draft, and none that waits for the user's decision. Both
 * tabs count and send their bulk merge from here.
 *
 * @template {Record<string, any>} T
 * @param {T[]} rows - {@link prWaitRowsOf} rows.
 * @returns {T[]}
 */
export function bulkMergeRows(rows) {
  return rows.filter((row) => !row.shelved && !row.auto_held);
}

/**
 * @param {HTMLElement} button
 * @param {string} bead_id
 */
export function mergeRequest(button, bead_id) {
  const request = /** @type {any} */ (button).directRequest;
  if (!request) {
    return { type: 'worker-merge-queue-add', payload: { bead_id } };
  }
  if (
    !request.supported ||
    request.payload.bead_id !== bead_id ||
    !request.payload.head_sha ||
    !request.payload.target_base
  ) {
    return null;
  }
  return { type: 'worker-merge-direct', payload: request.payload };
}
