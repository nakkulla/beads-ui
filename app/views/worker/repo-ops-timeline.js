/**
 * The 저장소 작업 타임라인 drawer (UI-q0uy §4.2).
 *
 * One time axis for everything the Worker did to this repository:
 * verify/deploy/job operations and stopped post-merge cleanups, merged
 * newest-first. It is a PURE derivation of projections the queue snapshot
 * already carries — no new query exists for this view.
 *
 * The rendering rule is the whole point of the redesign. A success is one quiet
 * line with its evidence folded away; a failure carries the cause SENTENCE and,
 * in the same place, the buttons that act on it. Raw contract tokens never
 * appear in the body — they live in each event's 세부 disclosure, so the
 * debugging path survives the translation.
 *
 * @import { TemplateResult } from 'lit-html'
 */
import { html, render } from 'lit-html';
import { sanitizeOutput } from '../../../server/worker/output-sanitize.js';
import { SEAT_WAIT_EXPIRED } from '../../utils/failure-sentences.js';
import { formatTimestampLocal } from '../../utils/relative-time.js';
import { showToast } from '../../utils/toast.js';
import {
  failureText,
  isConditionWait,
  operationFailureText,
  retryOutcomeText,
  terminationText
} from './failure-labels.js';
import { forceButton } from './force-window.js';
import {
  confirmDeployButton,
  formatClock,
  formatElapsed,
  interactiveSessionBadgesTemplate,
  interactiveSessionDiscordTemplate,
  sharedResolutionProgress,
  shortSha
} from './lanes.js';
// One template for the log path, shared with the Worker row's completion card
// (UI-8w4t §4) so both surfaces offer the same affordance and the same toast.
import { logPathTemplate } from './log-path.js';
import { cardText, deploymentFailure } from './merge-live-progress.js';
import { cleanupStepLabel, cleanupStepperTemplate } from './merge-steps.js';
import { DEPLOYED_CLEANUP_WAIT } from './pr-wait-progress.js';
import { pressureText } from './resource-usage.js';
import {
  canCheckDeployment,
  repoOperationResolveFields,
  sessionInquiryResolveFields
} from './tile-resolve.js';

/**
 * How many events the drawer shows. The rail is a "what just happened" surface,
 * not an archive; the durable records stay whole behind it.
 *
 * @type {number}
 */
export const TIMELINE_LIMIT = 20;

/**
 * How many events the drawer opens with. The rail's first screen answers "what
 * just happened", so it starts at the handful a reader can take in; the older
 * twenty stay one click away rather than pushing the recent ones off-screen.
 *
 * @type {number}
 */
export const RECENT_LIMIT = 5;

/**
 * Operation states that still WANT something from a person or a runner. A row
 * in one of these is never folded away by age: an old failure is exactly the
 * one a reader must not have to hunt for.
 *
 * @type {Set<string>}
 */
const UNRESOLVED_STATES = new Set([
  'failed',
  'running',
  'queued',
  'retry_pending'
]);

/**
 * What each operation kind is called in the timeline. `verify`, `deploy` and
 * `job` are durable vocabulary; these are the human names for the same lanes.
 *
 * The `job` word is only a FALLBACK: a post-merge job row is named by its own
 * file (see `operationLabel`), because a repository can have many of them and
 * "머지 후 잡" would say the same thing about every one.
 *
 * @type {Record<string, string>}
 */
const OPERATION_KIND_LABELS = {
  verify: '머지 전 검증',
  deploy: '머지 후 배포',
  job: '머지 후 잡'
};

/**
 * The file name of a post-merge job, from the `repo-ops/post-merge.d/<name>`
 * path the projection already carries. This is the ONE place a job row's label
 * is derived.
 *
 * A path with no usable last segment yields '' so the caller falls back to the
 * kind word — a row is never labelled with an empty string (fail-quiet).
 *
 * @param {unknown} script_path
 * @returns {string}
 */
export function jobFileName(script_path) {
  if (typeof script_path !== 'string') {
    return '';
  }
  const segments = script_path.split('/').filter((part) => part.length > 0);
  return segments.length > 0 ? segments[segments.length - 1] : '';
}

/**
 * What one operation row calls itself. A job says its file name, which is the
 * only thing that tells two jobs apart; verify and deploy say their lane word;
 * an unknown kind travels through raw rather than being renamed into a lane it
 * does not belong to.
 *
 * @param {any} operation
 * @returns {string}
 */
export function operationLabel(operation) {
  if (!operation || typeof operation !== 'object') {
    return '';
  }
  if (operation.kind === 'job') {
    return jobFileName(operation.script_path) || OPERATION_KIND_LABELS.job;
  }
  return Object.hasOwn(OPERATION_KIND_LABELS, operation.kind)
    ? OPERATION_KIND_LABELS[operation.kind]
    : operation.kind;
}

/**
 * Merge the projections into one newest-first event list (§4.2/§5). A row
 * with no usable time sorts to the END — the oldest side — rather than claiming
 * the top of the rail it cannot prove it belongs on. A session-inquiry row
 * (UI-gske §3.4) stands at its last change.
 *
 * @param {any} operations - Projected `repo_operations` cards.
 * @param {any} cleanup_failures - Projected `cleanup_failed` entries.
 * @param {number} [limit]
 * @param {any} [session_inquiries] - Projected session-inquiry rows.
 * @returns {any[]}
 */
