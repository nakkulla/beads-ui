/**
 * codex runner adapter (worker-multi-provider-runner §C).
 *
 * CLI (measured against codex 0.147.0):
 * `codex exec --json -m <full_id> [-c model_reasoning_effort=<effort>]
 * -c service_tier="default|fast"
 * --dangerously-bypass-approvals-and-sandbox "<prompt>"`, and on
 * the resume branch `codex exec resume <thread_id> --json -m <full_id> …`. The
 * resume branch KEEPS `-m`: codex emits a model-mismatch warning item when a
 * resumed thread is reopened without one.
 *
 * Two shape differences from claude drive most of this file. First, codex has no
 * system-prompt flag, so both preamble channels are concatenated into the single
 * positional prompt — the pair still rides back out on the build result so the
 * recording path reads the SAME assembly the argv carries (UI-rxp3 §3). Second,
 * codex reports an execution twice (`item.started` then `item.completed`); the
 * adapter's events react to `started` only, which is both the earliest point a
 * guard can act and the only way one execution stays one event. The `completed`
 * twin is read by exactly one consumer, {@link isShellCompletion}: the guard
 * hook's load is judged when the first command has finished (UI-zoig §3.4).
 *
 * Success is the LAST terminal turn event: `turn.completed` passes,
 * `turn.failed` fails, and a stream with neither is `no_result`.
 *
 * @import { AdapterSpec, RunnerEvent, RunnerHandle, EngineDeps } from './session.js'
 * @import { RunnerCatalogEntry } from '../runner-catalog.js'
 */
import { builtinCatalog } from '../runner-catalog.js';
import {
  leafLimitQuestionPolicy,
  workRecoveryReadinessEnv
} from '../work-recovery-policy.js';
import { classifyProviderOutage } from './codex-outage.js';
import { applyPreamble, defaultTaskPrompt } from './preamble.js';
import { classifyCodexProviderRecoveryOutage } from './provider-outage.js';
import { prerequisiteBlockerDetail, runSession } from './session.js';

/**
 * Approval-shaped event/item types must fail closed in unattended mode. No
 * approval event is observable under
 * `--dangerously-bypass-approvals-and-sandbox`, so this is a safety net for a
 * codex build that starts emitting one rather than a path taken today.
 *
 * @type {RegExp}
 */
const APPROVAL_RE = /approval/i;

/**
 * The terminal turn events the verdict is judged over.
 *
 * @type {ReadonlySet<string>}
 */
const TERMINAL_TYPES = new Set(['turn.completed', 'turn.failed']);

/**
 * codex usage field → the tallied name the worker stores (UI-raqh §1). A codex
 * field with no counterpart here is dropped rather than invented into a tally
 * column. Reasoning output has a worker tally name, but remains a
 * breakdown-only field in the provider projection.
 *
 * @type {Record<string, string>}
 */
const USAGE_MAP = {
  input_tokens: 'input_tokens',
  output_tokens: 'output_tokens',
  cached_input_tokens: 'cache_read_input_tokens',
  cache_write_input_tokens: 'cache_creation_input_tokens'
};

/**
 * Codex CLI emits snake case, while app-server events use camel case.
 *
 * @type {readonly string[]}
 */
const REASONING_OUTPUT_FIELDS = [
  'reasoning_output_tokens',
  'reasoningOutputTokens'
];

/**
 * The task prompt this bead dispatches with. `defaultTaskPrompt` is the shared
 * source the scheduler also builds on, so the fallback cannot drift.
 *
 * @param {any} bead
 * @returns {string}
 */
function promptFor(bead) {
  if (bead && typeof bead.prompt === 'string') {
    return bead.prompt;
  }
  const id = bead && typeof bead.id === 'string' ? bead.id : 'bead';
  return defaultTaskPrompt(id);
}

/**
 * The `item` payload of an item event, or null when the line carries none.
 *
 * @param {any} raw
 * @returns {any}
 */
function itemOf(raw) {
  const item = raw.item;
  return item && typeof item === 'object' ? item : null;
}

