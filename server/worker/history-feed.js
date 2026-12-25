/**
 * One writer per attached workspace, like the bead timeline. Sequence is
 * assigned on arrival, including for facts recovered from older timelines.
 *
 * @import {Queue, Attempt, QueueEntry} from './queue-store.js'
 * @import {RequestOrigin} from './request-origin.js'
 * @import {TimelineEvent, TimelineAppendInput} from './bead-timeline.js'
 */
import { createHash } from 'node:crypto';
import node_fs from 'node:fs';
import path from 'node:path';
import { setImmediate as yieldTurn } from 'node:timers/promises';
import { latestImplementationAttempts } from '../../app/utils/active-attempts.js';
import { SEAT_WAIT_EXPIRED } from '../../app/utils/failure-sentences.js';
import { debug } from '../logging.js';
import { TIMELINE_KINDS, createBeadTimeline } from './bead-timeline.js';
import { historyCause } from './halt-actions.js';
import { normalizeRequestOrigin, pendingRequestIds } from './request-origin.js';
import {
  beadTimelinePath,
  beadsRootDir,
  historyFeedPath,
  workspaceSlug
} from './state-paths.js';

const log = debug('worker:history-feed');
const MAX_BEADS = 24;
const MAX_RECOVERED = 100;

/**
 * @typedef {ReturnType<typeof createBeadTimeline>} Timeline
 * @typedef {ReturnType<typeof import('./notify.js').createNotifier>} Notifier
 * @typedef {{related_bead_id?:string, pr_url?:string|null, operation_id?:string, report_ref?:string, notice_key?:string,action_id?:string,progress_id?:string,failure_id?:string,issue_ids?:string[],public_reason?:string}} References
 * @typedef {{source_event_id:string, bead_id?:string|null, operation?:string|null, attempt_id?:string|null, parent_attempt_id?:string|null, at?:number, kind:string, state?:string, reason?:string|null, refs?:References, request_origin?:RequestOrigin|null, final_notice?:boolean,window_id?:string,session_id?:string,generation?:number,call_id?:string,force?:import('./bead-timeline.js').TimelineForce}} Fact
 * @typedef {ReturnType<typeof project>} Event
 */

/** @type {Record<string,string>} */
const LABELS = {
  dispatched: '실행 시작',
  attempt_failed: '실행 실패',
  attempt_retry: '재시도',
  session_ended: '세션 종료',
  repair_handoff: '수정 인계',
  queue_resume: '작업 재개',
  queue_hold: '작업 보류',
  waiting: '조건 대기',
  deploy_wait: '배포 대기',
  awaiting_user: '응답 대기',
  needs_human: '확인 필요',
  notice_request: '개입 요청',
  notice_owner: '알림 소유 확정',
  notice_closed: '조치 대기 종료',
  wait_notified: '대기 알림',
  interactive_session: '대화 상태 변경',
  landing_step: '직접 반영 단계',
  merge_step: '머지 단계',
  operation_failed: '저장소 작업 실패',
  operation_recovery: '저장소 작업 복구',
  pr_wait: 'PR 대기',
  merged: '머지 확인',
  verify_succeeded: '검증 통과',
  deploy_succeeded: '배포 조건 충족',
  job_succeeded: '작업 통과',
  operation_cancelled: '저장소 작업 취소',
  completed: '완료',
  no_change: '무변경 종료',
  discarded: '폐기',
  cancelled: '취소',
  settled: '머지 후 기록 정리',
  force_request: '강제 요청'
};

/** @param {unknown} value */
function token(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,256}$/.test(value)
    ? value
    : null;
}

/** The kinds whose readers know a notice by its number. */
const NOTICE_KINDS = new Set([
  'notice_request',
  'notice_owner',
  'notice_closed'
]);

/**
 * Without its number the hub would end every open notice of the issue, so a
 * closed notice that lost it is never written.
 *
 * @param {Fact} fact
 */
function closesUnnamedNotice(fact) {
  return fact.kind === 'notice_closed' && !token(fact.refs?.notice_key);
}

/**
 * Some timeline producers use a path or a notification key as the suffix.
 * Keep an opaque, replayable identity for those events.
 *
 * @param {string} id
 */
function sourceId(id) {
  return token(id) && !/^(wait_notified:|.*:branch_cleanup:)/.test(id)
    ? id
    : 'sha256:' + createHash('sha256').update(id).digest('hex');
}

