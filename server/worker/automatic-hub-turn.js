import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { scanLines } from './claude-hub-turn.js';
import { codexResultText } from './result-record.js';
import { verdict as agyVerdict } from './runner/agy.js';
import {
  classifyProviderOutage,
  isWorkspaceCreditLimit
} from './runner/codex-outage.js';
import { terminalResultLineOf } from './runner/session.js';
import {
  codexTaskErrorMessage,
  createSessionRefTranscript
} from './session-ref-transcript.js';

/** @typedef {{id:string,root:string,start:number,end:number,digest:string,size:number,limit_kind:'workspace_credits'|'usage_limit_reached',resets_at:number|null}} CodexLimitTurn */

/**
 * Group consecutive rejections of the same input with the original request.
 * The hub independently verifies the exact input and owner under its pane lock.
 *
 * @param {string} file
 * @param {string} session_id
 */
export function readCodexLimit(file, session_id) {
  const size = fs.statSync(file).size;
  // Ordinary progress polls need only the last record. Read the history for
  // request identity only on a possible failure or an oversized final line.
  const tail = Buffer.alloc(Math.min(size, 8192));
  const fd = fs.openSync(file, 'r');
  try {
    if (
      fs.readSync(fd, tail, 0, tail.length, size - tail.length) !==
        tail.length ||
      tail.at(-1) !== 10
    ) {
      return null;
    }
  } finally {
    fs.closeSync(fd);
  }
  const boundary = tail.lastIndexOf(10, -2);
  if (boundary >= 0 || size === tail.length) {
    const last = JSON.parse(tail.toString('utf8', boundary + 1));
    if (
      last.type !== 'event_msg' ||
      last.payload?.type !== 'task_complete' ||
      !last.payload.error
    ) {
      return null;
    }
  }
  let start = NaN;
  let id = '';
  let input = '';
  let root = '';
  let previous = '';
  /** @type {CodexLimitTurn|null} */
  let failure = null;
  scanLines(file, 0, size, (row) => {
    const event = row.payload;
    failure = null;
    if (row.type === 'response_item' && event?.role === 'user') {
      input = event.content?.[0]?.text;
    }
    if (row.type !== 'event_msg') {
      return;
    }
    if (event.type === 'task_started') {
      start = Date.parse(row.timestamp);
      id = event.turn_id;
      input = '';
    } else if (event.type === 'turn_aborted') {
      previous = '';
    } else if (event.type === 'task_complete') {
      const end = Date.parse(row.timestamp);
      const outage = classifyProviderOutage({
        raw: [{ type: 'error', message: codexTaskErrorMessage(event.error) }],
        finished_at: end
      });
      if (
        !id ||
        event.turn_id !== id ||
        outage?.detail !== 'usage_limit' ||
        outage.scope !== 'account'
      ) {
        previous = '';
        return;
      }
      if (!input || input !== previous) {
        root = id;
      }
      previous = input;
      const digest = createHash('sha256')
        .update(JSON.stringify([session_id, root]))
        .digest('hex');
      failure = {
        id,
        root,
        start,
        end,
        digest,
        size,
        limit_kind: isWorkspaceCreditLimit(outage.message)
          ? 'workspace_credits'
          : 'usage_limit_reached',
        resets_at: outage.resets_at
      };
    }
  });
  return /** @type {CodexLimitTurn|null} */ (failure);
}

/**
 * @param {any[]} records
 * @param {string} task_prompt
 */
