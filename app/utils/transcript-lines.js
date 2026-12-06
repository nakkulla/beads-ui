/**
 * Pure transcript parser for the session-log viewer (spec §5.6).
 *
 * The session log persists the RAW runner event stream (untransformed jsonl,
 * both claude `stream-json` and codex `--json` shapes — see
 * `server/worker/session-log.js`). This module turns that raw stream into an
 * ordered list of display-line objects for the drawer to render. It is fully
 * deterministic and does NO DOM work: it returns plain line objects, and the
 * drawer owns the lit-html rendering.
 *
 * It lives under `app/utils/` rather than beside the drawer because the SERVER
 * reads it too (UI-eey2 §9.3): `server/worker/session-log.js` keeps one
 * {@link createTranscriptReducer} per attempt so a running attempt's overlay can
 * carry the last display line as `last_activity`. `transcript-render.js` re-exports
 * this module so the drawer's existing import path is unchanged.
 *
 * All wire shapes are handled by auto-detecting the line kind per event:
 *   - claude: `{type:'assistant', message:{content:[{type:'text'|'thinking'|
 *     'tool_use'…}]}}`,
 *     `{type:'user', message:{content:[{type:'tool_result', tool_use_id, content}]}}`,
 *     `{type:'result', subtype, is_error, result}`,
 *     `{type:'system', subtype:'init'|'thinking_tokens'}` (every other `system`
 *     subtype is dropped).
 *   - codex: `{type:'item.completed', item:{type:'agent_message'|'reasoning'|
 *     'error', …}}`,
 *     `{type:'turn.completed'}`, `{type:'turn.failed', error}`, `{type:'error'}`.
 *     `thread.started`/`turn.started` dropped.
 *   - beads-ui extension (UI-4xzk §5.2): `{type:'item.completed',
 *     item:{type:'user_message', text}}` — the shape
 *     `server/worker/session-ref-transcript.js` projects a codex rollout's
 *     `event_msg`/`user_message` onto, because the runner's own `--json` stream
 *     has no human-input item.
 *   - codex delegation monitor: `{schema:'codex-delegation-monitor-v1'|'…-v2',
 *     event}` projected onto the same existing line kinds. v2 items may carry
 *     the allowlisted optional details `parsed_cmd`/`exit_code`/`changes`/
 *     `details_truncated` (dotfiles D4).
 *
 * Line kinds (order-preserving): `assistant` · `thinking` · `tool` · `gate` ·
 * `phase` · `result` · `error` · `blocker` · `user` · `compaction`. Assistant text
 * that matches a gate-receipt or a Phase-heading pattern becomes `gate`/`phase` so
 * the drawer can highlight it per the mockup (`✓ spec 게이트 — codex APPROVE`,
 * `Phase 2/4 …`).
 */

/**
 * A parsed display line.
 *
 * @typedef {Object} DisplayLine
 * @property {'assistant'|'thinking'|'tool'|'gate'|'phase'|'result'|'error'|'blocker'|'user'|'compaction'} kind
 * @property {string} [text] - Display line body.
 * @property {boolean} [success] - Result verdict (kind='result').
 * @property {string} [tool] - Tool name (kind='tool').
 * @property {string} [icon] - Display glyph (kind='tool').
 * @property {string} [path] - File path (Read/Edit/Write tools).
 * @property {string} [command] - Shell command (Bash tool).
 * @property {number} [added] - Added line count (Edit/Write).
 * @property {number} [removed] - Removed line count (Edit).
 * @property {string} [result] - One-line tool-output summary (paired tool_result).
 * @property {unknown} [input] - Raw tool input (for click-to-expand).
 * @property {string} [output] - Full tool output (for click-to-expand).
 * @property {boolean} [expandable] - Whether the drawer offers expand-on-click.
 * @property {string} [gate] - Gate name (kind='gate').
 * @property {string} [reviewer] - Reviewer selector (kind='gate').
 * @property {string} [verdict] - Gate verdict APPROVE/REVISE/… (kind='gate').
 * @property {string} [time] - Optional timestamp text (kind='gate').
 * @property {string} [parent_tool_use_id] - The `Agent` launch this line came
 * from, when it is a Claude subagent line (UI-2mpn §6.4). Present ONLY on child
 * lines, which is what lets the drawer fold them under their launch and the
 * server's activity overlay leave them out.
 * @property {string} [launch_id] - The `tool_use.id` of an `Agent` tool line —
 * the other end of the same pairing, and the only place the id a child's
 * `parent_tool_use_id` names is visible on a display line.
 * @property {boolean} [is_error] - Whether the paired `tool_result` reported a
 * failure (kind='tool'). Absent means "no result yet, or it did not say".
 */