/**
 * @param {unknown} message
 * @param {any} raw
 * @returns {RunnerEvent}
 */
function errorEvent(message, raw) {
  return {
    kind: 'error',
    message:
      typeof message === 'string' && message.length > 0
        ? message
        : 'codex 러너가 메시지 없는 오류를 보고했습니다.',
    raw
  };
}

/**
 * Expand a catalog short name (`sol`) into the CLI model id (`gpt-6.1-sol`). A
 * name the catalog does not know passes through verbatim — the catalog is the
 * curated list, not an allowlist, so a model added on the CLI side is usable
 * before it is catalogued.
 *
 * @param {RunnerCatalogEntry} entry
 * @param {unknown} model
 * @returns {string|null}
 */
function resolveModelId(entry, model) {
  if (typeof model !== 'string' || model.length === 0) {
    return null;
  }
  return Object.prototype.hasOwnProperty.call(entry.models, model)
    ? entry.models[model].id
    : model;
}

/**
 * Lift usage from the public terminal event or a rollout usage record. A
 * rollout record is keyed by turn and replaces the earlier cumulative value;
 * `turn.completed` remains the authoritative result when the public stream
 * supplies it. Fail-quiet when neither shape carries usable counters.
 *
 * @param {any} raw
 * @returns {{ kind: 'message'|'result', usage: Record<string, number|string> }|null}
 */
export function liftUsage(raw) {
  if (!raw || typeof raw !== 'object') {
    return null;
  }
  const payload =
    raw.payload && typeof raw.payload === 'object' ? raw.payload : null;
  const rollout = raw.type === 'token_usage_record' && payload;
  const usage = rollout
    ? payload.turn_token_usage || payload.usage
    : raw.type === 'turn.completed'
      ? raw.usage
      : null;
  if (!usage || typeof usage !== 'object') {
    return null;
  }
  /** @type {Record<string, number|string>} */
  const out = {};
  if (rollout && typeof payload.turn_id === 'string') {
    out.message_id = payload.turn_id;
  }
  for (const [source, target] of Object.entries(USAGE_MAP)) {
    const value = usage[source];
    if (typeof value === 'number' && Number.isFinite(value)) {
      out[target] = value;
    }
  }
  for (const source of REASONING_OUTPUT_FIELDS) {
    const value = usage[source];
    if (typeof value === 'number' && Number.isFinite(value)) {
      out.reasoning_output_tokens = value;
      break;
    }
  }
  const has_number = Object.keys(out).some((key) => key !== 'message_id');
  if (!has_number) {
    return null;
  }
  return { kind: rollout ? 'message' : 'result', usage: out };
}

/**
 * Normalize one codex jsonl line.
 *
 * @param {any} raw
 * @returns {RunnerEvent|null}
 */
function normalize(raw) {
  if (!raw || typeof raw !== 'object') {
    return null;
  }
  // `thread.started` carries only the thread id (read by `extractSessionId`)
  // and no hook loading evidence. Whether the guard hook loaded is judged from
  // the hook's own invoked marker at the first completed shell command
  // (UI-zoig §3.4, `judgeCodexHookLoad`), not from this event.
  if (raw.type === 'item.started') {
    const item = itemOf(raw);
    if (item && item.type === 'command_execution') {
      return {
        kind: 'tool',
        name: 'shell',
        input: {
          command: typeof item.command === 'string' ? item.command : ''
        },
        raw
      };
    }
    return null;
  }
  if (raw.type === 'item.completed') {
    const item = itemOf(raw);
    if (!item) {
      return null;
    }
    if (item.type === 'agent_message' && typeof item.text === 'string') {
      return { kind: 'text', text: item.text, raw };
    }
    if (item.type === 'error') {
      return errorEvent(item.message, raw);
    }
    // `command_execution` is deliberately dropped here: its `item.started` twin
    // already produced the tool event. `reasoning` carries no consumer.
    return null;
  }
  if (raw.type === 'error') {
    return errorEvent(raw.message, raw);
  }
  if (raw.type === 'turn.failed') {
    const error = raw.error;
    return errorEvent(
      error && typeof error === 'object' ? error.message : undefined,
      raw
    );
  }
  if (raw.type === 'turn.completed') {
    return { kind: 'result', usage: liftUsage(raw)?.usage, raw };
  }
  return null;
}

