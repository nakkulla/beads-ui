/**
 * Transcript adapter for `session_ref` sessions (UI-4xzk §5).
 *
 * The drawer parses the RUNNER event stream (`app/utils/transcript-lines.js`).
 * A Claude project JSONL is already that shape apart from records the runner
 * never writes, so it only needs a pass filter. A Codex rollout is a DIFFERENT
 * shape (`response_item`/`event_msg` records), so one projection here keeps the
 * client identical for both providers.
 *
 * An instance is created per subscription and outlives the snapshot: a
 * `custom_tool_call` may sit below the snapshot boundary while its output
 * arrives as a live append, and only shared pairing state can still name the
 * command that produced it.
 *
 * No event shows the text of a permission a person gave a stopped Worker
 * (UI-npf7): the run log and the drawer are both made here. Whoever judges a
 * turn by its prompt reads the session file itself.
 */
import { isDelegationMonitorSchema } from '../../app/utils/transcript-lines.js';
import { toolIntent } from '../../app/views/worker/activity-label.js';
import { debug } from '../logging.js';
import { withoutGrantText } from './grant-text.js';
import { claudeTaskNotification } from './runner/claude-task-notification.js';

const log = debug('worker:session-ref-transcript');

/**
 * Claude record types the drawer parser understands. Everything else in a
 * project JSONL (`attachment`, `ai-title`, `file-history-snapshot`, `mode`, …)
 * is editor bookkeeping, and `system` never appears there in the runner's
 * `init`/`thinking_tokens` shape.
 *
 * @type {ReadonlySet<string>}
 */
const CLAUDE_PASS_TYPES = new Set(['user', 'assistant', 'result']);

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * @param {unknown} error
 */
export function codexTaskErrorMessage(error) {
  const message = isObject(error) ? error.message : error;
  return typeof message === 'string' && message.trim() ? message : '';
}

/**
 * Concatenated text of a codex tool-call output, which is either the raw string
 * or a list of `{ text }` parts.
 *
 * @param {unknown} output
 */
function outputText(output) {
  if (typeof output === 'string') {
    return output;
  }
  if (!Array.isArray(output)) {
    return '';
  }
  let text = '';
  for (const part of output) {
    if (isObject(part) && typeof part.text === 'string') {
      text += part.text;
    }
  }
  return text;
}

/**
 * The shell command a `function_call` carries, or null when it carries none.
 *
 * @param {unknown} args
 * @returns {string|null}
 */
function functionCallCommand(args) {
  if (typeof args !== 'string') {
    return null;
  }
  /** @type {unknown} */
  let parsed;
  try {
    parsed = JSON.parse(args);
  } catch {
    return null;
  }
  if (!isObject(parsed)) {
    return null;
  }
  for (const key of ['cmd', 'command']) {
    const value = parsed[key];
    if (typeof value === 'string' && value.length > 0) {
      return value;
    }
  }
  return null;
}

/**
 * Project one `event_msg` payload onto runner events.
 *
 * @param {Record<string, unknown>} payload
 * @returns {unknown[]}
 */
function projectCodexEvent(payload) {
  switch (payload.type) {
    case 'item_completed': {
      const item = payload.item;
      if (!isObject(item)) {
        return [];
      }
      if (item.type === 'AgentMessage' || item.type === 'UserMessage') {
        const text = outputText(item.content);
        return text.length > 0
          ? [
              {
                type: 'item.completed',
                item: {
                  type:
                    item.type === 'AgentMessage'
                      ? 'agent_message'
                      : 'user_message',
                  text
                }
              }
            ]
          : [];
      }
      if (item.type === 'Reasoning' && Array.isArray(item.summary_text)) {
        const text = item.summary_text
          .filter((part) => typeof part === 'string')
          .join('\n');
        return text.trim().length > 0
          ? [{ type: 'item.completed', item: { type: 'reasoning', text } }]
          : [];
      }
      return [];
    }
    case 'user_message':
      return typeof payload.message === 'string'
        ? [
            {
              type: 'item.completed',
              item: { type: 'user_message', text: payload.message }
            }
          ]
        : [];
    case 'agent_message':
      return typeof payload.message === 'string'
        ? [
            {
              type: 'item.completed',
              item: { type: 'agent_message', text: payload.message }
            }
          ]
        : [];
    case 'agent_reasoning':
      return typeof payload.text === 'string'
        ? [
            {
              type: 'item.completed',
              item: { type: 'reasoning', text: payload.text }
            }
          ]
        : [];
    case 'task_complete': {
      const message = codexTaskErrorMessage(payload.error);
      if (message) {
        return [{ type: 'turn.failed', error: { message } }];
      }
      return [{ type: 'turn.completed' }];
    }
    case 'error':
      return [{ type: 'error', message: String(payload.message ?? '') }];
    default:
      return [];
  }
}

