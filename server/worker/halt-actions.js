/**
 * What a notice asks a person to act on, and what can be done about it now
 * (UI-n22x). A notice keeps the mark of its halt ({@link haltOf}); everything
 * else here compares that mark with one queue snapshot: whether the halt still
 * stands ({@link haltOutcome}), which actions its card would take
 * ({@link haltActions}) and what the notice says ({@link noticeView}).
 *
 * Nothing here writes, waits or opens a window, so the server can ask again in
 * the same turn in which it acts.
 *
 * @import { Attempt, Queue, RepoOperation } from './queue-store.js'
 * @import { ResolutionOpening } from './repo-resolution.js'
 */
import { latestImplementationAttempts } from '../../app/utils/active-attempts.js';
import {
  SEAT_WAIT_EXPIRED,
  UNKNOWN_FAILURE_TEXT,
  failureCauseSentence,
  foreignHandoffSentence,
  reportedFailureSummary,
  resumeHoldText
} from '../../app/utils/failure-sentences.js';
import {
  cleanupRetryStands,
  conversationHoldsOutcome,
  deployRetryRefusal,
  prWaitFailedOperation
} from '../../app/utils/stopped-cleanup.js';
import {
  CLEANUP_INTERRUPTION_NOTIFY_LABEL,
  NEEDS_HUMAN_NOTIFY_CLASSES,
  PRE_MERGE_HOLD_NOTIFY_LABEL
} from './completion-intent.js';
import { discardOperationActive } from './discard-phase.js';
import {
  FOREIGN_HANDOFF_NOTIFY_LABEL,
  foreignHandoffCauseOf
} from './foreign-handoff.js';
import { passedPersonRerun, personRanAgain } from './halt-actions-rerun.js';
import { publicLine } from './notify.js';
import { heldForSeat } from './queue-store.js';
import { retryTipOf } from './repo-operation-coordinator.js';
import {
  LANDING_FAILURE_CLASS,
  STALE_RESIDUE_FAILURE_CLASS,
  autoProceedBasis,
  failureOpening,
  failureRowIdentity,
  landingDeployFailure,
  staleResidueFailure
} from './resolve-session.js';

/**
 * `cleanup` is a stop after the merge, `landing` a failed deployment of a
 * direct landing, `terminal` a merge that stopped before it landed, `stopped`
 * an attempt that waits for a person, `unconfirmed` a deployment whose end
 * nobody could confirm, and `manual` a run no issue asked for.
 *
 * @typedef {'cleanup'|'landing'|'verify_hold'|'seat'|'terminal'|'discard'|'stale_residue'|'foreign_handoff'|'stopped'|'unconfirmed'|'manual'|'other'} HaltKind
 */

/**
 * The mark of one halt. The same issue stopping again for the same reason gets
 * another mark: a new run, a new time or a new attempt.
 *
 * @typedef {Object} Halt
 * @property {HaltKind} kind
 * @property {string|null} operation_id - The stopped repository operation, by
 * the end of its retry chain.
 * @property {'verify'|'deploy'|'job'|null} operation_kind
 * @property {number|null} at - When the cleanup, the end or the discard stopped.
 * @property {string|null} head_sha - The held commit.
 * @property {boolean} row - Whether the PR lane held the issue. Losing the row
 * ends such a halt; the PR of a direct session never had one.
 * @property {string|null} attempt_id - The last implementation attempt.
 * @property {string|null} attempt_stop - Where that attempt stands.
 * @property {string|null} record - What else tells it apart: the discard
 * operation, the foreign cause or the end's reason.
 * @property {string|null} code
 * @property {string|null} cause - The one line the failure left, already safe
 * to show.
 */

/** @typedef {'retried'|'session'|'replaced'|'settled'} HaltOutcome */
/** @typedef {{ id: 'retry'|'session', label: string, description: string }} HaltAction */

/**
 * What the snapshot does not hold. `repo` is the workspace's own repository,
 * `foreign` the pinned foreign PR observation of the issue.
 *
 * @typedef {{ repo: string, foreign?: any, human_wait?: boolean, owner_refusal?: string|null, asked_by?: string }} HaltFacts
 * `asked_by` is the forced request that asks, which never stands in its own way.
 */

/** @typedef {{ actions: HaltAction[], note: string|null, next: string|null }} HaltOffer */

/**
 * The part of a notice record this module reads.
 *
 * @typedef {{ key: string, bead_id: string, first_requested_at: number, input: any, halt?: Halt|null, after_retry?: 'same'|'other', closed?: { reason: HaltOutcome } }} HaltedNotice
 */

const LINE_MAX = 200;

const RETRY = /** @type {const} */ ('retry');
const SESSION = /** @type {const} */ ('session');

/**
 * What each action is called, on its button and in the answer the hub sends.
 *
 * @type {Readonly<Record<HaltAction['id'], string>>}
 */
export const HALT_LABELS = Object.freeze({
  [RETRY]: '재시도',
  [SESSION]: '세션에서 이어가기'
});

/**
 * The step a forced request writes once its halt was confirmed, right before it
 * starts what it was asked for.
 */
export const HALT_CONFIRMED = 'confirm:halt';

/**
 * The halt behind the failure class of a notice or of a conversation, or null.
 * The classes are the words of modules that load this one in turn, so they are
 * read when asked and never while loading.
 *
 * @param {unknown} failure_class
 * @returns {HaltKind|null}
 */