export function timelineEvents(
  operations,
  cleanup_failures,
  limit = TIMELINE_LIMIT,
  session_inquiries = []
) {
  /** @type {any[]} */
  const events = [];
  for (const card of Array.isArray(operations) ? operations : []) {
    if (
      !card ||
      typeof card !== 'object' ||
      (card.deployment &&
        (card.state === 'failed' || card.state === 'succeeded') &&
        Array.isArray(cleanup_failures) &&
        cleanup_failures.some(
          (entry) => entry.deployment?.operation_id === card.operation_id
        ))
    ) {
      continue;
    }
    events.push({
      type: 'operation',
      id: card.operation_id,
      at:
        typeof card.finished_at === 'number'
          ? card.finished_at
          : typeof card.requested_at === 'number'
            ? card.requested_at
            : null,
      operation: card
    });
  }
  for (const entry of Array.isArray(cleanup_failures) ? cleanup_failures : []) {
    if (!entry || typeof entry !== 'object') {
      continue;
    }
    events.push({
      type: 'cleanup',
      id: entry.bead_id,
      at: typeof entry.at === 'number' ? entry.at : null,
      cleanup: entry
    });
  }
  for (const row of Array.isArray(session_inquiries) ? session_inquiries : []) {
    if (!row || typeof row !== 'object' || typeof row.id !== 'string') {
      continue;
    }
    events.push({
      type: 'session_inquiry',
      id: row.id,
      at:
        typeof row.updated_at === 'number'
          ? row.updated_at
          : typeof row.created_at === 'number'
            ? row.created_at
            : null,
      inquiry: row
    });
  }
  events.sort((left, right) => {
    if (left.at === null && right.at === null) {
      return String(left.id || '').localeCompare(String(right.id || ''));
    }
    if (left.at === null) {
      return 1;
    }
    if (right.at === null) {
      return -1;
    }
    return right.at - left.at;
  });
  return events.slice(0, Math.max(0, limit));
}

/**
 * Whether one event still needs attention. A stopped cleanup always does — it
 * exists only because the post-merge cursor could not finish.
 *
 * @param {any} event
 * @returns {boolean}
 */
function isUnresolved(event) {
  if (event.type === 'cleanup') {
    return true;
  }
  if (event.type === 'session_inquiry') {
    return isOpenInquiryRow(event.inquiry);
  }
  const operation = event.operation;
  return (
    UNRESOLVED_STATES.has(operation.state) &&
    !operation.dismissed &&
    !operation.superseded_by
  );
}

/**
 * Choose what the rail shows (UI-lsti §5): the newest handful plus every
 * unresolved row, in one newest-first order, and the count of everything else.
 *
 * The derivation runs over the WHOLE event list rather than a pre-cut twenty,
 * because the unresolved rule is about attention, not recency — a failure older
 * than the twentieth event must still surface.
 *
 * @param {any} operations - Projected `repo_operations` cards.
 * @param {any} cleanup_failures - Projected `cleanup_failed` entries.
 * @param {{ expanded?: boolean, session_inquiries?: any }} [options]
 * @returns {{ visible: any[], hidden: number }}
 */
export function timelineView(operations, cleanup_failures, options = {}) {
  const all = timelineEvents(
    operations,
    cleanup_failures,
    Infinity,
    options.session_inquiries
  );
  const limit = options.expanded === true ? TIMELINE_LIMIT : RECENT_LIMIT;
  const recent = new Set(all.slice(0, limit));
  const visible = all.filter(
    (event) => recent.has(event) || isUnresolved(event)
  );
  return { visible, hidden: all.length - visible.length };
}

/**
 * Whether a session-inquiry row still asks a person (`waiting`·`held`).
 *
 * @param {any} row
 * @returns {boolean}
 */
function isOpenInquiryRow(row) {
  return !!row && (row.state === 'waiting' || row.state === 'held');
}

/**
 * The state words of a session-inquiry row (UI-gske §3.4).
 *
 * @type {Record<string, string>}
 */
const INQUIRY_STATE_WORDS = {
  waiting: '확인 필요',
  held: '보류',
  closed: '닫힘'
};

/**
 * The registered session's liveness words (UI-gske §3.4). An unobserved row
 * says nothing about it (fail-quiet).
 *
 * @type {Record<string, string>}
 */
const INQUIRY_LIVENESS_WORDS = {
  alive: '살아 있음',
  dead: '종료됨',
  unverified: '확인 불가'
};

/**
 * The last part of a set-aside ref, as the row names it.
 *
 * @param {unknown} ref
 * @returns {string}
 */
function inquiryRefTail(ref) {
  if (typeof ref !== 'string') {
    return '';
  }
  const bare = ref.startsWith('refs/set-aside/')
    ? ref.slice('refs/set-aside/'.length)
    : ref;
  return bare.length > 24 ? `…${bare.slice(bare.length - 24)}` : bare;
}

/** @param {any} operation */
function waitsForDeploy(operation) {
  return (
    operation?.kind === 'deploy' &&
    operation.state === 'failed' &&
    operation.failure?.code === 'condition_wait'
  );
}

/**
 * @param {any} operation
 * @param {string} [summary]
 */