/**
 * Whether one codex jsonl line reports a COMPLETED shell command — the moment
 * the guard hook's invoked marker must already exist if the hook ran, because
 * the hook runs synchronously before the command (UI-zoig §3.4).
 *
 * @param {any} raw
 * @returns {boolean}
 */
export function isShellCompletion(raw) {
  return (
    !!raw &&
    typeof raw === 'object' &&
    raw.type === 'item.completed' &&
    itemOf(raw)?.type === 'command_execution'
  );
}

/**
 * Detect a codex approval request (fail-closed safety net).
 *
 * @param {any} raw
 * @returns {string|null}
 */
function detectQuestion(raw) {
  if (!raw || typeof raw !== 'object') {
    return null;
  }
  const type = typeof raw.type === 'string' ? raw.type : '';
  if (APPROVAL_RE.test(type)) {
    return `approval event: ${type}`;
  }
  if (type === 'item.started' || type === 'item.completed') {
    const item = itemOf(raw);
    if (item && typeof item.type === 'string' && APPROVAL_RE.test(item.type)) {
      return `approval item: ${item.type}`;
    }
  }
  return null;
}

/**
 * Extract the shell command a codex execution is starting, else null. Feeds the
 * engine's merge guards off the SAME line `normalize` emits its tool event from,
 * so the guard and the visible tool event can never disagree about what ran.
 *
 * The item id rides along in the same shape claude's extraction uses
 * (guard-hook-bypass-result-judgment §3), even though no codex consumer pairs
 * on it: one return shape keeps the engine free of a per-adapter branch.
 *
 * @param {any} raw
 * @returns {{ command: string, id: string|null }|null}
 */
function extractShellCommand(raw) {
  if (!raw || typeof raw !== 'object' || raw.type !== 'item.started') {
    return null;
  }
  const item = itemOf(raw);
  if (
    item &&
    item.type === 'command_execution' &&
    typeof item.command === 'string' &&
    item.command.length > 0
  ) {
    return {
      command: item.command,
      id: typeof item.id === 'string' && item.id.length > 0 ? item.id : null
    };
  }
  return null;
}

/**
 * Extract the codex thread id (what `codex exec resume` accepts) from the
 * `thread.started` line. A resumed run re-announces the SAME id, so the engine's
 * emit-once contract stays coherent across a resume.
 *
 * @param {any} raw
 * @returns {string|null}
 */
function extractSessionId(raw) {
  if (
    raw &&
    typeof raw === 'object' &&
    raw.type === 'thread.started' &&
    typeof raw.thread_id === 'string' &&
    raw.thread_id.length > 0
  ) {
    return raw.thread_id;
  }
  return null;
}

/**
 * How much of the session's closing sentence a summary keeps
 * (worker-failure-tiers §6).
 *
 * @type {number}
 */
const SUMMARY_MAX_CHARS = 200;

/**
 * The literal a codex stream that reported nothing about itself carries
 * (worker-failure-tiers §6). It is a summary VALUE rather than a null, so the
 * classifier and the tile both read the same "the session said nothing" fact
 * instead of one of them inventing it.
 *
 * @type {string}
 */
const NO_RESULT_SUMMARY = 'no_result';

/**
 * The first non-empty line of a reported sentence, trimmed to
 * {@link SUMMARY_MAX_CHARS}. A non-string yields null: a stringified object
 * would match no environment pattern while still looking like evidence.
 *
 * @param {unknown} value
 * @returns {string|null}
 */
function summaryOf(value) {
  if (typeof value !== 'string') {
    return null;
  }
  for (const line of value.split('\n')) {
    const trimmed = line.trim();
    if (trimmed.length > 0) {
      return trimmed.slice(0, SUMMARY_MAX_CHARS);
    }
  }
  return null;
}