/**
 * Tool → glyph map (mockup §5). Unlisted tools fall back to a wrench.
 *
 * @type {Record<string, string>}
 */
const TOOL_ICONS = {
  Read: '📖',
  Edit: '✎',
  MultiEdit: '✎',
  Write: '📝',
  Bash: '⚡',
  Grep: '🔎',
  Glob: '🔎',
  Task: '🤖',
  Agent: '🤖',
  WebFetch: '🌐',
  WebSearch: '🌐'
};

/** @type {Record<string, string>} */
const DELEGATION_ACTIVITY_LABELS = {
  command_execution: '명령 실행',
  file_change: '파일 변경',
  mcp_call: 'MCP 호출',
  web_search: '웹 검색',
  plan: '계획'
};

/**
 * The delegation-monitor envelope schemas this consumer reads (dotfiles D4).
 * `-v2` adds OPTIONAL activity details; `-v1` history keeps rendering exactly
 * as before, so both schemas are accepted.
 */
const DELEGATION_MONITOR_SCHEMAS = new Set([
  'codex-delegation-monitor-v1',
  'codex-delegation-monitor-v2'
]);

/** v2 `parsed_cmd[].type` allowlist (dotfiles D4). */
const PARSED_CMD_TYPES = new Set(['read', 'list_files', 'search', 'unknown']);

/** v2 `changes[].kind` allowlist (dotfiles D4). */
const CHANGE_KINDS = new Set(['add', 'modify', 'delete']);

/** Producer cap on every v2 detail array (dotfiles D4). */
const MONITOR_DETAIL_MAX_ITEMS = 20;

/** Producer cap on a v2 `parsed_cmd[].name`. */
const MONITOR_NAME_MAX_LENGTH = 128;

/** Producer cap on any v2 relative path. */
const MONITOR_PATH_MAX_LENGTH = 256;

/** NUL and every other C0/C1 control character. */
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f-\u009f]/;

/**
 * One allowlisted v2 command detail.
 *
 * @typedef {Object} ParsedCmdEntry
 * @property {string} type
 * @property {string} [name]
 * @property {string} [path]
 */

/**
 * One allowlisted v2 file-change detail.
 *
 * @typedef {Object} MonitorChangeEntry
 * @property {string} path
 * @property {string} kind
 */

/**
 * The allowlisted v2 detail projection of one activity item.
 *
 * @typedef {Object} MonitorDetails
 * @property {ParsedCmdEntry[]} [parsed_cmd]
 * @property {number} [exit_code]
 * @property {MonitorChangeEntry[]} [changes]
 * @property {boolean} [details_truncated]
 */

/**
 * Korean labels for the file activity kinds a v2 `changes[]` entry carries.
 *
 * @type {Record<string, string>}
 */
const CHANGE_KIND_LABELS = { add: '추가', modify: '수정', delete: '삭제' };

/**
 * Whether a delegation-monitor envelope carries a schema this module reads.
 *
 * @param {unknown} schema
 * @returns {boolean}
 */
export function isDelegationMonitorSchema(schema) {
  return typeof schema === 'string' && DELEGATION_MONITOR_SCHEMAS.has(schema);
}

/**
 * Whether every key of an object is drawn from an allowed set.
 *
 * @param {Record<string, unknown>} value
 * @param {Set<string>} allowed
 * @returns {boolean}
 */
function hasOnlyKeys(value, allowed) {
  return Object.keys(value).every((key) => allowed.has(key));
}

/**
 * Whether a v2 detail path is a safe workspace-relative path (dotfiles D4).
 *
 * The producer already relativizes against the task root, so an absolute value
 * or one escaping with `..` means the record is not what the contract
 * describes, and the path is dropped rather than shown.
 *
 * @param {unknown} value
 * @returns {value is string}
 */
function isSafeRelativePath(value) {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > MONITOR_PATH_MAX_LENGTH ||
    CONTROL_CHAR_RE.test(value) ||
    value.startsWith('/') ||
    value.startsWith('\\') ||
    /^[A-Za-z]:[\\/]/.test(value)
  ) {
    return false;
  }
  return !value.split(/[\\/]/).includes('..');
}

/**
 * One validated `parsed_cmd` entry, or `null` when the entry itself is not the
 * shape the contract allows. An out-of-contract `name`/`path` drops only that
 * field, because the command KIND is still a true coarse fact.
 *
 * @param {unknown} entry
 * @returns {{ type: string, name?: string, path?: string }|null}
 */