function deployWaitExplanation(operation, summary) {
  const reason =
    [operation?.failure?.summary, operation?.failure?.detail, summary]
      .map(cardText)
      .find((text) => text && !['구조화된 출력', '…'].includes(text)) || '';
  const busy = /waiting for busy Hermes gateway/i.test(reason);
  const cause = busy
    ? 'Hermes가 작업 중이라 배포를 멈췄습니다.'
    : reason ||
      '배포 조건이 충족되지 않았습니다. 세부에서 실행 기록을 확인하세요.';
  let action = '';
  if (operation && !operation.superseded_by && !operation.dismissed) {
    if (operation.source === 'manual') {
      action =
        (busy ? '작업이 끝나면' : '조건이 충족되면') +
        ' [배포 실행]을 다시 누르세요.';
    } else if (
      operation.condition_wait === true &&
      Number.isFinite(operation.next_retry_at)
    ) {
      action = `자동 재확인 예정 · ${formatTimestampLocal(operation.next_retry_at)}`;
    }
  }
  return explainTemplate(cause, action, true);
}

/**
 * The dot's tone for one event.
 *
 * @param {any} event
 * @returns {'ok'|'fail'|'warn'|'live'}
 */
function toneOf(event) {
  if (event.type === 'cleanup') {
    return 'warn';
  }
  if (event.type === 'session_inquiry') {
    return isOpenInquiryRow(event.inquiry) ? 'warn' : 'ok';
  }
  if (
    event.operation.execution_hold ||
    event.operation.cancellation_reason === SEAT_WAIT_EXPIRED ||
    waitsForDeploy(event.operation)
  ) {
    return 'warn';
  }
  const state = event.operation.state;
  if (state === 'succeeded') {
    return 'ok';
  }
  if (state === 'failed') {
    return 'fail';
  }
  return 'live';
}

/**
 * The state chip's word.
 *
 * @param {any} event
 * @returns {string}
 */
function stateWordOf(event) {
  if (waitsForDeploy(event.operation)) {
    return '조건 대기';
  }
  if (event.type === 'cleanup') {
    return '멈춤';
  }
  if (event.type === 'session_inquiry') {
    return INQUIRY_STATE_WORDS[event.inquiry.state] || event.inquiry.state;
  }
  if (event.operation.execution_hold) {
    return '확인 필요';
  }
  if (event.operation.cancellation_reason === SEAT_WAIT_EXPIRED) {
    return '보류';
  }
  if (
    event.operation.deployment?.retry &&
    ['queued', 'retry_pending', 'running'].includes(event.operation.state)
  ) {
    return event.operation.state === 'running' ? '재배포 중' : '재배포 대기';
  }
  switch (event.operation.state) {
    case 'succeeded':
      return '성공';
    case 'failed':
      return '실패';
    case 'retry_pending':
      return '재시도 중';
    case 'running':
      return '실행 중';
    default:
      return '대기';
  }
}

/**
 * The `세부` disclosure: everything a body line deliberately does not say —
 * including the RAW failure code, which is the reason this block always exists
 * on a failing event.
 *
 * A row may ask for `copy`, which renders its value as a `<code>` path with the
 * copy control beside it. Rows with an empty value drop out first, so `copy`
 * never produces a control with nothing behind it. A `copy` row that also
 * carries `log` material draws `[로그 보기]` instead of the inline path
 * (UI-i8cy §5.5); the row keeps its `로그` name.
 *
 * `open` is intentionally unbound, leaving it DOM state, so an expanded block
 * survives every snapshot re-render.
 *
 * @param {Array<{ term: string, value: string, copy?: boolean, log?: import('./log-path.js').LogViewMaterial }>} rows
 * @returns {TemplateResult|string}
 */
function detailsTemplate(rows) {
  const kept = rows.filter((row) => row.value);
  if (kept.length === 0) {
    return '';
  }
  return html`<details class="worker-ev__details">
    <summary class="op-btn op-btn--ghost">세부</summary>
    <dl class="worker-ev__kv">
      ${kept.map((row) => {
        const value =
          row.copy === true
            ? logPathTemplate(row.value, row.log)
            : sanitizeOutput(row.value);
        return html`<div>
          <dt>${row.term}</dt>
          <dd>${value}</dd>
        </div>`;
      })}
    </dl>
  </details>`;
}

/**
 * The failure explanation block. Raw evidence belongs in the disclosure.
 *
 * @param {string} text - Already-resolved human text for this failure.
 * @param {string} [suffix] - Optional second line of context.
 * @param {boolean} [warn] - Warn tone (a stopped cleanup) instead of danger.
 * @returns {TemplateResult|string}
 */
function explainTemplate(text, suffix = '', warn = false) {
  if (!text && !suffix) {
    return '';
  }
  return html`<p
    class="worker-ev__explain${warn ? ' worker-ev__explain--warn' : ''}"
  >
    <span class="worker-ev__cause">${text}</span>${suffix
      ? html`<br />${suffix}`
      : ''}
  </p>`;
}

/**
 * The two derived lines under the cause sentence (UI-s582 §2): HOW the process
 * ended, and what the one automatic `script_retry` did about it.
 *
 * Both are pure derivations of fields the card already carries, and both are
 * omitted when the card cannot prove what they would say — an absent line is the
 * honest rendering of an absent fact. The retry line is asked for on EVERY state
 * because `absorbed` belongs on a succeeded card: it is the only trace left of a
 * failure the retry erased.
 *
 * @param {any} operation
 * @param {number} [timeout_ms] - Fallback for the independent job lane.
 * @returns {TemplateResult|string}
 */
