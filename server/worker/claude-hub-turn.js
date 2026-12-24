import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { STORED_LOGIN_REFUSED } from './claude-hub-continuation.js';
import { readHubRecord } from './hub-attempt.js';
import { claudeTaskNotification } from './runner/claude-task-notification.js';
import {
  claudeUsageRejection,
  hubProviderLimit
} from './runner/provider-outage.js';
import { terminalResultOf } from './runner/session.js';

export const CORRECTION_PROMPT = '작업 상태에 맞는 결과 줄로 마무리해 주세요';
const INTERRUPTION = /^\[Request interrupted by user(?: for tool use)?\]$/;

/**
 * In print mode the current launch owns the stream after the matching init.
 *
 * @param {any[]} raw
 * @param {string} session_id
 * @param {number} started_at
 * @param {number} observed_at
 */
export function claudeStreamAccountRefusal(
  raw,
  session_id,
  started_at,
  observed_at
) {
  const start = raw
    .map((event) => event?.type === 'system' && event.subtype === 'init')
    .lastIndexOf(true);
  if (start < 0 || raw[start].session_id !== session_id) {
    return null;
  }
  const turn = raw
    .slice(start + 1)
    .filter(
      (event) =>
        event &&
        !event.isSidechain &&
        event.parent_tool_use_id == null &&
        event.parentToolUseId == null &&
        (event.sessionId ?? event.session_id) === session_id
    );
  const last = turn
    .filter((event) => event.type === 'assistant' || event.type === 'user')
    .at(-1);
  const at =
    last?.timestamp === undefined ? observed_at : Date.parse(last.timestamp);
  const result = turn.filter((event) => event.type === 'result').at(-1);
  return last?.type === 'assistant' &&
    last.isApiErrorMessage === true &&
    last.apiError === STORED_LOGIN_REFUSED &&
    at >= started_at &&
    !(result?.subtype === 'success' && result.is_error !== true) &&
    !hubProviderLimit(turn)
    ? at
    : null;
}

/**
 * @typedef {{ text:string, at:number, end:number, complete:boolean }} TurnAnswer
 * @typedef {{anchored:boolean, active:boolean, feedback:boolean, activity_at:number,
 *   tools:Set<string>, answer:TurnAnswer|null, provider_error:string|null, account_refusal:{at:number,end:number}|null, ancestors:Set<string>,
 *   launches:Map<string,string>, tasks:Map<string,string|null>, shells:Set<string>, completed:Set<string>, queued:Map<string,number>,
 *   background_since:number|null, pending:number, tip:string|null, tip_message:{id:string|null, uuids:Set<string>}, last_final_end:number, evidence_end:number,
 *   foreign_notification:boolean, resumed_at_offset:number|null,
 *   original_provider_error:string|null, initial_turn_ended:boolean, queued_inputs:{text:string|null, delivering:boolean}[], accepts_duration:boolean,
 *   grace_offset:number|null, limit:ReturnType<typeof hubProviderLimit>,
 *   rejection:{outage:NonNullable<ReturnType<typeof claudeUsageRejection>>,end:number}|null}} TurnState
 * @typedef {{attempt_id:string,session_id:string,end:number|null,offset:number,digest:string,at:number,ids:string[]}} StopSnapshot
 */

/** @type {Map<string, {ino:number, size:number, mtime:number, reservation_end:number|null, stops:string, state:TurnState}>} */
const observations = new Map();

/** @param {string} text */
export function answerDigest(text) {
  return createHash('sha256').update(text.trim()).digest('hex');
}

/**
 * @param {string} dir
 * @param {StopSnapshot} snapshot
 */
export function recordBackgroundStop(dir, snapshot) {
  fs.appendFileSync(
    path.join(dir, 'background-stops.jsonl'),
    JSON.stringify(snapshot) + '\n',
    { mode: 0o600 }
  );
}

/**
 * @param {TurnState} state
 * @param {number} pending
 * @param {number} at
 * @param {number} end
 */
function markBackgroundWait(state, pending, at, end) {
  if (pending > 0 && Number.isFinite(at)) {
    state.pending = Math.max(state.pending, pending);
    state.evidence_end = end;
    state.background_since = Math.min(state.background_since ?? at, at);
  }
}