/**
 * What one repository-level forced request did (worker-force-api §5). The
 * reason is the one line its caller typed for this record, and the notes are
 * the lines the force handler itself wrote, so both are kept; everything else
 * is a code.
 *
 * @param {unknown} value
 * @returns {{ force?: import('./bead-timeline.js').TimelineForce }}
 */
function forceFields(value) {
  const input = /** @type {any} */ (value);
  if (!input || !token(input.request_id) || !token(input.action)) {
    return {};
  }
  const notes = (Array.isArray(input.notes) ? input.notes : []).map(
    (/** @type {unknown} */ line) => String(line).slice(0, 200)
  );
  const force = {
    request_id: input.request_id,
    action: input.action,
    target: Object.fromEntries(
      Object.entries(input.target ?? {}).filter(([, id]) => token(id))
    ),
    actor: {
      kind: String(token(input.actor?.kind)),
      ...(typeof input.actor?.session_ref === 'string'
        ? { session_ref: input.actor.session_ref.slice(0, 256) }
        : {})
    },
    reason:
      typeof input.reason === 'string' ? input.reason.slice(0, 500) : null,
    outcome: String(token(input.outcome)),
    steps: (Array.isArray(input.steps) ? input.steps : []).map(
      (/** @type {any} */ item) => ({
        step: String(item?.step ?? '').slice(0, 256),
        result: String(token(item?.result)),
        ...(typeof item?.reason === 'string'
          ? { reason: item.reason.slice(0, 200) }
          : {})
      })
    ),
    skipped_checks: (Array.isArray(input.skipped_checks)
      ? input.skipped_checks
      : []
    ).filter(token),
    ...(notes.length > 0 ? { notes } : {})
  };
  return { force };
}

/**
 * Never copy timeline prose. Even 'summary' can contain command output,
 * window names or an account. Reapply the same projection on disk reads.
 *
 * @param {Fact} input
 * @param {string} workspace
 * @param {number} seq
 * @param {number} at
 */
function project(input, workspace, seq, at) {
  const { kind, refs } = input;
  const origin = normalizeRequestOrigin(input.request_origin);
  const request_origin =
    token(input.bead_id) && origin && origin.at <= at ? origin : null;
  const terminal =
    kind === 'completed' ||
    kind === 'no_change' ||
    kind === 'settled' ||
    ((kind === 'cancelled' || kind === 'discarded') &&
      input.final_notice === true);
  const action =
    kind === 'needs_human' ||
    kind === 'awaiting_user' ||
    kind === 'notice_request';
  const pr = refs?.pr_url;
  const related = token(refs?.related_bead_id);
  const operation_id = token(refs?.operation_id);
  const report_ref = token(refs?.report_ref);
  const notice_key = NOTICE_KINDS.has(kind) ? token(refs?.notice_key) : null;
  const reason =
    typeof input.reason === 'string' &&
    /^[a-z][a-z0-9_:-]{0,79}$/.test(input.reason)
      ? input.reason
      : null;
  return {
    version: 1,
    seq,
    source_event_id: sourceId(input.source_event_id),
    workspace,
    bead_id: token(input.bead_id),
    operation: token(input.operation),
    attempt_id: token(input.attempt_id),
    parent_attempt_id: token(input.parent_attempt_id),
    ...(token(input.window_id) &&
    token(input.session_id) &&
    Number.isSafeInteger(input.generation)
      ? {
          window_id: input.window_id,
          session_id: input.session_id,
          generation: input.generation,
          ...(token(input.call_id) ? { call_id: input.call_id } : {})
        }
      : {}),
    at,
    kind,
    state: token(input.state) || kind,
    reason,
    summary: (Object.hasOwn(LABELS, kind) ? LABELS[kind] : kind).slice(0, 200),
    human_action: action ? 'review' : null,
    remaining:
      kind === 'pr_wait'
        ? 'merge'
        : kind === 'merged'
          ? 'cleanup'
          : action
            ? 'response'
            : kind === 'deploy_wait'
              ? 'deploy'
              : kind === 'waiting' || input.state === 'waiting'
                ? 'condition'
                : null,
    request_origin,
    final_notice: terminal && request_origin !== null,
    ...(kind === 'force_request' ? forceFields(input.force) : {}),
    refs: {
      ...(related ? { related_bead_id: related } : {}),
      ...(operation_id ? { operation_id } : {}),
      ...(report_ref ? { report_ref } : {}),
      ...(notice_key ? { notice_key } : {}),
      ...(token(refs?.action_id) ? { action_id: refs?.action_id } : {}),
      ...(token(refs?.progress_id) ? { progress_id: refs?.progress_id } : {}),
      ...(token(refs?.public_reason)
        ? { public_reason: refs?.public_reason }
        : {}),
      ...(token(refs?.failure_id) &&
      Array.isArray(refs?.issue_ids) &&
      refs.issue_ids.every(token)
        ? { failure_id: refs.failure_id, issue_ids: refs.issue_ids }
        : {}),
      ...(typeof pr === 'string' &&
      /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/[1-9]\d*$/.test(pr)
        ? { pr_url: pr }
        : {})
    }
  };
}

