import fs from 'node:fs';
import { readHubRecord } from './hub-attempt.js';

export const CORRECTION_PROMPT = '작업 상태에 맞는 결과 줄로 마무리해 주세요';
export const CORRECTION_IDLE_MS = 120_000;

/**
 * @typedef {{ text:string, at:number, end:number, complete:boolean }} TurnAnswer
 * @typedef {{anchored:boolean, active:boolean, feedback:boolean, activity_at:number,
 *   tools:Set<string>, answer:TurnAnswer|null, provider_error:string|null, ancestors:Set<string>}} TurnState
 */

/** @type {Map<string, {ino:number, size:number, mtime:number, reservation_end:number|null, state:TurnState}>} */
const observations = new Map();

/** @param {any} content */
function contentText(content) {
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
 * Keep a cursor at a complete JSONL boundary. A hook process and a restarted
 * server can rebuild the same state from the launch offset.
 *
 * @param {string} file
 * @param {number} offset
 * @param {number} limit
 * @param {(record: any, end: number) => void} consume
 */
function scanLines(file, offset, limit, consume) {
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
 * @param {string} file
 * @param {{dir: string, attempt_id: string, session_id: string}} binding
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
  const stat = fs.statSync(file);
  const key = JSON.stringify([dir, file, session_id, launch.launched_at]);
  const previous = observations.get(key);
  const reuse =
    previous &&
    previous.ino === stat.ino &&
    previous.size <= stat.size &&
    (previous.size !== stat.size || previous.mtime === stat.mtimeMs) &&
    previous.reservation_end === (reservation?.end ?? null)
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
    ancestors: new Set()
  };
  const tools = state.tools;
  // Do not retain a partly updated cursor after malformed or incomplete data.
  observations.delete(key);
  scanLines(file, reuse?.size ?? launch.offset, stat.size, (record, end) => {
    if (
      record.isSidechain ||
      (record.sessionId && record.sessionId !== session_id)
    ) {
      return;
    }
    const at = Date.parse(record.timestamp);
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
    if (
      state.active &&
      reservation &&
      end > reservation.end &&
      ((attachment?.type === 'hook_blocking_error' &&
        attachment.hookEvent === 'Stop' &&
        attachment.blockingError?.blockingError === CORRECTION_PROMPT) ||
        (record.type === 'user' &&
          record.isMeta === true &&
          text === 'Stop hook feedback:\n' + CORRECTION_PROMPT))
    ) {
      state.feedback = true;
      if (record.uuid) {
        state.ancestors.clear();
        state.ancestors.add(record.uuid);
      }
      state.activity_at = Math.max(state.activity_at, at || 0);
      state.answer = null;
      return;
    }
    if (record.type === 'user') {
      const results = Array.isArray(content)
        ? content.filter((block) => block?.type === 'tool_result')
        : [];
      if (results.length > 0 && state.active) {
        for (const result of results) {
          tools.delete(result.tool_use_id);
        }
        state.activity_at = Math.max(state.activity_at, at || 0);
      } else if (record.isMeta && !record.isCompactSummary) {
        // Other hooks can supply context on this same turn.
        return;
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
      }
      state.answer = null;
      return;
    }
    if (!state.active) {
      return;
    }
    if (record.type === 'result' && state.answer) {
      state.answer.complete =
        record.subtype === 'success' &&
        !record.is_error &&
        record.result === state.answer.text;
      return;
    }
    if (record.type !== 'assistant') {
      return;
    }
    state.answer = null;
    if (record.isApiErrorMessage) {
      state.provider_error = text || 'provider_error';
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
    state.activity_at = Math.max(state.activity_at, at);
    for (const block of Array.isArray(content) ? content : []) {
      if (block?.type === 'tool_use') {
        tools.add(block.id);
      }
    }
    if (text.trim() && !tools.size && message?.stop_reason !== 'tool_use') {
      state.answer = {
        text,
        at,
        end,
        complete: ['end_turn', 'stop_sequence'].includes(message.stop_reason)
      };
    }
  });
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
    state
  });
  const last = state.answer;
  return {
    reservation,
    active: state.active,
    feedback: state.feedback,
    activity_at: state.activity_at,
    tool_running: tools.size > 0,
    provider_error: state.provider_error,
    answer:
      last?.complete &&
      (!reservation || state.feedback || last.end >= reservation.end)
        ? last
        : null
  };
}