function operationWhyTemplate(operation, timeout_ms) {
  const termination = cardText(terminationText(operation, timeout_ms));
  const retry = waitsForDeploy(operation)
    ? ''
    : cardText(retryOutcomeText(operation));
  if (!termination && !retry) {
    return '';
  }
  return html`<p class="worker-ev__why">
    ${termination
      ? html`<span class="worker-ev__why-line">${termination}</span>`
      : ''}${retry
      ? html`<span class="worker-ev__why-line">${retry}</span>`
      : ''}
  </p>`;
}

/** @param {HTMLElement} button */
export function deploymentIdentity(button) {
  const {
    repoId: repo_id,
    operationId: operation_id,
    attemptId: attempt_id,
    targetSha: target_sha
  } = button.dataset;
  return repo_id && operation_id && attempt_id && target_sha
    ? { repo_id, operation_id, attempt_id, target_sha }
    : null;
}

/**
 * @param {HTMLElement} button
 * @param {(type: 'worker-repo-operation-confirm-deployment', payload: Record<string, unknown>) => Promise<any>} send
 * @param {(message: string) => boolean} [confirmCheck]
 */
export async function confirmDeploymentHold(button, send, confirmCheck) {
  const identity = deploymentIdentity(button);
  if (!identity) {
    return;
  }
  const { repo_id, target_sha } = identity;
  const record = (button.dataset.holdReason || '').startsWith('cancelled:')
    ? '취소로'
    : '실패로';
  const message = `${repo_id}\n${target_sha}\n\n이 커밋의 배포 기록과 실제 서비스 상태를 확인했나요?\n이 실행을 ${record} 기록하고 보류를 해제합니다. 이 실행은 재시도하지 않으며, 대기 중인 다음 배포가 시작될 수 있습니다.`;
  const checked = confirmCheck
    ? confirmCheck(message)
    : typeof globalThis.confirm === 'function' && globalThis.confirm(message);
  if (checked !== true) {
    return;
  }
  const result = await send('worker-repo-operation-confirm-deployment', {
    ...identity,
    confirmed: true
  });
  if (result?.ok === false) {
    showToast(
      result.reason === 'deploy_lock_busy'
        ? '다른 배포가 진행 중입니다. 끝난 뒤 다시 확인해 주세요.'
        : result.reason === 'cleanup_unconfirmed'
          ? '실행 종료를 확인하지 못해 배포 보류를 유지합니다.'
          : '배포 보류를 해제하지 못했습니다. 최신 실행 기록을 확인해 주세요.',
      'error',
      4000
    );
  }
}

/**
 * The actions on a failed operation (§4.2). A failed script is a terminal
 * record: a reader can accept it (`기록 닫기`), which takes the row out of the
 * attention count without erasing the evidence. A failed MANUAL deploy also
 * carries `세션 조작` (UI-jbl1 §3.3), which opens its failure
 * conversation; whether it stands is `tile-resolve.js`'s decision, and a live
 * conversation shows where it is instead of the button. The click is not the
 * drawer's own — both tabs delegate it, like the cleanup row's.
 *
 * Every row ends with the `⋯` of the 강제 조작 창 (UI-lwxx), whatever state it
 * is in.
 *
 * @param {any} operation
 * @returns {TemplateResult}
 */
function operationActionsTemplate(operation) {
  const force_button = forceButton({
    kind: 'repo_operation',
    operation_id: operation.operation_id
  });
  if (canCheckDeployment(operation)) {
    return html`<div class="worker-ev__acts">
      ${confirmDeployButton(operation)}${force_button}
    </div>`;
  }
  if (
    operation.state !== 'failed' ||
    operation.superseded_by ||
    operation.dismissed
  ) {
    return html`<div class="worker-ev__acts">${force_button}</div>`;
  }
  const resolve = repoOperationResolveFields(operation);
  return html`<div class="worker-ev__acts">
    ${resolve.resolve_action === true
      ? html`<button
          type="button"
          class="op-btn worker-ev__btn worker-repo-op__resolve"
          data-operation-id=${operation.operation_id}
          ?disabled=${resolve.resolve_enabled === false}
          title=${resolve.resolve_title || ''}
        >
          ${resolve.resolve_label}
        </button>`
      : ''}
    ${resolve.conversation
      ? interactiveSessionBadgesTemplate(
          // No transcript button here: the drawer row has no Bead to open
          // its session log under.
          [{ ...resolve.conversation, session_id: null }],
          { bead_id: '' }
        )
      : ''}
    <button
      type="button"
      class="op-btn worker-ev__btn worker-repo-op__dismiss"
      data-operation-id=${operation.operation_id}
      title="사람이 확인한 실패로 접수합니다 — 기록은 그대로 남고 해결 필요 집계에서만 빠집니다"
    >
      기록 닫기
    </button>
    ${force_button}
  </div>`;
}

