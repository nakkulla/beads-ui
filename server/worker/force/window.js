/**
 * What the 강제 조작 창 shows (worker-force-api spec §4): the operations of the
 * exit table one row can take right now, and the targets that have no row to
 * open a window from. Both lists are made here; the screen only draws them.
 *
 * @import { Attempt, Queue } from '../queue-store.js'
 * @import { PrObservationEntry } from '../pr-observations.js'
 * @import { WaitRecord } from '../external-wait/store.js'
 * @import { ForceAction } from './exits.js'
 * @import { ForcePin, ForceTarget, ForceWaiting } from './records.js'
 */
import {
  activeAttemptStates,
  isImplementationAttempt
} from '../../../app/utils/active-attempts.js';
import {
  FAILURE_SENTENCES,
  SEAT_WAIT_EXPIRED
} from '../../../app/utils/failure-sentences.js';
import { discardOperationActive } from '../discard-phase.js';
import { observedReviewReceiptState } from '../merge-gate.js';
import { forceTargetSeen } from '../queue-actions.js';
import { heldForSeat, heldWithoutBead } from '../queue-store.js';
import { isBeadlessRowKey, repoOperationRowKey } from '../resolve-session.js';
import { cleanupStepOf, executionScope, liveExecutions } from './executions.js';
import { coveredActions, forceExit, operationTakes } from './exits.js';
import { currentOperation } from './repo-operations.js';
import { attemptsOf, startable, waitingSeat } from './targets.js';

/**
 * What a row, or a line of the leftovers, stands for.
 *
 * @typedef {{ kind: 'bead', bead_id: string }|{ kind: 'repo_operation', operation_id: string }|{ kind: 'provider_hold', runner: string, target_id?: string }} ForceSubject
 */

/**
 * One operation the window offers.
 *
 * @typedef {Object} ForceOption
 * @property {ForceTarget} target
 * @property {ForceAction} action
 * @property {string} label
 * @property {string} description
 * @property {string} about - Which record of the row it works on.
 * @property {ForcePin} [pin] - The PR and commit the request must name.
 * @property {string} [seen] - Which record of that name this is. The click
 * sends it back as it is (`forceTargetSeen`).
 * @property {ForceWaiting[]} live - Runs it would stand behind. Empty when
 * nothing runs, and then there is nothing to end.
 */

/**
 * @typedef {{ subject: ForceSubject, title: string, detail: string }} ForceLeftover
 */

/**
 * @typedef {Object} ForceWindowFacts
 * @property {string} workspace
 * @property {Queue} queue
 * @property {any} att - The workspace attachment, or null.
 * @property {(bead_id: string) => PrObservationEntry|null} observation
 * @property {string[]} external_prs - Beads whose PR row has no queue record.
 * @property {WaitRecord[]} waits
 */

/** Statuses whose record holds nothing any more. */
const OVER = new Set(['done', 'discarded', 'superseded']);
const LIVE_WAITS = new Set(['hold', 'detached', 'completing']);

/** @type {Readonly<Record<string, string>>} */
const ATTEMPT_WORDS = Object.freeze({
  pending: '준비 중',
  running: '실행 중',
  paused: '일시정지',
  retry_wait: '재시도 대기',
  waiting: '대기',
  parked: '확인 필요',
  failed: '실패',
  orphaned: '연결 끊김',
  stopped: '멈춤'
});
/** @type {Readonly<Record<string, string>>} */
const OPERATION_WORDS = Object.freeze({
  verify: '검증',
  deploy: '배포',
  job: '일회성 작업'
});
/** @type {Readonly<Record<string, string>>} */
const OPERATION_STATES = Object.freeze({
  queued: '대기',
  running: '실행 중',
  retry_pending: '재시도 대기',
  succeeded: '통과',
  failed: '실패',
  cancelled: '취소됨'
});
/** @type {Readonly<Record<string, string>>} */
const CONVERSATION_WORDS = Object.freeze({
  resolve: '해결 대화',
  inquiry: '문의 대화',
  external_resume: '외부 작업 재개 대화',
  session_lane: '세션 레인 창',
  spec_authoring: '스펙 작성 대화'
});
/** @type {Readonly<Record<string, string>>} */
const HOLD_WORDS = Object.freeze({
  outage: '서비스 장애',
  usage_limit: '사용량 한도'
});