function sanitizeParsedCmdEntry(entry) {
  if (
    !isObject(entry) ||
    !hasOnlyKeys(entry, PARSED_CMD_KEYS) ||
    typeof entry.type !== 'string' ||
    !PARSED_CMD_TYPES.has(entry.type)
  ) {
    return null;
  }
  /** @type {{ type: string, name?: string, path?: string }} */
  const out = { type: entry.type };
  if (
    typeof entry.name === 'string' &&
    entry.name.length > 0 &&
    entry.name.length <= MONITOR_NAME_MAX_LENGTH &&
    !CONTROL_CHAR_RE.test(entry.name)
  ) {
    out.name = entry.name;
  }
  if (isSafeRelativePath(entry.path)) {
    out.path = entry.path;
  }
  return out;
}

/** Allowed keys of one v2 `parsed_cmd[]` entry. */
const PARSED_CMD_KEYS = new Set(['type', 'name', 'path']);

/** Allowed keys of one v2 `changes[]` entry. */
const CHANGE_KEYS = new Set(['path', 'kind']);

/**
 * One validated `changes` entry, or `null`. Unlike `parsed_cmd` the path is
 * REQUIRED here: a bare `수정` names nothing.
 *
 * @param {unknown} entry
 * @returns {{ path: string, kind: string }|null}
 */
function sanitizeChangeEntry(entry) {
  if (
    !isObject(entry) ||
    !hasOnlyKeys(entry, CHANGE_KEYS) ||
    typeof entry.kind !== 'string' ||
    !CHANGE_KINDS.has(entry.kind) ||
    !isSafeRelativePath(entry.path)
  ) {
    return null;
  }
  return { path: entry.path, kind: entry.kind };
}

/**
 * Project the OPTIONAL v2 activity details of one item onto the allowlist
 * (dotfiles D4). An invalid detail is dropped field by field while the valid
 * coarse activity survives; raw command, query, output, diff and MCP payloads
 * have no representation here at all, so nothing unknown can be expanded.
 *
 * A detail is also gated by the activity kind and the event phase that can
 * legitimately carry it: `parsed_cmd` belongs to `command_execution`, `changes`
 * to `file_change`, and an `exit_code` exists only once a command has
 * completed. Anything a producer attaches elsewhere (mcp_call, web_search,
 * plan, or a started item) is dropped.
 *
 * @param {Record<string, unknown>} item
 * @param {{ completed?: boolean }} [phase] - Whether this is an `item.completed`.
 * @returns {MonitorDetails}
 */
export function sanitizeMonitorDetails(item, phase = {}) {
  /** @type {MonitorDetails} */
  const out = {};
  const completed = phase.completed === true;
  if (
    item.activity === 'command_execution' &&
    Array.isArray(item.parsed_cmd) &&
    item.parsed_cmd.length <= MONITOR_DETAIL_MAX_ITEMS
  ) {
    const entries = item.parsed_cmd.map(sanitizeParsedCmdEntry);
    if (entries.every((entry) => entry !== null)) {
      out.parsed_cmd = /** @type {ParsedCmdEntry[]} */ (entries);
    }
  }
  if (
    item.activity === 'command_execution' &&
    completed &&
    typeof item.exit_code === 'number' &&
    Number.isInteger(item.exit_code)
  ) {
    out.exit_code = item.exit_code;
  }
  if (
    item.activity === 'file_change' &&
    Array.isArray(item.changes) &&
    item.changes.length <= MONITOR_DETAIL_MAX_ITEMS
  ) {
    const entries = item.changes.map(sanitizeChangeEntry);
    if (entries.every((entry) => entry !== null)) {
      out.changes = /** @type {MonitorChangeEntry[]} */ (entries);
    }
  }
  if (
    typeof item.details_truncated === 'boolean' &&
    (out.parsed_cmd !== undefined || out.changes !== undefined)
  ) {
    out.details_truncated = item.details_truncated;
  }
  return out;
}

/**
 * The one-line detail summary appended to a v2 activity line.
 *
 * Only allowlisted facts reach it: command kind plus its relative path and
 * structured name, the real exit code on completion, and file add/modify/delete
 * with a relative path. A truncated detail array ends with `…` rather than a
 * count, because the omitted entries were never delivered.
 *
 * Only an `item.completed` event reaches this function, which is the only place
 * the contract puts an exit code; a started item has no result to report.
 *
 * @param {Record<string, unknown>} item
 * @returns {string}
 */