/**
 * @param {typeof node_fs} fs
 * @param {string} file
 */
function stamp(fs, file) {
  const stat = fs.statSync(file, { throwIfNoEntry: false });
  return stat ? [stat.ino, stat.size, stat.mtimeMs].join(':') : '';
}

/**
 * @param {string} workspace_root
 * @param {typeof node_fs} fs
 * @param {()=>number} now
 */
function createJournal(workspace_root, fs, now) {
  const file = historyFeedPath(workspace_root);
  const workspace = workspaceSlug(workspace_root);
  /** @type {Event[]} */
  const events = [];
  /** @type {Map<string,Event>} */
  const by_id = new Map();
  /** @type {Map<string,string>} */
  const scanned = new Map();
  let signature = '';
  let torn = false;
  let loss = false;
  let high_water = 0;
  let loads = 0;
  const maxSeq = () => events.at(-1)?.seq ?? 0;

  /** @param {Event} event */
  function remember(event) {
    events.push(event);
    by_id.set(event.source_event_id, event);
    high_water = Math.max(high_water, event.seq);
  }

  function refresh() {
    const current = stamp(fs, file);
    if (current === signature) {
      return;
    }
    const raw = current ? fs.readFileSync(file, 'utf8') : '';
    const prior = maxSeq();
    loads++;
    events.length = 0;
    by_id.clear();
    scanned.clear();
    for (const line of raw.split('\n')) {
      if (!line) {
        continue;
      }
      try {
        const row = JSON.parse(line);
        if (
          row.version !== 1 ||
          row.workspace !== workspace ||
          !Number.isSafeInteger(row.seq) ||
          row.seq <= maxSeq() ||
          !Number.isFinite(row.at) ||
          !token(row.source_event_id) ||
          !token(row.kind) ||
          (!token(row.bead_id) && !token(row.operation)) ||
          by_id.has(row.source_event_id)
        ) {
          loss = true;
          continue;
        }
        remember(project(row, workspace, row.seq, row.at));
      } catch {
        loss = true;
      }
    }
    torn = raw.length > 0 && !raw.endsWith('\n');
    loss ||= prior > maxSeq() || torn;
    signature = current;
  }

  /**
   * @param {Fact} input
   * @returns {{ok:true,event:Event}|{ok:false,reason:'invalid'|'write_failed'}}
   */
  function append(input) {
    try {
      if (
        !input?.source_event_id ||
        typeof input.source_event_id !== 'string' ||
        (!token(input.bead_id) && !token(input.operation)) ||
        !token(input.kind) ||
        closesUnnamedNotice(input)
      ) {
        return { ok: false, reason: 'invalid' };
      }
      refresh();
      const prior = by_id.get(sourceId(input.source_event_id));
      if (prior) {
        return { ok: true, event: prior };
      }
      const event = project(
        input,
        workspace,
        high_water + 1,
        input.at ?? now()
      );
      if (!Number.isSafeInteger(event.seq) || !Number.isFinite(event.at)) {
        return { ok: false, reason: 'invalid' };
      }
      const bytes = Buffer.from(
        (torn ? '\n' : '') + JSON.stringify(event) + '\n'
      );
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const fd = fs.openSync(file, 'a', 0o600);
      try {
        if (fs.writeSync(fd, bytes, 0, bytes.length) !== bytes.length) {
          throw new Error('short write');
        }
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      signature = stamp(fs, file);
      torn = false;
      remember(event);
      return { ok: true, event };
    } catch {
      loss = true;
      log('history write failed for %s', workspace);
      return { ok: false, reason: 'write_failed' };
    }
  }

  /**
   * @param {number} after
   * @param {number} limit
   */
  function page(after, limit) {
    const reset = after > maxSeq();
    let lo = 0;
    let hi = events.length;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2);
      if (events[mid].seq <= after) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }
    const rows = events.slice(lo, lo + limit);
    /** @type {{from:number,to:number}[]} */
    const gaps = [];
    let next_cursor = reset ? 0 : after;
    for (const row of rows) {
      if (row.seq > next_cursor + 1) {
        gaps.push({ from: next_cursor + 1, to: row.seq - 1 });
      }
      next_cursor = row.seq;
    }
    return {
      version: 1,
      events: rows,
      next_cursor,
      has_more: lo + rows.length < events.length,
      gaps,
      reset,
      loss: loss || reset || gaps.length > 0
    };
  }
  return { append, refresh, maxSeq, page, by_id, scanned, loads: () => loads };
}