function codexTurn(records, task_prompt) {
  const projection = createSessionRefTranscript('codex');
  let anchored = false;
  let human = false;
  let complete = false;
  let completed_at = null;
  let interrupted = false;
  /** @type {Set<string>} */
  const pending = new Set();
  let turn_id = null;
  let answer = null;
  let refusal = null;
  let limit = null;
  /** @type {{text:string, wire:string}|null} */
  let last_input = null;
  for (const record of records) {
    const payload = record.payload;
    const message =
      record.type === 'response_item' && payload?.type === 'message'
        ? payload
        : null;
    const text = message && codexResultText(message.content);
    const event =
      message?.role === 'user'
        ? text &&
          !/^\s*(?:# AGENTS\.md instructions for |<environment_context>)/.test(
            text
          )
          ? { type: 'user_message', message: text }
          : null
        : message?.role === 'assistant'
          ? { type: 'agent_message', message: text }
          : record.type === 'event_msg'
            ? payload
            : record;
    // Only the original uninterrupted launch may override a running pane.
    if (anchored) {
      if (
        ['task_started', 'turn_aborted', 'error', 'turn.failed'].includes(
          event?.type
        )
      ) {
        interrupted = true;
      }
      if (record.type === 'response_item') {
        if (['function_call', 'custom_tool_call'].includes(payload?.type)) {
          if (!payload.call_id) {
            interrupted = true;
          }
          pending.add(payload.call_id);
        } else if (
          ['function_call_output', 'custom_tool_call_output'].includes(
            payload?.type
          )
        ) {
          pending.delete(payload.call_id);
        }
      }
    }
    switch (event?.type) {
      case 'task_started':
        turn_id = event.turn_id;
        complete = false;
        answer = null;
        refusal = null;
        last_input = null;
        break;
      case 'user_message': {
        const input =
          typeof event.message === 'string' ? event.message.trim() : '';
        if (!input) {
          break;
        }
        if (
          last_input &&
          last_input.text === input &&
          last_input.wire !== record.type
        ) {
          last_input = null;
          break;
        }
        last_input = { text: input, wire: record.type };
        if (anchored) {
          human = true;
        } else {
          anchored = input === task_prompt.trim();
        }
        complete = false;
        answer = null;
        refusal = null;
        break;
      }
      case 'task_complete':
        complete = !!turn_id && event.turn_id === turn_id;
        completed_at = Date.parse(record.timestamp);
        if (complete && codexTaskErrorMessage(event.error)) {
          complete = false;
          answer = null;
          refusal = pending.size
            ? null
            : classifyProviderOutage({
                raw: projection.project(JSON.stringify(record)),
                finished_at: completed_at
              });
          break;
        }
        answer = event.last_agent_message ?? answer;
        refusal = null;
        break;
      case 'turn_aborted':
        complete = false;
        answer = null;
        if (event.turn_id != null && event.turn_id !== turn_id) {
          refusal = null;
        }
        if (refusal?.detail === 'usage_limit' && refusal.scope === 'account') {
          limit = refusal;
        }
        break;
      case 'agent_message':
        answer = typeof event.message === 'string' ? event.message : null;
        complete = false;
        refusal = null;
        break;
      case 'error':
      case 'turn.failed': {
        const raw =
          record.type === 'event_msg'
            ? projection.project(JSON.stringify(record))
            : [record];
        refusal = classifyProviderOutage({
          raw,
          finished_at: Date.parse(record.timestamp)
        });
        complete = false;
        answer = null;
        break;
      }
      default:
        if (
          event?.type === 'agent_reasoning' ||
          (record.type === 'response_item' &&
            [
              'function_call',
              'custom_tool_call',
              'function_call_output',
              'custom_tool_call_output',
              'reasoning'
            ].includes(payload?.type))
        ) {
          answer = null;
          complete = false;
          refusal = null;
        }
    }
  }
  return anchored
    ? {
        line: complete && !human ? terminalResultLineOf(answer) : null,
        completed_at:
          complete && !human && !interrupted && !pending.size
            ? completed_at
            : null,
        limit,
        refusal:
          !human && refusal
            ? { reason: 'is_error', summary: refusal.message, outage: refusal }
            : null
      }
    : null;
}

/**
 * @param {any[]} records
 * @param {string} task_prompt
 */
function agyTurn(records, task_prompt) {
  let anchored = false;
  let human = false;
  let answer = null;
  let failure = null;
  for (const row of records) {
    if (row.type === 'USER_INPUT') {
      if (anchored) {
        human = true;
      } else {
        anchored = row.content?.trim() === task_prompt.trim();
      }
      answer = null;
      failure = null;
    } else if (row.type === 'PLANNER_RESPONSE' && row.source === 'MODEL') {
      answer =
        row.status === 'DONE' && !row.tool_calls?.length ? row.content : null;
      failure = null;
    } else if (row.event === 'result') {
      const result = agyVerdict({ raw: [row], exit: null, blocked: false });
      failure =
        result.reason === 'turn_failed'
          ? { reason: result.reason, summary: result.summary, outage: null }
          : null;
    }
  }
  return anchored
    ? {
        line: !human ? terminalResultLineOf(answer) : null,
        limit: null,
        refusal: !human ? failure : null
      }
    : null;
}

/**
 * Re-read a complete snapshot of this launch's transcript. File identity and
 * byte length also bind the later pane check to the same input and answer.
 *
 * @param {'codex'|'agy'} runner
 * @param {string} file
 * @param {{offset:number,launched_at:number,task_prompt:string}} launch
 */
export function readAutomaticHubTurn(runner, file, launch) {
  const stat = fs.statSync(file);
  const launched_at =
    runner === 'agy'
      ? Math.floor(launch.launched_at / 1000) * 1000
      : launch.launched_at;
  /** @type {any[]} */
  const records = [];
  scanLines(file, launch.offset, stat.size, (record) => {
    const at = Date.parse(record.timestamp ?? record.created_at);
    if (at >= launched_at || (records.length && !Number.isFinite(at))) {
      records.push(record);
    }
  });
  const latest = fs.statSync(file);
  if (
    stat.ino !== latest.ino ||
    stat.size !== latest.size ||
    stat.mtimeMs !== latest.mtimeMs
  ) {
    return null;
  }
  const turn =
    runner === 'codex'
      ? codexTurn(records, launch.task_prompt)
      : agyTurn(records, launch.task_prompt);
  return (
    turn && {
      ...turn,
      key: JSON.stringify([stat.ino, stat.size, stat.mtimeMs])
    }
  );
}