function classKind(failure_class) {
  switch (failure_class) {
    case NEEDS_HUMAN_NOTIFY_CLASSES.post_merge_jobs:
    case NEEDS_HUMAN_NOTIFY_CLASSES.deploy:
    case CLEANUP_INTERRUPTION_NOTIFY_LABEL:
      return 'cleanup';
    case NEEDS_HUMAN_NOTIFY_CLASSES.merge_gate:
      return 'terminal';
    case PRE_MERGE_HOLD_NOTIFY_LABEL:
      return 'verify_hold';
    case LANDING_FAILURE_CLASS:
      return 'landing';
    case STALE_RESIDUE_FAILURE_CLASS:
      return 'stale_residue';
    case FOREIGN_HANDOFF_NOTIFY_LABEL:
      return 'foreign_handoff';
    case '폐기 실패':
      return 'discard';
    case '배포 결과 미확인':
      return 'unconfirmed';
    default:
      return null;
  }
}

/** The attempt statuses that wait for a person's answer. */
const WAITING_STATUSES = new Set(['parked', 'waiting', 'needs_human']);

/** What ends by itself, and what then happens. */
/** @type {Readonly<Record<string, string>>} */
const SELF_ENDING = Object.freeze({
  usage_limit: '사용 한도가 풀리면 자동으로 이어집니다.',
  provider: '사용 한도나 서비스 장애가 풀리면 자동으로 이어집니다.',
  prerequisite: '선행 작업이 끝나면 자동으로 이어집니다.',
  condition: '배포 조건이 맞으면 자동으로 다시 실행합니다.'
});

const LOOK_AT_ISSUE = '이슈 화면에서 지금 상태를 확인해 주세요.';
const LOOK_AT_OPERATIONS =
  '저장소 작업 화면에서 기록과 서비스 상태를 확인해 주세요.';
const RUNS_AGAIN = '이미 다시 실행하고 있습니다.';

/** Why no window opens for a halt right now. */
/** @type {Readonly<Record<string, string>>} */
export const NO_SESSION = Object.freeze({
  already_running:
    '이 이슈의 대화가 이미 열려 있어 새 작업 창은 열지 않습니다.',
  handoff_pending: '앞선 대화의 결과를 처리하고 있어 작업 창을 열 수 없습니다.',
  fix_wait: '수정 작업이 끝나기를 기다리고 있어 작업 창을 열 수 없습니다.',
  resolution_active:
    '같은 저장소의 다른 실패를 조사하고 있어 이 실패의 작업 창을 열 수 없습니다.',
  resolution_pending:
    '먼저 기다리는 실패가 있어 이 실패의 작업 창을 바로 열 수 없습니다.',
  resolution_handled: '이 실패의 작업 창은 이미 한 번 열렸습니다.'
});
const TARGET_UNKNOWN = '조사할 대상을 확정하지 못해 작업 창을 열 수 없습니다.';

/** @param {string} text */
function clip(text) {
  const letters = [...text];
  return letters.length > LINE_MAX
    ? letters.slice(0, LINE_MAX - 1).join('') + '…'
    : text;
}

/**
 * A line of free text as the channel post would carry it.
 *
 * @param {unknown} value
 * @returns {string|null}
 */
function shown(value) {
  const line = publicLine(value);
  return line === null ? null : clip(line);
}

/**
 * The sentence of a code, or null for one the dictionary does not know.
 *
 * @param {unknown} code
 * @returns {string|null}
 */
function known(code) {
  const sentence = failureCauseSentence(code);
  return sentence === '' || sentence === UNKNOWN_FAILURE_TEXT ? null : sentence;
}

