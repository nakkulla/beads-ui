/**
 * Shared headless-session engine for the runner adapters (spec §5.4).
 *
 * Both the claude and codex adapters differ only in argv construction, event
 * normalization, question/approval detection, and the terminal success verdict.
 * This module owns everything else — spawning the CLI as a detached process so a
 * process GROUP exists, reading its jsonl stream line-by-line, emitting a
 * normalized event stream, failing closed (blocker + process-group kill) on any
 * interactive request, and resolving a final verdict when the process closes.
 *
 * TRANSPORT (UI-o2yt §3.1): when a `log_path` is supplied the child's stdout is
 * an fd on the session-log FILE, opened here before the spawn and inherited by
 * the detached child — the kernel writes it, so the log keeps growing across a
 * server restart and no output is lost to a dead pipe. The server then READS
 * that file with a tail reader instead of owning the transport. stderr goes to
 * its own file so the jsonl stays pure and a full stderr pipe can no longer
 * block the child. Without a `log_path` the engine falls back to reading the
 * child's stdout pipe, which is the line source unit tests inject fixtures
 * through.
 *
 * Testability: the actual `child_process.spawn` and `process.kill` are injected
 * (`spawn_impl` / `kill_impl`) so unit tests replay a jsonl fixture through a
 * fake child and assert the group-kill call WITHOUT spawning a real CLI.
 *
 * @import { ChildProcessLike } from './fixture-spawn.js'
 * @import { GuardPendingEntry } from './guard-mirror.js'
 */
import { EventEmitter } from 'node:events';
import nodeFs from 'node:fs';
import path from 'node:path';
import { guardKillMessage } from '../failure-class.js';
import { FORCE_CALLER_ENV } from '../force/caller.js';
import { parsePrUrlStrict } from '../foreign-target.js';
import { findMergeViolation, guardWarningMessage } from './command-guard.js';
import { resolveGuardPending } from './guard-mirror.js';
import { createTailReader } from './tail-reader.js';

const DIRECT_CHILD_TERM_GRACE_MS = 250;
const DIRECT_CHILD_KILL_GRACE_MS = 1_000;

/**
 * A normalized runner event. `raw` carries the original parsed jsonl object so
 * the session log persists the untransformed stream.
 *
 * @typedef {Object} RunnerEvent
 * @property {'text'|'tool'|'result'|'error'|'blocker'|'phase'|'other'} kind
 * @property {string} [text] - Assistant text (kind='text').
 * @property {string} [name] - Tool name (kind='tool').
 * @property {unknown} [input] - Tool input (kind='tool').
 * @property {string} [message] - Error/blocker/guard-warning message.
 * @property {string} [reason] - Fail-closed reason (kind='blocker'), or the
 * guard reason of a warning the session survived (kind='error').
 * @property {{ reason: string, command: string|null }} [guard_warning] - Present
 * ONLY on a guard verdict the session survived (UI-1xcd §1). It is what lets a
 * consumer recognize the event structurally instead of matching the `error`
 * kind against a reason vocabulary, and it carries the command the durable
 * record needs.
 * @property {{ message_id?: string, input_tokens?: number, output_tokens?: number, cache_read_input_tokens?: number, cache_creation_input_tokens?: number, total_cost_usd?: number }} [usage] -
 * Token usage the adapter lifted off this line (UI-raqh §1). Absent whenever
 * the runner reported none — the consumer's fail-quiet contract. `message_id`
 * identifies the assistant message a streaming snapshot belongs to, so a repeat
 * REPLACES instead of adding; a `result` event's usage carries no id and is the
 * session's authoritative total.
 * @property {unknown} raw - The original parsed jsonl object.
 */

/**
 * Final verdict resolved when a session closes.
 *
 * @typedef {Object} RunnerVerdict
 * @property {boolean} success - Whether the adapter's success criteria hold.
 * @property {string} reason - Machine-readable reason (e.g. 'ok', 'blocker').
 * @property {string|null} summary - The session's own last sentence, lifted by
 * the adapter off the terminal event (worker-failure-tiers §6): the first
 * non-empty line, trimmed, at most 200 characters. It is what the failure
 * classifier reads to tell an environment outage from a bead-specific error,
 * and what the attempt tile shows; null when the stream carried none.
 * @property {number|null} exit - Process exit code.
 * @property {string} [prerequisite_blocker] - The session's explanation of a failed prerequisite registration.
 * @property {string[]} [background_shell_at_result] - Unfinished local shell
 * task descriptions at the final turn boundary, when the adapter observes them.
 * @property {{ kind: 'success'|'parked'|'failure'|'environment'|'waiting_blocks'|'waiting_external'|'base_moved'|'recovery_wait', candidate_sha?: string, base_sha?: string, reason?: string, wait_id?: string }|null} terminal_result -
 * The canonical business outcome declared by the first non-empty final line.
 * Null preserves the legacy interpretation for unmarked summaries.
 * @property {boolean} blocked - True when fail-closed fired (question/approval).
 * @property {BlockedDetail|null} blocked_detail - What the fail-closed path
 * caught, for the attempt record + failure banner (UI-2o4z §2). Null when the
 * session was not blocked.
 * @property {RunnerEvent[]} events - Normalized event stream.
 * @property {unknown[]} raw - Raw parsed jsonl objects (for the session log).
 */