/**
 * @param {ForceWindowFacts} facts
 * @param {string} about
 * @param {ForceTarget} target
 * @param {ReadonlyArray<ForceAction>|null} actions
 * @param {{ pin?: ForcePin, operation_id?: string }} [extra] - `operation_id`
 * is the operation a Bead-scoped request is about.
 * @returns {ForceOption[]}
 */
function offer(facts, about, target, actions, extra = {}) {
  return (actions ?? []).flatMap((action) => {
    const exit = forceExit(target.kind, action);
    if (!exit || exit.ui === false || (exit.pin && !extra.pin)) {
      return [];
    }
    const seen = forceTargetSeen(
      facts.queue,
      target,
      facts.waits.find((wait) => wait.wait_id === target.wait_id)
    );
    const scope = executionScope(facts, {
      kind: target.kind,
      action,
      bead_id: target.bead_id,
      operation_id: extra.operation_id ?? target.operation_id
    });
    return [
      {
        target,
        action,
        label: exit.label,
        description: exit.description,
        about,
        ...(exit.pin ? { pin: extra.pin } : {}),
        ...(seen === null ? {} : { seen }),
        live: scope ? liveExecutions(facts.att, facts.queue, scope) : []
      }
    ];
  });
}

/**
 * The attempts of a Bead that still hold something: every one that has not
 * ended, and the newest implementation when it ended without a finish.
 *
 * @param {Queue} queue
 * @param {string} bead_id
 * @returns {{ attempt: Attempt, leaf: boolean }[]}
 */
function openAttempts(queue, bead_id) {
  const attempts = attemptsOf(queue, bead_id);
  const continued = new Set(attempts.map((attempt) => attempt.resumed_from));
  const latest = attempts.filter(isImplementationAttempt).at(-1);
  const done_at = queue.done.find((row) => row.bead_id === bead_id)?.added_at;
  return attempts
    .filter((attempt) => {
      const status = String(attempt.status);
      const ended = ['failed', 'orphaned', 'stopped'].includes(status);
      const finished_after =
        ended &&
        typeof done_at === 'number' &&
        done_at >= (attempt.finished_at ?? 0);
      return (
        !OVER.has(status) && (!ended || attempt === latest) && !finished_after
      );
    })
    .map((attempt) => ({
      attempt,
      leaf:
        !continued.has(attempt.attempt_id) && isImplementationAttempt(attempt)
    }))
    .reverse();
}

/**
 * Whether the operation still matters to this Bead: it has not ended, nobody
 * confirmed its end, it never got a seat, or the Bead stopped on its result.
 *
 * @param {Queue} queue
 * @param {string} bead_id
 */
function operationsOf(queue, bead_id) {
  const stop = queue.cleanup_failed[bead_id];
  const stopped = [stop?.deploy_operation_id, stop?.verify_operation_id]
    .filter((id) => typeof id === 'string')
    .map((id) => currentOperation(queue, String(id)));
  return Object.entries(queue.repo_operations).filter(
    ([operation_id, operation]) =>
      !operation.superseded_by &&
      operation.subjects.some((subject) => subject.bead_id === bead_id) &&
      (['queued', 'running', 'retry_pending'].includes(operation.state) ||
        !!operation.execution_hold ||
        heldForSeat(operation) ||
        stopped.includes(operation_id))
  );
}

/**
 * @param {string} operation_id
 * @param {import('../queue-store.js').RepoOperation} operation
 */
function operationName(operation_id, operation) {
  return [
    `${OPERATION_WORDS[operation.kind] ?? operation.kind} ${operation_id.slice(0, 8)}`,
    heldForSeat(operation)
      ? FAILURE_SENTENCES[SEAT_WAIT_EXPIRED]
      : (OPERATION_STATES[operation.state] ?? operation.state)
  ].join(' · ');
}

/**
 * @param {ForceWindowFacts} facts
 * @param {string} bead_id
 * @returns {ForceOption[]}
 */