function delegationDetailText(item) {
  const details = sanitizeMonitorDetails(item, { completed: true });
  /** @type {string[]} */
  const parts = [];
  for (const entry of details.parsed_cmd || []) {
    const tail = /** @type {string[]} */ (
      [entry.path, entry.name].filter(
        (part) => typeof part === 'string' && part.length > 0
      )
    );
    parts.push([entry.type, ...tail].join(' '));
  }
  for (const change of details.changes || []) {
    parts.push(`${CHANGE_KIND_LABELS[change.kind]} ${change.path}`);
  }
  if (details.details_truncated === true && parts.length > 0) {
    parts.push('…');
  }
  if (typeof details.exit_code === 'number') {
    parts.push(`exit ${details.exit_code}`);
  }
  return parts.join(' · ');
}

/**
 * Gate-receipt pattern: `✓ spec 게이트 — codex APPROVE · 14:03`.
 * Captures verdict-glyph, gate name, reviewer, verdict, optional time.
 */
const GATE_RE =
  /^\s*([✓✗⊘])\s*(spec|impl|implementation|plan)\s*게이트\s*[—–-]\s*(\S+)\s+(APPROVE|REVISE|REJECT|BLOCK|SKIP)(?:\s*·\s*(.+))?/;

/** Phase-heading pattern: `Phase 2/4 · 토큰 발급` or `Phase 3: 세션 저장소`. */
const PHASE_RE =
  /^\s*#{0,3}\s*Phase\s+\d+(?:\s*\/\s*\d+)?\s*(?:[·:—–-]\s*.+)?$/;

/**
 * @param {unknown} v
 * @returns {v is Record<string, unknown>}
 */
function isObject(v) {
  return !!v && typeof v === 'object';
}

/**
 * Count lines in a string (empty string counts as 0 lines).
 *
 * @param {unknown} s
 * @returns {string[]}
 */
function toLines(s) {
  if (typeof s !== 'string' || s.length === 0) {
    return [];
  }
  return s.split(/\r?\n/);
}

/**
 * Line-based diff counts for an Edit: lines present only in `next` are added,
 * lines present only in `prev` are removed (multiset difference — deterministic
 * and cheap, no LCS needed for a status glyph).
 *
 * @param {unknown} prev - old_string.
 * @param {unknown} next - new_string.
 * @returns {{ added: number, removed: number }}
 */
export function diffCounts(prev, next) {
  const before = toLines(prev);
  const after = toLines(next);
  /** @type {Map<string, number>} */
  const counts = new Map();
  for (const l of before) {
    counts.set(l, (counts.get(l) || 0) + 1);
  }
  let added = 0;
  for (const l of after) {
    const c = counts.get(l) || 0;
    if (c > 0) {
      counts.set(l, c - 1);
    } else {
      added += 1;
    }
  }
  let removed = 0;
  for (const c of counts.values()) {
    removed += c;
  }
  return { added, removed };
}

/**
 * Collapse a raw tool-output blob to a single short summary line.
 *
 * @param {unknown} content
 * @returns {string}
 */
function summarizeOutput(content) {
  let text = '';
  if (typeof content === 'string') {
    text = content;
  } else if (Array.isArray(content)) {
    // claude tool_result content can be an array of {type:'text', text}.
    text = content
      .map((c) => (isObject(c) && typeof c.text === 'string' ? c.text : ''))
      .join('');
  } else if (isObject(content) && typeof content.text === 'string') {
    text = content.text;
  }
  const firstLine = String(text)
    .split(/\r?\n/)
    .find((l) => l.trim().length > 0);
  const trimmed = (firstLine || '').trim();
  return trimmed.length > 120 ? `${trimmed.slice(0, 117)}…` : trimmed;
}

/**
 * Build a tool display line from a claude `tool_use` content block.
 *
 * @param {Record<string, unknown>} block
 * @returns {DisplayLine}
 */