/**
 * The session's own last sentence, in the priority the design fixes
 * (worker-failure-tiers §6): a failed turn's `error.message` first, because it
 * names why the turn ended; otherwise the last agent message, which is what a
 * session that ended on its own terms reported; otherwise the `no_result`
 * literal.
 *
 * @param {any[]} raw
 * @returns {string}
 */
function lastReportedText(raw) {
  /** @type {string|null} */
  let agent_message = null;
  /** @type {string|null} */
  let turn_failure = null;
  for (const event of raw) {
    if (!event || typeof event !== 'object') {
      continue;
    }
    if (event.type === 'turn.failed') {
      const error = event.error;
      const message =
        error && typeof error === 'object' ? summaryOf(error.message) : null;
      if (message) {
        turn_failure = message;
      }
      continue;
    }
    if (event.type === 'item.completed') {
      const item = itemOf(event);
      if (item && item.type === 'agent_message') {
        if (typeof item.text === 'string' && item.text.trim().length > 0) {
          agent_message = item.text;
        }
      }
    }
  }
  return turn_failure ?? agent_message ?? NO_RESULT_SUMMARY;
}

/**
 * Judge the LAST terminal turn event, and lift the session's own sentence off
 * the same stream (worker-failure-tiers §6).
 *
 * @param {{ raw: any[], exit: number|null, blocked: boolean }} ctx
 * @returns {ReturnType<AdapterSpec['verdict']>}
 */
function verdict(ctx) {
  const final_message = lastReportedText(ctx.raw);
  const summary = summaryOf(final_message);
  const terminals = ctx.raw.filter(
    (e) => e && typeof e === 'object' && TERMINAL_TYPES.has(e.type)
  );
  if (terminals.length === 0) {
    return { success: false, reason: 'no_result', summary };
  }
  const last = terminals[terminals.length - 1];
  if (last.type === 'turn.failed') {
    return { success: false, reason: 'turn_failed', summary };
  }
  return {
    success: true,
    reason: 'ok',
    summary,
    ...prerequisiteBlockerDetail(final_message)
  };
}

/**
 * Build the codex adapter spec. `catalog_entry` is the resolved catalog's codex
 * entry, so a `[runner.codex]` config override reaches the argv; absent one the
 * builtin entry stands and a zero-config install still dispatches.
 *
 * @param {RunnerCatalogEntry} [catalog_entry]
 * @param {{ env?: Record<string, string|undefined> }} [options]
 * @returns {AdapterSpec}
 */