/**
 * The popup material of one record's log (UI-i8cy §5.5), or undefined when the
 * drawer does not know its workspace — the row then keeps the plain path.
 *
 * @param {string} repo - The drawer's workspace path.
 * @param {'operation'|'cleanup'} source
 * @param {unknown} id
 * @returns {import('./log-path.js').LogViewMaterial|undefined}
 */
function logMaterial(repo, source, id) {
  if (!repo || typeof id !== 'string' || id.length === 0) {
    return undefined;
  }
  return { workspace: repo, source, id };
}

/**
 * One repo-operation event.
 *
 * @param {any} event
 * @param {any} [repo_ops] - The current declarations, for legacy jobs.
 * @param {string} [repo] - The drawer's workspace path; names the log's record.
 * @returns {TemplateResult}
 */
function operationEventTemplate(event, repo_ops, repo = '') {
  const operation = event.operation;
  const failed = operation.state === 'failed';
  const code = operation.failure ? operation.failure.code : '';
  const operation_subjects = operation.subjects;
  const subjects = Array.isArray(operation_subjects)
    ? operation_subjects.filter(
        (subject) =>
          typeof subject?.bead_id === 'string' &&
          subject.bead_id.length > 0 &&
          subject.bead_id !== 'manual'
      )
    : [];
  return html`<li
    class="worker-ev"
    data-operation-id=${operation.operation_id}
    data-state=${operation.state}
  >
    <span
      class="worker-ev__t"
      title=${event.at ? formatTimestampLocal(event.at) : ''}
      >${formatClock(event.at) || '—'}</span
    >
    <span class="worker-ev__node" aria-hidden="true"
      ><span class="worker-ev__dot worker-ev__dot--${toneOf(event)}"></span
    ></span>
    <div class="worker-ev__body">
      <div class="worker-ev__line1">
        <span class="worker-ev__what">${operationLabel(operation)}</span>
        ${interactiveSessionDiscordTemplate(
          operation.resolve?.interactive_sessions
        )}
        <span class="worker-ev__meta"
          >${!operation.target_sha &&
          operation.source === 'manual' &&
          operation.wait?.reason === 'resource_wait'
            ? '대상 확정 전'
            : operation.target_base +
              '@' +
              shortSha(operation.target_sha)}${typeof operation.elapsed_ms ===
          'number'
            ? ` · ${formatElapsed(operation.elapsed_ms)}`
            : ''}</span
        >
        <span class="worker-ev__st worker-ev__st--${toneOf(event)}"
          >${stateWordOf(event)}</span
        >
        ${operation.dismissed
          ? html`<span class="worker-ev__st worker-ev__st--quiet">접수됨</span>`
          : ''}
        ${operation.superseded_by
          ? html`<span class="worker-ev__st worker-ev__st--quiet">덮임</span>`
          : ''}
        ${operation.source === 'manual' && operation.auto_proceed !== true
          ? html`<span
              class="worker-ev__st worker-ev__st--manual"
              title="사람이 배포 실행을 눌러 시작한 작업입니다"
              >수동</span
            >`
          : ''}
      </div>
      ${sharedResolutionProgress(operation.resolve?.interactive_sessions)}
      ${subjects.length > 0
        ? html`<ul class="worker-ev__subjects worker-ev__meta" role="list">
            ${subjects.map(
              (subject) =>
                html`<li>
                  ${subject.bead_id}${subject.title ? ` ${subject.title}` : ''}
                </li>`
            )}
          </ul>`
        : ''}
      ${operation.wait?.reason === 'resource_wait' &&
      ['queued', 'retry_pending'].includes(operation.state)
        ? html`<div class="worker-ev__why">
            ${pressureText(operation.wait)}
          </div>`
        : waitsForDeploy(operation)
          ? deployWaitExplanation(operation)
          : failed
            ? explainTemplate(
                cardText(operationFailureText(operation.failure_kind, code))
              )
            : ''}
      ${operation.deployment && !operation.execution_hold
        ? ''
        : operationWhyTemplate(
            operation,
            operation.kind === 'job' ? repo_ops?.deploy?.timeout_ms : undefined
          )}
      ${operationActionsTemplate(operation)}
      ${detailsTemplate([
        { term: '실패 코드', value: failed ? code : '' },
        {
          term: '실행 결과',
          value: operation.hold_reason || operation.failure?.detail || ''
        },
        { term: '재시도 중단', value: operation.retry?.blocked_reason || '' },
        { term: '이전 실패', value: deploymentEvidence(operation) },
        {
          term: 'script',
          value: [
            operation.script_path || '',
            operation.script_blob_sha
              ? `blob ${shortSha(operation.script_blob_sha)}`
              : '',
            Number.isInteger(operation.exit_code)
              ? `exit ${operation.exit_code}`
              : ''
          ]
            .filter(Boolean)
            .join(' · ')
        },
        {
          term: '로그',
          value: operation.log_path || '',
          copy: true,
          log: logMaterial(repo, 'operation', operation.operation_id)
        },
        { term: '출력', value: operation.output_tail || '' }
      ])}
    </div>
  </li>`;
}

/** @param {any} operation */
function deploymentEvidence(operation) {
  return [
    ...(operation?.deployment?.evidence || []),
    operation?.retry?.first_failure?.detail
  ]
    .filter(Boolean)
    .join('\n');
}