function toolLine(block) {
  const tool = String(block.name || '');
  const input = /** @type {any} */ (block.input) || {};
  /** @type {DisplayLine} */
  const line = {
    kind: 'tool',
    tool,
    icon: TOOL_ICONS[tool] || '🔧',
    input,
    expandable: true
  };
  if (tool === 'Read' || tool === 'Write') {
    line.path = String(input.file_path || input.path || '');
  }
  if (tool === 'Write') {
    line.added = toLines(input.content).length;
  }
  if (tool === 'Edit') {
    line.path = String(input.file_path || input.path || '');
    const { added, removed } = diffCounts(input.old_string, input.new_string);
    line.added = added;
    line.removed = removed;
  }
  if (tool === 'MultiEdit') {
    line.path = String(input.file_path || input.path || '');
    let added = 0;
    let removed = 0;
    const edits = Array.isArray(input.edits) ? input.edits : [];
    for (const e of edits) {
      const d = diffCounts(
        isObject(e) ? e.old_string : '',
        isObject(e) ? e.new_string : ''
      );
      added += d.added;
      removed += d.removed;
    }
    line.added = added;
    line.removed = removed;
  }
  if (tool === 'Bash') {
    line.command = String(input.command || '');
  }
  if (tool === 'Grep' || tool === 'Glob') {
    line.command = String(input.pattern || input.query || '');
  }
  if (tool === 'Agent') {
    // The launch id is what the child lines' `parent_tool_use_id` points at, so
    // the fold header needs it on the line itself (UI-2mpn §6.4); the
    // description is the only human summary of what the subagent was asked to
    // do, and it rides the existing detail column.
    if (typeof block.id === 'string' && block.id.length > 0) {
      line.launch_id = block.id;
    }
    if (typeof input.description === 'string') {
      line.command = input.description;
    }
  }
  return line;
}

/**
 * A thinking line, or null for a block that carries no visible text. The
 * narrative of a session lives here — the parser keeps the raw text intact and
 * leaves first-line extraction to the drawer.
 *
 * @param {unknown} text
 * @returns {DisplayLine | null}
 */
function thinkingLine(text) {
  if (typeof text !== 'string' || text.trim().length === 0) {
    return null;
  }
  return { kind: 'thinking', text };
}

/**
 * Injected context the harness wraps around a human turn. It is not what the
 * person wrote, so it never reaches the drawer.
 */
const SYSTEM_REMINDER_RE = /<system-reminder>[\s\S]*?<\/system-reminder>/g;

/**
 * The text of a Claude `user` record (UI-4xzk §5.3), whether typed by a person
 * or generated during compaction. A `tool_result` alone has no display text.
 *
 * Text blocks are joined by newline rather than concatenated: a pasted block
 * and a typed one arrive as separate blocks, and gluing them would invent a
 * sentence neither side wrote.
 *
 * @param {unknown} content - `message.content`.
 * @param {'user'|'compaction'} [kind]
 * @returns {DisplayLine | null}
 */
function userLine(content, kind = 'user') {
  /** @type {string} */
  let text;
  if (typeof content === 'string') {
    text = content;
  } else if (Array.isArray(content)) {
    text = content
      .filter(
        (c) => isObject(c) && c.type === 'text' && typeof c.text === 'string'
      )
      .map((c) => String(c.text))
      .join('\n');
  } else {
    return null;
  }
  const stripped = text.replace(SYSTEM_REMINDER_RE, '').trim();
  return stripped.length > 0 ? { kind, text: stripped } : null;
}

/**
 * Reclassify an assistant text block into a gate/phase line, or return an
 * assistant line. Multi-line text is only pattern-tested against its first
 * non-empty line so a long prose block is never mis-tagged.
 *
 * @param {string} text
 * @returns {DisplayLine}
 */
function classifyText(text) {
  const first = text.split(/\r?\n/).find((l) => l.trim().length > 0) || '';
  const gate = GATE_RE.exec(first);
  if (gate) {
    const stage = gate[2] === 'implementation' ? 'impl' : gate[2];
    return {
      kind: 'gate',
      gate: stage,
      reviewer: gate[3],
      verdict: gate[4],
      time: gate[5] ? gate[5].trim() : undefined,
      text: first.trim()
    };
  }
  if (PHASE_RE.test(first) && first.trim().length <= 80) {
    return { kind: 'phase', text: first.trim() };
  }
  return { kind: 'assistant', text };
}

/**
 * Parse one claude `system` event into a progress line (UI-bau6).
 *
 * A tool-less session — the parallelism analyzer is the standing example —
 * emits `system/init`, then only `system/thinking_tokens` until the closing
 * `assistant`/`result` pair, so dropping every `system` event left the drawer
 * empty for the whole run. Both survivors project onto `thinking`, which is the
 * one kind `server/worker/session-log.js` skips when it derives an attempt's
 * `last_activity`: a progress line reaches the drawer without ever becoming a
 * running card's activity text.
 *
 * `thinking_tokens` arrives once per token tick (dozens per turn), so the open
 * progress line is UPDATED IN PLACE rather than appended — the same mutation
 * the `tool_use` → `tool_result` back-fill already does. `state.progress` is
 * cleared by the caller as soon as any other event produces a line, so each
 * thinking burst gets exactly one line of its own.
 *
 * @param {Record<string, unknown>} raw
 * @param {{ progress: DisplayLine | null }} state - The open progress line.
 * @returns {DisplayLine[]}
 */
