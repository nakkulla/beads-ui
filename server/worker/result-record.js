import catalog from '../../generated/contracts/common-settings.json' with { type: 'json' };

const RECORD = catalog.result_record;
const BEAD = new RegExp(RECORD.target_patterns.bead);
const CHECK = RECORD.prerequisite.check;
const BRANCH = new RegExp(`^(?:${CHECK.branch_pattern})$`);
const SHA = new RegExp(`^(?:${CHECK.sha_pattern})$`);
export const PREREQUISITE_CAPABILITY = RECORD.prerequisite.capability_field;
export const PREREQUISITE_CHECK_CAPABILITY = CHECK.capability_field;
export const RESULT_RECORD_VERSION = RECORD.version;
const SPECIAL_PREFIXES = ['수정 대기 ·', '자동 진행 ·'];
const TARGET_PATTERNS = Object.values(RECORD.target_patterns).map(
  (pattern) => new RegExp(pattern)
);

export const RESULT_DEFER_TEXT = {
  not_final_assistant: '최종 답 아님',
  session_mismatch: '기록의 세션이 이 대화의 세션과 다름',
  turn_mismatch: '기록의 턴이 이 답의 턴과 다름',
  target_mismatch: '기록의 행이 이 대화의 행과 다름',
  truncated: '답 전체를 읽지 못함',
  missing_record: '기록 줄 없음',
  invalid_record: '기록 형식 오류',
  unsupported_version: '지원하지 않는 기록 버전',
  missing_kind: '결과 종류 없음',
  unsupported_kind: '지원하지 않는 결과 종류',
  invalid_target: '기록의 행 식별자 형식 오류',
  second_record: '두 번째 결과 기록',
  conflicting_record: '앞선 결과 기록과 충돌'
};

/** @typedef {'handoff'|'takeover'|'hold'} ResultKind */
/** @typedef {keyof typeof RESULT_DEFER_TEXT} DeferReason */
/** @typedef {{kind:'closed'|'verify'}|{kind:'merge',branch:string,sha:string}} PrerequisiteCheck */
/** @typedef {{id:string,condition:string,check?:PrerequisiteCheck}} PrerequisiteItem */
/** @typedef {{items: PrerequisiteItem[],source:'session'|'user',progress:string,remaining:string,decision_ref:string|null}} Prerequisite */
/** @typedef {{status: 'confirmed'|'reused', kind: ResultKind, display: string, prerequisite?:Prerequisite} | {status: 'deferred', reason: DeferReason, display: string} | {status: 'unhandled', display: string}} ResultRead */
/** @typedef {{session: string|null, turn: string|null, row: string|null, prerequisite_handoff?:boolean, prerequisite_check?:boolean}} ResultBinding */
/** @typedef {{result_record_version: number|null, result_record_row: string, prerequisite_handoff?:boolean, prerequisite_check?:boolean}} ResultFormat */
/** @typedef {{event_id: string, digest: string, kind: ResultKind, display: string, prerequisite?:Prerequisite, prerequisite_check?:boolean, prerequisite_digest?:string}} ConfirmedRecord */
/** @typedef {{outcome: ResultRead, identity: string, body: string, missing_result_line: boolean, record_line?: boolean, confirmation?: {binding: string, record: ConfirmedRecord}}} ResultEvidence */

/**
 * @param {{result_record_version: number|null, guard_versions?: number[], row: string|null}} context
 * @returns {'v1'|'legacy'}
 */
export function negotiatedResultFormat(context) {
  return context.result_record_version === RESULT_RECORD_VERSION &&
    context.guard_versions?.includes(RESULT_RECORD_VERSION) &&
    context.row
    ? 'v1'
    : 'legacy';
}

/**
 * Only the observed turn changes after the board pins this conversation.
 *
 * @param {Omit<ResultBinding,'turn'>} opening
 * @param {string|null} turn
 * @returns {ResultBinding}
 */
export function resultBinding(opening, turn) {
  return {
    session: opening.session,
    turn,
    row: opening.row,
    prerequisite_handoff: opening.prerequisite_handoff,
    prerequisite_check: opening.prerequisite_check
  };
}