/**
 * Read the first non-empty final line. A caller with Bead evidence can also
 * recover a misspelled success word when its PR number is corroborated.
 *
 * @param {unknown} summary
 * @param {{status?: unknown, pr_url?: unknown}} [issue]
 * @returns {RunnerVerdict['terminal_result']}
 */
export function terminalResultOf(summary, issue) {
  const line = terminalResultLineOf(summary);
  if (!line) {
    return null;
  }
  if (/^성공 · \S/.test(line)) {
    return { kind: 'success' };
  }
  if (/^파킹 · \S/.test(line)) {
    return { kind: 'parked' };
  }
  if (/^실패 · \S/.test(line)) {
    return { kind: 'failure' };
  }
  if (/^환경 · \S/.test(line)) {
    return { kind: 'environment' };
  }
  if (/^대기 · blocks:\S(?:.*\S)?$/.test(line)) {
    return { kind: 'waiting_blocks' };
  }
  const external = /^대기 · external:(w-[0-9a-f]{12})$/.exec(line);
  if (external) {
    return { kind: 'waiting_external', wait_id: external[1] };
  }
  const recovery = /^대기 · recovery:([a-z_]+)$/.exec(line);
  if (recovery) {
    return { kind: 'recovery_wait', reason: recovery[1] };
  }
  const moved = /^대기 · base_moved:([0-9a-f]{40}):([0-9a-f]{40})$/i.exec(line);
  if (moved) {
    return {
      kind: 'base_moved',
      candidate_sha: moved[1].toLowerCase(),
      base_sha: moved[2].toLowerCase()
    };
  }
  if (issue?.status !== 'resolved') {
    return null;
  }
  const pr = /^(\p{L}+) · PR #([1-9][0-9]*)$/u.exec(line);
  const recorded = parsePrUrlStrict(issue.pr_url);
  return pr &&
    recorded &&
    !['파킹', '실패', '환경', '대기'].includes(pr[1]) &&
    pr[2] === String(recorded.number)
    ? { kind: 'success' }
    : null;
}

/** @param {unknown} summary */
export function terminalResultLineOf(summary) {
  return typeof summary === 'string'
    ? (summary
        .split(/\r?\n/)
        .map((part) => part.trim())
        .find(Boolean) ?? null)
    : null;
}

/**
 * Keep the diagnostic from the same final message as the recovery result,
 * before the adapter reduces that message to its first line.
 *
 * @param {unknown} message
 * @returns {{ prerequisite_blocker?: string }}
 */
export function prerequisiteBlockerDetail(message) {
  if (
    typeof message !== 'string' ||
    !/^\s*대기 · recovery:prerequisite[^\S\r\n]*\r?\n/.test(message)
  ) {
    return {};
  }
  const detail = /^blocker:[ \t]*(\S+ · .+? · \S.*)$/m.exec(message);
  return detail ? { prerequisite_blocker: detail[1].trimEnd() } : {};
}

/**
 * Pair completed tool failures with the final report of the same root turn.
 * The record number addresses the original attempt log after a restart.
 *
 * @param {any[]} raw
 */
