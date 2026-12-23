/**
 * Last assistant line of an interactive session's transcript (UI-ri8n §3.1).
 *
 * The reconcile pass reads only the file's tail, so a long session costs one
 * bounded read per changed mtime. Lines go through the same projection the
 * transcript drawer uses, which keeps "what counts as an assistant message"
 * in one place for both providers.
 */
import { createHash } from 'node:crypto';
import nodeFs from 'node:fs';
import { readClaudeTurn } from './claude-hub-turn.js';
import {
  codexResultText,
  hideResultRecord,
  looksLikeResultLine,
  readResultRecord,
  resultBinding,
  resultTurn
} from './result-record.js';
import { createSessionRefTranscript } from './session-ref-transcript.js';

export const PROGRESS_TAIL_BYTES = 64 * 1024;
export const PROGRESS_MESSAGE_MAX_CHARS = 160;
/**
 * The display excerpt budget of a conversation's last message in code points
 * (UI-nuwy §3.3, UI-5chz).
 */
export const PROGRESS_EXCERPT_MAX_CHARS = 400;

/**
 * The three conversation-turn result lines (dotfiles `Worker 세션 대화`):
 * the current prefixes, then the old ones, which stay read-compatible with
 * the same meaning because conversations opened on the old block and their
 * transcripts remain (UI-3713 §3.1).
 *
 * @type {ReadonlyArray<[string, 'handoff'|'takeover'|'hold']>}
 */
const RESULT_LINE_PREFIXES = [
  ['워커가 이어감 ·', 'handoff'],
  ['이 대화에서 마무리 ·', 'takeover'],
  ['나중에 ·', 'hold'],
  ['인계 ·', 'handoff'],
  ['인수 ·', 'takeover'],
  ['보류 ·', 'hold']
];

/**
 * `자동 진행 · <고른 것> — 되돌리기: <값>[ — <사유>]` (UI-19sj §3.1). The
 * chosen text may itself hold ` — `; the last ` — 되돌리기:` splits it off.
 * An undo value never starts with `—`, so an empty value cannot borrow the
 * reason that follows it.
 */
const AUTO_PROCEED_LINE =
  /^자동 진행 ·\s+(\S.*?)\s+—\s+되돌리기:\s*((?!—)\S.*?)(?:\s+—\s+(\S.*))?$/;

const REVERIFY_CHOICE =
  /^실패 단계 재실행 — 간헐 실패 · 대조 기록 (\S+) · 수정 Bead (\S+)$/;

/**
 * @param {string} line
 */
export function parseReverifyChoice(line) {
  const chosen = AUTO_PROCEED_LINE.exec(line)?.[1] ?? '';
  const match = REVERIFY_CHOICE.exec(chosen);
  return match ? { comparison: match[1], fix_bead: match[2] } : null;
}

/**
 * Whether a `자동 진행 ·` line carries a chosen text and an undo value, and a
 * reason when that value is `없음` (UI-19sj §3.1).
 *
 * @param {string} line
 * @returns {boolean}
 */
function isAutoProceedLine(line) {
  const match = AUTO_PROCEED_LINE.exec(line);
  if (!match) {
    return false;
  }
  const value = match[2].trim();
  if (value.endsWith('—')) {
    return false;
  }
  return value !== '없음' || typeof match[3] === 'string';
}

/**
 * Read a conversation result line off a message's FIRST non-empty line; the
 * line is returned whole, never cut to the display budget.
 *
 * @param {unknown} first_line
 * @returns {{ kind: 'handoff'|'takeover'|'hold'|'fix_wait'|'auto_proceed', line: string, bead_id?: string }|null}
 */