/**
 * One stopped-cleanup event: the cursor stepper showing WHERE it stopped, the
 * cause sentence, and the two exits a person has for it. This absorbs the old
 * yellow banner without losing any of its information — the output tail and log
 * path move into 세부.
 *
 * Both exits live in the SAME action group as the card's pair (UI-jw27 §3·§4,
 * UI-18a5 §3.2): `세션 조작` opens the failure conversation that works
 * out why it stopped, and `[정리 재시도]` is the cleanup retry (UI-btsr §3.5)
 * — its tooltip names the step it resumes from. Whether each stands is the card's
 * own decision, `tileResolveFields`, carried on the entry as `pair` by the
 * lane model: a live conversation drops the session half, a taken-over or
 * handed-off one both halves. An entry without that decision draws no session
 * button (fail-quiet).
 *
 * @param {any} event
 * @param {string} [repo] - The drawer's workspace path; names the log's record.
 * @returns {TemplateResult}
 */
function cleanupEventTemplate(event, repo = '') {
  const cleanup = event.cleanup;
  const deployed =
    cleanup.step === 'repo_operations' &&
    cleanup.deployment?.state === 'succeeded';
  const condition_wait =
    waitsForDeploy(cleanup.deployment) ||
    (!cleanup.deployment && isConditionWait(cleanup.reason));
  const step_label = cleanupStepLabel(cleanup.step);
  const pair = cleanup.pair || {};
  return html`<li
    class="worker-ev"
    data-bead-id=${cleanup.bead_id}
    data-state="cleanup_stalled"
  >
    <span
      class="worker-ev__t"
      title=${event.at ? formatTimestampLocal(event.at) : ''}
      >${formatClock(event.at) || '—'}</span
    >
    <span class="worker-ev__node" aria-hidden="true"
      ><span class="worker-ev__dot worker-ev__dot--warn"></span
    ></span>
    <div class="worker-ev__body">
      <div class="worker-ev__line1">
        <span class="worker-ev__what">${cleanup.bead_id} 머지 후 정리</span>
        ${interactiveSessionDiscordTemplate(cleanup.interactive_sessions)}
        <span class="worker-ev__st worker-ev__st--warn"
          >${deployed
            ? DEPLOYED_CLEANUP_WAIT
            : condition_wait
              ? '조건 대기'
              : '멈춤'}</span
        >
      </div>
      ${deployed ? '' : cleanupStepperTemplate(cleanup.step)}
      ${deployed
        ? ''
        : condition_wait
          ? deployWaitExplanation(cleanup.deployment, cleanup.summary)
          : explainTemplate(
              cleanup.deployment
                ? deploymentFailure(cleanup.deployment, cleanup.summary)
                : cardText(failureText(cleanup.reason)),
              typeof cleanup.retry_count === 'number' && cleanup.retry_count > 0
                ? `${cleanup.retry_count}회 자동 재시도 후에도 실패했습니다 — 정리를 다시 시도하면 멈춘 단계부터 다시 진행합니다.`
                : '정리를 다시 시도하면 멈춘 단계부터 다시 진행합니다.',
              true
            )}
      <div class="worker-ev__acts">
        ${pair.resolve_action === true
          ? html`<button
              type="button"
              class="op-btn worker-ev__btn worker-cleanup__resolve"
              data-bead-id=${cleanup.bead_id}
              ?disabled=${pair.resolve_enabled === false}
              title=${pair.resolve_title ||
              '별도 해결 세션을 엽니다 — Worker로 넘기면 Worker가 실패한 단계를 다시 돌립니다'}
            >
              ${pair.resolve_label}
            </button>`
          : ''}
        ${pair.merge_action !== false
          ? html`<button
              type="button"
              class="op-btn worker-ev__btn worker-ev__btn--warn worker-cleanup__resume"
              data-bead-id=${cleanup.bead_id}
              .deploymentRetry=${cleanup.deployment_retry}
              ?disabled=${!!cleanup.deployment_retry?.disabled_reason}
              title=${cleanup.deployment_retry
                ? cleanup.deployment_retry.disabled_reason ||
                  '같은 커밋의 배포 조건을 다시 확인합니다'
                : deployed
                  ? '배포 성공 — 남은 정리를 이어갑니다'
                  : step_label
                    ? `Worker가 정리를 ${step_label} 단계부터 다시 돌립니다`
                    : 'Worker가 정리를 멈춘 단계부터 다시 돌립니다'}
            >
              ${cleanup.deployment_retry ? '배포 재시도' : '정리 재시도'}
            </button>`
          : ''}
        ${forceButton({ kind: 'bead', bead_id: cleanup.bead_id })}
      </div>
      ${detailsTemplate([
        { term: '실패 코드', value: cleanup.reason || '' },
        { term: '실패 요약', value: cleanup.summary || '' },
        { term: '이전 실패', value: deploymentEvidence(cleanup.deployment) },
        {
          term: '실행 결과',
          value: deployed ? '' : cleanup.deployment?.failure?.detail || ''
        },
        { term: '실행 출력', value: cleanup.deployment?.output_tail || '' },
        { term: '진단', value: cleanup.detail || '' },
        {
          term: '실행 로그',
          value: cleanup.deployment?.log_path || '',
          copy: true,
          log: logMaterial(repo, 'operation', cleanup.deployment?.operation_id)
        },
        {
          term: '로그',
          value:
            cleanup.log_path === cleanup.deployment?.log_path
              ? ''
              : cleanup.log_path || '',
          copy: true,
          log: logMaterial(repo, 'cleanup', cleanup.bead_id)
        },
        { term: '출력', value: cleanup.output_tail || '' }
      ])}
    </div>
  </li>`;
}