/**
 * Project one `response_item` payload onto runner events, registering and
 * consuming the call/output pairing that carries the command text.
 *
 * @param {Record<string, unknown>} payload
 * @param {Map<string, string>} pending_commands
 * @param {boolean} command_starts
 * @returns {unknown[]}
 */
function projectCodexResponseItem(payload, pending_commands, command_starts) {
  const call_id = typeof payload.call_id === 'string' ? payload.call_id : '';
  if (call_id.length === 0) {
    return [];
  }
  if (payload.type === 'function_call' || payload.type === 'custom_tool_call') {
    if (
      command_starts &&
      typeof payload.name === 'string' &&
      /(?:^|__)request_user_input$/.test(payload.name) &&
      typeof payload.arguments === 'string'
    ) {
      try {
        pending_commands.set(call_id, '');
        return [
          {
            type: 'item.started',
            item: {
              type: 'request_user_input',
              id: call_id,
              input: JSON.parse(payload.arguments)
            }
          }
        ];
      } catch {
        return [];
      }
    }
    const command =
      payload.type === 'function_call'
        ? functionCallCommand(payload.arguments)
        : payload.name === 'exec' && typeof payload.input === 'string'
          ? payload.input
          : null;
    if (command === null) {
      return [];
    }
    pending_commands.set(call_id, command);
    return command_starts
      ? [
          {
            type: 'item.started',
            item: { type: 'command_execution', id: call_id, command }
          }
        ]
      : [];
  }
  if (
    payload.type === 'custom_tool_call_output' ||
    payload.type === 'function_call_output'
  ) {
    const command = pending_commands.get(call_id);
    if (command === undefined) {
      // An output whose call was never registered names no command; the runner
      // stream has no shape for that, so the record is simply not shown.
      return [];
    }
    pending_commands.delete(call_id);
    if (command === '') {
      return [
        {
          type: 'item.completed',
          item: { type: 'request_user_input', id: call_id }
        }
      ];
    }
    return [
      {
        type: 'item.completed',
        item: {
          type: 'command_execution',
          ...(command_starts ? { id: call_id } : {}),
          command,
          aggregated_output: outputText(payload.output),
          status: 'completed'
        }
      }
    ];
  }
  return [];
}

/**
 * @param {Record<string, unknown>} raw
 * @returns {unknown[]}
 */
function projectHermesMessage(raw) {
  if (raw._compressed_summary === 1 || raw.display_kind === 'hidden') {
    return [];
  }
  if (typeof raw.display_metadata === 'string') {
    try {
      const metadata = JSON.parse(raw.display_metadata);
      if (isObject(metadata) && metadata.model_only === true) {
        return [];
      }
    } catch {
      return [];
    }
  }
  let content = raw.content;
  if (typeof content === 'string' && content.startsWith('\u0000json:')) {
    try {
      content = JSON.parse(content.slice(6));
    } catch {
      return [];
    }
  }
  const text = typeof content === 'string' ? content : outputText(content);
  if (raw.role === 'user') {
    return text ? [{ type: 'user', message: { content: text } }] : [];
  }
  if (raw.role === 'tool' && typeof raw.tool_call_id === 'string') {
    return [
      {
        type: 'user',
        message: {
          content: [
            {
              type: 'tool_result',
              tool_use_id: raw.tool_call_id,
              content: text
            }
          ]
        }
      }
    ];
  }
  if (raw.role !== 'assistant') {
    return [];
  }
  /** @type {unknown[]} */
  const parts = text ? [{ type: 'text', text }] : [];
  /** @type {unknown} */
  let calls = raw.tool_calls;
  if (typeof calls === 'string') {
    try {
      calls = JSON.parse(calls);
    } catch {
      calls = [];
    }
  }
  if (Array.isArray(calls)) {
    for (const call of calls) {
      if (
        !isObject(call) ||
        !isObject(call.function) ||
        typeof call.id !== 'string' ||
        typeof call.function.name !== 'string'
      ) {
        continue;
      }
      /** @type {unknown} */
      let input = call.function.arguments;
      if (typeof input === 'string') {
        try {
          input = JSON.parse(input);
        } catch {
          input = { arguments: input };
        }
      }
      parts.push({
        type: 'tool_use',
        id: call.id,
        name: call.function.name,
        input
      });
    }
  }
  return parts.length > 0
    ? [{ type: 'assistant', message: { content: parts } }]
    : [];
}