/**
 * Keeps the inputs that no turn has received yet. Claude Code takes one out by
 * folding it into the running turn (remove), starting a turn with it (dequeue),
 * or handing the queue back to the prompt (popAll). Several kinds are queued
 * without their text, such as agent messages and scheduled wakeups.
 *
 * @param {TurnState} state
 * @param {any} record
 * @param {string} text
 * @param {boolean} has_tool_result
 */
function trackQueuedInput(state, record, text, has_tool_result) {
  const inputs = state.queued_inputs;
  let received = -1;
  if (record.type === 'queue-operation') {
    const queued_text =
      record.content === undefined ? null : contentText(record.content);
    if (record.operation === 'enqueue' && state.anchored) {
      inputs.push({ text: queued_text, delivering: false });
    } else if (record.operation === 'dequeue') {
      // The turn before it can still write its answer, its interruption or a
      // note after this record, so the input stays until its own arrives.
      const next = inputs.find((input) => !input.delivering);
      if (next) {
        next.delivering = true;
      }
    } else if (record.operation === 'popAll') {
      inputs.length = 0;
    } else if (record.operation === 'remove') {
      received = inputs.findIndex((input) => input.text === queued_text);
      if (received < 0) {
        received = inputs.findIndex((input) => input.text === null);
      }
    }
  } else if (
    record.type === 'user' &&
    !has_tool_result &&
    !record.isCompactSummary &&
    !INTERRUPTION.test(text.trim()) &&
    // Notes such as hook feedback and usage limits start no turn of their own.
    (!record.isMeta || record.origin || record.promptSource)
  ) {
    received = inputs.findIndex((input) => input.delivering);
    if (received < 0) {
      received = inputs.findIndex((input) => input.text === text);
    }
  }
  if (received >= 0) {
    inputs.splice(received, 1);
    state.answer = null;
  }
}

/** @param {any} content */
export function contentText(content) {
  if (typeof content === 'string') {
    return content;
  }
  return Array.isArray(content)
    ? content
        .filter((/** @type {any} */ part) => part?.type === 'text')
        .map((/** @type {any} */ part) => part.text)
        .join('\n')
    : '';
}

/**
 * Provider-supplied user records (tool results, summaries, and local command
 * output) do not establish that a person resumed the attempt.
 *
 * @param {any} record
 * @param {string} text
 * @param {any[]} results
 */
export function isHumanInput(record, text, results) {
  return (
    !results.length &&
    !record.isMeta &&
    !record.isCompactSummary &&
    !record.isVisibleInTranscriptOnly &&
    (!record.origin || record.origin.kind === 'human') &&
    !!text.trim() &&
    !/^\s*<(?:local-command-|command-name>|task-notification>|system-reminder>)/.test(
      text
    )
  );
}

/**
 * Keep a cursor at a complete JSONL boundary. A hook process and a restarted
 * server can rebuild the same state from the launch offset.
 *
 * @param {string} file
 * @param {number} offset
 * @param {number} limit
 * @param {(record: any, end: number) => void} consume
 * @param {(end: number) => void} [after_boundary]
 */