/**
 * Use the structured repair relationship. A title, response or path cannot
 * establish that one issue is fixing another.
 *
 * @param {Queue|undefined} queue
 * @param {string} bead_id
 */
function relatedBead(queue, bead_id) {
  if (!queue) {
    return undefined;
  }
  for (const [original, wait] of Object.entries(queue.fix_waits)) {
    if (wait.bead_id === bead_id) {
      return original;
    }
  }
  for (const operation of Object.values(queue.repo_operations)) {
    if (
      operation.recovery?.handoff?.handoff_bead_id === bead_id &&
      operation.subjects.length === 1
    ) {
      const subject = operation.subjects[0].bead_id;
      if (subject !== 'manual') {
        return subject;
      }
    }
  }
  return undefined;
}

/** @param {Attempt|undefined} attempt */
function lineage(attempt) {
  return {
    attempt_id: attempt?.attempt_id,
    parent_attempt_id:
      attempt?.resumed_from ?? attempt?.retry?.origin_attempt_id
  };
}

/**
 * @param {TimelineEvent} event
 * @param {Queue|undefined} queue
 * @returns {Fact}
 */
function timelineFact(event, queue) {
  const { bead_id, attempt_id, kind, event_id, at } = event;
  const attempt = attempt_id ? queue?.attempts[attempt_id] : undefined;
  // Older manual rows have no 'incident'. Their event id ends in the same id.
  let operation_id =
    kind === 'operation_failed' || kind === 'operation_recovery'
      ? (event.incident ??
        /^operation_(?:failed|recovery):manual:([^:]+)$/.exec(event_id)?.[1])
      : undefined;
  if (kind === 'repair_handoff' && queue) {
    operation_id = Object.entries(queue.repo_operations).find(([, op]) => {
      const handoff = op.recovery?.handoff;
      return handoff && event_id === `repair_handoff:${bead_id}:${handoff.key}`;
    })?.[0];
  }
  return {
    source_event_id: event_id,
    kind,
    at,
    ...lineage(attempt),
    attempt_id,
    bead_id: bead_id === 'manual' ? null : bead_id,
    request_origin: queue?.request_origins[bead_id],
    operation: bead_id === 'manual' ? operation_id : null,
    reason: event.code ?? event.reason,
    state: event.code === 'condition_wait' ? 'waiting' : kind,
    refs: {
      related_bead_id: relatedBead(queue, bead_id),
      operation_id,
      ...(attempt?.continuity &&
      ['landing_step', 'merge_step', 'waiting', 'deploy_wait'].includes(kind)
        ? {
            progress_id: sourceId(
              'progress:' +
                bead_id +
                ':' +
                kind +
                ':' +
                (operation_id || attempt_id)
            )
          }
        : {})
    }
  };
}

/**
 * @param {{workspace_root:string,fs?:typeof node_fs,now?:()=>number,timeline?:Timeline,snapshot?:()=>Queue}} options
 */