export function codexSpec(catalog_entry, options = {}) {
  const entry = catalog_entry ?? builtinCatalog().codex;
  const routing_env = options.env || {};
  return {
    name: 'codex',
    buildArgv(bead, _workspace, settings) {
      const s = settings || {};
      const model_id =
        s.requested_model_id === undefined
          ? resolveModelId(entry, s.model)
          : s.requested_model_id;
      // Fork branch (UI-p206 §4): `fork` inherits the named thread's context
      // onto a NEW thread id, leaving the original rollout file untouched. It
      // is a MODIFIER of the resume branch — without a thread id there is
      // nothing to fork, so the flag alone leaves the fresh argv exactly as it
      // was.
      //
      // MEASURED 2026-08-26 (§8's required experiment), codex-cli 0.148.0:
      // `codex exec fork 01a03b2f-266d-… --json -m gpt-5.6-luna` announced a
      // DIFFERENT thread_id (01a03b2f-58e2-…) on the `thread.started` line that
      // `extractSessionId` reads, and still answered the token the base thread
      // had been told to remember. The base rollout file was byte-identical
      // before and after. `fork` also takes `-m` in the same position `resume`
      // does, which is why the model/effort/service_tier assembly below needs no
      // branch of its own.
      /** @type {string[]} */
      const args = s.resume_session_id
        ? [
            ...(s.hub ? [] : ['exec']),
            s.fork_session ? 'fork' : 'resume',
            String(s.resume_session_id),
            ...(s.hub ? [] : ['--json'])
          ]
        : s.hub
          ? []
          : ['exec', '--json'];
      if (model_id) {
        args.push('-m', model_id);
      }
      if (s.effort) {
        args.push('-c', `model_reasoning_effort=${String(s.effort)}`);
      }
      const speed = s.speed ?? 'default';
      if (speed !== 'default' && speed !== 'fast') {
        throw new Error(`unknown orchestration speed: ${String(speed)}`);
      }
      if (!s.cli_default_speed) {
        args.push('-c', `service_tier="${speed}"`);
      }
      // Unattended: no approval prompt can appear. The user's codex hooks stay
      // ENABLED since codex-orchestration-parity §3.1 — the workflow policy
      // hooks are the dotfiles-owned check a Codex work session must run under,
      // and a blanket `--disable hooks` turned every launch into an unchecked
      // one. A review-mode attempt gets codex's native read-only sandbox instead of
      // the writable bypass (UI-58w8 §3) — the reviewer cannot mutate the
      // checkout even if its prompt contract were ignored.
      if (s.mode === 'review') {
        args.push('--sandbox', 'read-only');
      } else {
        args.push('--dangerously-bypass-approvals-and-sandbox');
      }
      const recovery_env = workRecoveryReadinessEnv();
      const { system_prompt, task_prompt } = applyPreamble(promptFor(bead), {
        worker_decision: s.env?.BDUI_WORKER_DECISION === '1',
        work_recovery_ready: Object.entries(recovery_env).some(
          ([name, value]) => s.env?.[name] === value
        ),
        runtime: 'codex',
        hub: s.hub === true,
        review: s.mode === 'review',
        fast_track: !!s.fast_track,
        pr_submit: !s.disposition && !s.quickfix_lane,
        verify_repair: s.verify_repair === true,
        disposition: !!s.disposition,
        quickfix_lane: !!s.quickfix_lane,
        target_base: typeof s.target_base === 'string' ? s.target_base : null,
        // The dispatch-time facts card (harness-reduction spec D1). The SAME
        // card the claude adapter delivers, so `--controller-runtime` inside it
        // names this attempt's runner rather than a hardcoded default.
        attempt_facts: s.attempt_facts ?? null
      });
      // codex has no `--append-system-prompt` equivalent, so the two channels
      // collapse into the one positional prompt. The pair still rides back out
      // unconcatenated: the recording path reads THIS build's fields instead of
      // re-splitting the positional string (UI-rxp3 §3).
      const resume_prefix =
        s.hub && s.resume_session_id
          ? leafLimitQuestionPolicy()?.resume_prefix
          : null;
      const resume_line =
        resume_prefix && task_prompt.startsWith(resume_prefix)
          ? task_prompt.split('\n', 1)[0]
          : null;
      args.push(
        resume_line
          ? `${resume_line}\n\n${system_prompt}\n\n${task_prompt.slice(resume_line.length).trimStart()}`
          : `${system_prompt}\n\n${task_prompt}`
      );
      return {
        command: entry.command,
        requested_model_id: model_id,
        args,
        env: { CODEX_SILENT: '1', ...routing_env },
        system_prompt,
        task_prompt
      };
    },
    normalize,
    liftUsage,
    detectQuestion,
    extractShellCommand,
    extractSessionId,
    isShellCompletion,
    classifyProviderOutage,
    classifyProviderRecoveryOutage: classifyCodexProviderRecoveryOutage,
    verdict
  };
}

/**
 * Spawn a codex headless session.
 *
 * @param {any} bead
 * @param {string} workspace
 * @param {any} settings
 * @param {EngineDeps & { name?: 'codex', catalog_entry?: RunnerCatalogEntry, routing_env?: Record<string, string|undefined> }} deps
 * @returns {RunnerHandle}
 */
export function spawnCodex(bead, workspace, settings, deps) {
  const spec = codexSpec(deps.catalog_entry, { env: deps.routing_env });
  return runSession(spec, bead, workspace, settings, deps);
}