function parseClaudeSystem(raw, state) {
  if (raw.subtype === 'init') {
    const model = typeof raw.model === 'string' ? raw.model : '';
    state.progress = null;
    return [
      { kind: 'thinking', text: model ? `세션 시작 · ${model}` : '세션 시작' }
    ];
  }
  if (raw.subtype === 'thinking_tokens') {
    const tokens =
      typeof raw.estimated_tokens === 'number' &&
      Number.isFinite(raw.estimated_tokens)
        ? Math.max(0, Math.round(raw.estimated_tokens))
        : 0;
    const text = `생각 중… ${tokens} 토큰`;
    if (state.progress) {
      state.progress.text = text;
      return [];
    }
    state.progress = { kind: 'thinking', text };
    return [state.progress];
  }
  return [];
}

/**
 * Parse one raw claude line into zero or more display lines. Tool lines are
 * registered in `toolsById` so a later `tool_result` can back-fill their
 * `result`/`output`.
 *
 * @param {Record<string, unknown>} raw
 * @param {Map<string, DisplayLine>} toolsById
 * @param {DisplayLine[]} filled - Receives every earlier tool line this
 * event's `tool_result` blocks back-filled; the back-fill itself returns no
 * line.
 * @returns {DisplayLine[]}
 */
function parseClaude(raw, toolsById, filled) {
  const parent_tool_use_id =
    typeof raw.parent_tool_use_id === 'string' &&
    raw.parent_tool_use_id.length > 0
      ? raw.parent_tool_use_id
      : null;
  if (raw.type === 'assistant') {
    const msg = /** @type {any} */ (raw.message);
    const content = msg && Array.isArray(msg.content) ? msg.content : [];
    /** @type {DisplayLine[]} */
    const out = [];
    for (const c of content) {
      if (!isObject(c)) {
        continue;
      }
      if (c.type === 'text' && typeof c.text === 'string') {
        out.push(classifyText(c.text));
      } else if (c.type === 'thinking') {
        const line = thinkingLine(c.thinking);
        if (line) {
          out.push(line);
        }
      } else if (c.type === 'tool_use') {
        const line = toolLine(c);
        if (typeof c.id === 'string') {
          toolsById.set(c.id, line);
        }
        out.push(line);
      }
    }
    return parent_tool_use_id ? tagDelegated(out, parent_tool_use_id) : out;
  }
  if (raw.type === 'user') {
    // Tool results back-fill their tool lines even when the record also has text.
    const msg = /** @type {any} */ (raw.message);
    const content = msg && Array.isArray(msg.content) ? msg.content : [];
    for (const c of content) {
      if (isObject(c) && c.type === 'tool_result') {
        const line = toolsById.get(String(c.tool_use_id));
        if (line) {
          const summary = summarizeOutput(c.content);
          line.result = summary;
          line.output = typeof c.content === 'string' ? c.content : summary;
          if (c.is_error === true) {
            line.is_error = true;
          }
          filled.push(line);
        }
      }
    }
    const kind = raw.isCompactSummary === true ? 'compaction' : 'user';
    const line = userLine(msg && msg.content, kind);
    if (!line) {
      return [];
    }
    return kind === 'compaction' && parent_tool_use_id
      ? tagDelegated([line], parent_tool_use_id)
      : [line];
  }
  if (raw.type === 'result') {
    const success = raw.is_error === false && raw.subtype === 'success';
    /** @type {DisplayLine} */
    const line = {
      kind: 'result',
      success,
      text: typeof raw.result === 'string' ? raw.result : success ? 'DONE' : ''
    };
    return parent_tool_use_id
      ? tagDelegated([line], parent_tool_use_id)
      : [line];
  }
  return [];
}

/**
 * Stamp the launch a batch of lines belongs to (UI-2mpn §6.4). Subagent lines
 * are kept, not dropped: the drawer needs them to fill the fold, and the tag is
 * what tells it — and the server's activity overlay — whose work they are.
 *
 * @param {DisplayLine[]} lines
 * @param {string} parent_tool_use_id
 * @returns {DisplayLine[]}
 */
function tagDelegated(lines, parent_tool_use_id) {
  for (const line of lines) {
    line.parent_tool_use_id = parent_tool_use_id;
  }
  return lines;
}

/**
 * Project a completed codex `command_execution` item onto a `tool` line
 * (UI-eey2 §9.3). Only the COMPLETED item is projected: it is the one that
 * carries the exit code and the aggregated output, which is exactly what makes
 * the activity line say what the command actually did rather than only that it
 * started.
 *
 * @param {Record<string, unknown>} item
 * @returns {DisplayLine}
 */