function pullRequestOptions(facts, bead_id) {
  const { queue } = facts;
  const row = queue.pr_wait.find((entry) => entry.bead_id === bead_id);
  const waiting = queue.merge_queue.find((entry) => entry.bead_id === bead_id);
  if (!row && !waiting && !facts.external_prs.includes(bead_id)) {
    return [];
  }
  const observed = facts.observation(bead_id);
  const pr = observed?.pr ?? null;
  const merged = !!row?.merge_sha || pr?.state === 'MERGED';
  const pin =
    pr?.number && pr.head_sha
      ? { pr_number: pr.number, head_sha: pr.head_sha }
      : undefined;
  const about = pr?.number ? `PR #${pr.number}` : 'PR 대기 행';
  return [
    ...offer(
      facts,
      about,
      { kind: 'pr_wait', bead_id },
      merged ? ['settle', 'remove'] : ['merge', 'settle', 'remove'],
      { pin }
    ),
    ...(merged
      ? []
      : offer(
          facts,
          about,
          { kind: 'review_hold', bead_id },
          coveredActions('review_hold', waiting?.hold?.reason) ??
            coveredActions(
              'review_hold',
              `review_receipt_${observedReviewReceiptState(observed)}`
            ),
          { pin }
        )),
    ...(merged || queue.cleanup_failed[bead_id]
      ? offer(
          facts,
          '병합 뒤 정리',
          { kind: 'cleanup', bead_id },
          coveredActions('cleanup_step', cleanupStepOf(queue, bead_id)) ?? [
            'run',
            'skip'
          ]
        )
      : [])
  ];
}

/**
 * Everything a person can force on one Bead, whichever row it stands on.
 *
 * @param {ForceWindowFacts} facts
 * @param {string} bead_id
 * @returns {ForceOption[]}
 */
function beadOptions(facts, bead_id) {
  const { queue } = facts;
  const attempts = openAttempts(queue, bead_id);
  const seat = waitingSeat(queue, bead_id);
  const own = new Set(attempts.map(({ attempt }) => attempt.attempt_id));
  const mark = queue.process_unconfirmed[bead_id];
  const unconfirmed = mark && queue.attempts[mark.attempt_id] ? mark : null;
  const options = [
    ...attempts.flatMap(({ attempt, leaf }) =>
      offer(
        facts,
        `시도 ${attempt.attempt_id} · ${ATTEMPT_WORDS[String(attempt.status)] ?? attempt.status}`,
        { kind: 'attempt', attempt_id: attempt.attempt_id },
        leaf
          ? (coveredActions('attempt_status', attempt.status) ?? []).filter(
              (action) =>
                action !== 'end' ||
                attempt.status !== 'stopped' ||
                unconfirmed?.attempt_id === attempt.attempt_id
            )
          : ['end']
      )
    ),
    // A closed attempt whose process nobody could confirm gone: look again, or
    // take it on and start.
    ...(unconfirmed && !own.has(unconfirmed.attempt_id)
      ? offer(
          facts,
          `시도 ${unconfirmed.attempt_id} · 종료 미확인`,
          { kind: 'attempt', attempt_id: unconfirmed.attempt_id },
          ['end']
        )
      : []),
    ...(startable(queue, bead_id)
      ? offer(
          facts,
          seat ? '대기 자리' : '종료 미확인으로 막힌 실행',
          { kind: 'queue_entry', bead_id },
          seat ? ['start', 'remove'] : ['start']
        )
      : []),
    ...((seat && queue.admission[bead_id]?.reason === 'prerequisite_unmet') ||
    attempts.some(
      ({ attempt }) =>
        attempt.status === 'waiting' && attempt.cause === 'prerequisite_unmet'
    )
      ? offer(facts, '선행 작업', { kind: 'prerequisite', bead_id }, ['skip'])
      : []),
    ...Object.entries(queue.provider_hold).flatMap(([runner, hold]) =>
      hold.targets
        .filter((target) => target.attempt_ids.some((id) => own.has(id)))
        .flatMap((target) => holdOptions(facts, runner, target))
    ),
    ...pullRequestOptions(facts, bead_id),
    ...operationsOf(queue, bead_id).flatMap(([operation_id, operation]) =>
      operationOptions(facts, operation_id, operation, bead_id)
    ),
    ...Object.values(queue.discard_operations)
      .filter(
        (item) => item.bead_id === bead_id && discardOperationActive(item)
      )
      .flatMap((item) =>
        offer(
          facts,
          `폐기 · ${item.phase}`,
          { kind: 'discard', operation_id: item.operation_id },
          coveredActions('discard_phase', item.phase)
        )
      ),
    ...conversationOptions(facts, bead_id),
    ...facts.waits
      .filter((wait) => wait.bead_id === bead_id && LIVE_WAITS.has(wait.stage))
      .flatMap((wait) =>
        offer(
          facts,
          `외부 작업 ${wait.wait_id}`,
          { kind: 'external_wait', wait_id: wait.wait_id },
          coveredActions('external_wait_stage', wait.stage)
        )
      )
  ];
  return options.length > 0 || hasRecord(queue, bead_id)
    ? [
        ...options,
        ...offer(facts, '이 Bead 전체', { kind: 'bead', bead_id }, ['clear'])
      ]
    : [];
}