/**
 * Project one Antigravity CLI (`agy`) transcript step into the claude-shaped
 * events the drawer reads. Only the user's text (`USER_INPUT`) and the
 * planner's text (`PLANNER_RESPONSE`) become turns; tool calls, system
 * messages, checkpoints, and empty steps produce nothing.
 *
 * @param {Record<string, unknown>} raw
 * @returns {unknown[]}
 */
function projectAgyStep(raw) {
  const text =
    typeof raw.content === 'string' && raw.content.trim().length > 0
      ? raw.content
      : null;
  if (text === null) {
    return [];
  }
  const time =
    typeof raw.created_at === 'string' ? { timestamp: raw.created_at } : {};
  if (raw.type === 'USER_INPUT') {
    return [{ type: 'user', ...time, message: { content: text } }];
  }
  if (raw.type === 'PLANNER_RESPONSE') {
    return [
      {
        type: 'assistant',
        ...time,
        message: { content: [{ type: 'text', text }] }
      }
    ];
  }
  return [];
}

/**
 * Create one subscription's transcript adapter.
 *
 * `task_notifications` also passes the queued background-task notifications a
 * mid-turn subagent end leaves behind, so the delegation lift can close it; the
 * drawer and progress readers never ask for them.
 *
 * @param {'claude'|'codex'|'hermes'|'agy'} provider
 * @param {{command_starts?:boolean, task_notifications?:boolean}} [options]
 * @returns {{ project: (line: string) => unknown[] }}
 */
export function createSessionRefTranscript(provider, options = {}) {
  /** @type {Map<string, string>} */
  const pending_commands = new Map();
  /** @type {Set<string>} */
  const seen_messages = new Set();

  /**
   * @param {string} line
   * @returns {unknown[]}
   */
  function eventsOf(line) {
    if (typeof line !== 'string' || line.trim().length === 0) {
      return [];
    }
    /** @type {unknown} */
    let raw;
    try {
      raw = JSON.parse(line);
    } catch {
      log('session transcript line unparsable (%d bytes)', line.length);
      return [];
    }
    if (!isObject(raw)) {
      return [];
    }
    if (provider === 'hermes') {
      // Compression copies the handoff tail, preserving its message identity
      // (or timestamp on older rows). Keep one display turn across that edge.
      const identity =
        typeof raw.message_uid === 'string' && raw.message_uid
          ? raw.message_uid
          : JSON.stringify([
              raw.timestamp,
              raw.role,
              raw.content,
              raw.tool_call_id,
              raw.tool_calls
            ]);
      if (seen_messages.has(identity)) {
        return [];
      }
      seen_messages.add(identity);
      return projectHermesMessage(raw);
    }
    if (provider === 'agy') {
      return projectAgyStep(raw);
    }
    if (provider === 'claude') {
      if (
        options.task_notifications === true &&
        raw.isSidechain !== true &&
        (raw.type === 'queue-operation' || raw.type === 'attachment') &&
        claudeTaskNotification(raw) !== null
      ) {
        return [raw];
      }
      if (typeof raw.type !== 'string' || !CLAUDE_PASS_TYPES.has(raw.type)) {
        return [];
      }
      // Injected text and subagent branches are not this session's turns.
      if (raw.isMeta === true || raw.isSidechain === true) {
        return [];
      }
      return [raw];
    }
    if (!isObject(raw.payload)) {
      return [];
    }
    if (raw.type === 'event_msg') {
      return projectCodexEvent(raw.payload);
    }
    if (raw.type === 'response_item') {
      return projectCodexResponseItem(
        raw.payload,
        pending_commands,
        options.command_starts === true
      );
    }
    return [];
  }

  return {
    /**
     * @param {string} line - One raw JSONL line of the session file.
     * @returns {unknown[]} Zero or more runner-shaped events.
     */
    project: (line) => eventsOf(line).map(withoutGrantText)
  };
}

/**
 * A display-only fold for a single verified stream. Keep only safe tool facts
 * across the call/result boundary. The drawer and execution guards still see
 * the original events.
 *
 * @param {string} [session_id]
 * @param {number} [since]
 */