function commandExecutionLine(item) {
  const command = typeof item.command === 'string' ? item.command : '';
  const summary = summarizeOutput(
    item.aggregated_output === undefined ? item.output : item.aggregated_output
  );
  const exit_text =
    typeof item.exit_code === 'number' && Number.isFinite(item.exit_code)
      ? `exit ${item.exit_code}`
      : typeof item.status === 'string' && item.status.length > 0
        ? item.status
        : '';
  const result = [exit_text, summary]
    .filter((part) => part.length > 0)
    .join(' · ');
  /** @type {DisplayLine} */
  const line = {
    kind: 'tool',
    tool: 'shell',
    icon: TOOL_ICONS.Bash,
    command,
    input: { command },
    expandable: true
  };
  if (result.length > 0) {
    line.result = result;
  }
  if (typeof item.aggregated_output === 'string') {
    line.output = item.aggregated_output;
  }
  return line;
}

/**
 * Parse one raw codex line into zero or more display lines.
 *
 * @param {Record<string, unknown>} raw
 * @returns {DisplayLine[]}
 */
function parseCodex(raw) {
  if (raw.type === 'item.completed' && isObject(raw.item)) {
    const item = /** @type {any} */ (raw.item);
    if (item.type === 'agent_message' && typeof item.text === 'string') {
      return [classifyText(item.text)];
    }
    if (item.type === 'user_message') {
      // beads-ui extension item (UI-4xzk §5.2): the server adapter's projection
      // of a codex rollout's human turn. Never classified — a person typing a
      // Phase heading is not the session declaring one.
      const user = userLine(item.text);
      return user ? [user] : [];
    }
    if (item.type === 'reasoning') {
      // No local codex fixture carries this shape; a differing payload keeps the
      // old drop behaviour rather than emitting a half-parsed line.
      const line = thinkingLine(item.text);
      return line ? [line] : [];
    }
    if (item.type === 'error') {
      return [{ kind: 'error', text: String(item.message || '') }];
    }
    if (item.type === 'command_execution') {
      return [commandExecutionLine(item)];
    }
    return [];
  }
  if (raw.type === 'turn.completed') {
    return [{ kind: 'result', success: true, text: 'DONE' }];
  }
  if (raw.type === 'turn.failed') {
    const err = /** @type {any} */ (raw.error);
    return [
      {
        kind: 'error',
        text:
          err && typeof err.message === 'string' ? err.message : 'turn failed'
      }
    ];
  }
  if (raw.type === 'error') {
    return [{ kind: 'error', text: String(raw.message || '') }];
  }
  return [];
}

/**
 * Project a validated producer envelope onto existing drawer line kinds.
 * Activity starts emit no line, so they do not clear an open progress line.
 *
 * @param {Record<string, unknown>} raw
 * @returns {DisplayLine[]}
 */
function parseDelegationMonitor(raw) {
  if (!isDelegationMonitorSchema(raw.schema) || !isObject(raw.event)) {
    return [];
  }
  const event = raw.event;
  if (event.type === 'session.started' || event.type === 'turn.started') {
    return [];
  }
  if (
    (event.type === 'item.started' || event.type === 'item.completed') &&
    isObject(event.item)
  ) {
    const item = event.item;
    if (typeof item.id !== 'string' || item.id.length === 0) {
      return [];
    }
    if (
      event.type === 'item.completed' &&
      item.kind === 'agent_message' &&
      typeof item.text === 'string' &&
      item.text.trim().length > 0
    ) {
      return [classifyText(item.text)];
    }
    if (event.type === 'item.completed' && item.kind === 'reasoning') {
      const line = thinkingLine(item.text);
      return line ? [line] : [];
    }
    if (
      event.type !== 'item.completed' ||
      item.kind !== 'activity' ||
      typeof item.activity !== 'string'
    ) {
      return [];
    }
    const activity_label = DELEGATION_ACTIVITY_LABELS[item.activity];
    if (!activity_label) {
      return [];
    }
    let lifecycle;
    let icon;
    if (item.status === 'completed') {
      lifecycle = '완료';
      icon = '✓';
    } else if (item.status === 'failed') {
      lifecycle = '실패';
      icon = '✗';
    } else {
      return [];
    }
    return [
      {
        kind: 'tool',
        tool: `${activity_label} · ${lifecycle}`,
        icon,
        expandable: false,
        // v2 details only (dotfiles D4). A v1 item carries none of these keys,
        // so its line keeps the empty result it has always had.
        result: delegationDetailText(item)
      }
    ];
  }
  if (event.type === 'turn.completed' && event.status === 'completed') {
    return [{ kind: 'result', success: true, text: 'DONE' }];
  }
  if (
    event.type === 'turn.failed' &&
    (event.status === 'failed' || event.status === 'interrupted') &&
    typeof event.error_code === 'string' &&
    event.error_code.length > 0
  ) {
    return [{ kind: 'error', text: event.error_code }];
  }
  return [];
}