/**
 * @param {Queue} queue
 * @param {string} bead_id
 */
function hasRecord(queue, bead_id) {
  return (
    attemptsOf(queue, bead_id).length > 0 ||
    Object.hasOwn(queue.process_unconfirmed, bead_id) ||
    Object.values(queue.repo_operations).some((operation) =>
      operation.subjects.some((subject) => subject.bead_id === bead_id)
    )
  );
}

/**
 * @param {ForceWindowFacts} facts
 * @param {string} runner
 * @param {{ target_id?: string, kind: string, account?: string|null }} target
 */
function holdOptions(facts, runner, target) {
  return offer(
    facts,
    holdName(runner, target),
    {
      kind: 'provider_hold',
      runner,
      ...(target.target_id ? { target_id: target.target_id } : {})
    },
    coveredActions('provider_hold_kind', target.kind)
  );
}

/**
 * @param {string} runner
 * @param {{ kind: string, account?: string|null }} target
 */
function holdName(runner, target) {
  return [runner, HOLD_WORDS[target.kind] ?? target.kind, target.account]
    .filter(Boolean)
    .join(' · ');
}

/**
 * @param {ForceWindowFacts} facts
 * @param {string} row - A Bead, or the row key of a repository operation.
 */
function conversationOptions(facts, row) {
  return Object.entries(facts.queue.interactive_sessions)
    .filter(
      ([, record]) => record.settled_at === null && record.bead_id === row
    )
    .flatMap(([key, record]) =>
      offer(
        facts,
        CONVERSATION_WORDS[record.kind] ?? record.kind,
        { kind: 'conversation', conversation_key: key },
        coveredActions('conversation_kind', record.kind)
      )
    );
}

/**
 * The operations of one repository operation. With `bead_id` the results are
 * the Bead's own, so another Bead on the same operation keeps its link.
 *
 * @param {ForceWindowFacts} facts
 * @param {string} operation_id
 * @param {import('../queue-store.js').RepoOperation} operation
 * @param {string|null} bead_id
 */
function operationOptions(facts, operation_id, operation, bead_id) {
  const about = operationName(operation_id, operation);
  const actions = (
    coveredActions('repo_operation_state', operation.state) ?? []
  ).filter((action) => operationTakes(operation, action));
  const results = new Set(['pass', 'fail', 'skip']);
  return bead_id === null
    ? offer(facts, about, { kind: 'repo_operation', operation_id }, actions)
    : [
        ...offer(
          facts,
          about,
          { kind: 'bead', bead_id, operation_id },
          actions.filter((action) => results.has(action))
        ),
        ...offer(
          facts,
          about,
          { kind: 'repo_operation', operation_id },
          actions.filter((action) => !results.has(action))
        )
      ];
}

/**
 * @param {ForceWindowFacts} facts
 * @param {string} named
 */
function repoOperationOptions(facts, named) {
  const { queue } = facts;
  const operation_id = currentOperation(queue, named) ?? named;
  const operation = queue.repo_operations[operation_id];
  const request = queue.manual_deploy_requests.find(
    (row) => row.operation_id === named
  );
  return [
    ...(operation
      ? operationOptions(facts, operation_id, operation, null)
      : request
        ? offer(
            facts,
            '배포 요청',
            { kind: 'repo_operation', operation_id: named },
            request.failure || request.cancelled_at !== undefined
              ? ['run']
              : ['run', 'cancel']
          )
        : []),
    ...conversationOptions(facts, repoOperationRowKey(operation_id))
  ];
}