/** @param {unknown} value */
function textOf(value) {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/**
 * @param {Queue} queue
 * @param {string} bead_id
 * @returns {Attempt|undefined}
 */
function latestAttempt(queue, bead_id) {
  return latestImplementationAttempts(queue.attempts).get(bead_id);
}

/** @param {Attempt|undefined} attempt */
function attemptStop(attempt) {
  return attempt
    ? [attempt.status, attempt.cause ?? '', attempt.finished_at ?? ''].join(':')
    : null;
}

/**
 * The failed repository operation a stopped cleanup stands on. The stop names a
 * verify or a deployment itself; a job is found the way its card finds it.
 *
 * @param {Queue} queue
 * @param {string} bead_id
 * @returns {string|null}
 */
function stoppedOperation(queue, bead_id) {
  const stop = queue.cleanup_failed[bead_id];
  const intent = queue.completion_intents[bead_id];
  const end = intent?.phase === 'needs_human' ? intent.terminal_reason : null;
  const row = queue.pr_wait.find((entry) => entry.bead_id === bead_id);
  const found =
    stop &&
    (stop.deploy_operation_id ??
      stop.verify_operation_id ??
      prWaitFailedOperation({
        bead_id,
        merge_sha: row?.merge_sha,
        cleanup_failed: stop,
        repo_operations: Object.entries(queue.repo_operations).map(
          ([operation_id, operation]) => ({ ...operation, operation_id })
        )
      })?.operation_id);
  return found ?? (stop ? null : (end?.op_id ?? null));
}

/** @param {any} intent */
function endKey(intent) {
  const end =
    intent?.phase === 'needs_human'
      ? intent.terminal_reason
      : intent?.resumed_terminal;
  return end
    ? JSON.stringify([end.reason, end.stage, intent.subject?.head_sha ?? null])
    : null;
}

/**
 * @param {Queue} queue
 * @param {string} bead_id
 * @param {{ method: string, input: any }} call
 * @returns {HaltKind}
 */
function kindOf(queue, bead_id, { method, input }) {
  if (bead_id === 'manual') {
    return 'manual';
  }
  if (String(input.reason).startsWith(SEAT_WAIT_EXPIRED + ':')) {
    return 'seat';
  }
  if (method === 'awaiting_user') {
    return 'stopped';
  }
  const kind = classKind(input.failure_class);
  if (kind !== null) {
    return kind;
  }
  return method !== 'hold' &&
    WAITING_STATUSES.has(String(latestAttempt(queue, bead_id)?.status))
    ? 'stopped'
    : 'other';
}

/**
 * The operation a notice is about, as the notice or the queue names it.
 *
 * @param {Queue} queue
 * @param {string} bead_id
 * @param {HaltKind} kind
 * @param {any} input
 * @returns {string|null}
 */
function operationOf(queue, bead_id, kind, input) {
  switch (kind) {
    case 'cleanup':
      return stoppedOperation(queue, bead_id);
    case 'landing':
      return landingDeployFailure(queue, bead_id)?.operation_id ?? null;
    case 'verify_hold':
      return queue.completion_intents[bead_id]?.hold?.operation_id ?? null;
    case 'seat':
      return String(input.reason).slice(SEAT_WAIT_EXPIRED.length + 1);
    case 'unconfirmed':
    case 'manual': {
      const incident = textOf(input.incident);
      // A tracked manual deployment is named by its request.
      return (
        queue.manual_deploy_requests.find(
          (request) => request.operation_id === incident
        )?.execution_id ?? incident
      );
    }
    default:
      return null;
  }
}

/**
 * The mark of the halt a notice is about, read off the queue while the notice
 * is made. The halt is written before anyone is told of it.
 *
 * @param {Queue} queue
 * @param {{ method: string, input: any }} call - The notice's own request.
 * @returns {Halt}
 */
export function haltOf(queue, call) {
  const { input } = call;
  const bead_id = String(input.bead_id);
  const kind = kindOf(queue, bead_id, call);
  const named = operationOf(queue, bead_id, kind, input);
  const operation_id =
    named === null ? null : retryTipOf(queue.repo_operations, named);
  const operation =
    operation_id === null ? undefined : queue.repo_operations[operation_id];
  const intent = queue.completion_intents[bead_id];
  const stop = queue.cleanup_failed[bead_id];
  const attempt = latestAttempt(queue, bead_id);
  const discard =
    kind === 'discard'
      ? Object.values(queue.discard_operations).find(
          (row) =>
            row.bead_id === bead_id &&
            discardOperationActive(row) &&
            row.last_error !== null
        )
      : undefined;
  const after_merge = kind === 'cleanup' || kind === 'foreign_handoff';
  const code =
    operation?.failure?.code ??
    (after_merge && stop ? (stop.failure_code ?? stop.reason) : null) ??
    textOf(input.reason) ??
    textOf(input.redispatch_refusal) ??
    textOf(input.awaiting_user);
  return {
    kind,
    operation_id,
    operation_kind: operation?.kind ?? null,
    at:
      (after_merge ? stop?.at : null) ??
      (kind === 'cleanup' ? intent?.terminal_reason?.at : null) ??
      discard?.failed_at ??
      null,
    head_sha:
      kind === 'verify_hold'
        ? (intent?.hold?.head_sha ?? null)
        : kind === 'seat'
          ? (operation?.verify_head_sha ?? null)
          : null,
    row: inPrLane(queue, bead_id),
    attempt_id: attempt?.attempt_id ?? null,
    attempt_stop: attemptStop(attempt),
    record:
      kind === 'terminal'
        ? endKey(intent)
        : kind === 'foreign_handoff'
          ? foreignHandoffCauseOf(input.reason)
          : kind === 'other'
            ? failureRowIdentity(queue, bead_id)
            : (discard?.operation_id ?? null),
    code,
    cause:
      reportedLine(code, [
        operation?.failure?.summary,
        after_merge ? stop?.summary : null,
        kind === 'verify_hold' ? intent?.hold?.summary : null,
        kind === 'stopped' ? attempt?.cause_detail?.summary : null,
        input.reason_detail
      ]) ?? codeLine(kind, code, operation !== undefined)
  };
}

/**
 * The line a failure left in its own words. One that only repeats the code says
 * nothing.
 *
 * @param {string|null} code
 * @param {unknown[]} lines
 * @returns {string|null}
 */
function reportedLine(code, lines) {
  for (const line of lines) {
    const reported = shown(reportedFailureSummary(line, code));
    if (reported !== null) {
      return reported;
    }
  }
  return null;
}

/**
 * Read only evidence belonging to the failed run, even after a retry.
 *
 * @param {Queue|undefined} queue
 * @param {{kind:string,bead_id:string|null,attempt_id:string|null,refs:{operation_id?:string}}} event
 * @returns {string|null}
 */
export function historyCause(queue, event) {
  if (!queue) {
    return null;
  }
  if (event.kind === 'attempt_failed') {
    const attempt = event.attempt_id ? queue.attempts[event.attempt_id] : null;
    const code = attempt?.cause ?? null;
    return (
      reportedLine(code, [attempt?.cause_detail?.summary]) ??
      shown(codeLine('stopped', code, false))
    );
  }
  const id = event.refs.operation_id;
  if (!id) {
    return null;
  }
  const failure = queue.repo_operations[id]?.failure;
  const stop = event.bead_id ? queue.cleanup_failed[event.bead_id] : null;
  const hold = event.bead_id
    ? queue.completion_intents[event.bead_id]?.hold
    : null;
  return reportedLine(failure?.code ?? null, [
    failure?.summary,
    stop?.deploy_operation_id === id || stop?.verify_operation_id === id
      ? stop.summary
      : null,
    hold?.operation_id === id ? hold.summary : null
  ]);
}

/**
 * What the code of a silent failure adds to the title, or null.
 *
 * @param {HaltKind} kind
 * @param {string|null} code
 * @param {boolean} ran - A script ran, so its bare code only says it failed.
 * @returns {string|null}
 */
function codeLine(kind, code, ran) {
  switch (kind) {
    case 'foreign_handoff':
      return foreignHandoffSentence(code);
    case 'stopped':
      return code === null ? null : resumeHoldText(code);
    case 'seat':
      return null;
    default:
      return ran ? null : (known(code) ?? shown(code));
  }
}

/**
 * @param {Queue} queue
 * @param {string} bead_id
 */
function inPrLane(queue, bead_id) {
  return queue.pr_wait.some((row) => row.bead_id === bead_id);
}

/**
 * The operation of a halt has another run after it, whoever started it.
 *
 * @param {Queue} queue
 * @param {Halt} halt
 */
function ranAgain(queue, { operation_id }) {
  return (
    operation_id !== null &&
    retryTipOf(queue.repo_operations, operation_id) !== operation_id
  );
}

/**
 * The operation a standing halt is about now, by its id. A held commit can be
 * looked at again on its own, and its hold then names the later check; every
 * other halt ends when another run takes over from the one it names.
 *
 * @param {Queue} queue
 * @param {string} bead_id
 * @param {Halt} halt
 * @returns {string|null}
 */
export function haltOperation(queue, bead_id, halt) {
  const named =
    (halt.kind === 'verify_hold'
      ? queue.completion_intents[bead_id]?.hold?.operation_id
      : null) ?? halt.operation_id;
  return named === null ? null : retryTipOf(queue.repo_operations, named);
}

/**
 * Whether a forced request ran the cleanup again since it stopped. Only this
 * says so for a step without an operation. The request writes its step once it
 * can answer; before that the run shows by the stop it took down or wrote anew.
 * One made in an issue thread may end without touching a cleanup that moved on
 * without it, so it counts only once it confirmed its halt.
 *
 * @param {Queue} queue
 * @param {string} bead_id
 * @param {number|null} at - When the halted cleanup stopped.
 */
function cleanupAskedAgain(queue, bead_id, at) {
  const moved = queue.cleanup_failed[bead_id]?.at !== at;
  return Object.values(queue.force_requests).some(
    (request) =>
      request.bead_id === bead_id &&
      request.action === 'run' &&
      request.state !== 'queued' &&
      request.at >= (at ?? 0) &&
      (!request.notice ||
        request.steps.some(({ step }) => step === HALT_CONFIRMED)) &&
      (moved ||
        request.steps.some(
          ({ step, result }) =>
            step === `run:cleanup ${bead_id}` && result === 'ok'
        ))
  );
}

/**
 * Whether the halt still stands (`true`), a new run took its place
 * (`'retried'`), or it is simply gone (`false`).
 *
 * @param {Queue} queue
 * @param {string} bead_id
 * @param {Halt} halt
 * @param {any} foreign
 * @returns {boolean|'retried'}
 */
function stands(queue, bead_id, halt, foreign) {
  const intent = queue.completion_intents[bead_id];
  const stop = queue.cleanup_failed[bead_id];
  const attempt = latestAttempt(queue, bead_id);
  const operation =
    halt.operation_id === null
      ? undefined
      : queue.repo_operations[halt.operation_id];
  const newer = attempt && attempt.attempt_id !== halt.attempt_id;
  switch (halt.kind) {
    case 'cleanup':
      if (ranAgain(queue, halt) || cleanupAskedAgain(queue, bead_id, halt.at)) {
        return 'retried';
      }
      return stop
        ? stop.at === halt.at
        : intent?.phase === 'needs_human' &&
            intent.terminal_reason?.at === halt.at;
    case 'landing':
      if (
        ranAgain(queue, halt) ||
        newer ||
        ['running', 'waiting'].includes(String(attempt?.status))
      ) {
        return 'retried';
      }
      return (
        landingDeployFailure(queue, bead_id)?.operation_id === halt.operation_id
      );
    case 'verify_hold':
      // Only a run a person asked for is told again when it fails, so another
      // look at the same commit leaves this notice standing.
      if (
        [halt.operation_id, intent?.hold?.operation_id].some(
          (id) =>
            !!id &&
            personRanAgain(
              queue.repo_operations,
              id,
              retryTipOf(queue.repo_operations, id)
            )
        )
      ) {
        return 'retried';
      }
      return (
        !!intent?.hold &&
        intent.hold.head_sha === halt.head_sha &&
        !intent.subject.merged_sha &&
        intent.phase !== 'needs_human' &&
        intent.phase !== 'completed'
      );
    case 'seat':
      if (
        ranAgain(queue, halt) ||
        (operation && laterCheck(queue, operation))
      ) {
        return 'retried';
      }
      return (
        heldForSeat(operation) &&
        !operation?.superseded_by &&
        (!halt.row || inPrLane(queue, bead_id)) &&
        (operation?.verify_stage !== 'pre_merge' ||
          !intent ||
          intent.subject.head_sha === halt.head_sha)
      );
    case 'terminal':
      return (
        !!intent &&
        intent.phase !== 'completed' &&
        !intent.subject.merged_sha &&
        endKey(intent) === halt.record
      );
    case 'discard': {
      const discard = queue.discard_operations[halt.record ?? ''];
      if (!discard || !discardOperationActive(discard)) {
        return false;
      }
      return discard.last_error === null
        ? 'retried'
        : discard.failed_at === halt.at;
    }
    case 'stale_residue':
      return newer
        ? 'retried'
        : staleResidueFailure(queue, bead_id)?.attempt_id === halt.attempt_id;
    case 'foreign_handoff':
      if (stop) {
        return foreignHandoffCauseOf(stop.reason) === halt.record;
      }
      // Before the merge only the PR observation knows it, and one that is not
      // read yet says nothing.
      return (
        halt.at === null &&
        (!halt.row || inPrLane(queue, bead_id)) &&
        (!foreign || foreign.handoff === halt.record)
      );
    case 'stopped':
      if (
        newer ||
        attempt?.status === 'running' ||
        typeof attempt?.parked_resumed_at === 'number'
      ) {
        return 'retried';
      }
      return attemptStop(attempt) === halt.attempt_stop;
    case 'unconfirmed':
      return ranAgain(queue, halt) ? 'retried' : !!operation?.execution_hold;
    case 'manual':
      if (ranAgain(queue, halt)) {
        return 'retried';
      }
      return (
        !!operation &&
        (operation.state === 'failed' || !!operation.execution_hold) &&
        !operation.superseded_by &&
        !operation.dismissed
      );
    default:
      return newer
        ? 'retried'
        : failureRowIdentity(queue, bead_id) === halt.record &&
            attemptStop(attempt) === halt.attempt_stop;
  }
}

/**
 * A check of the same commit after the held one. A base that moved gives it an
 * identity no retry chain leads to.
 *
 * @param {Queue} queue
 * @param {RepoOperation} held
 */
function laterCheck(queue, held) {
  return Object.values(queue.repo_operations).some(
    (operation) =>
      operation !== held &&
      operation.kind === 'verify' &&
      operation.verify_stage === held.verify_stage &&
      operation.verify_head_sha === held.verify_head_sha &&
      operation.subjects.some((subject) =>
        held.subjects.some((own) => own.bead_id === subject.bead_id)
      ) &&
      operation.requested_at >= (held.finished_at ?? Infinity)
  );
}

/**
 * Whether anything stops the issue now, whatever its notice was about.
 *
 * @param {Queue} queue
 * @param {string} bead_id
 */
function stoppedNow(queue, bead_id) {
  return (
    !queue.done.some((row) => row.bead_id === bead_id) &&
    (failureRowIdentity(queue, bead_id) !== null ||
      WAITING_STATUSES.has(String(latestAttempt(queue, bead_id)?.status)) ||
      Object.values(queue.repo_operations).some(
        (operation) =>
          (heldForSeat(operation) || !!operation.execution_hold) &&
          !operation.superseded_by &&
          operation.subjects.some((subject) => subject.bead_id === bead_id)
      ))
  );
}

/**
 * How a halt ended, or null while it stands. An opened conversation is not
 * judged here: {@link noticeOutcome} is the whole answer for a notice.
 *
 * @param {Queue} queue
 * @param {string} bead_id
 * @param {Halt} halt
 * @param {any} [foreign] - The issue's pinned foreign PR observation.
 * @returns {Exclude<HaltOutcome, 'session'>|null}
 */
export function haltOutcome(queue, bead_id, halt, foreign = null) {
  const standing = stands(queue, bead_id, halt, foreign);
  if (standing === true) {
    return null;
  }
  if (standing === 'retried') {
    return 'retried';
  }
  if (halt.kind === 'cleanup') {
    // The end of the merge stays on record while the cleanup goes on past it.
    return queue.cleanup_failed[bead_id] ? 'replaced' : 'settled';
  }
  return bead_id !== 'manual' && stoppedNow(queue, bead_id)
    ? 'replaced'
    : 'settled';
}

/**
 * @param {Queue} queue
 * @param {import('./queue-store.js').InteractiveSession} record
 * @param {Halt} halt
 * @param {boolean} strict
 */
function sameFailure(queue, record, halt, strict) {
  if (record.kind === 'inquiry') {
    return (
      halt.kind === 'stopped' &&
      (!strict || !!halt.attempt_id) &&
      record.attempt_id === halt.attempt_id
    );
  }
  if (
    record.kind !== 'resolve' ||
    classKind(record.failure_class) !== halt.kind
  ) {
    return false;
  }
  if (!strict) {
    return true;
  }
  if (halt.kind === 'verify_hold') {
    return (
      !!halt.head_sha &&
      record.conversation?.verify_hold?.head_sha === halt.head_sha
    );
  }
  const opened = record.conversation?.opened_failure;
  if (opened) {
    if (
      halt.kind === 'cleanup' &&
      queue.cleanup_failed[record.bead_id]?.at !== halt.at
    ) {
      return false;
    }
    const current = autoProceedBasis(queue, record.bead_id, opened.repo);
    return (
      current?.target.kind === opened.target.kind &&
      current.target.identity === opened.target.identity &&
      current.fingerprint === opened.fingerprint
    );
  }
  return (
    !!record.failure_identity &&
    record.failure_identity === failureRowIdentity(queue, record.bead_id)
  );
}

/**
 * The conversation opened for this very halt since a moment, or null. One about
 * another failure of the repository is none, whoever shares its window
 * (ADR UI-45ce).
 *
 * @param {Queue} queue
 * @param {string} bead_id
 * @param {Halt} halt
 * @param {number} since
 * @param {{ open?: boolean, strict?: boolean, human?: boolean }} [options] - The
 * watcher requires individual failure marks. Only notice closure depends on
 * who opened the conversation.
 * @returns {{ opening_id: string|null, launched_at: number, tmux_window?:string, automatic?:boolean }|null}
 */
export function haltConversation(
  queue,
  bead_id,
  halt,
  since,
  { open = false, strict = false, human = false } = {}
) {
  const runs = [halt.operation_id, haltOperation(queue, bead_id, halt)];
  for (const group of Object.values(queue.repo_resolutions ?? {})) {
    const window =
      group.active &&
      queue.interactive_sessions[group.active.item.row + ':resolve'];
    /** @type {ResolutionOpening[]} */
    const openings = [
      ...(open ? [] : group.history.filter((opening) => opening.session_id)),
      // One whose window never showed is only a reserved place.
      ...(group.active &&
      window?.opening_id === group.active.opening_id &&
      (!open || window.settled_at === null)
        ? [
            {
              ...group.active,
              automatic: group.active.automatic ?? window.automatic
            }
          ]
        : [])
    ];
    const opening = openings.find(
      ({ item, launched_at, automatic }) =>
        (!human || automatic !== true) &&
        launched_at >= since &&
        item.beads.includes(bead_id) &&
        (halt.operation_id === null
          ? halt.kind === 'verify_hold' &&
            item.row === bead_id &&
            item.summary.head === halt.head_sha
          : runs.includes(item.operation_id))
    );
    if (opening) {
      return {
        ...opening,
        ...(window?.opening_id === opening.opening_id
          ? { tmux_window: window.tmux_window }
          : {})
      };
    }
  }
  const own = Object.values(queue.interactive_sessions).find(
    (record) =>
      record.bead_id === bead_id &&
      !record.shared_kind &&
      record.launched_at >= since &&
      (!open || record.settled_at === null) &&
      (!human || record.automatic !== true) &&
      sameFailure(queue, record, halt, strict)
  );
  return own
    ? {
        opening_id: own.opening_id ?? null,
        launched_at: own.launched_at,
        tmux_window: own.tmux_window,
        automatic: own.automatic
      }
    : null;
}

/**
 * How the halt of a notice ended, or null while the notice still waits. Whoever
 * acts on a notice asks this again right before it changes anything.
 *
 * @param {Queue} queue
 * @param {HaltedNotice} notice
 * @param {{ foreign?: any, newer?: { halt?: Halt|null }|null }} [facts] - `newer`
 * is the last notice of the issue when that is another one.
 * @returns {HaltOutcome|null}
 */
export function noticeOutcome(queue, notice, { foreign, newer } = {}) {
  const { bead_id, halt, first_requested_at } = notice;
  if (notice.closed) {
    return notice.closed.reason;
  }
  if (!halt) {
    // A notice from before the marks were kept.
    return newer ? 'replaced' : stoppedNow(queue, bead_id) ? null : 'settled';
  }
  const outcome = haltOutcome(queue, bead_id, halt, foreign);
  if (
    outcome !== 'retried' &&
    haltConversation(queue, bead_id, halt, first_requested_at, { human: true })
  ) {
    return 'session';
  }
  // A stop told a second time is acted on by the later notice.
  return outcome ?? (newer?.halt?.kind === halt.kind ? 'replaced' : null);
}

/**
 * Why a halt cannot be run again now, or what running it again does. Null when
 * its card has no such button at all.
 *
 * @param {Queue} queue
 * @param {string} bead_id
 * @param {Halt} halt
 * @param {HaltFacts} facts
 * @returns {{ does: string }|{ refused: string }|null}
 */
function retryOf(queue, bead_id, halt, facts) {
  const stop = queue.cleanup_failed[bead_id];
  const row = queue.pr_wait.find((entry) => entry.bead_id === bead_id);
  const operation_id = haltOperation(queue, bead_id, halt);
  const operation =
    operation_id === null ? undefined : queue.repo_operations[operation_id];
  const target = { ...operation, operation_id };
  const no_deploy = queue.repo_ops_opt_out.deploy === true;
  const after_merge =
    halt.kind === 'cleanup' ||
    (halt.kind === 'seat' && operation?.verify_stage === 'post_merge');
  if (after_merge) {
    const handoff =
      foreignHandoffCauseOf(stop?.reason) ?? facts.foreign?.handoff ?? null;
    if (!cleanupRetryStands(stop, handoff) || !row?.merge_sha) {
      return null;
    }
    if (halt.operation_kind === 'deploy') {
      const refused = deployRetryRefusal(target, stop, no_deploy);
      return refused ? { refused } : { does: '같은 배포를 다시 실행합니다.' };
    }
    return {
      does:
        halt.operation_kind === 'verify'
          ? '같은 검사를 다시 실행합니다.'
          : halt.operation_kind === 'job'
            ? '같은 작업을 다시 실행합니다.'
            : '멈춘 정리를 다시 실행합니다.'
    };
  }
  switch (halt.kind) {
    case 'landing': {
      const refused = deployRetryRefusal(
        target,
        { deploy_operation_id: operation_id ?? undefined },
        no_deploy
      );
      return refused ? { refused } : { does: '같은 배포를 다시 실행합니다.' };
    }
    case 'verify_hold':
    case 'seat':
      if (!operation || operation.kind !== 'verify') {
        return null;
      }
      if (queue.repo_ops_opt_out.verify === true) {
        return {
          refused: '검증 제외 설정을 해제해야 다시 검사할 수 있습니다.'
        };
      }
      if (operation.execution_hold) {
        return { refused: '검사가 어떻게 끝났는지 확인하지 못했습니다.' };
      }
      if (
        ['queued', 'running', 'retry_pending'].includes(operation.state) ||
        queue.merge_queue.some((entry) => entry.bead_id === bead_id)
      ) {
        return { refused: RUNS_AGAIN };
      }
      if (halt.kind === 'seat') {
        return { does: '실행되지 못한 검사를 다시 접수합니다.' };
      }
      return operation.state === 'failed'
        ? {
            does:
              '같은 커밋의 검사를 새로 한 번 실행합니다.' +
              (queue.auto_merge
                ? ' 통과하면 평소처럼 머지와 배포로 이어집니다.'
                : '')
          }
        : null;
    default:
      return null;
  }
}

/**
 * What stands in the way of a run the halt itself would take, or null: a
 * discard that is not over, which running it again would give up, and an
 * earlier request for the same run that waits for its turn.
 *
 * @param {Queue} queue
 * @param {string} bead_id
 * @param {Halt} halt
 * @param {HaltFacts} facts
 * @returns {string|null}
 */
function retryHeld(queue, bead_id, halt, { asked_by }) {
  if (
    Object.values(queue.discard_operations).some(
      (row) => row.bead_id === bead_id && discardOperationActive(row)
    )
  ) {
    return '이 작업의 폐기가 끝나지 않아 다시 실행할 수 없습니다.';
  }
  const operation_id = haltOperation(queue, bead_id, halt);
  const waits = Object.values(queue.force_requests).some(
    ({ request_id, state, action, target, ...request }) =>
      state === 'queued' &&
      request_id !== asked_by &&
      (action === 'run' || action === 'resume') &&
      (request.bead_id === bead_id ||
        (operation_id !== null &&
          !!target.operation_id &&
          retryTipOf(queue.repo_operations, target.operation_id) ===
            operation_id))
  );
  return waits ? '먼저 누른 재시도가 차례를 기다리고 있습니다.' : null;
}

/**
 * What the card's own button sends for this halt (worker-force-api §3): the
 * cleanup of a merged row, the landing of a direct push, or the held check.
 *
 * @param {Queue} queue
 * @param {string} bead_id
 * @param {Halt} halt
 * @returns {{ target: import('./force/records.js').ForceTarget, action: 'run'|'resume' }}
 */
export function haltRetry(queue, bead_id, halt) {
  const operation_id = haltOperation(queue, bead_id, halt);
  if (halt.kind === 'landing') {
    return {
      target: {
        kind: 'attempt',
        attempt_id: latestAttempt(queue, bead_id)?.attempt_id
      },
      action: 'resume'
    };
  }
  return halt.kind === 'cleanup' ||
    operation_id === null ||
    queue.repo_operations[operation_id]?.verify_stage === 'post_merge'
    ? { target: { kind: 'cleanup', bead_id }, action: 'run' }
    : { target: { kind: 'repo_operation', operation_id }, action: 'run' };
}

/**
 * The same for a window that looks into the halt.
 *
 * @param {Queue} queue
 * @param {string} bead_id
 * @param {Halt} halt
 * @param {HaltFacts} facts
 * @returns {{ does: string }|{ refused: string }|null}
 */
function sessionOf(queue, bead_id, halt, { repo, foreign }) {
  if (halt.kind === 'stopped') {
    return stoppedSession(queue, bead_id);
  }
  if (['seat', 'manual', 'unconfirmed', 'other'].includes(halt.kind)) {
    return null;
  }
  const opening = failureOpening(queue, repo, bead_id, foreign ?? null);
  if (!opening.ok) {
    return { refused: NO_SESSION[opening.reason] ?? TARGET_UNKNOWN };
  }
  // The launcher opens on whatever stops the row now. Another failure of the
  // same issue is not this one.
  if (
    classKind(opening.failure.failure_class) !== halt.kind ||
    (opening.operation_id !== null &&
      opening.operation_id !== haltOperation(queue, bead_id, halt))
  ) {
    return { refused: TARGET_UNKNOWN };
  }
  return {
    does:
      '원인을 조사할 작업 창을 엽니다. ' +
      (opening.beads.length === 1
        ? '질문은 이 스레드에 올라옵니다.'
        : '질문은 작업 창에서 확인하세요.')
  };
}

/**
 * The window of an attempt that waits for a person: its own session, reopened.
 *
 * @param {Queue} queue
 * @param {string} bead_id
 * @returns {{ does: string }|{ refused: string }|null}
 */
function stoppedSession(queue, bead_id) {
  const attempt = latestAttempt(queue, bead_id);
  const detail = /** @type {any} */ (attempt?.cause_detail);
  if (
    !attempt ||
    (attempt.status === 'waiting'
      ? !detail?.recovery?.reason
      : !detail?.awaiting_user)
  ) {
    return null;
  }
  const open = Object.values(queue.interactive_sessions).some(
    (record) => record.bead_id === bead_id && record.settled_at === null
  );
  // A window the Worker itself keeps for the question is entered again from its
  // card, never opened a second time.
  return open ||
    (attempt.continuity &&
      (attempt.hub_phase === 'live' ||
        attempt.continuity.phase === 'conversation'))
    ? { refused: NO_SESSION.already_running }
    : {
        does: '원래 대화를 작업 창에서 다시 엽니다. 질문은 이 스레드에 올라옵니다.'
      };
}

/**
 * What takes the actions of an issue away as a whole, or null.
 *
 * @param {Queue} queue
 * @param {string} bead_id
 * @param {HaltFacts} facts
 * @returns {string|null}
 */
function held(queue, bead_id, { human_wait, owner_refusal }) {
  if (human_wait) {
    return '사람 답을 기다리는 보류가 걸려 있어 먼저 풀어야 합니다.';
  }
  if (owner_refusal) {
    return owner_refusal === 'session_owned'
      ? '다른 세션이 이 이슈를 맡고 있습니다.'
      : '이 이슈를 맡은 세션이 있는지 확인하지 못했습니다.';
  }
  const taken = Object.values(queue.interactive_sessions).some(
    (record) =>
      record.bead_id === bead_id &&
      record.settled_at === null &&
      conversationHoldsOutcome(record)
  );
  return taken ? '열린 대화가 이 작업의 마무리를 맡고 있습니다.' : null;
}

/**
 * The wait that ends without anyone, as what then happens, or null.
 *
 * @param {Queue} queue
 * @param {string} bead_id
 * @param {Halt} halt
 * @returns {string|null}
 */
function selfEnding(queue, bead_id, halt) {
  if (
    halt.kind === 'verify_hold' &&
    queue.completion_intents[bead_id]?.phase === 'waiting_followup'
  ) {
    return '연결된 수정이 반영되면 자동으로 다시 검사합니다.';
  }
  const detail = /** @type {any} */ (latestAttempt(queue, bead_id))
    ?.cause_detail;
  const reason =
    halt.code === 'usage_limit' ? halt.code : detail?.recovery?.reason;
  return halt.kind === 'stopped' && Object.hasOwn(SELF_ENDING, String(reason))
    ? SELF_ENDING[String(reason)]
    : null;
}

/**
 * The actions a standing halt can take now, by the conditions its card draws
 * the same buttons with. `note` says why one of them is missing and `next` what
 * happens or what to do when there is none.
 *
 * @param {Queue} queue
 * @param {string} bead_id
 * @param {Halt} halt
 * @param {HaltFacts} facts
 * @returns {HaltOffer}
 */
export function haltActions(queue, bead_id, halt, facts) {
  const ends = selfEnding(queue, bead_id, halt);
  if (ends) {
    return { actions: [], note: null, next: ends };
  }
  const run = retryOf(queue, bead_id, halt, facts);
  const waits =
    run && 'does' in run ? retryHeld(queue, bead_id, halt, facts) : null;
  const retry = waits === null ? run : { refused: waits };
  const session = sessionOf(queue, bead_id, halt, facts);
  /** @type {HaltAction[]} */
  const actions = [];
  /** @type {string[]} */
  const notes = [];
  if (retry && 'does' in retry) {
    actions.push({
      id: RETRY,
      label: HALT_LABELS[RETRY],
      description: retry.does
    });
  } else if (retry) {
    notes.push(retry.refused);
  }
  if (session && 'does' in session) {
    actions.push({
      id: SESSION,
      label: HALT_LABELS[SESSION],
      description: session.does
    });
  } else if (session) {
    notes.push(session.refused);
  }
  const reason = actions.length > 0 ? held(queue, bead_id, facts) : null;
  if (reason) {
    return { actions: [], note: reason, next: LOOK_AT_ISSUE };
  }
  return {
    actions,
    note: notes.length > 0 ? notes.join(' ') : null,
    next:
      actions.length > 0
        ? null
        : halt.kind === 'manual' || halt.kind === 'unconfirmed'
          ? LOOK_AT_OPERATIONS
          : LOOK_AT_ISSUE
  };
}

/**
 * Which step stopped, in one sentence.
 *
 * @param {Halt} halt
 * @returns {string}
 */
function titleOf({ kind, operation_kind, code }) {
  switch (kind) {
    case 'cleanup':
      return operation_kind === 'deploy'
        ? '머지 후 배포가 실패했습니다.'
        : operation_kind === 'job'
          ? '머지 후 일회성 작업이 실패했습니다.'
          : failureCauseSentence(
              operation_kind === 'verify' ? 'verify_red' : 'cleanup_failed'
            );
    case 'landing':
      return '반영 후 배포가 실패했습니다.';
    case 'verify_hold':
      return failureCauseSentence('pre_merge_hold');
    case 'seat':
      return failureCauseSentence(SEAT_WAIT_EXPIRED);
    case 'terminal':
      return '머지하지 못하고 멈췄습니다.';
    case 'discard':
      return '작업 폐기가 실패했습니다.';
    case 'stale_residue':
      return '이전 실행이 남긴 작업을 정리하지 못했습니다.';
    case 'foreign_handoff':
      return failureCauseSentence('foreign_handoff');
    case 'stopped':
      return code === 'usage_limit'
        ? '사용 한도에 걸려 멈췄습니다.'
        : '사람의 답을 기다리며 멈췄습니다.';
    case 'unconfirmed':
      return '배포 결과를 확인하지 못했습니다.';
    case 'manual':
      return operation_kind === 'verify'
        ? '수동 검증이 실패했습니다.'
        : '수동 배포가 실패했습니다.';
    default:
      return known(code) ?? '조치를 기다리며 멈췄습니다.';
  }
}

/** What a notice says first when the halt before it had ended by a retry. */
export const AFTER_RETRY = Object.freeze({
  same: '재시도했지만 같은 이유로 다시 실패했습니다.',
  other: '재시도했지만 다른 이유로 멈췄습니다.'
});

/**
 * How a halt that follows a retried one compares with it, or null when it is
 * not the retry that stopped again: an attempt that waited for a person only
 * went on, and a check before the merge that passed, or whose commit was
 * replaced, has nothing to do with a later stop.
 *
 * @param {Queue} queue
 * @param {Halt} before
 * @param {Halt} halt
 * @returns {'same'|'other'|null}
 */
export function afterRetry(queue, before, halt) {
  const { kind, operation_id, head_sha } = before;
  const operations = queue.repo_operations;
  const before_merge =
    kind === 'verify_hold' ||
    (kind === 'seat' &&
      operations[operation_id ?? '']?.verify_stage === 'pre_merge');
  if (
    kind === 'stopped' ||
    (before_merge &&
      (halt.head_sha !== head_sha ||
        passedPersonRerun(operations, before) !== null))
  ) {
    return null;
  }
  return before.code === halt.code && before.cause === halt.cause
    ? 'same'
    : 'other';
}

/**
 * What one notice says now, for whoever shows its actions.
 *
 * @param {Queue} queue
 * @param {HaltedNotice} notice
 * @param {HaltFacts & { newer?: { halt?: Halt|null }|null }} facts
 */
export function noticeView(queue, notice, facts) {
  const { halt, bead_id } = notice;
  const outcome = noticeOutcome(queue, notice, facts);
  const said = {
    version: /** @type {const} */ (1),
    key: notice.key,
    title: clip(
      halt
        ? titleOf(halt)
        : (known(notice.input?.reason) ?? '조치를 기다리며 멈췄습니다.')
    ),
    cause: halt?.cause ?? null
  };
  if (outcome !== null) {
    return {
      ...said,
      state: /** @type {const} */ ('closed'),
      outcome,
      note: null,
      next: null,
      actions: /** @type {HaltAction[]} */ ([])
    };
  }
  const offer = halt
    ? haltActions(queue, bead_id, halt, facts)
    : { actions: [], note: null, next: LOOK_AT_ISSUE };
  const note = [
    notice.after_retry ? AFTER_RETRY[notice.after_retry] : null,
    offer.note
  ].filter(Boolean);
  return {
    ...said,
    state: /** @type {const} */ ('open'),
    note: note.length > 0 ? clip(note.join(' ')) : null,
    next: offer.next,
    actions: offer.actions
  };
}