export function parseConversationResult(first_line) {
  if (typeof first_line !== 'string') {
    return null;
  }
  const line = first_line.trim();
  if (line.startsWith('수정 대기 ·')) {
    const match =
      /^수정 대기 ·\s+([A-Za-z][A-Za-z0-9_-]*-[a-z0-9]+(?:\.[0-9]+)*)(?=\s|$)/.exec(
        line
      );
    return match ? { kind: 'fix_wait', line, bead_id: match[1] } : null;
  }
  if (line.startsWith('자동 진행 ·')) {
    return isAutoProceedLine(line) ? { kind: 'auto_proceed', line } : null;
  }
  for (const [prefix, kind] of RESULT_LINE_PREFIXES) {
    if (line.startsWith(prefix)) {
      return { kind, line };
    }
  }
  return null;
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Text of one projected event when it is an assistant message, else null.
 *
 * @param {unknown} event
 * @returns {string|null}
 */
export function assistantText(event) {
  if (!isObject(event)) {
    return null;
  }
  if (event.type === 'assistant' && isObject(event.message)) {
    const content = event.message.content;
    if (typeof content === 'string') {
      return content;
    }
    if (!Array.isArray(content)) {
      return null;
    }
    /** @type {string[]} */
    const parts = [];
    for (const block of content) {
      if (
        isObject(block) &&
        block.type === 'text' &&
        typeof block.text === 'string'
      ) {
        parts.push(block.text);
      }
    }
    return parts.length > 0 ? parts.join('\n') : null;
  }
  if (
    event.type === 'item.completed' &&
    isObject(event.item) &&
    event.item.type === 'agent_message' &&
    typeof event.item.text === 'string'
  ) {
    return event.item.text;
  }
  return null;
}

/**
 * First non-empty line of a message, uncut.
 *
 * @param {string} text
 * @returns {string|null}
 */
export function firstLine(text) {
  const line = text
    .split('\n')
    .map((part) => part.trim())
    .find((part) => part.length > 0);
  return line === undefined ? null : line;
}

/**
 * Cut a value to a code-point budget, so a surrogate pair is never split.
 *
 * @param {string} value
 * @param {number} max
 * @returns {string}
 */
function cut(value, max) {
  return Array.from(value).slice(0, max).join('');
}

/**
 * Epoch ms of the projected event's timestamp, falling back to the raw record
 * when the adapter leaves the timestamp there.
 *
 * @param {string} line
 * @param {unknown} event
 * @returns {number|null}
 */
function lineTimestamp(line, event) {
  try {
    const record =
      isObject(event) && typeof event.timestamp === 'string'
        ? event
        : JSON.parse(line);
    if (isObject(record) && typeof record.timestamp === 'string') {
      const at = Date.parse(record.timestamp);
      return Number.isFinite(at) ? at : null;
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * @typedef {{session: string, row: string, prerequisite_handoff?:boolean, prerequisite_check?:boolean, confirmed: Record<string, import('./result-record.js').ConfirmedRecord>}} ResultContext
 */

/**
 * @param {string} value
 */
function digest(value) {
  return createHash('sha256').update(value).digest('hex');
}

/**
 * @param {string} event_id
 * @param {boolean} final
 * @param {string|null} session
 * @param {string|null} turn
 */
export function resultIdentity(event_id, final, session, turn) {
  return digest(JSON.stringify([event_id, final, session, turn]));
}

/**
 * @param {'claude'|'codex'|'agy'} provider
 * @param {string[]} lines
 * @param {ResultContext} context
 * @param {number} first_candidate
 * @returns {(import('./queue-store.js').InteractiveLastMessage & {first_line: string, excerpt: string})|null}
 */
function readRecordedAnswer(provider, lines, context, first_candidate) {
  const transcript = createSessionRefTranscript(provider);
  const entries = lines.map((line) => {
    try {
      const raw = JSON.parse(line);
      return isObject(raw) ? raw : {};
    } catch {
      return {};
    }
  });
  const metadata = entries.find((entry) => entry.type === 'session_meta');
  for (let index = entries.length - 1; index >= first_candidate; index -= 1) {
    const entry = entries[index];
    const payload = isObject(entry.payload) ? entry.payload : {};
    if (
      provider === 'codex' &&
      first_candidate > 0 &&
      ((entry.type === 'response_item' && payload.role === 'user') ||
        (entry.type === 'event_msg' &&
          (payload.type === 'user_message' ||
            payload.type === 'task_started' ||
            payload.type === 'turn_aborted')))
    ) {
      return null;
    }
    const event =
      provider === 'codex'
        ? null
        : transcript
            .project(lines[index])
            .find((item) => assistantText(item) !== null);
    const text =
      provider === 'codex'
        ? entry.type === 'response_item' &&
          payload.type === 'message' &&
          payload.role === 'assistant'
          ? codexResultText(payload.content)
          : null
        : assistantText(event);
    const head = text === null ? null : firstLine(text);
    if (text === null || head === null) {
      continue;
    }
    const { turn, final } = resultTurn(provider, entries, index, text);
    const session_value =
      provider === 'codex'
        ? isObject(metadata?.payload)
          ? metadata.payload.id
          : null
        : provider === 'claude'
          ? entry.sessionId
          : (entry.conversation_id ?? context.session);
    const session = typeof session_value === 'string' ? session_value : null;
    // Offsets in the append-only transcript distinguish equal replies in one turn.
    const event_id = digest(JSON.stringify([index, entry.uuid ?? null, text]));
    const read = readResultRecord(
      {
        text,
        role: 'assistant',
        final,
        complete: true,
        session,
        turn,
        row: context.row,
        event_id
      },
      resultBinding(context, turn),
      'v1',
      context.confirmed,
      digest
    );
    const hidden = hideResultRecord(text);
    return {
      text: cut(head, PROGRESS_MESSAGE_MAX_CHARS),
      first_line: head,
      at: lineTimestamp(lines[index], event),
      excerpt: cut(
        hidden.replace(/\s+/g, ' ').trim(),
        PROGRESS_EXCERPT_MAX_CHARS
      ),
      result_evidence: {
        ...read,
        identity: resultIdentity(event_id, final, session, turn),
        body:
          read.outcome.status === 'confirmed' && read.outcome.kind === 'hold'
            ? text.split(/\r?\n/).slice(2).join('\n').trim()
            : '',
        missing_result_line: looksLikeResultLine(head),
        ...(hidden !== text ? { record_line: true } : {})
      }
    };
  }
  return null;
}

/**
 * Read the last assistant message from a transcript tail; null when the tail
 * carries none or the file cannot be read. `text` is the first non-empty line
 * cut to 160 code points (the card's progress line), `first_line` the same
 * line uncut (a long result line must stay whole), and `excerpt` the whole
 * message with whitespace collapsed, cut to 400 code points.
 *
 * With completed_turn_only, a Claude hub may act only on the current turn's
 * final text. The default keeps the latest display excerpt across turns.
 *
 * @param {{ provider: 'claude'|'codex'|'agy', file: string, opening_id?:string, result_context?: ResultContext, since_offset?: number, completed_turn_only?: boolean, claude_turn?: Parameters<typeof readClaudeTurn>[1], observe_turn?: (turn: ReturnType<typeof readClaudeTurn>) => void, fs?: Pick<typeof nodeFs, 'statSync'|'openSync'|'readSync'|'closeSync'> }} input
 * @returns {(import('./queue-store.js').InteractiveLastMessage & {first_line: string, excerpt: string})|null}
 */
export function readLastAssistantMessage(input) {
  if (input.claude_turn) {
    const turn = readClaudeTurn(input.file, input.claude_turn);
    input.observe_turn?.(turn);
    const answer = turn?.answer;
    const head = answer && firstLine(answer.text);
    return answer && head
      ? {
          text: cut(head, PROGRESS_MESSAGE_MAX_CHARS),
          first_line: head,
          at: answer.at,
          excerpt: cut(
            hideResultRecord(answer.text).replace(/\s+/g, ' ').trim(),
            PROGRESS_EXCERPT_MAX_CHARS
          )
        }
      : null;
  }
  const file_system = input.fs || nodeFs;
  const size = file_system.statSync(input.file).size;
  const floor = Math.max(0, input.since_offset || 0);
  const start =
    input.result_context || input.opening_id
      ? 0
      : Math.max(floor, size - PROGRESS_TAIL_BYTES);
  if (start >= size) {
    return null;
  }
  const buffer = Buffer.alloc(size - start);
  const fd = file_system.openSync(input.file, 'r');
  try {
    file_system.readSync(fd, buffer, 0, buffer.length, start);
  } finally {
    file_system.closeSync(fd);
  }
  const lines = buffer.toString('utf8').split('\n');
  let first_candidate = 0;
  if (input.opening_id) {
    // Transcript mtime alone also advances for tool and metadata events.
    const marker = '개설 표식: ' + input.opening_id;
    const boundary = lines.findIndex((line) => {
      if (!line.includes(marker)) {
        return false;
      }
      try {
        const event = JSON.parse(line);
        return input.provider === 'claude'
          ? event.type === 'user' && !event.isSidechain
          : input.provider === 'agy'
            ? event.type === 'USER_INPUT'
            : (event.type === 'response_item' &&
                event.payload?.role === 'user') ||
              (event.type === 'event_msg' &&
                event.payload?.type === 'user_message');
      } catch {
        return false;
      }
    });
    if (boundary < 0) {
      return null;
    }
    // Limit answers only. Codex starts the turn before the opening prompt,
    // and resultTurn needs its original boundaries and stable event offsets.
    first_candidate = boundary + 1;
  }
  if (input.result_context) {
    return readRecordedAnswer(
      input.provider,
      lines,
      input.result_context,
      first_candidate
    );
  }
  // A tail cut starts inside a record; that fragment is not a line of its
  // own. `since_offset` is the caller's line boundary and is kept whole.
  if (start > floor) {
    lines.shift();
  }
  const transcript = createSessionRefTranscript(input.provider);
  const require_completion =
    input.provider === 'claude' && input.completed_turn_only;
  let completed = false;
  /** @type {{ text: string, at: number|null, first_line: string, excerpt: string }|null} */
  let last = null;
  for (const line of lines.slice(first_candidate)) {
    for (const event of transcript.project(line)) {
      if (require_completion && isObject(event)) {
        if (event.type === 'result') {
          completed = event.subtype === 'success' && event.is_error !== true;
        } else {
          // A prompt, tool result, or new assistant block supersedes the
          // previous answer even when it supplies no displayable text.
          last = null;
          completed = false;
          if (event.type === 'assistant' && isObject(event.message)) {
            const { content, stop_reason } = event.message;
            if (
              Array.isArray(content) &&
              content.some((part) => isObject(part) && part.type === 'tool_use')
            ) {
              continue;
            }
            completed =
              stop_reason === 'end_turn' || stop_reason === 'stop_sequence';
          }
        }
      }
      const text = assistantText(event);
      const head = text === null ? null : firstLine(text);
      if (text !== null && head !== null) {
        last = {
          text: cut(head, PROGRESS_MESSAGE_MAX_CHARS),
          at: lineTimestamp(line, event),
          first_line: head,
          excerpt: cut(
            hideResultRecord(text).replace(/\s+/g, ' ').trim(),
            PROGRESS_EXCERPT_MAX_CHARS
          )
        };
      }
    }
  }
  return require_completion && !completed ? null : last;
}