/**
 * What the window shows of one workspace: the operations of one row, or
 * without a subject the targets no row is drawn for.
 *
 * @param {{ workspace: string, runtime: any, att: any }} where
 * @param {ForceSubject|null} subject
 * @returns {{ revision: number, options: ForceOption[], leftovers: ForceLeftover[] }}
 */
export function forceWindow({ workspace, runtime, att }, subject) {
  /** @type {Queue} */
  const queue = runtime.queueStore.snapshot(workspace);
  /** @type {ForceWindowFacts} */
  const facts = {
    workspace,
    queue,
    att,
    observation: (bead_id) => runtime.prObservations.get(workspace, bead_id),
    external_prs: runtime.externalPrs
      .list(workspace)
      .map((/** @type {{ bead_id: string }} */ row) => row.bead_id),
    waits: runtime.externalWaitStore.list(workspace)
  };
  return {
    revision: queue.revision,
    options: subject ? optionsOf(facts, subject) : [],
    leftovers: subject ? [] : leftoversOf(facts)
  };
}

/**
 * The operations the window offers for one row.
 *
 * @param {ForceWindowFacts} facts
 * @param {ForceSubject} subject
 * @returns {ForceOption[]}
 */
function optionsOf(facts, subject) {
  switch (subject.kind) {
    case 'bead':
      return beadOptions(facts, subject.bead_id);
    case 'repo_operation':
      return repoOperationOptions(facts, subject.operation_id);
    case 'provider_hold':
      return (facts.queue.provider_hold[subject.runner]?.targets ?? [])
        .filter((target) => target.target_id === subject.target_id)
        .flatMap((target) => holdOptions(facts, subject.runner, target));
    default:
      return [];
  }
}

/**
 * The Beads some row of the console already draws: a seat, a PR 대기 row, or a
 * tile of the 실행중 lane.
 *
 * @param {ForceWindowFacts} facts
 * @returns {Set<string>}
 */
function drawnBeads(facts) {
  const { queue } = facts;
  const done_at = new Map(queue.done.map((row) => [row.bead_id, row.added_at]));
  const { winners, yielded_bead_ids } = activeAttemptStates(
    queue.attempts,
    done_at
  );
  const held = Object.values(queue.attempts).filter(
    (attempt) =>
      ['parked', 'retry_wait', 'waiting'].includes(String(attempt.status)) &&
      isImplementationAttempt(attempt) &&
      typeof attempt.dismissed_at !== 'number'
  );
  return new Set([
    ...queue.queue.map((entry) => entry.bead_id),
    ...queue.serial_lanes.flatMap((lane) =>
      lane.entries.map((entry) => entry.bead_id)
    ),
    ...queue.pr_wait.map((row) => row.bead_id),
    ...facts.external_prs,
    ...winners.keys(),
    ...yielded_bead_ids,
    ...held.map((attempt) => attempt.bead_id)
  ]);
}

/**
 * The targets no row is drawn for: Beads that left only records behind,
 * provider holds no run is attached to, held runs no Bead is on any more, and
 * forced requests that still wait for their turn.
 *
 * @param {ForceWindowFacts} facts
 * @returns {ForceLeftover[]}
 */