/**
 * One session-owned human-needed row (UI-gske §3.4): the question, its
 * bundles and related Beads, where the registered session stands, its
 * Discord thread, and `세션 조작` — whether that stands is
 * `tile-resolve.js`'s decision. A closed row stays as history without a
 * button. The click is not the drawer's own; both tabs delegate it.
 *
 * @param {any} event
 * @returns {TemplateResult}
 */
function sessionInquiryEventTemplate(event) {
  const row = event.inquiry;
  const open = isOpenInquiryRow(row);
  const resolve = sessionInquiryResolveFields(row);
  const bundles = Array.isArray(row.bundles) ? row.bundles : [];
  const related = Array.isArray(row.related_beads) ? row.related_beads : [];
  const liveness = row.liveness?.state
    ? INQUIRY_LIVENESS_WORDS[row.liveness.state] || ''
    : '';
  const sid = typeof row.session_id === 'string' ? row.session_id : '';
  return html`<li
    class="worker-ev"
    data-inquiry-id=${row.id}
    data-state=${row.state}
  >
    <span
      class="worker-ev__t"
      title=${event.at ? formatTimestampLocal(event.at) : ''}
      >${formatClock(event.at) || '—'}</span
    >
    <span class="worker-ev__node" aria-hidden="true"
      ><span class="worker-ev__dot worker-ev__dot--${toneOf(event)}"></span
    ></span>
    <div class="worker-ev__body">
      <div class="worker-ev__line1">
        <span class="worker-ev__what"
          >🙋 사람 필요 · 보관 ref ${inquiryRefTail(row.ref)}</span
        >
        ${open
          ? interactiveSessionDiscordTemplate(row.interactive_sessions)
          : ''}
        <span class="worker-ev__st worker-ev__st--${toneOf(event)}"
          >${stateWordOf(event)}</span
        >
      </div>
      ${row.summary
        ? html`<p class="worker-ev__explain worker-ev__explain--warn">
            <span class="worker-ev__cause">${row.summary}</span>
          </p>`
        : ''}
      ${bundles.length > 0
        ? html`<ul class="worker-ev__bundles">
            ${bundles.map(
              (/** @type {any} */ bundle) =>
                html`<li>
                  ${bundle.title} — ${bundle.reason} (경로
                  ${Array.isArray(bundle.paths) ? bundle.paths.length : 0}개)
                </li>`
            )}
          </ul>`
        : ''}
      ${related.length > 0
        ? html`<p class="worker-ev__why">
            <span class="worker-ev__why-line"
              >관련 Bead ${related.join(' · ')}</span
            >
          </p>`
        : ''}
      ${open
        ? html`<p class="worker-ev__why">
            <span class="worker-ev__why-line"
              >${stateWordOf(event)} · 세션
              ${sid.slice(0, 8)}${liveness ? ` (${liveness})` : ''}</span
            >
          </p>`
        : ''}
      ${open && (resolve.resolve_action === true || resolve.conversation)
        ? html`<div class="worker-ev__acts">
            ${resolve.resolve_action === true
              ? html`<button
                  type="button"
                  class="op-btn worker-ev__btn worker-session-inquiry__resolve"
                  data-inquiry-id=${row.id}
                  ?disabled=${resolve.resolve_enabled === false}
                  title=${resolve.resolve_title || ''}
                >
                  ${resolve.resolve_label}
                </button>`
              : ''}
            ${resolve.conversation
              ? interactiveSessionBadgesTemplate(
                  // No transcript button here: the row has no Bead to open
                  // its session log under.
                  [{ ...resolve.conversation, session_id: null }],
                  { bead_id: '' }
                )
              : ''}
          </div>`
        : ''}
      ${row.discord_url
        ? html`<a
            class="interactive-session-discord"
            href=${row.discord_url}
            target="_blank"
            rel="noopener"
            >↗ Discord</a
          >`
        : ''}
      ${detailsTemplate([
        { term: 'ref', value: row.ref || '' },
        { term: '세션', value: sid },
        { term: 'cwd', value: row.cwd || '' },
        { term: '닫힌 이유', value: row.closed_reason || '' },
        { term: '메모', value: row.note || '' }
      ])}
    </div>
  </li>`;
}

/**
 * The drawer body.
 *
 * @param {{ auto_resolve?: TemplateResult|null, events: any[], repo: string, hidden?: number, expanded?: boolean, repo_ops?: any, verify_opted_out?: boolean }} model
 * @returns {TemplateResult}
 */