export function scanLines(file, offset, limit, consume, after_boundary) {
  const fd = fs.openSync(file, 'r');
  try {
    if (offset > limit) {
      throw new Error('transcript_truncated');
    }
    const chunk = Buffer.alloc(64 * 1024);
    /** @type {Buffer[]} */
    let parts = [];
    let cursor = offset;
    while (cursor < limit) {
      const count = fs.readSync(
        fd,
        chunk,
        0,
        Math.min(chunk.length, limit - cursor),
        cursor
      );
      if (!count) {
        throw new Error('transcript_truncated');
      }
      let start = 0;
      while (start < count) {
        const end = chunk.subarray(0, count).indexOf(10, start);
        if (end < 0) {
          parts.push(Buffer.from(chunk.subarray(start, count)));
          break;
        }
        parts.push(chunk.subarray(start, end));
        const line = Buffer.concat(parts).toString('utf8');
        if (line.trim()) {
          consume(JSON.parse(line), cursor + end + 1);
          after_boundary?.(cursor + end + 1);
        }
        parts = [];
        start = end + 1;
      }
      cursor += count;
    }
    if (parts.length) {
      throw new Error('transcript_incomplete');
    }
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * What a session that had stopped did between two offsets of its transcript.
 * The hub names a turn after the last user record that carries text, and a
 * compaction writes such a record by itself: that is no new turn of work.
 * Neither are bookkeeping and the window's own commands, `/exit` among them.
 * Throws when the range cannot be read whole.
 *
 * @param {string} file
 * @param {string} session_id
 * @param {number} from
 * @param {number} [to]
 * @returns {'none'|'compaction'|'work'}
 */
export function sessionActivity(
  file,
  session_id,
  from,
  to = fs.statSync(file).size
) {
  let compacted = false;
  let worked = false;
  scanLines(file, from, to, (record) => {
    if (
      record.isSidechain ||
      (record.sessionId && record.sessionId !== session_id)
    ) {
      return;
    }
    if (record.isCompactSummary) {
      compacted = true;
      return;
    }
    const content = record.message?.content;
    const results = Array.isArray(content)
      ? content.filter((block) => block?.type === 'tool_result')
      : [];
    worked ||=
      record.type === 'assistant' ||
      (record.type === 'user' &&
        (results.length > 0 ||
          isHumanInput(record, contentText(content), results)));
  });
  return worked ? 'work' : compacted ? 'compaction' : 'none';
}

/**
 * @param {string} file
 * @param {{dir: string, attempt_id: string, session_id: string, claude_account?: string|null}} binding
 */
export function readClaudeTurn(file, binding) {
  const { dir, attempt_id, session_id } = binding;
  const launch = readHubRecord(dir, 'turn.json', attempt_id);
  if (
    !launch ||
    !launch.task_prompt ||
    !Number.isSafeInteger(launch.offset) ||
    launch.offset < 0 ||
    (launch.session_id ??
      readHubRecord(dir, 'conversation.json', attempt_id)?.session_id) !==
      session_id
  ) {
    return null;
  }
  const reservation = readHubRecord(dir, 'correction.json', attempt_id);
  const stops_file = path.join(dir, 'background-stops.jsonl');
  const stops = fs.existsSync(stops_file)
    ? fs.readFileSync(stops_file, 'utf8')
    : '';
  /** @type {StopSnapshot[]} */
  const snapshots = stops
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .filter(
      (snapshot) =>
        snapshot.attempt_id === attempt_id && snapshot.session_id === session_id
    );
  const stat = fs.statSync(file);
  const silent_stops = snapshots.filter((snapshot) => !snapshot.digest);
  const key = JSON.stringify([dir, file, session_id, launch.launched_at]);
  const previous = observations.get(key);
  const reuse =
    previous &&
    previous.ino === stat.ino &&
    previous.size <= stat.size &&
    (previous.size !== stat.size || previous.mtime === stat.mtimeMs) &&
    previous.reservation_end === (reservation?.end ?? null) &&
    previous.stops === stops
      ? previous
      : null;
  /** @type {TurnState} */
  const state = reuse?.state ?? {
    anchored: false,
    active: false,
    feedback: false,
    activity_at: 0,
    tools: new Set(),
    answer: null,
    provider_error: null,
    account_refusal: null,
    ancestors: new Set(),
    launches: new Map(),
    tasks: new Map(),
    shells: new Set(),
    completed: new Set(),
    queued: new Map(),
    background_since: null,
    pending: 0,
    tip: null,
    tip_message: { id: null, uuids: new Set() },
    last_final_end: launch.offset,
    evidence_end: launch.offset,
    foreign_notification: false,
    resumed_at_offset: null,
    original_provider_error: null,
    initial_turn_ended: false,
    queued_inputs: [],
    accepts_duration: false,
    grace_offset: null,
    limit: null,
    rejection: null
  };
  const tools = state.tools;
  // Do not retain a partly updated cursor after malformed or incomplete data.
  observations.delete(key);
  scanLines(
    file,
    reuse?.size ?? launch.offset,
    stat.size,
    (record, end) => {
      if (
        record.isSidechain ||
        (record.sessionId && record.sessionId !== session_id)
      ) {
        return;
      }
      const at = Date.parse(record.timestamp);
      // A notice removed from the queue was folded into a later request instead
      // of arriving as its own user record; its task has still finished.
      const removed =
        record.type === 'queue-operation' && record.operation === 'remove';
      const notice = claudeTaskNotification(
        removed ? { ...record, operation: 'enqueue' } : record
      );
      // Claude Code splits one assistant message into a record per content
      // block, and a tool result hangs off its own block's record rather than
      // the last one; a trailing block with no child (an advisor
      // server_tool_use) must not strand the chain.
      const parent_matches =
        !record.parentUuid ||
        !state.tip ||
        record.parentUuid === state.tip ||
        state.tip_message.uuids.has(record.parentUuid);
      if (
        record.uuid &&
        (parent_matches || record.isCompactSummary || !state.active)
      ) {
        state.tip = record.uuid;
        const message_id = record.message?.id;
        if (record.type === 'assistant' && typeof message_id === 'string') {
          if (state.tip_message.id !== message_id) {
            state.tip_message = { id: message_id, uuids: new Set() };
          }
          state.tip_message.uuids.add(record.uuid);
        }
      }
      if (state.active && record.type === 'user' && record.isCompactSummary) {
        // Compaction can introduce a new parent chain within the same work turn.
        if (record.uuid) {
          state.ancestors.add(record.uuid);
        }
        state.activity_at = Math.max(state.activity_at, at || 0);
        state.answer = null;
        return;
      }
      if (
        state.active &&
        record.parentUuid &&
        state.ancestors.size &&
        !state.ancestors.has(record.parentUuid) &&
        !notice &&
        !(record.type === 'user' && record.isMeta && record.turnCompanion) &&
        (record.type === 'assistant' || record.type === 'user')
      ) {
        state.active = false;
        state.answer = null;
      }
      if (state.active && record.uuid) {
        state.ancestors.add(record.uuid);
      }
      const message = record.message;
      const content = message?.content;
      const text = contentText(content);
      const attachment = record.attachment;
      const rejection = claudeUsageRejection(record);
      const has_tool_result =
        Array.isArray(content) &&
        content.some((block) => block?.type === 'tool_result');
      if (!notice) {
        trackQueuedInput(state, record, text, has_tool_result);
      }
      if (notice && state.active) {
        const launch_id = state.tasks.get(notice.task_id);
        if (
          parent_matches &&
          launch_id !== undefined &&
          (!notice.launch_id || !launch_id || notice.launch_id === launch_id) &&
          ['completed', 'failed', 'stopped', 'killed'].includes(notice.status)
        ) {
          if (record.type === 'queue-operation' && !removed) {
            if (!state.queued.has(notice.task_id) && Number.isFinite(at)) {
              state.queued.set(notice.task_id, at);
            }
            return;
          }
          state.queued.delete(notice.task_id);
          state.foreign_notification = false;
          state.tasks.delete(notice.task_id);
          state.shells.delete(notice.task_id);
          state.completed.add(notice.task_id);
          if (state.pending > 0) {
            state.pending = Math.max(state.tasks.size, state.pending - 1);
          }
          if (!state.pending) {
            state.background_since = null;
            if (
              state.resumed_at_offset !== null ||
              !state.answer ||
              !terminalResultOf(state.answer.text)
            ) {
              state.answer = null;
            }
          }
          state.activity_at = Math.max(state.activity_at, at || 0);
        } else if (
          record.type === 'user' &&
          parent_matches &&
          !state.completed.has(notice.task_id)
        ) {
          state.foreign_notification = true;
        }
        return;
      }
      if (
        state.foreign_notification &&
        !rejection &&
        (record.type !== 'user' || record.isMeta || has_tool_result)
      ) {
        return;
      }
      if (
        state.active &&
        ((attachment?.type === 'hook_blocking_error' &&
          attachment.hookEvent === 'Stop') ||
          (record.type === 'user' &&
            record.isMeta === true &&
            (record.rowSource === 'hook' ||
              text.startsWith('Stop hook feedback:\n'))))
      ) {
        if (
          reservation &&
          end > reservation.end &&
          (attachment?.blockingError?.blockingError === CORRECTION_PROMPT ||
            text === 'Stop hook feedback:\n' + CORRECTION_PROMPT)
        ) {
          state.feedback = true;
          if (record.uuid) {
            state.ancestors.clear();
            state.ancestors.add(record.uuid);
          }
        }
        state.activity_at = Math.max(state.activity_at, at || 0);
        state.answer = null;
        return;
      }
      if (record.type === 'user') {
        if (!record.isMeta || record.isCompactSummary) {
          state.account_refusal = null;
        }
        const results = Array.isArray(content)
          ? content.filter((block) => block?.type === 'tool_result')
          : [];
        if (!notice && isHumanInput(record, text, results)) {
          state.grace_offset = null;
          state.limit = null;
          state.rejection = null;
        }
        if (results.length > 0 && state.active) {
          const receipt = record.toolUseResult ?? record.tool_use_result;
          for (const result of results) {
            const tool = state.launches.get(result.tool_use_id);
            /** @type {unknown} */
            let task_id = null;
            if (tool === 'Bash') {
              task_id = receipt?.backgroundTaskId;
            } else if (
              tool === 'Agent' &&
              (receipt?.isAsync || receipt?.status === 'async_launched')
            ) {
              task_id = receipt.agentId;
            } else if (
              // Monitor-style launch fields belong to the record as a whole.
              results.length === 1 &&
              tools.has(result.tool_use_id) &&
              result.is_error !== true &&
              Number.isFinite(receipt?.timeoutMs) &&
              typeof receipt?.persistent === 'boolean'
            ) {
              task_id = receipt.taskId;
            }
            if (
              typeof task_id === 'string' &&
              task_id &&
              !state.completed.has(task_id)
            ) {
              state.tasks.set(task_id, result.tool_use_id);
              if (tool === 'Bash') {
                state.shells.add(task_id);
              }
            }
            tools.delete(result.tool_use_id);
            state.launches.delete(result.tool_use_id);
          }
          state.activity_at = Math.max(state.activity_at, at || 0);
        } else if (record.isMeta && !record.isCompactSummary) {
          if (record.usageLimitNote === 'release') {
            state.grace_offset = null;
          } else if (
            record.usageLimitNote === 'wrap_up' &&
            state.active &&
            Number.isFinite(at) &&
            at >= launch.launched_at
          ) {
            state.grace_offset = end;
          }
          return;
        } else if (
          state.active &&
          state.resumed_at_offset === null &&
          !notice &&
          !results.length &&
          !record.isCompactSummary &&
          INTERRUPTION.test(text.trim())
        ) {
          // An interruption ends the first turn without a final answer; the
          // next human input resumes the window with its background work.
          state.initial_turn_ended = true;
          state.active = false;
          tools.clear();
          state.launches.clear();
        } else if (
          state.anchored &&
          state.initial_turn_ended &&
          !notice &&
          isHumanInput(record, text, results) &&
          at >= launch.launched_at
        ) {
          if (state.resumed_at_offset === null) {
            state.original_provider_error = state.provider_error;
          }
          state.resumed_at_offset = end;
          state.active = true;
          state.foreign_notification = false;
          state.activity_at = Math.max(state.activity_at, at);
          state.ancestors.clear();
          state.tip_message = { id: null, uuids: new Set() };
          if (record.uuid) {
            state.ancestors.add(record.uuid);
            state.tip = record.uuid;
          }
        } else if (state.resumed_at_offset !== null) {
          // An ambiguous user record invalidates the idle observation without
          // erasing background work whose completion has not been observed.
          state.active = false;
        } else {
          state.active =
            !state.anchored &&
            !record.isMeta &&
            !record.isCompactSummary &&
            text === launch.task_prompt &&
            at >= launch.launched_at;
          state.anchored ||= state.active;
          if (state.active && record.uuid) {
            state.ancestors.add(record.uuid);
          }
          tools.clear();
          state.tasks.clear();
          state.shells.clear();
          state.pending = 0;
          state.background_since = null;
        }
        if (results.length && state.active) {
          const limit = hubProviderLimit([record]);
          if (limit) {
            state.limit = limit;
          }
        }
        state.answer = null;
        return;
      }
      if (!state.active) {
        return;
      }
      if (
        record.type === 'rate_limit_event' &&
        state.limit !== 'unattributed_leaf' &&
        !state.limit?.leaf
      ) {
        state.limit = hubProviderLimit([record]) ?? state.limit;
      }
      if (
        record.type === 'system' &&
        record.subtype === 'turn_duration' &&
        parent_matches &&
        !tools.size &&
        at >= Math.max(state.activity_at, launch.launched_at)
      ) {
        state.initial_turn_ended = true;
        if (
          Number.isSafeInteger(record.pendingBackgroundAgentCount) &&
          record.pendingBackgroundAgentCount > 0
        ) {
          markBackgroundWait(
            state,
            Math.max(
              record.pendingBackgroundAgentCount + state.shells.size,
              state.tasks.size
            ),
            at,
            end
          );
        }
        if (
          state.resumed_at_offset !== null &&
          state.answer &&
          state.accepts_duration
        ) {
          state.answer.complete = true;
          state.last_final_end = state.answer.end;
        }
      }
      if (record.type === 'result') {
        const success = record.subtype === 'success' && !record.is_error;
        if (success) {
          state.account_refusal = null;
          state.rejection = null;
        }
        if (state.answer) {
          state.answer.complete =
            success && record.result === state.answer.text;
          state.initial_turn_ended ||= state.answer.complete;
        }
        if (!success && state.resumed_at_offset !== null) {
          state.accepts_duration = false;
          state.provider_error =
            typeof record.result === 'string'
              ? record.result
              : 'provider_error';
        }
        return;
      }
      if (record.type !== 'assistant') {
        return;
      }
      state.answer = null;
      if (record.isApiErrorMessage) {
        state.provider_error = text || 'provider_error';
        state.rejection =
          rejection &&
          (record.sessionId ?? record.session_id) === session_id &&
          parent_matches &&
          at >= Math.max(state.activity_at, launch.launched_at)
            ? { outage: rejection, end }
            : null;
        if (state.rejection) {
          state.foreign_notification = false;
          state.initial_turn_ended = true;
          state.limit = state.rejection.outage;
        }
        // Legacy shared-login windows have no proven account for a handoff.
        state.account_refusal =
          binding.claude_account &&
          record.isApiErrorMessage === true &&
          record.apiError === STORED_LOGIN_REFUSED &&
          record.sessionId === session_id &&
          parent_matches &&
          at >= Math.max(state.activity_at, launch.launched_at)
            ? { at, end }
            : null;
        return;
      }
      if (
        message?.model === '<synthetic>' ||
        record.isMeta ||
        !Number.isFinite(at)
      ) {
        return;
      }
      state.provider_error = null;
      state.account_refusal = null;
      state.rejection = null;
      state.activity_at = Math.max(state.activity_at, at);
      for (const block of Array.isArray(content) ? content : []) {
        if (block?.type === 'tool_use') {
          tools.add(block.id);
          if (block.name === 'Bash' || block.name === 'Agent') {
            state.launches.set(block.id, block.name);
          }
        }
      }
      if (text.trim() && !tools.size && message?.stop_reason !== 'tool_use') {
        state.accepts_duration = message?.stop_reason == null;
        state.answer = {
          text,
          at,
          end,
          complete: ['end_turn', 'stop_sequence'].includes(message.stop_reason)
        };
        if (
          (state.answer.complete || state.resumed_at_offset !== null) &&
          snapshots.length
        ) {
          const digest = answerDigest(text);
          for (const snapshot of snapshots) {
            if (
              (snapshot.end === end ||
                (snapshot.end === null &&
                  snapshot.offset >= state.last_final_end &&
                  snapshot.offset >=
                    (state.resumed_at_offset ?? launch.offset) &&
                  snapshot.offset < end)) &&
              snapshot.digest === digest
            ) {
              if (!snapshot.ids.length) {
                if (end > state.evidence_end) {
                  state.tasks.clear();
                  state.shells.clear();
                  state.queued.clear();
                  state.pending = 0;
                  state.background_since = null;
                }
                continue;
              }
              for (const id of snapshot.ids) {
                if (!state.tasks.has(id) && !state.completed.has(id)) {
                  state.tasks.set(id, null);
                }
              }
              markBackgroundWait(state, state.tasks.size, snapshot.at, end);
            }
          }
        }
        if (state.answer.complete) {
          state.last_final_end = end;
          state.initial_turn_ended = true;
        }
      }
    },
    silent_stops.length
      ? (end) => {
          for (const snapshot of silent_stops) {
            if (
              state.active &&
              snapshot.offset === end &&
              snapshot.ids.some((id) => state.tasks.has(id))
            ) {
              markBackgroundWait(state, state.tasks.size, snapshot.at, end);
            }
          }
        }
      : undefined
  );
  if (observations.size >= 32) {
    const oldest = observations.keys().next().value;
    if (oldest !== undefined) {
      observations.delete(oldest);
    }
  }
  observations.set(key, {
    ino: stat.ino,
    size: stat.size,
    mtime: stat.mtimeMs,
    reservation_end: reservation?.end ?? null,
    stops,
    state
  });
  const last = state.answer;
  const resumed = state.resumed_at_offset !== null;
  const active = state.active && !state.foreign_notification;
  const snapshot_stat = fs.statSync(file);
  const unchanged =
    snapshot_stat.ino === stat.ino &&
    snapshot_stat.size === stat.size &&
    snapshot_stat.mtimeMs === stat.mtimeMs;
  const quiescent =
    active &&
    !state.queued_inputs.length &&
    !tools.size &&
    !state.tasks.size &&
    state.background_since === null &&
    unchanged;
  // A rejected turn cannot deliver a queued notice, so each remaining task
  // that has queued its completion notice no longer holds the window.
  const rejection_settled =
    quiescent ||
    (active &&
      !state.queued_inputs.length &&
      !tools.size &&
      state.pending <= state.tasks.size &&
      [...state.tasks.keys()].every((id) => state.queued.has(id)) &&
      unchanged);
  const complete_idle = quiescent && last?.complete && !state.provider_error;
  const idle_key = complete_idle
    ? JSON.stringify([
        stat.ino,
        stat.size,
        stat.mtimeMs,
        state.resumed_at_offset,
        last.end,
        stops
      ])
    : null;
  const terminal = terminalResultOf(last?.text);
  // A verified PR can settle at an idle pane while background work is
  // outstanding. A newly submitted human prompt still owns the window.
  const pr_idle_key =
    active &&
    !state.queued_inputs.length &&
    !tools.size &&
    !state.provider_error &&
    state.resumed_at_offset !== stat.size &&
    unchanged
      ? JSON.stringify([stat.ino, stat.size, stat.mtimeMs, stops])
      : null;
  const grace_wait =
    !resumed &&
    idle_key !== null &&
    state.grace_offset !== null &&
    last &&
    state.grace_offset < last.end &&
    terminal?.kind === 'recovery_wait' &&
    terminal.reason === 'provider'
      ? { limit: state.limit }
      : null;
  const account_refusal =
    !resumed &&
    active &&
    !state.limit &&
    !state.queued_inputs.length &&
    !tools.size &&
    !state.tasks.size &&
    state.background_since === null &&
    unchanged &&
    state.account_refusal
      ? {
          at: state.account_refusal.at,
          key: JSON.stringify([
            stat.ino,
            stat.size,
            stat.mtimeMs,
            state.account_refusal.end,
            stops
          ])
        }
      : null;
  return {
    reservation,
    offset: stat.size,
    background_since: !resumed && state.active ? state.background_since : null,
    wake_queued_at:
      state.pending > 0 && state.queued.size >= state.pending
        ? Math.max(...state.queued.values())
        : null,
    evidence_end: state.evidence_end,
    // A resumed conversation can still list a task from before the launch offset.
    resumed_task_ids: launch.offset > 0 ? [...state.tasks.keys()] : null,
    pending_launch: state.tasks.size > 0,
    active: !resumed && active,
    feedback: state.feedback,
    activity_at: state.activity_at,
    tool_running: tools.size > 0,
    pr_idle_key,
    idle_key,
    grace_wait,
    limit: state.limit,
    rejection:
      !resumed && rejection_settled && state.rejection
        ? {
            outage: state.rejection.outage,
            key: JSON.stringify([
              stat.ino,
              stat.size,
              stat.mtimeMs,
              state.rejection.end,
              stops
            ])
          }
        : null,
    account_refusal,
    provider_error: resumed
      ? state.original_provider_error
      : state.provider_error,
    answer:
      !resumed &&
      last?.complete &&
      (!reservation || state.feedback || last.end >= reservation.end)
        ? last
        : null,
    resumed: resumed
      ? {
          active,
          answer: last,
          background_since: state.background_since,
          provider_error: state.provider_error,
          idle_key
        }
      : null
  };
}