function leftoversOf(facts) {
  const { queue } = facts;
  const drawn = drawnBeads(facts);
  /** @type {Map<string, string[]>} */
  const records = new Map();
  /**
   * @param {string} bead_id
   * @param {string} what
   */
  const add = (bead_id, what) => {
    if (bead_id && !drawn.has(bead_id)) {
      records.set(bead_id, [...(records.get(bead_id) ?? []), what]);
    }
  };
  for (const bead_id of new Set(
    Object.values(queue.attempts).map((attempt) => attempt.bead_id)
  )) {
    for (const { attempt } of openAttempts(queue, bead_id)) {
      if (attempt.status !== 'stopped') {
        add(
          bead_id,
          `시도 ${ATTEMPT_WORDS[String(attempt.status)] ?? attempt.status}`
        );
      }
    }
  }
  for (const entry of queue.merge_queue) {
    add(entry.bead_id, '머지 대기열');
  }
  for (const bead_id of Object.keys(queue.cleanup_failed)) {
    add(bead_id, '멈춘 정리');
  }
  for (const item of Object.values(queue.discard_operations)) {
    if (discardOperationActive(item)) {
      add(item.bead_id, '폐기');
    }
  }
  for (const record of Object.values(queue.interactive_sessions)) {
    // A spec-authoring window stands on its candidate card, a Bead-less one on
    // the timeline row it was opened from.
    if (
      record.settled_at === null &&
      record.kind !== 'spec_authoring' &&
      !isBeadlessRowKey(record.bead_id)
    ) {
      add(record.bead_id, CONVERSATION_WORDS[record.kind] ?? record.kind);
    }
  }
  for (const wait of facts.waits) {
    if (LIVE_WAITS.has(wait.stage)) {
      add(wait.bead_id, '외부 작업');
    }
  }
  for (const bead_id of Object.keys(queue.process_unconfirmed)) {
    add(bead_id, '종료를 확인하지 못한 프로세스');
  }
  return [
    ...[...records].map(([bead_id, what]) => ({
      subject: /** @type {ForceSubject} */ ({ kind: 'bead', bead_id }),
      title: bead_id,
      detail: [...new Set(what)].join(' · ')
    })),
    ...Object.entries(queue.provider_hold).flatMap(([runner, hold]) =>
      hold.targets
        .filter((target) => target.attempt_ids.length === 0)
        .map((target) => ({
          subject: /** @type {ForceSubject} */ ({
            kind: 'provider_hold',
            runner,
            ...(target.target_id ? { target_id: target.target_id } : {})
          }),
          title: `공급자 보류 · ${runner}`,
          detail: holdName(runner, target)
        }))
    ),
    // Its card shows no Bead and goes with the older ones, and until a person
    // or the process itself ends it nothing else runs here.
    ...Object.entries(queue.repo_operations)
      .filter(([, operation]) => heldWithoutBead(operation))
      .map(([operation_id, operation]) => ({
        subject: /** @type {ForceSubject} */ ({
          kind: 'repo_operation',
          operation_id
        }),
        title: operationName(operation_id, operation),
        detail: '종료 미확인 · 뒤의 실행을 막습니다'
      })),
    ...queuedRequests(queue)
  ];
}

/**
 * @param {Queue} queue
 * @returns {ForceLeftover[]}
 */
function queuedRequests(queue) {
  return Object.values(queue.force_requests).flatMap((record) => {
    const { target, waiting_for } = record;
    if (record.state !== 'queued') {
      return [];
    }
    const bead_id =
      target.bead_id ??
      queue.attempts[target.attempt_id ?? '']?.bead_id ??
      null;
    /** @type {ForceSubject|null} */
    const subject =
      target.kind === 'repo_operation' && target.operation_id
        ? { kind: 'repo_operation', operation_id: target.operation_id }
        : bead_id
          ? { kind: 'bead', bead_id }
          : null;
    return subject
      ? [
          {
            subject,
            title: `기다리는 강제 요청 · ${forceExit(target.kind, record.action)?.label ?? record.action}`,
            detail: [
              bead_id ?? target.operation_id,
              waiting_for &&
                `${OPERATION_WORDS[waiting_for.kind] ?? waiting_for.kind} ${waiting_for.own ? '차례를 기다립니다' : '뒤에 섰습니다'}`
            ]
              .filter(Boolean)
              .join(' · ')
          }
        ]
      : [];
  });
}

/**
 * Read the subject a window was opened for, or null when it names nothing.
 *
 * @param {any} value
 * @returns {ForceSubject|null}
 */
export function parseForceSubject(value) {
  /** @param {unknown} text */
  const named = (text) =>
    typeof text === 'string' && text.trim().length > 0 && text.length <= 200;
  if (value?.kind === 'bead' && named(value.bead_id)) {
    return { kind: 'bead', bead_id: value.bead_id.trim() };
  }
  if (value?.kind === 'repo_operation' && named(value.operation_id)) {
    return { kind: 'repo_operation', operation_id: value.operation_id };
  }
  if (value?.kind === 'provider_hold' && named(value.runner)) {
    return {
      kind: 'provider_hold',
      runner: value.runner,
      ...(named(value.target_id) ? { target_id: value.target_id } : {})
    };
  }
  return null;
}