export function repoOpsTimelineTemplate(model) {
  const hidden = typeof model.hidden === 'number' ? model.hidden : 0;
  const expanded = model.expanded === true;
  return html`<section class="worker-repo-drawer" data-seam="repo-ops-timeline">
    <div class="worker-repo-drawer__hd">
      <h3>저장소 작업 타임라인</h3>
      <div class="worker-repo-drawer__context">
        <span class="worker-repo-drawer__hint">${model.repo}</span>
        ${model.verify_opted_out === true
          ? html`<span
              class="worker-repo-drawer__hint worker-repo-drawer__verify-off"
              >머지 전 검증 꺼짐</span
            >`
          : ''}
      </div>
      <span class="worker-repo-drawer__spacer"></span>
      <button
        type="button"
        class="op-btn op-btn--icon worker-repo-drawer__close"
        aria-label="닫기"
        data-seam="repo-ops-close"
      >
        ✕
      </button>
    </div>
    ${model.auto_resolve}
    ${model.events.length === 0
      ? html`<div class="worker-repo-drawer__empty">기록 없음</div>`
      : html`<ul class="worker-rail">
          ${model.events.map((event) =>
            event.type === 'cleanup'
              ? cleanupEventTemplate(event, model.repo)
              : event.type === 'session_inquiry'
                ? sessionInquiryEventTemplate(event)
                : operationEventTemplate(event, model.repo_ops, model.repo)
          )}
        </ul>`}
    ${hidden > 0 || expanded
      ? html`<div class="worker-repo-drawer__more">
          <button
            type="button"
            class="op-btn worker-ev__btn"
            data-seam="repo-ops-more"
          >
            ${expanded ? '접기' : `이전 ${hidden}개 더 보기`}
          </button>
        </div>`
      : ''}
  </section>`;
}

/**
 * @typedef {object} RepoOpsDrawerInput
 * @property {any} operations
 * @property {any} cleanup_failures
 * @property {any} [session_inquiries]
 * @property {string} [repo]
 * @property {any} [repo_ops]
 * @property {boolean} [verify_opted_out]
 * @property {TemplateResult|null} [auto_resolve]
 */

/**
 * Create the timeline drawer. It owns its own lit-html root inside the console's
 * drawer overlay — the same chrome the transcript drawer uses — so a console
 * re-render never clobbers it and an open drawer never pushes the lanes down.
 *
 * @param {HTMLElement} mount_element
 * @param {{ onClose?: () => void }} [options]
 */
export function createRepoOpsDrawer(mount_element, options = {}) {
  /** @type {(Required<RepoOpsDrawerInput> & { expanded: boolean })|null} */
  let model = null;

  function doRender() {
    if (model === null) {
      render(html``, mount_element);
      return;
    }
    const view = timelineView(model.operations, model.cleanup_failures, {
      expanded: model.expanded,
      session_inquiries: model.session_inquiries
    });
    render(
      repoOpsTimelineTemplate({
        events: view.visible,
        hidden: view.hidden,
        expanded: model.expanded,
        repo: model.repo,
        repo_ops: model.repo_ops,
        auto_resolve: model.auto_resolve,
        verify_opted_out: model.verify_opted_out
      }),
      mount_element
    );
  }

  mount_element.addEventListener('click', (ev) => {
    const target = /** @type {HTMLElement} */ (ev.target);
    if (target?.closest?.('[data-seam="repo-ops-close"]')) {
      close();
      return;
    }
    if (target?.closest?.('[data-seam="repo-ops-more"]') && model) {
      model.expanded = !model.expanded;
      doRender();
    }
  });

  /**
   * @param {RepoOpsDrawerInput} input
   */
  function open(input) {
    model = {
      operations: input.operations,
      cleanup_failures: input.cleanup_failures,
      session_inquiries: input.session_inquiries || [],
      repo: input.repo || '',
      repo_ops: input.repo_ops || null,
      verify_opted_out: input.verify_opted_out === true,
      auto_resolve: input.auto_resolve || null,
      expanded: false
    };
    doRender();
  }

  function close() {
    if (model === null) {
      return;
    }
    model = null;
    doRender();
    if (options.onClose) {
      options.onClose();
    }
  }

  /**
   * Scroll one session-inquiry row of the open drawer into view and mark it
   * for a moment (UI-gske §3.4) — the 막힘 칩 entry's destination. A row the
   * drawer does not show changes nothing.
   *
   * @param {string} inquiry_id
   */
  function reveal(inquiry_id) {
    const item = Array.from(
      mount_element.querySelectorAll('[data-inquiry-id]')
    ).find(
      (element) =>
        element.matches('li') &&
        element.getAttribute('data-inquiry-id') === inquiry_id
    );
    if (!(item instanceof HTMLElement)) {
      return;
    }
    if (typeof item.scrollIntoView === 'function') {
      item.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
    item.classList.add('wait-reason--highlight');
    setTimeout(() => item.classList.remove('wait-reason--highlight'), 2000);
  }

  return {
    open,
    close,
    reveal,
    /** @returns {boolean} */
    isOpen: () => model !== null,
    /**
     * Re-derive from a fresh snapshot while the drawer stays open. The fold
     * state is the READER's, not the snapshot's: a queue push must never
     * collapse a timeline someone just opened.
     *
     * @param {RepoOpsDrawerInput} input
     */
    refresh(input) {
      if (!model) {
        return;
      }
      model = {
        operations: input.operations,
        cleanup_failures: input.cleanup_failures,
        session_inquiries: input.session_inquiries || [],
        repo: input.repo || '',
        repo_ops: input.repo_ops || null,
        verify_opted_out: input.verify_opted_out === true,
        auto_resolve: input.auto_resolve || null,
        expanded: model.expanded
      };
      doRender();
    }
  };
}