export function createLiveActivity(session_id, since = 0) {
  /** @type {Map<string,ReturnType<typeof toolIntent>>} */
  const pending = new Map();
  /** @type {import('../../app/views/worker/activity-label.js').Activity|null} */
  let latest = null;
  let verified = false;
  let foreign = false;
  let command_step = -1;
  /** @type {Map<number,Array<{label:string,runtime:string,state:string,last_event_at:number}>>} */
  const invocations = new Map();
  /** @type {string|null} */
  let observed_session = null;
  /** @param {any} raw
   * @param {number} [observed_at]
   */
  function apply(raw, observed_at) {
    if (!raw || typeof raw !== 'object') {
      return;
    }
    if (raw.type === 'session_meta') {
      verified = !!session_id && raw.payload?.id === session_id;
      foreign = !verified;
      pending.clear();
      latest = null;
      return;
    }
    if (
      foreign ||
      (verified && !['event_msg', 'response_item'].includes(raw.type))
    ) {
      return;
    }
    const id =
      raw.sessionId ??
      raw.session_id ??
      raw.conversation_id ??
      raw.step_update?.conversation_id ??
      raw.thread_id;
    if (typeof id === 'string' && id) {
      if (
        (session_id && session_id !== id) ||
        (observed_session && observed_session !== id)
      ) {
        return;
      }
      observed_session = id;
    }
    if (
      session_id &&
      raw.payload?.thread_id &&
      raw.payload.thread_id !== session_id
    ) {
      return;
    }
    const result =
      raw.type === 'GENERIC' &&
      raw.source === 'MODEL' &&
      raw.status === 'DONE' &&
      raw.step_index === command_step &&
      typeof raw.content === 'string'
        ? /^Created At: [^\n]+\nCompleted At: (\S+)\n(?:Created At: [^\n]+\nCompleted At: \S+\n)?Command exited with code (-?\d+)\./.exec(
            raw.content
          )
        : null;
    const time =
      result?.[1] ?? raw.timestamp ?? raw.recorded_at ?? raw.created_at;
    const at = typeof time === 'string' ? Date.parse(time) : observed_at;
    if (
      typeof at !== 'number' ||
      !Number.isFinite(at) ||
      at < since ||
      at < (latest?.at ?? 0)
    ) {
      return;
    }
    /** @param {any} key
     * @param {any} name
     * @param {any} input
     * @param {string} state
     * @param {any} [code]
     */
    function tool(key, name, input, state, code) {
      const call =
        typeof key === 'number'
          ? String(key)
          : typeof key === 'string'
            ? key
            : '';
      const prior = pending.get(call);
      const intent =
        (prior && !input?.parsed ? prior : null) ??
        (typeof name === 'string' && name
          ? toolIntent(
              name,
              input?.command ?? input?.cmd ?? input?.CommandLine,
              input?.file_path ??
                input?.path ??
                input?.AbsolutePath ??
                input?.TargetFile ??
                input?.DirectoryPath ??
                input?.SearchPath
            )
          : null);
      if (!intent) {
        return;
      }
      if (call && state === 'started') {
        pending.set(call, intent);
      } else {
        pending.delete(call);
      }
      latest = {
        kind: 'tool',
        at,
        ...intent,
        state,
        ...(Number.isInteger(code) ? { exit_code: code } : {}),
        ...(state === 'failed' ? { is_error: true } : {})
      };
    }
    if (result) {
      tool(
        command_step,
        null,
        null,
        Number(result[2]) === 0 ? 'completed' : 'failed',
        Number(result[2])
      );
      command_step = -1;
      return;
    }
    if (raw.type === 'response_item' && verified) {
      const p = raw.payload;
      if (!p?.call_id) {
        return;
      }
      if (p.type === 'function_call' || p.type === 'custom_tool_call') {
        const command =
          p.name === 'exec' ? p.input : functionCallCommand(p.arguments);
        const file =
          p.name === 'apply_patch' && typeof p.input === 'string'
            ? /^\*\*\* (?:Update|Add|Delete) File: (.+)$/m.exec(p.input)?.[1]
            : null;
        tool(p.call_id, p.name, { command, path: file }, 'started');
      } else if (
        p.type === 'function_call_output' ||
        p.type === 'custom_tool_call_output'
      ) {
        const exit =
          typeof p.output === 'string'
            ? /(?:^|\n)Process exited with code (-?\d+)\b/.exec(p.output)
            : null;
        tool(
          p.call_id,
          null,
          null,
          exit && Number(exit[1]) !== 0 ? 'failed' : 'completed',
          exit ? Number(exit[1]) : undefined
        );
      }
      return;
    }
    if (raw.type === 'event_msg' && verified) {
      const p = raw.payload;
      if (p?.type === 'task_started') {
        latest = null;
        pending.clear();
      }
      if (p?.type === 'exec_command_end' || p?.type === 'patch_apply_end') {
        tool(
          p.call_id,
          p.type === 'patch_apply_end' ? 'file_change' : null,
          null,
          p.success === false ? 'failed' : 'completed',
          p.exit_code
        );
      }
      return;
    }
    if (raw.event === 'step_update') {
      const s = raw.step_update;
      if (s && ['ACTIVE', 'DONE', 'FAILED'].includes(s.state)) {
        if (
          Number.isInteger(s.step_index) &&
          (s.tool_name === 'invoke_subagent' || invocations.has(s.step_index))
        ) {
          const agents = s.subagent_info?.subagents;
          const rows =
            Array.isArray(agents) && agents.length
              ? agents.map(
                  (/** @type {any} */ agent, /** @type {number} */ index) => ({
                    label:
                      'agy · ' +
                      (['review', 'explore', 'research', 'worker'].includes(
                        agent?.role
                      )
                        ? agent.role + ' '
                        : '') +
                      (index + 1)
                  })
                )
              : (invocations.get(s.step_index) ?? []);
          invocations.set(
            s.step_index,
            rows.map((/** @type {any} */ row) => ({
              ...row,
              runtime: 'agy',
              state:
                s.state === 'ACTIVE'
                  ? 'live'
                  : s.state === 'DONE'
                    ? 'done'
                    : 'failed',
              last_event_at: at
            }))
          );
        }
        tool(
          s.step_index,
          s.tool_name,
          s.tool_info?.parameters,
          s.state === 'ACTIVE'
            ? 'started'
            : s.state === 'DONE'
              ? 'completed'
              : 'failed'
        );
      }
      return;
    }
    if (
      raw.type === 'PLANNER_RESPONSE' &&
      raw.source === 'MODEL' &&
      Array.isArray(raw.tool_calls)
    ) {
      pending.delete(String(command_step));
      command_step =
        raw.tool_calls.length === 1 &&
        raw.tool_calls[0]?.name === 'run_command' &&
        Number.isSafeInteger(raw.step_index)
          ? raw.step_index + 1
          : -1;
      for (const call of raw.tool_calls) {
        tool(
          command_step >= 0 ? command_step : null,
          call?.name,
          call?.args,
          'started'
        );
      }
      return;
    }
    const monitor = isDelegationMonitorSchema(raw.schema);
    const event = monitor ? raw.event : raw;
    if (event?.type === 'item.started' || event?.type === 'item.completed') {
      const item = event.item;
      if (!item) {
        return;
      }
      const type = monitor ? item.activity : item.type;
      if (monitor && (item.kind !== 'activity' || !item.id)) {
        return;
      }
      if (
        [
          'command_execution',
          'file_change',
          'mcp_call',
          'mcp_tool_call',
          'web_search',
          'plan',
          'collab_tool_call',
          'request_user_input'
        ].includes(type)
      ) {
        const parsed = item.parsed_cmd?.[0];
        const name =
          parsed?.type === 'read'
            ? 'Read'
            : parsed?.type === 'search'
              ? 'Grep'
              : parsed?.type === 'list_files'
                ? 'Glob'
                : type === 'collab_tool_call'
                  ? item.tool
                  : type;
        tool(
          item.id,
          name,
          {
            parsed,
            command: item.command,
            path: parsed?.path ?? item.changes?.[0]?.path
          },
          event.type === 'item.started'
            ? 'started'
            : item.status === 'failed' || item.is_error === true
              ? 'failed'
              : 'completed',
          item.exit_code
        );
      }
      return;
    }
    if (raw.isMeta === true || !Array.isArray(raw.message?.content)) {
      return;
    }
    for (const block of raw.message.content) {
      if (raw.type === 'assistant' && block?.type === 'tool_use') {
        tool(block.id, block.name, block.input, 'started');
      } else if (raw.type === 'user' && block?.type === 'tool_result') {
        tool(
          block.tool_use_id,
          null,
          null,
          block.is_error ? 'failed' : 'completed'
        );
      }
    }
  }
  /** @param {string|null} [expected] */
  function matches(expected) {
    return !expected || !observed_session || expected === observed_session;
  }
  return {
    apply,
    snapshot: () => latest,
    verified: () => verified,
    matches,
    legs: () => [...invocations.values()].flat()
  };
}
