import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { assistantText, firstLine } from './interactive-progress.js';
import { codexResultText } from './result-record.js';
import { createSessionRefTranscript } from './session-ref-transcript.js';

/** @typedef {{round:number,opening_id?:string,cursor?:number,prefix?:string,owner?:string}} Reentry */

/** @param {string} value */
function digest(value) {
  return createHash('sha256').update(value).digest('hex');
}

/** @param {any} record */
function owner(record) {
  return digest(
    JSON.stringify([
      record.attempt_id,
      record.session_id,
      record.pane_id,
      record.provider,
      record.cwd,
      record.launched_at
    ])
  );
}

/** @param {string} file
 * @param {any} record
 * @param {number} round
 * @returns {Reentry}
 */
export function holdBoundary(file, record, round) {
  const text = fs.readFileSync(file, 'utf8');
  return {
    round,
    owner: owner(record),
    cursor: Buffer.byteLength(text),
    prefix: digest(text)
  };
}

/**
 * Read the input BEFORE this exact result. A fresh timestamp alone does not
 * distinguish a replay from an answer. Only a hash of the input is retained.
 *
 * @param {string} file
 * @param {any} record
 * @param {Reentry} prior
 * @param {import('./queue-store.js').InteractiveLastMessage} message
 * @param {import('./worker-session.js').WorkerHub} hub
 * @param {string|null} [question_id]
 * @returns {Promise<string|null>}
 */
export async function freshAnswer(
  file,
  record,
  prior,
  message,
  hub,
  question_id = null
) {
  if (
    !record.session_id ||
    !record.attempt_id ||
    !record.pane_id ||
    (prior.owner && prior.owner !== owner(record))
  ) {
    return null;
  }
  const bytes = fs.readFileSync(file);
  if (prior.cursor !== undefined) {
    if (
      prior.cursor > bytes.length ||
      digest(bytes.subarray(0, prior.cursor).toString()) !== prior.prefix
    ) {
      return null;
    }
  } else if (!prior.opening_id || prior.opening_id !== record.opening_id) {
    return null;
  }
  const session_id = record.session_id;
  const agent = record.provider;
  const transcript = createSessionRefTranscript(agent);
  let started = prior.cursor !== undefined;
  let direct = '';
  let matched = false;
  let request = '';
  let answered = false;
  /** @type {any} */
  let previous = null;
  const lines = bytes
    .subarray(prior.cursor || 0)
    .toString()
    .split('\n');
  for (const line of lines) {
    if (!line.trim()) {
      continue;
    }
    const raw = JSON.parse(line);
    const preceding = previous;
    previous = raw;
    if (raw.isSidechain || raw.isMeta) {
      continue;
    }
    if (
      (raw.type === 'session_meta' && raw.payload?.id !== session_id) ||
      (raw.sessionId && raw.sessionId !== session_id) ||
      (raw.conversation_id && raw.conversation_id !== session_id)
    ) {
      return null;
    }
    const events = /** @type {any[]} */ (transcript.project(line));
    const payload = raw.payload;
    const content = raw.message?.content;
    const input = events.find(
      (item) => item.type === 'user' || item.item?.type === 'user_message'
    );
    const text = input?.message?.content ?? input?.item?.text;
    const typed = (
      typeof text === 'string'
        ? text
        : Array.isArray(text)
          ? text
              .filter((part) => part.type === 'text')
              .map((part) => part.text)
              .join('\n')
          : ''
    ).trim();
    if (prior.opening_id && typed.includes('개설 표식: ' + prior.opening_id)) {
      started = true;
      direct = '';
      request = '';
      answered = false;
      continue;
    }
    if (!started) {
      continue;
    }
    if (
      raw.type === 'event_msg' &&
      ['task_started', 'turn_aborted'].includes(payload?.type)
    ) {
      direct = '';
      request = '';
      answered = false;
      matched = false;
    }
    const response =
      request &&
      ((agent === 'codex' &&
        raw.type === 'response_item' &&
        ['function_call_output', 'custom_tool_call_output'].includes(
          payload?.type
        ) &&
        payload.call_id === request) ||
        (agent === 'claude' &&
          raw.type === 'user' &&
          Array.isArray(content) &&
          content.some(
            (part) =>
              part.type === 'tool_result' &&
              part.tool_use_id === request &&
              !part.is_error
          )) ||
        (agent === 'agy' &&
          raw.type === 'GENERIC' &&
          preceding?.type === 'PLANNER_RESPONSE' &&
          preceding.step_index != null &&
          request === 'agy-step-' + preceding.step_index));
    if (response) {
      if (matched || answered) {
        return null;
      }
      answered = true;
    }
    if (typed) {
      if (matched) {
        return null;
      }
      if (agent === 'agy') {
        request = '';
        answered = false;
      }
      direct =
        /^(?:\[worker\]|이 세션은 Worker 작업이|<[^>]+>|# AGENTS\.md|개설 표식:)/.test(
          typed
        )
          ? ''
          : typed;
    }
    if (
      agent === 'agy' &&
      raw.type === 'PLANNER_RESPONSE' &&
      Array.isArray(raw.tool_calls) &&
      raw.tool_calls.some(
        (/** @type {{name?:string}|null} */ call) =>
          call?.name === 'ask_question'
      )
    ) {
      request =
        raw.tool_calls.length === 1 && Number.isSafeInteger(raw.step_index)
          ? 'agy-step-' + raw.step_index
          : '';
      answered = false;
      direct = '';
    }
    if (
      raw.type === 'response_item' &&
      ['function_call', 'custom_tool_call'].includes(payload?.type) &&
      /request_user_input$/.test(payload.name)
    ) {
      request = payload.call_id;
      answered = false;
      direct = '';
    }
    if (raw.type === 'assistant' && Array.isArray(content)) {
      const ask = content.find(
        (part) => part.type === 'tool_use' && part.name === 'AskUserQuestion'
      );
      if (ask) {
        request = ask.id;
        answered = false;
        direct = '';
      }
    }
    const at = Date.parse(raw.timestamp || raw.created_at);
    if (at === message.at) {
      const answer =
        agent === 'codex' &&
        raw.type === 'response_item' &&
        payload?.role === 'assistant'
          ? codexResultText(payload.content)
          : events.map(assistantText).find((value) => value !== null);
      matched ||=
        !!answer && firstLine(answer) === (message.first_line || message.text);
    }
  }
  // A hub proof describes the latest reply at query time. A tool call alone
  // cannot bind it to an earlier assistant message.
  if (!matched || (!direct && !answered)) {
    return null;
  }
  const subject = { session_id, agent, file };
  const proof = await hub('answer-evidence', subject);
  if (!proof?.ok) {
    return null;
  }
  if (proof.request_id) {
    if (
      !answered ||
      proof.session_id !== session_id ||
      proof.answer_source !== 'user' ||
      proof.request_id !== request ||
      (question_id && question_id !== request)
    ) {
      return null;
    }
  } else {
    if (
      proof.session_id !== session_id ||
      proof.request_id !== null ||
      !direct ||
      request
    ) {
      return null;
    }
    const dec = await hub('declaration', subject);
    if (
      !dec?.ok ||
      !(
        (dec.protocol === 'v1' && dec.participation === 'valid') ||
        (dec.protocol === 'legacy' && dec.legacy_list === false)
      )
    ) {
      return null;
    }
  }
  if (!bytes.equals(fs.readFileSync(file))) {
    return null;
  }
  return digest(
    JSON.stringify([
      owner(record),
      prior.round,
      prior.prefix || prior.opening_id,
      proof.request_id || direct
    ])
  );
}