export function createHistoryFeed(options) {
  const { workspace_root, fs = node_fs, now = Date.now, snapshot } = options;
  const original =
    options.timeline || createBeadTimeline({ workspace_root, now });
  const journal = createJournal(workspace_root, fs, now);
  /** @type {Map<string,Fact>} */
  const pending = new Map();
  let unavailable = false;

  /** @param {Fact} fact */
  function record(fact) {
    if (closesUnnamedNotice(fact)) {
      // Left out on purpose, so the page is not a lossy one.
      return;
    }
    const result = journal.append(fact);
    if (result.ok) {
      pending.delete(fact.source_event_id);
    } else if (
      result.reason === 'write_failed' &&
      pending.size < MAX_RECOVERED
    ) {
      pending.set(fact.source_event_id, fact);
    } else {
      unavailable = true;
    }
  }

  /** @param {()=>void} publish */
  function observe(publish) {
    try {
      publish();
    } catch {
      unavailable = true;
      log('history observation failed');
    }
  }

  /**
   * @param {Queue} queue
   * @param {QueueEntry} row
   * @param {Attempt|undefined} attempt
   * @param {string|null} [pr_url]
   */
  function prWait(queue, row, attempt, pr_url) {
    record({
      source_event_id: `pr_wait:${row.bead_id}:${row.added_at}`,
      kind: 'pr_wait',
      bead_id: row.bead_id,
      request_origin: queue.request_origins[row.bead_id],
      at: row.added_at,
      ...lineage(attempt),
      refs: { pr_url: pr_url ?? row.pr_url }
    });
  }

  /**
   * @param {Queue} current
   * @param {Queue|undefined} previous
   */
  function observePrs(current, previous) {
    const before = new Map(previous?.pr_wait.map((row) => [row.bead_id, row]));
    /** @type {Map<string,Attempt>|undefined} */
    let latest;
    for (const row of current.pr_wait) {
      const prior = before.get(row.bead_id);
      // A worker PR gets its confirmed URL at prWaitEntered. External PRs
      // already carry it. A missing notification is recovered on the next read.
      if (!prior && !row.merge_sha && (!previous || row.pr_url)) {
        latest ||= latestImplementationAttempts(current.attempts);
        prWait(current, row, latest.get(row.bead_id));
      }
      if (row.merge_sha && prior?.merge_sha !== row.merge_sha) {
        record({
          source_event_id: `merged:${row.bead_id}:${row.merge_sha}`,
          kind: 'merged',
          bead_id: row.bead_id,
          request_origin: current.request_origins[row.bead_id],
          refs: { pr_url: row.pr_url }
        });
      }
    }
  }

  /**
   * @param {Queue} current
   * @param {Queue} previous
   */
  function operationResults(current, previous) {
    for (const [operation_id, op] of Object.entries(current.repo_operations)) {
      if (
        previous.repo_operations[operation_id]?.state === op.state ||
        !['succeeded', 'failed', 'cancelled'].includes(op.state) ||
        // The forced request writes its own line; the script reported nothing.
        (op.forced && !previous.repo_operations[operation_id]?.forced)
      ) {
        continue;
      }
      const kind =
        op.state === 'succeeded'
          ? op.kind + '_succeeded'
          : 'operation_' + op.state;
      for (const { bead_id } of op.subjects) {
        const manual = bead_id === 'manual';
        // Match the producer's operation_failed id so the later timeline
        // append and its replay describe the same transition.
        record({
          source_event_id: `${kind}:${bead_id}:${operation_id}`,
          kind,
          bead_id: manual ? null : bead_id,
          request_origin: current.request_origins[bead_id],
          operation: manual ? operation_id : null,
          attempt_id: op.attempt_id,
          at: op.finished_at ?? now(),
          state:
            op.failure?.code === 'condition_wait' ||
            op.cancellation_reason === SEAT_WAIT_EXPIRED
              ? 'waiting'
              : op.state,
          reason:
            op.failure?.code ??
            op.cancellation_reason ??
            (op.covered_by ? 'covered' : null),
          refs: { operation_id }
        });
      }
    }
  }

  /**
   * A stop can drop the last seat and its evidence in the same write. Use
   * the prior evidence for that exit and the new lanes for terminality.
   *
   * @param {string} bead_id
   * @param {Queue} current
   * @param {Queue|undefined} previous
   */
  function attemptExit(bead_id, current, previous) {
    return {
      request_origin:
        current.request_origins[bead_id] ?? previous?.request_origins[bead_id],
      final_notice: !pendingRequestIds(current).has(bead_id)
    };
  }

  /**
   * @param {Attempt[]} attempts
   * @param {Queue} current
   * @param {Queue|undefined} previous
   */
  function observeAttempts(attempts, current, previous) {
    for (const attempt of attempts) {
      const { attempt_id, bead_id, status, cause, finished_at } = attempt;
      const old = previous?.attempts[attempt_id];
      const deploy = attempt.quickfix_landing?.deploy_wait;
      if (
        deploy &&
        deploy.state !== 'succeeded' &&
        status !== 'done' &&
        status !== 'failed' &&
        old?.quickfix_landing?.deploy_wait?.operation_id !== deploy.operation_id
      ) {
        record({
          source_event_id: `deploy_wait:${attempt_id}:${deploy.operation_id}`,
          kind: 'deploy_wait',
          bead_id,
          request_origin: current.request_origins[bead_id],
          ...lineage(attempt),
          state: deploy.state,
          refs: { operation_id: deploy.operation_id }
        });
      }
      if (old?.status === status && old.cause === cause) {
        continue;
      }
      let kind;
      if (status === 'parked' && !attempt.parked_resumed_at) {
        kind = 'awaiting_user';
      } else if (status === 'waiting') {
        kind = 'waiting';
      } else if (
        previous &&
        status === 'discarded' &&
        !Object.values(previous.discard_operations).some(
          (op) => op.attempt_id === attempt_id && op.kind === 'discard'
        )
      ) {
        kind = 'discarded';
      } else if (
        previous &&
        (cause === 'cancelled' || (status === 'stopped' && cause === null))
      ) {
        kind = 'cancelled';
      } else {
        continue;
      }
      record({
        source_event_id: `${kind}:${attempt_id}:${finished_at ?? attempt.started_at ?? 0}`,
        kind,
        bead_id,
        ...(kind === 'cancelled' || kind === 'discarded'
          ? attemptExit(bead_id, current, previous)
          : { request_origin: current.request_origins[bead_id] }),
        ...lineage(attempt),
        reason: cause ?? (status === 'stopped' ? 'stopped' : kind),
        at: finished_at ?? now()
      });
    }
  }

  /**
   * @param {Queue} previous
   * @param {Queue} current
   * @param {Attempt[]} attempts
   * @param {{bead_id:string,attempt_id?:string,settled?:boolean}} [done]
   */
  function onQueueChange(previous, current, attempts, done) {
    observe(() => {
      observePrs(current, previous);
      operationResults(current, previous);
      observeAttempts(attempts, current, previous);
      for (const op of Object.values(current.discard_operations)) {
        if (
          op.kind === 'discard' &&
          op.phase === 'done' &&
          previous.discard_operations[op.operation_id]?.phase !== 'done'
        ) {
          record({
            source_event_id: 'discarded:' + op.operation_id,
            kind: 'discarded',
            bead_id: op.bead_id,
            ...attemptExit(op.bead_id, current, previous),
            attempt_id: op.attempt_id,
            reason: op.mode,
            refs: { operation_id: op.operation_id }
          });
        }
      }
      if (!done) {
        return;
      }
      const { bead_id, attempt_id, settled } = done;
      const row = current.done.find((entry) => entry.bead_id === bead_id);
      if (
        !row ||
        (!attempt_id &&
          previous.done.some((entry) => entry.bead_id === bead_id))
      ) {
        return;
      }
      /** @type {Attempt|undefined} */
      const attempt = attempt_id
        ? attempts.find((item) => item.attempt_id === attempt_id)
        : latestImplementationAttempts(previous.attempts).get(bead_id);
      const no_change =
        attempt?.done_kind === 'no_delta' || attempt?.done_kind === 'refuted';
      const kind = settled ? 'settled' : no_change ? 'no_change' : 'completed';
      record({
        source_event_id: `${kind}:${bead_id}:${attempt?.attempt_id ?? row.added_at}`,
        kind,
        bead_id,
        at: row.added_at,
        request_origin: row.request_origin,
        ...lineage(attempt),
        reason: settled
          ? 'merged_without_cleanup'
          : no_change
            ? attempt.done_kind
            : null,
        refs: {
          related_bead_id: relatedBead(previous, bead_id),
          pr_url: row.pr_url
        }
      });
    });
  }

  const timeline = {
    onQueueChange,
    /** @param {TimelineAppendInput} input */
    append(input) {
      const result = original.append(input);
      if (result.ok) {
        observe(() => record(timelineFact(result.event, snapshot?.())));
      }
      return result;
    },
    /**
     * A forced request on something no single Bead owns. It goes straight to
     * the repository history, which is the only place it is written.
     *
     * @param {Fact} fact
     */
    appendRepository(fact) {
      return journal.append(fact);
    },
    readTimeline: original.readTimeline.bind(original)
  };

  /**
   * @param {Notifier} notifier
   * @returns {Notifier}
   */
  function withNotifier(notifier) {
    if (!notifier.prWaitEntered) {
      return notifier;
    }
    return {
      ...notifier,
      prWaitEntered(input) {
        observe(() => {
          const queue = snapshot?.();
          const row = queue?.pr_wait.find(
            (entry) => entry.bead_id === input.bead_id
          );
          if (queue && row) {
            prWait(
              queue,
              row,
              latestImplementationAttempts(queue.attempts).get(input.bead_id),
              input.pr_url
            );
          }
        });
        return notifier.prWaitEntered(input);
      }
    };
  }
  /** @type {string[]} */
  let remaining = [];
  // False until one full pass has recovered every older timeline fact.
  let swept = false;
  let swept_load = 0;

  // Keep a rotating work list. A large history cannot starve later beads or
  // force a poll to fsync every historical line in one turn.
  function reconcile() {
    journal.refresh();
    if (swept_load !== journal.loads()) {
      // A reread journal may lack facts the current pass already skipped.
      swept_load = journal.loads();
      remaining = [];
      swept = false;
    }
    for (const fact of pending.values()) {
      record(fact);
      if (pending.has(fact.source_event_id)) {
        return;
      }
    }
    const queue = snapshot?.();
    if (queue) {
      observePrs(queue, undefined);
      observeAttempts(Object.values(queue.attempts), queue, undefined);
    }
    const root = beadsRootDir(workspace_root);
    if (!remaining.length && fs.existsSync(root)) {
      remaining = fs
        .readdirSync(root, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name);
    }
    let recovered = 0;
    for (let index = 0; index < MAX_BEADS && remaining.length; index++) {
      const bead_id = remaining.pop();
      if (!bead_id) {
        break;
      }
      const signature = stamp(fs, beadTimelinePath(workspace_root, bead_id));
      if (!signature || journal.scanned.get(bead_id) === signature) {
        continue;
      }
      const events = original.readTimeline(bead_id);
      if (!events.length) {
        continue;
      }
      for (const event of events) {
        if (
          event.bead_id !== bead_id ||
          !TIMELINE_KINDS.has(event.kind) ||
          journal.by_id.has(sourceId(event.event_id))
        ) {
          continue;
        }
        record(timelineFact(event, queue));
        recovered++;
        if (recovered >= MAX_RECOVERED || pending.size) {
          remaining.unshift(bead_id);
          swept = false;
          return;
        }
      }
      journal.scanned.set(bead_id, signature);
    }
    swept ||= !remaining.length;
  }

  /** @param {{after?:number,limit?:number}} [query] */
  function read({ after = 0, limit = 100 } = {}) {
    journal.refresh();
    if (after > journal.maxSeq()) {
      return journal.page(after, limit);
    }
    observe(reconcile);
    const page = journal.page(after, limit);
    return {
      ...page,
      recovery_pending: !swept,
      loss: page.loss || unavailable || pending.size > 0
    };
  }

  function lastSeq() {
    journal.refresh();
    return journal.maxSeq();
  }

  /** @param {string} source_event_id */
  function cause(source_event_id) {
    // read() also recovers missing events and can write to the journal.
    journal.refresh();
    const event = journal.by_id.get(source_event_id);
    if (
      !event ||
      !['operation_failed', 'attempt_failed'].includes(event.kind)
    ) {
      return null;
    }
    return {
      version: 1,
      source_event_id,
      cause: historyCause(snapshot?.(), event)
    };
  }

  /**
   * Finish the first full pass in the same small parts, letting other requests
   * run between them. Every read moves the pass forward. Only a journal that
   * someone else changed starts it over, so leave that to the next check.
   */
  async function recover() {
    let page = read({ after: lastSeq() });
    const load = swept_load;
    while (!swept && !page.loss && swept_load === load) {
      await yieldTurn();
      page = read({ after: lastSeq() });
    }
  }

  return {
    timeline,
    withNotifier,
    append: journal.append,
    cause,
    record,
    lastSeq,
    reconcile,
    recover,
    read
  };
}