/**
 * Detect whether a raw event uses the codex wire shape.
 *
 * @param {Record<string, unknown>} raw
 * @returns {boolean}
 */
function isCodexShape(raw) {
  const t = raw.type;
  return (
    typeof t === 'string' &&
    (t === 'error' ||
      t.startsWith('thread.') ||
      t.startsWith('turn.') ||
      t.startsWith('item.'))
  );
}

/**
 * Normalize one raw stream entry into a plain object, or null when the entry
 * carries nothing parseable (blank line, malformed json, non-object).
 *
 * @param {unknown} entry
 * @returns {Record<string, unknown>|null}
 */
function rawObjectOf(entry) {
  /** @type {any} */
  let raw = entry;
  if (typeof entry === 'string') {
    const t = entry.trim();
    if (t.length === 0) {
      return null;
    }
    try {
      raw = JSON.parse(t);
    } catch {
      return null;
    }
  }
  return isObject(raw) ? raw : null;
}

/**
 * An INCREMENTAL transcript parser (UI-eey2 §9.3).
 *
 * The stateful part of the parse is the `tool_use` → `tool_result` pairing: a
 * claude tool line only learns its one-line result summary when the matching
 * `tool_result` arrives in a LATER event, so a caller that wants to follow a
 * live stream event by event cannot re-derive it from one event alone. This
 * reducer holds that pairing across pushes; the back-fill MUTATES the tool line
 * object it already returned, exactly as the batch parse does.
 *
 * @param {{ skip_delegated?: boolean, onToolResult?: (lines: DisplayLine[]) => void }} [options] - `skip_delegated`
 * drops Claude subagent events outright (UI-2mpn §6.4). The server's activity
 * overlay sets it on the parent stream so a child's line never folds into the
 * parent's tool pairing; a launch stream leaves it off so the subagent's own
 * lines reach the overlay as delegated activity (UI-k57cf §5.1). The drawer
 * leaves it off, because it folds those lines rather than hiding them.
 * `onToolResult` hears the tool lines an event's `tool_result` back-filled,
 * which `push` cannot return because no NEW line was produced.
 * @returns {{ push: (event: unknown) => DisplayLine[] }}
 */
export function createTranscriptReducer(options = {}) {
  const skip_delegated = options.skip_delegated === true;
  const onToolResult =
    typeof options.onToolResult === 'function' ? options.onToolResult : null;
  /** @type {Map<string, DisplayLine>} */
  const toolsById = new Map();
  /** @type {{ progress: DisplayLine | null }} */
  const state = { progress: null };
  return {
    /**
     * @param {unknown} event - One raw parsed object or one jsonl string.
     * @returns {DisplayLine[]} The lines this event newly produced (possibly none).
     */
    push(event) {
      const raw = rawObjectOf(event);
      if (!raw) {
        return [];
      }
      if (
        skip_delegated &&
        typeof raw.parent_tool_use_id === 'string' &&
        raw.parent_tool_use_id.length > 0
      ) {
        return [];
      }
      if (raw.type === 'system' && !isDelegationMonitorSchema(raw.schema)) {
        return parseClaudeSystem(raw, state);
      }
      /** @type {DisplayLine[]} */
      const filled = [];
      const produced = isDelegationMonitorSchema(raw.schema)
        ? parseDelegationMonitor(raw)
        : isCodexShape(raw)
          ? parseCodex(raw)
          : parseClaude(raw, toolsById, filled);
      if (produced.length > 0) {
        // Anything the session actually did ends the current thinking burst;
        // the next `thinking_tokens` tick then opens a fresh progress line.
        state.progress = null;
      }
      if (onToolResult && filled.length > 0) {
        onToolResult(filled);
      }
      return produced;
    }
  };
}

/**
 * Parse a raw runner event stream into ordered display lines.
 *
 * @param {Array<unknown|string>} events - Raw parsed objects or jsonl strings.
 * @returns {DisplayLine[]}
 */
export function parseTranscript(events) {
  /** @type {DisplayLine[]} */
  const lines = [];
  const reducer = createTranscriptReducer();
  const list = Array.isArray(events) ? events : [];
  for (const entry of list) {
    for (const line of reducer.push(entry)) {
      lines.push(line);
    }
  }
  return lines;
}