export function reportedToolFailure(raw) {
  /** @type {Map<string, { tool: string, operation: string }>} */
  const calls = new Map();
  /** @type {Map<string, { tool: string, operation: string, output: string, record: number }>} */
  const failures = new Map();
  /**
   * @param {string} tool
   * @param {string} operation
   * @param {boolean} failed
   * @param {string} output
   * @param {number} record
   */
  function completed(tool, operation, failed, output, record) {
    const key = JSON.stringify([tool, operation]);
    failures.delete(key);
    if (failed && typeof output === 'string' && output.trim()) {
      failures.set(key, { tool, operation, output, record });
    }
  }
  let report = '';
  let ended = false;
  let report_record = -1;
  let response_index = -1;
  for (const [record, event] of raw.entries()) {
    if (!event || event.parent_tool_use_id) {
      continue;
    }
    const blocks = Array.isArray(event.message?.content)
      ? event.message.content
      : [];
    const step = event.step_update;
    if (
      event.type === 'turn.started' ||
      step?.step_type === 'user_input' ||
      (ended &&
        ['assistant', 'item.started', 'item.completed'].includes(event.type)) ||
      (event.type === 'user' &&
        !blocks.some(
          (/** @type {any} */ block) => block?.type === 'tool_result'
        ))
    ) {
      calls.clear();
      failures.clear();
      report = '';
      report_record = -1;
      response_index = -1;
      ended = false;
    }
    for (const block of blocks) {
      if (
        event.type === 'assistant' &&
        block?.type === 'tool_use' &&
        typeof block.id === 'string'
      ) {
        calls.set(block.id, {
          tool: block.name === 'Bash' ? 'shell' : block.name,
          operation: block.input?.command || block.name
        });
      } else if (event.type === 'user' && block?.type === 'tool_result') {
        const call = calls.get(block.tool_use_id);
        if (call) {
          const output =
            typeof block.content === 'string'
              ? block.content
              : Array.isArray(block.content)
                ? block.content
                    .map((/** @type {any} */ part) => part?.text || '')
                    .join('\n')
                : '';
          completed(
            call.tool,
            call.operation,
            block.is_error === true,
            output,
            record
          );
        }
        calls.delete(block.tool_use_id);
      }
    }
    const item = event.item;
    if (
      event.type === 'item.completed' &&
      item?.type === 'command_execution' &&
      Number.isInteger(item.exit_code)
    ) {
      const wrapper =
        typeof item.command === 'string' &&
        /^(?:\/[\w/-]+\/)?(?:bash|zsh|sh) -lc (['"])(.+)\1$/.exec(item.command);
      const operation = wrapper ? wrapper[2] : item.command;
      completed(
        'shell',
        operation,
        item.exit_code !== 0,
        item.aggregated_output,
        record
      );
    } else if (
      event.type === 'item.completed' &&
      item?.type === 'mcp_tool_call' &&
      ['completed', 'failed'].includes(item.status)
    ) {
      completed(
        item.server,
        item.tool,
        item.status === 'failed',
        item.error?.message,
        record
      );
    } else if (
      step?.state === 'DONE' &&
      step.tool_name === 'run_command' &&
      /^Command exited with code \d+\.$/m.test(step.tool_info?.output)
    ) {
      completed(
        'shell',
        step.tool_info.parameters?.CommandLine,
        !/^Command exited with code 0\.$/m.test(step.tool_info.output),
        step.tool_info.output,
        record
      );
    }
    if (event.type === 'result') {
      report = event.result;
      report_record = record;
    } else if (
      event.type === 'item.completed' &&
      item?.type === 'agent_message'
    ) {
      report = item.text;
      report_record = record;
    } else if (
      step?.step_type === 'agent_response' &&
      typeof step.text_delta === 'string'
    ) {
      report =
        (response_index === step.step_index ? report : '') + step.text_delta;
      response_index = step.step_index;
      report_record = record;
    }
    if (
      event.type === 'result' ||
      event.type === 'turn.completed' ||
      event.event === 'result'
    ) {
      ended = true;
    }
  }
  if (!ended || typeof report !== 'string') {
    return null;
  }
  const registration = prerequisiteBlockerDetail(report).prerequisite_blocker;
  const operation = registration?.split(' · ')[1];
  const terminal = terminalResultOf(report);
  if (
    !operation &&
    terminal &&
    !(
      terminal?.kind === 'failure' ||
      (terminal?.kind === 'recovery_wait' && terminal.reason === 'no_progress')
    )
  ) {
    return null;
  }
  if (
    !operation &&
    !/막[혀혔힌]|중단|진행.{0,12}(?:불가|못|없)|blocked|cannot (?:continue|proceed)/i.test(
      report
    )
  ) {
    return null;
  }
  // A later success or an incidental error cannot supply the diagnosis merely
  // because it occurred in the same long log. Require the named operation.
  const failure = [...failures.values()]
    .reverse()
    .find(
      (failure) =>
        failure.record < report_record &&
        typeof failure.operation === 'string' &&
        failure.operation.length > 0 &&
        typeof failure.output === 'string' &&
        failure.output.trim().length > 0 &&
        !/permission denied|access denied|unauthori[sz]ed|authentication required|quota exceeded|usage limit|rate limit|인증 필요|사용량 한도/i.test(
          failure.output
        ) &&
        (operation
          ? failure.operation === operation
          : report.includes(failure.operation))
    );
  return failure
    ? {
        ...failure,
        ...(registration ? { prerequisite_blocker: registration } : {})
      }
    : null;
}

/**
 * The diagnosis of a fail-closed stop. A merge guard fills both fields; an
 * interactive-question blocker has no command to name, so `command` is null.
 *
 * @typedef {Object} BlockedDetail
 * @property {string} reason - The blocker reason (guard name / question kind).
 * @property {string|null} command - The simple command the guard matched.
 * @property {'tool_result'} [confirmed_by] - Present when the kill was held
 * until the paired `tool_result` proved the command actually ran
 * (guard-hook-bypass-result-judgment §3). The scheduler copies it onto the
 * durable `cause_detail`/`guard_kill`.
 */

/**
 * A live session handle. Consumers await {@link RunnerHandle.done}; the session
 * log subscribes to the `raw` event; the scheduler may call `kill()` to stop the
 * process group (pause / stop).
 *
 * @typedef {Object} RunnerHandle
 * @property {number|null} pid - OS pid of the spawned process (null on failure).
 * @property {string|null} [requested_model_id] - Model option sent in argv, or null when omitted.
 * @property {{ pid: number, pgid: number, started_at: number }|null} process_identity -
 * Verified detached group identity. Null only for legacy/test callers that did
 * not provide a process controller.
 * @property {(signal?: NodeJS.Signals|number) => void} kill - Group-kill helper.
 * @property {EventEmitter} events - Emits 'event'(RunnerEvent), 'raw'(object), 'session_id'(string, once).
 * @property {Promise<RunnerVerdict>} done - Resolves with the terminal verdict.
 * @property {'verified'|'absent'} guard_mirror - Whether this spawn's FINAL
 * environment provably carries the PreToolUse(Bash) guard mirror
 * (guard-hook-bypass-result-judgment §2). Probed once, on the same env object
 * the child received, and recorded on the attempt so a restart monitor judges
 * by the same value.
 * @property {{ system_prompt: string|null, task_prompt: string|null }} prompts -
 * What this spawn sent, lifted off the SAME `buildArgv` result the argv came
 * from (UI-rxp3 §3). Recording it from anywhere else would re-assemble the
 * prompt, and a re-assembly can drift from what the process actually received.
 */

/**
 * @typedef {Object} AdapterSpec
 * @property {string} name - Adapter name (claude/codex/ccx).
 * @property {(bead: any, workspace: string, settings: any) => { command: string, args: string[], requested_model_id?: string|null, env?: Record<string, string|undefined>, system_prompt?: string, task_prompt?: string }} buildArgv -
 * Build the spawn argv. `system_prompt`/`task_prompt` are the assembled prompts
 * the argv carries (UI-rxp3 §3), exposed so the spawn path can record what was
 * sent without rebuilding it; an adapter that omits them records nothing.
 * @property {(raw: any) => RunnerEvent|RunnerEvent[]|null} normalize - Map a raw line to normalized event(s) (or null to drop).
 * @property {(raw: any) => ({ kind: 'message'|'result', usage: Record<string, number|string> }|null)} liftUsage -
 * Lift the token usage off ONE raw line, tagged with the recording rule it obeys
 * (`message` usage is keyed by id and a repeat REPLACES; `result` usage is the
 * session's authoritative total). Null when the line carries none. REQUIRED of
 * every adapter, and required to be the same function `normalize` uses: the live
 * stream and the session-log replay both tally through it, so a
 * restart-recovered total cannot drift from the one the live path produced. An
 * adapter that lifted usage inline in `normalize` and left replay to a second
 * implementation is exactly the drift this member forecloses.
 * @property {(raw: any) => (import('./claude.js').DelegationSignal|null)} [liftDelegation] -
 * Lift the subagent delegation signal off ONE raw line (UI-2mpn §5.1). OPTIONAL,
 * unlike `liftUsage`: only a runner whose stream carries child sessions defines
 * it, and its absence is what makes the delegation pass a no-op for the others.
 * @property {(raw: any) => (string|null)} detectQuestion - Return a reason string when a raw line is an interactive request, else null.
 * @property {(raw: any) => ({ command: string, id: string|null }|null)} [extractShellCommand] - Return the shell command of a Bash/exec tool_use with the tool call's own id, else null (feeds the merge guards and the deferred-verdict pairing).
 * @property {(input: { env: Record<string, string|undefined>, cwd: string, fs: typeof import('node:fs') }) => ('verified'|'absent')} [probeGuardMirror] - Probe the spawn environment for a registered PreToolUse guard mirror (guard-hook-bypass-result-judgment §2). Absent member ⇒ `'absent'`, i.e. the current immediate kill.
 * @property {(raw: any) => boolean} [isShellCompletion] - Whether a raw line reports a COMPLETED shell command (UI-zoig §3.4). Only codex defines it: the monitor judges the codex guard hook's load at the first such line, and its absence makes that judgment a no-op for the other runners.
 * @property {(raw: any) => (string|null)} [extractSessionId] - Return the runner's session identifier from a raw line, else null. The engine emits the FIRST non-null result once on the `session_id` event so the attempt record can persist it for `--resume`/transcript tracking (spec §2).
 * @property {(ctx: { raw: any[], stderr_tail: string|null, finished_at?: number|null, account_row?: { status: string, windows: Array<{ pct: number, resetsAt: string|null }> }|null }) => ({ detail: string, message: string, scope: 'provider'|'account', resets_at: number|null }|null)} [classifyProviderOutage] - Classify runner-specific provider failures without changing the terminal verdict. Optional so existing adapters remain valid.
 * @property {(ctx: { raw: any[] }) => (import('./provider-outage.js').ProviderRecoveryOutage|null)} [classifyProviderRecoveryOutage] - Classify stream evidence only after an explicit provider recovery wait. Adapters without this member keep recovery waits unchanged. A `leaf` names a delegated leaf of another runner whose account hit the limit (UI-gggh §3.1).
 * @property {(ctx: { raw: any[], exit: number|null, blocked: boolean }) => { success: boolean, reason: string, summary: string|null, background_shell_at_result?: string[], prerequisite_blocker?: string }} verdict -
 * Judge the closed stream. `summary` is the session's own last sentence
 * (worker-failure-tiers §6) — the runner owns the extraction because only it
 * knows which event carries the report, and the classifier downstream reads one
 * field instead of two stream shapes.
 */

/**
 * A line source: whatever delivers the session's jsonl lines to the engine.
 * `drain` is called once at close — read whatever is left, flush a trailing
 * partial line — and `stop` releases the source's resources.
 *
 * @typedef {Object} LineSource
 * @property {() => void} start
 * @property {() => void} drain
 * @property {() => void} stop
 */

/**
 * @typedef {Object} EngineDeps
 * @property {(command: string, args: string[], options: any) => ChildProcessLike} [spawn_impl]
 * @property {(pid: number, signal?: NodeJS.Signals|number) => void} [kill_impl]
 * @property {{ capture: (pid: number) => ({ ok: true, identity: { pid: number, pgid: number, started_at: number }}|{ ok: false, reason: string }) }} [process_controller]
 * @property {typeof import('node:fs')} [fs]
 * @property {number} [direct_child_term_grace_ms]
 * @property {number} [direct_child_kill_grace_ms]
 * @property {(input: { child: ChildProcessLike, log_path: string|null, fs: typeof import('node:fs'), onLine: (line: string, end_offset?: number) => void }) => LineSource} [makeLineSource] -
 * Line-source seam (UI-o2yt §5). Production leaves it unset: a `log_path` picks
 * the file tail reader and its absence picks the stdout reader. Tests inject
 * their own source to drive the engine without a file or a real child.
 */

/**
 * Split accumulated stdout into complete lines, returning `[lines, remainder]`.
 *
 * @param {string} buffer
 * @returns {[string[], string]}
 */
function splitLines(buffer) {
  const parts = buffer.split(/\r?\n/);
  const remainder = parts.pop() ?? '';
  return [parts, remainder];
}

/**
 * Read lines off the child's stdout PIPE. The pre-UI-o2yt transport, kept as the
 * fallback for a spawn with no session-log path (every fixture-driven test).
 *
 * @param {{ child: ChildProcessLike, onLine: (line: string) => void }} input
 * @returns {LineSource}
 */
function createStdoutSource(input) {
  let buffer = '';
  return {
    start() {
      const stdout = input.child.stdout;
      if (!stdout) {
        return;
      }
      stdout.setEncoding?.('utf8');
      stdout.on('data', (chunk) => {
        buffer += String(chunk);
        const [lines, remainder] = splitLines(buffer);
        buffer = remainder;
        for (const line of lines) {
          input.onLine(line);
        }
      });
    },
    drain() {
      if (buffer.length > 0) {
        const rest = buffer;
        buffer = '';
        input.onLine(rest);
      }
    },
    stop() {}
  };
}

/**
 * Read lines off the session-log FILE the child writes through its inherited fd
 * (UI-o2yt §3.1).
 *
 * @param {{ file: string, fs: typeof import('node:fs'), onLine: (line: string, end_offset?: number) => void }} input
 * @returns {LineSource}
 */
function createFileSource(input) {
  const reader = createTailReader({
    file: input.file,
    fs: input.fs,
    onLine: input.onLine
  });
  return {
    start: () => reader.start(),
    drain: () => reader.drain(),
    stop: () => reader.stop()
  };
}

/**
 * The `WORKFLOW_*` locator keys the dotfiles policy hooks read to bind a
 * session to its repo and Bead (codex-orchestration-parity §3.1). They are a
 * per-attempt fact, so an inherited value from the Worker's OWN process env is
 * another attempt's answer, not a default: it is stripped here, and the
 * attempt's own pair is layered back on through `settings.env`.
 *
 * @type {RegExp}
 */
const WORKFLOW_ENV_RE = /^WORKFLOW_/;

/**
 * The parent environment a spawned session inherits, minus the locator keys
 * above. Nothing else is filtered — PATH and the toolchain must reach the CLI.
 *
 * @returns {Record<string, string|undefined>}
 */
export function inheritedEnv() {
  /** @type {Record<string, string|undefined>} */
  const out = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (
      !WORKFLOW_ENV_RE.test(key) &&
      key !== FORCE_CALLER_ENV &&
      key !== 'BDUI_EXECUTION_RECOMMENDATION' &&
      !key.startsWith('BDUI_WORKER_DECISION') &&
      key !== 'BDUI_WORKER_ORIGINAL_ATTEMPT'
    ) {
      out[key] = value;
    }
  }
  return out;
}

/**
 * Open the session-log + stderr files the child will inherit as its stdout and
 * stderr. Both are append-mode so a resumed/relaunched write never truncates a
 * transcript. A failure to open EITHER closes whatever was opened and throws —
 * the caller's spawn-failure path (fail-visible dispatch failure, §4).
 *
 * @param {typeof import('node:fs')} fs
 * @param {string} log_path
 * @param {string|null} stderr_path
 * @returns {{ out_fd: number, err_fd: number|null }}
 */
function openOutputFds(fs, log_path, stderr_path) {
  fs.mkdirSync(path.dirname(log_path), { recursive: true });
  const out_fd = fs.openSync(log_path, 'a');
  if (!stderr_path) {
    return { out_fd, err_fd: null };
  }
  try {
    fs.mkdirSync(path.dirname(stderr_path), { recursive: true });
    return { out_fd, err_fd: fs.openSync(stderr_path, 'a') };
  } catch (err) {
    try {
      fs.closeSync(out_fd);
    } catch {
      /* ignore */
    }
    throw err;
  }
}

/**
 * Run a headless session for an adapter spec, returning a live handle.
 *
 * @param {AdapterSpec} spec
 * @param {any} bead - Bead being executed (source of route/plan_path/etc.).
 * @param {string} workspace - Absolute cwd for the session (the worktree).
 * @param {any} settings - Launch settings (model, effort, speed, fast_track, env).
 * @param {EngineDeps} deps
 * @returns {RunnerHandle}
 */
export function runSession(spec, bead, workspace, settings, deps) {
  const spawn_impl = deps.spawn_impl;
  const kill_impl =
    deps.kill_impl || ((pid, signal) => process.kill(pid, signal));
  if (typeof spawn_impl !== 'function') {
    throw new Error('runSession requires deps.spawn_impl');
  }

  const events = new EventEmitter();
  // Avoid MaxListeners warnings when many raw lines are consumed.
  events.setMaxListeners(0);

  // The base-landing guard's SUBJECT (worker-base-scope-alignment §6): the repo
  // this attempt owns and the base that repo DECLARES. Absent either one the
  // guard keeps its legacy `main|master` name match and applies no cross-repo
  // allowlist, so a caller that plumbs neither gets the pre-§6 verdict.
  const guard_repo =
    typeof settings?.repo === 'string' && settings.repo.length > 0
      ? settings.repo
      : null;
  const guard_target_base =
    typeof settings?.target_base === 'string' && settings.target_base.length > 0
      ? settings.target_base
      : null;
  // A REVISE-disposition session publishes the resolved base as its JOB
  // (`revise-disposition.js`), so the base-push and hook-bypass judgments do not
  // apply to it. The scheduler carries the disposition KIND here (the string
  // `'revise_fix'`), not a boolean, and null for every other attempt.
  const disposition =
    typeof settings?.disposition === 'string'
      ? settings.disposition.length > 0
      : settings?.disposition === true;
  const quickfix_lane = settings?.quickfix_lane === true;

  const fs = deps.fs || nodeFs;
  // The session-log file the child writes DIRECTLY (UI-o2yt §3.1). Absent ⇒ the
  // legacy stdout-pipe transport, which is what fixture-driven tests use.
  const log_path =
    typeof settings?.log_path === 'string' && settings.log_path.length > 0
      ? settings.log_path
      : null;
  const stderr_path =
    typeof settings?.stderr_path === 'string' && settings.stderr_path.length > 0
      ? settings.stderr_path
      : null;

  const built = spec.buildArgv(bead, workspace, settings);
  const { command, args, env } = built;
  // Assembled ONCE and handed to both the spawn and the mirror probe
  // (guard-hook-bypass-result-judgment §2): a probe that read a differently
  // built environment would be answering about a session that does not exist.
  // Inherit the parent environment (PATH etc.) so the spawned CLI resolves its
  // binary and toolchain; then layer the per-session settings env (the worker
  // token) and finally the adapter routing env, which WINS on any key collision
  // (e.g. ccx's ANTHROPIC_BASE_URL overriding an inherited value) (spec §5.4).
  /** @type {Record<string, string|undefined>} */
  const final_env = {
    ...inheritedEnv(),
    ...(settings?.env || {}),
    ...(env || {})
  };
  /** @type {'verified'|'absent'} */
  const guard_mirror =
    typeof spec.probeGuardMirror === 'function'
      ? spec.probeGuardMirror({ env: final_env, cwd: workspace, fs })
      : 'absent';
  // Opened BEFORE the spawn so the fds exist to be inherited; an open failure
  // throws out of runSession, which the dispatcher records as a spawn failure.
  const fds = log_path ? openOutputFds(fs, log_path, stderr_path) : null;
  /** @type {ChildProcessLike} */
  let child;
  try {
    child = spawn_impl(command, args, {
      cwd: workspace,
      // Detached so the child leads its own process group; a group kill via
      // process.kill(-pid) then reaps the whole session tree (spec §5.4).
      detached: true,
      stdio: fds
        ? ['ignore', fds.out_fd, fds.err_fd ?? 'ignore']
        : ['ignore', 'pipe', 'pipe'],
      env: final_env
    });
  } finally {
    // The child owns its own copies now; leaving the server's open would leak
    // one fd per session and hold the file open long past the session.
    if (fds) {
      for (const fd of [fds.out_fd, fds.err_fd]) {
        if (fd == null) {
          continue;
        }
        try {
          fs.closeSync(fd);
        } catch {
          /* ignore */
        }
      }
    }
  }

  const pid = typeof child.pid === 'number' ? child.pid : null;
  /** @type {{ pid: number, pgid: number, started_at: number }|null} */
  let process_identity = null;
  if (deps.process_controller) {
    /**
     * Refuse a launch without targeting an unverified process group. The child
     * handle is authoritative only for the direct process that was just
     * spawned; a false return or exception is surfaced in the launch failure.
     *
     * @param {string} reason
     * @returns {never}
     */
    function refuseUnverifiedLaunch(reason) {
      const term_grace_ms =
        deps.direct_child_term_grace_ms ?? DIRECT_CHILD_TERM_GRACE_MS;
      const kill_grace_ms =
        deps.direct_child_kill_grace_ms ?? DIRECT_CHILD_KILL_GRACE_MS;
      const cleanup = new Promise((resolve) => {
        let settled = false;
        /** @type {ReturnType<typeof setTimeout>|null} */
        let term_timer = null;
        /** @type {ReturnType<typeof setTimeout>|null} */
        let kill_timer = null;

        /** @param {{ ok: boolean, reason?: string }} result */
        function finish(result) {
          if (settled) {
            return;
          }
          settled = true;
          if (term_timer) {
            clearTimeout(term_timer);
          }
          if (kill_timer) {
            clearTimeout(kill_timer);
          }
          resolve(result);
        }

        child.on('close', () => finish({ ok: true }));

        /** Escalate only against the same direct child handle. */
        function forceDirectChild() {
          let signal_failed = false;
          try {
            signal_failed = child.kill('SIGKILL') === false;
          } catch {
            signal_failed = true;
          }
          if (settled) {
            return;
          }
          kill_timer = setTimeout(
            () =>
              finish({
                ok: false,
                reason: signal_failed
                  ? 'direct_child_sigkill_failed'
                  : 'direct_child_exit_unconfirmed'
              }),
            kill_grace_ms
          );
          kill_timer.unref?.();
        }

        let term_failed = false;
        try {
          term_failed = child.kill('SIGTERM') === false;
        } catch {
          term_failed = true;
        }
        if (settled) {
          return;
        }
        if (term_failed) {
          forceDirectChild();
          return;
        }
        term_timer = setTimeout(forceDirectChild, term_grace_ms);
        term_timer.unref?.();
      });
      const error = /** @type {Error & { cleanup: Promise<any> }} */ (
        new Error(`process_identity:${reason}`)
      );
      error.cleanup = cleanup;
      throw error;
    }
    if (pid == null) {
      refuseUnverifiedLaunch('pid_missing');
    }
    const captured = deps.process_controller.capture(pid);
    if (!captured.ok) {
      refuseUnverifiedLaunch(captured.reason);
    }
    process_identity = captured.identity;
  }
  let blocked = false;
  /** @type {BlockedDetail|null} */
  let blocked_detail = null;
  let killed = false;
  // The session identifier arrives on the first stream event and is emitted
  // exactly once; later lines that also carry it are ignored (spec §2).
  let session_id_emitted = false;

  /**
   * Group-kill the session. Uses a NEGATIVE pid so the whole process group is
   * signalled (the child was spawned detached).
   *
   * @param {NodeJS.Signals|number} [signal]
   */
  function kill(signal = 'SIGTERM') {
    if (killed || pid == null) {
      return;
    }
    killed = true;
    try {
      kill_impl(-pid, signal);
    } catch {
      // Best-effort; the process may already be gone.
    }
  }

  /** @type {any[]} */
  const raw_events = [];
  /** @type {RunnerEvent[]} */
  const norm_events = [];

  /**
   * Deferred arm 3 verdicts waiting for their `tool_result`
   * (guard-hook-bypass-result-judgment §3). In memory only: the durable copy is
   * the attempt record the scheduler keeps from the events below, and a
   * deferral never pairs across streams.
   *
   * @type {GuardPendingEntry[]}
   */
  let guard_pending = [];

  /**
   * Announce one deferral transition to the scheduler, which mirrors it onto
   * the attempt record (§3).
   *
   * @param {'add'|'clear'} op
   * @param {GuardPendingEntry} entry
   */
  function emitGuardPending(op, entry) {
    events.emit('event', { kind: 'guard_pending', op, entry, raw: null });
  }

  /**
   * Emit one surviving guard verdict. `error` is the only enum member that
   * carries a message without claiming the session stopped (`blocker` means
   * fail-closed), and `reason` is what tells a consumer which guard spoke.
   * `guard_warning` is what makes it durable: the scheduler recognizes the event
   * by that key and appends it to the attempt record (UI-1xcd §1).
   *
   * @param {{ reason: string, command: string|null }} detail
   * @param {string} message
   * @param {unknown} raw
   */
  function emitGuardWarning(detail, message, raw) {
    /** @type {RunnerEvent} */
    const guard_warning = {
      kind: 'error',
      reason: detail.reason,
      message,
      guard_warning: { reason: detail.reason, command: detail.command },
      raw
    };
    norm_events.push(guard_warning);
    events.emit('event', guard_warning);
  }

  /**
   * Process one complete jsonl line.
   *
   * @param {string} line
   * @param {number} [end_offset] - Byte offset just past this line, when the
   * source is the session-log file.
   */
  function onLine(line, end_offset) {
    const trimmed = line.trim();
    if (trimmed.length === 0) {
      return;
    }
    /** @type {any} */
    let obj;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      return;
    }
    raw_events.push(obj);
    events.emit('raw', obj, end_offset);

    // Session id: emit the adapter's first non-null extraction once so the
    // scheduler can persist it onto the attempt record (spec §2).
    if (!session_id_emitted && typeof spec.extractSessionId === 'function') {
      const session_id = spec.extractSessionId(obj);
      if (session_id != null) {
        session_id_emitted = true;
        events.emit('session_id', session_id);
      }
    }

    // Fail-closed: any interactive request → blocker + process-group kill.
    const question_reason = spec.detectQuestion(obj);
    if (question_reason) {
      blocked = true;
      blocked_detail = { reason: question_reason, command: null };
      /** @type {RunnerEvent} */
      const blocker = {
        kind: 'blocker',
        reason: question_reason,
        message: guardKillMessage(blocked_detail),
        raw: obj
      };
      norm_events.push(blocker);
      events.emit('event', blocker);
      kill('SIGTERM');
      return;
    }

    // Observations only warn. Deferral still pairs a tool_result before recording
    // whether a command ran; the result carries no command of its own.
    for (const resolution of resolveGuardPending(obj, guard_pending)) {
      guard_pending = guard_pending.filter(
        (entry) => entry !== resolution.entry
      );
      emitGuardPending('clear', resolution.entry);
      if (!resolution.executed) {
        // The mirror refused it: nothing ran, so there is no violation to
        // record (§3, same disposition as UI-iw28 §2's exemption).
        continue;
      }
      const violation = {
        kind: /** @type {const} */ ('hook_bypass'),
        reason: /** @type {const} */ ('hook_bypass_blocked'),
        command: resolution.entry.command
      };
      emitGuardWarning(violation, guardWarningMessage(violation), obj);
    }

    if (typeof spec.extractShellCommand === 'function') {
      const extracted = spec.extractShellCommand(obj);
      const violation = extracted
        ? findMergeViolation(extracted.command, {
            disposition,
            quickfix_lane,
            repo: guard_repo,
            target_base: guard_target_base
          })
        : null;
      // A deferred arm 3 may travel with warnings found in the same string
      // (§1): the warning is recorded and the session runs on either way.
      for (const carried of violation?.warnings || []) {
        emitGuardWarning(
          { reason: carried.reason, command: carried.command },
          guardWarningMessage(carried),
          obj
        );
      }
      if (
        violation &&
        violation.deferrable === true &&
        guard_mirror === 'verified' &&
        extracted &&
        typeof extracted.id === 'string'
      ) {
        // Held, not killed (§3): the PreToolUse mirror this session provably
        // runs under refuses the shape first, so the verdict waits for the
        // paired `tool_result` to say whether it ran at all.
        /** @type {GuardPendingEntry} */
        const entry = {
          tool_use_id: extracted.id,
          command: violation.command,
          at: Date.now(),
          log_offset: typeof end_offset === 'number' ? end_offset : null
        };
        guard_pending = [...guard_pending, entry];
        emitGuardPending('add', entry);
      } else if (violation) {
        emitGuardWarning(
          { reason: violation.reason, command: violation.command },
          guardWarningMessage(violation),
          obj
        );
      }
    }

    const normalized = spec.normalize(obj);
    const list = Array.isArray(normalized)
      ? normalized
      : normalized
        ? [normalized]
        : [];
    for (const ev of list) {
      norm_events.push(ev);
      events.emit('event', ev);
    }
  }

  const makeLineSource =
    deps.makeLineSource ||
    ((input) =>
      input.log_path
        ? createFileSource({
            file: input.log_path,
            fs: input.fs,
            onLine: input.onLine
          })
        : createStdoutSource({ child: input.child, onLine: input.onLine }));
  const source = makeLineSource({ child, log_path, fs, onLine });

  const done = new Promise((resolve) => {
    let settled = false;

    // Deferred by one microtask on purpose: a FILE source has lines available
    // synchronously (the child may already have written, and a relaunch reads an
    // existing log), so starting it here would emit `raw`/`session_id`/`event`
    // before the caller — which only gets this handle when runSession returns —
    // has attached its listeners. `session_id` is emitted exactly once, so those
    // lost lines would cost the attempt its resume identity.
    queueMicrotask(() => {
      if (!settled) {
        source.start();
      }
    });

    /**
     * @param {number|null} exit
     */
    const finish = (exit) => {
      if (settled) {
        return;
      }
      settled = true;
      // Read to EOF and flush any trailing partial line before the verdict: the
      // last lines of a file-backed session land after the process is gone.
      try {
        source.drain();
      } catch {
        // A drain fault must not swallow the verdict.
      }
      try {
        source.stop();
      } catch {
        /* ignore */
      }
      // Session termination with a verdict still held (§4): there is nothing
      // left to kill, so the deferral becomes diagnostic evidence instead.
      for (const entry of guard_pending) {
        emitGuardPending('clear', entry);
        emitGuardWarning(
          { reason: 'hook_bypass_unresolved', command: entry.command },
          `hook bypass verdict unresolved at session end (no tool_result observed): ${entry.command}`,
          null
        );
      }
      guard_pending = [];
      const judged = spec.verdict({
        raw: raw_events,
        exit,
        blocked
      });
      /** @type {RunnerVerdict} */
      const verdict = {
        ...judged,
        success: blocked ? false : judged.success,
        reason: blocked ? 'blocker' : judged.reason,
        // Carried through even for a blocked session: the kill replaces the
        // REASON, not what the session had last reported about itself.
        summary:
          typeof judged.summary === 'string' && judged.summary.length > 0
            ? judged.summary
            : null,
        terminal_result: terminalResultOf(judged.summary),
        exit,
        blocked,
        blocked_detail: blocked ? blocked_detail : null,
        events: norm_events,
        raw: raw_events
      };
      events.emit('done', verdict);
      resolve(verdict);
    };

    child.on('error', () => finish(null));
    child.on('close', (code) => finish(typeof code === 'number' ? code : null));
  });

  return {
    pid,
    ...(pid !== null && built.requested_model_id !== undefined
      ? { requested_model_id: built.requested_model_id }
      : {}),
    process_identity,
    kill,
    events,
    done,
    // What this spawn ACTUALLY sent, straight off the build that produced the
    // argv above (UI-rxp3 §3). An adapter that exposes neither yields null, and
    // the recording path writes nothing rather than a guess.
    guard_mirror,
    prompts: {
      system_prompt:
        typeof built.system_prompt === 'string' ? built.system_prompt : null,
      task_prompt:
        typeof built.task_prompt === 'string' ? built.task_prompt : null
    }
  };
}