/** @param {ResultFormat} format */
export function resultRecordEnv(format) {
  if (format.result_record_version !== RESULT_RECORD_VERSION) {
    return {};
  }
  return {
    [RECORD.negotiation.version_environment]: String(RESULT_RECORD_VERSION),
    [RECORD.negotiation.row_environment]: format.result_record_row,
    ...(format.prerequisite_handoff === true
      ? {
          [RECORD.prerequisite.environment]: '1',
          ...(format.prerequisite_check === true
            ? { [CHECK.environment]: '1' }
            : {})
        }
      : {})
  };
}

/** @param {string} text */
export function hideResultRecord(text) {
  const lines = text.split('\n');
  const first = lines.findIndex((line) => line.trim().length > 0);
  if (first >= 0 && lines[first + 1]?.startsWith(RECORD.prefix)) {
    lines.splice(first + 1, 1);
    return lines.join('\n');
  }
  return text;
}

/** @param {string} display */
export function looksLikeResultLine(display) {
  return [...Object.keys(catalog.legacy_prefixes), '직접 마무리 ·'].some(
    (prefix) => display.trim().startsWith(prefix)
  );
}

/** @param {unknown} value */
function validLine(value) {
  return (
    typeof value === 'string' &&
    /\P{White_Space}/u.test(value) &&
    !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(value)
  );
}

/** @param {any} check */
function validCheck(check) {
  const kinds = CHECK.fields_by_kind;
  if (
    !check ||
    typeof check.kind !== 'string' ||
    !Object.hasOwn(kinds, check.kind)
  ) {
    return false;
  }
  const fields = kinds[/** @type {keyof typeof kinds} */ (check.kind)];
  if (
    Object.keys(check).length !== fields.length ||
    !fields.every((key) => typeof check[key] === 'string')
  ) {
    return false;
  }
  if (check.kind !== 'merge') {
    return true;
  }
  const branch = String(check.branch);
  return (
    BRANCH.test(branch) &&
    !branch.startsWith('refs/') &&
    !branch.includes('..') &&
    !branch.endsWith('.') &&
    branch
      .split('/')
      .every(
        (part) => part && !part.startsWith('.') && !part.endsWith('.lock')
      ) &&
    SHA.test(check.sha)
  );
}

/** @param {any} value
 * @param {string} target
 * @param {boolean} [checked]
 * @returns {value is Prerequisite}
 */
export function validPrerequisite(value, target, checked = false) {
  const fields = RECORD.prerequisite.fields;
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).length !== Object.keys(fields).length ||
    !Object.keys(fields).every((key) => Object.hasOwn(value, key)) ||
    !fields.source.includes(value.source) ||
    !validLine(value.progress) ||
    !validLine(value.remaining) ||
    (value.decision_ref !== null && !validLine(value.decision_ref)) ||
    !Array.isArray(value.items) ||
    !value.items.length
  ) {
    return false;
  }
  const seen = new Set([target]);
  const item_keys = Object.keys(checked ? CHECK.item : fields.items[0]);
  for (const item of value.items) {
    if (
      !item ||
      typeof item !== 'object' ||
      Array.isArray(item) ||
      Object.keys(item).length !== item_keys.length ||
      !item_keys.every((key) => Object.hasOwn(item, key)) ||
      (checked && !validCheck(item.check)) ||
      typeof item.id !== 'string' ||
      BEAD.exec(item.id)?.[0] !== item.id ||
      seen.has(item.id) ||
      !validLine(item.condition)
    ) {
      return false;
    }
    seen.add(item.id);
  }
  return true;
}

/**
 * @param {any} payload
 * @param {ResultBinding} context
 * @returns {DeferReason|null}
 */
function recordError(payload, context) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return 'invalid_record';
  }
  if (!Object.hasOwn(payload, 'kind')) {
    return 'missing_kind';
  }
  if (!RECORD.kinds.includes(payload.kind)) {
    return 'unsupported_kind';
  }
  for (const [field, type] of Object.entries(RECORD.fields)) {
    if (
      type === 'integer'
        ? !Number.isInteger(payload[field])
        : typeof payload[field] !== type
    ) {
      return 'invalid_record';
    }
  }
  if (payload.v !== RESULT_RECORD_VERSION) {
    return 'unsupported_version';
  }
  if (
    !TARGET_PATTERNS.some(
      (pattern) => pattern.exec(payload.target)?.[0] === payload.target
    )
  ) {
    return 'invalid_target';
  }
  if (!context.session || payload.session !== context.session) {
    return 'session_mismatch';
  }
  if (!context.turn || payload.turn !== context.turn) {
    return 'turn_mismatch';
  }
  if (payload.target !== context.row) {
    return 'target_mismatch';
  }
  if (
    Object.hasOwn(payload, 'prerequisite') &&
    (context.prerequisite_handoff !== true ||
      payload.kind !== RECORD.prerequisite.kind ||
      !validPrerequisite(
        payload.prerequisite,
        payload.target,
        context.prerequisite_check === true
      ))
  ) {
    return 'invalid_record';
  }
  return null;
}

/**
 * @param {unknown} value
 * @returns {string}
 */
export function canonicalJson(value) {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(',')}]`;
  }
  if (value && typeof value === 'object') {
    return `{${Object.entries(value)
      .sort(([a], [b]) => (a < b ? -1 : Number(a > b)))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

/**
 * @param {ResultBinding & {text: string, role: string, final: boolean, complete: boolean, event_id: string}} message
 * @param {ResultBinding} context
 * @param {'v1'|'legacy'} format
 * @param {Record<string, ConfirmedRecord>} confirmed
 * @param {(value: string) => string} digest
 * @returns {{outcome: ResultRead, confirmation?: ResultEvidence['confirmation']}}
 */
export function readResultRecord(message, context, format, confirmed, digest) {
  const lines = message.text.split(/\r?\n/);
  const display = lines[0];
  /**
   * @param {DeferReason} reason
   * @returns {{outcome: ResultRead}}
   */
  const defer = (reason) => ({
    outcome: { status: 'deferred', reason, display }
  });
  if (!message.complete) {
    return defer('truncated');
  }
  if (message.role !== 'assistant' || !message.final) {
    return defer('not_final_assistant');
  }
  if (format === 'legacy') {
    const first = lines.find((line) => line.trim()) ?? '';
    for (const [prefix, kind] of Object.entries(catalog.legacy_prefixes)) {
      if (first.trim().startsWith(prefix)) {
        return {
          outcome: {
            status: 'confirmed',
            kind: /** @type {ResultKind} */ (kind),
            display: first
          }
        };
      }
    }
    return { outcome: { status: 'unhandled', display: first } };
  }
  if (message.session !== context.session) {
    return defer('session_mismatch');
  }
  if (message.turn !== context.turn) {
    return defer('turn_mismatch');
  }
  if (message.row !== context.row) {
    return defer('target_mismatch');
  }
  if (!lines[1]?.startsWith(RECORD.prefix)) {
    const first = lines.find((line) => line.trim()) ?? '';
    return SPECIAL_PREFIXES.some((prefix) => first.trim().startsWith(prefix))
      ? { outcome: { status: 'unhandled', display: first } }
      : defer('missing_record');
  }
  if (lines.slice(2).some((line) => line.startsWith(RECORD.prefix))) {
    return defer('second_record');
  }
  let payload;
  try {
    payload = JSON.parse(lines[1].slice(RECORD.prefix.length));
  } catch {
    return defer('invalid_record');
  }
  const reason = recordError(payload, context);
  if (reason) {
    return defer(reason);
  }
  const binding = JSON.stringify([context.session, context.turn, context.row]);
  const signature = digest(canonicalJson(payload));
  const extension = payload.prerequisite
    ? { prerequisite: payload.prerequisite }
    : {};
  const previous = confirmed[binding];
  if (previous) {
    if (previous.digest !== signature) {
      return defer('conflicting_record');
    }
    if (previous.event_id !== message.event_id) {
      return defer('second_record');
    }
    return {
      outcome: {
        status: 'reused',
        kind: previous.kind,
        display: previous.display,
        ...extension
      }
    };
  }
  return {
    outcome: { status: 'confirmed', kind: payload.kind, display, ...extension },
    confirmation: {
      binding,
      record: {
        event_id: message.event_id,
        digest: signature,
        ...(payload.prerequisite && context.prerequisite_check === true
          ? {
              prerequisite_check: true,
              prerequisite_digest: digest(
                canonicalJson([binding, payload.prerequisite])
              )
            }
          : {}),
        ...extension,
        kind: payload.kind,
        display
      }
    }
  };
}

/** @param {unknown} value */
function turnString(value) {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/**
 * @param {unknown} content
 * @returns {string|null}
 */
export function codexResultText(content) {
  if (typeof content === 'string') {
    return content;
  }
  if (
    !Array.isArray(content) ||
    content.length === 0 ||
    !content.every((block) => typeof block?.text === 'string')
  ) {
    return null;
  }
  return content.map((block) => block.text).join('\n');
}

/** @param {any} entry */
function codexEvent(entry) {
  return entry.type === 'event_msg' ? entry.payload : null;
}

/**
 * @param {'claude'|'codex'|'agy'} runtime
 * @param {any[]} entries
 * @param {number} index
 * @param {string} text
 */
export function resultTurn(runtime, entries, index, text) {
  const entry = entries[index];
  if (runtime === 'claude') {
    const opener = entries
      .slice(0, index)
      .reverse()
      .find((item) => item.type === 'user' && !item.isSidechain);
    return {
      turn: turnString(opener?.promptId),
      final:
        entry.type === 'assistant' &&
        !entry.isSidechain &&
        ['end_turn', 'stop_sequence'].includes(entry.message?.stop_reason)
    };
  }
  if (runtime === 'agy') {
    const opener = entries
      .slice(0, index)
      .reverse()
      .find((item) => item.type === 'USER_INPUT');
    const step = opener?.step_index;
    const next = entries
      .slice(index + 1)
      .find(
        (item) => item.type === 'USER_INPUT' || item.type === 'PLANNER_RESPONSE'
      );
    return {
      turn: Number.isInteger(step) && step >= 0 ? String(step) : null,
      final:
        entry.type === 'PLANNER_RESPONSE' &&
        entry.status === 'DONE' &&
        (entry.tool_calls == null ||
          (Array.isArray(entry.tool_calls) && entry.tool_calls.length === 0)) &&
        next?.type !== 'PLANNER_RESPONSE'
    };
  }
  let start = index - 1;
  while (
    start >= 0 &&
    !['task_started', 'task_complete', 'turn_aborted'].includes(
      codexEvent(entries[start])?.type
    )
  ) {
    start -= 1;
  }
  const turn =
    start >= 0 && codexEvent(entries[start])?.type === 'task_started'
      ? turnString(codexEvent(entries[start]).turn_id)
      : null;
  if (
    turn === null ||
    entry.type !== 'response_item' ||
    entry.payload?.type !== 'message' ||
    entry.payload.role !== 'assistant'
  ) {
    return { turn, final: false };
  }
  const end = entries.findIndex(
    (item, pos) =>
      pos > start &&
      ['task_started', 'task_complete', 'turn_aborted'].includes(
        codexEvent(item)?.type
      )
  );
  const completion = end > index ? codexEvent(entries[end]) : null;
  if (completion?.type !== 'task_complete' || completion.turn_id !== turn) {
    return { turn, final: false };
  }
  const replies = entries
    .slice(start + 1, end)
    .filter(
      (item) =>
        item.type === 'response_item' &&
        item.payload?.type === 'message' &&
        item.payload.role === 'assistant'
    );
  const explicit = replies.some(
    (item) => item.payload.phase === 'final_answer'
  );
  const final = explicit
    ? entry.payload.phase === 'final_answer'
    : completion.last_agent_message === text &&
      replies.reverse().find((item) => {
        if (item.payload.phase != null) {
          return false;
        }
        return codexResultText(item.payload.content) === text;
      }) === entry;
  return { turn, final };
}
