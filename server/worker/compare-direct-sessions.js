/** Read evidence for completed interactive implementation intervals. */
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { open, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { parseExecReceipt, parseReceipt } from '../workflow-enrich.js';
import { accumulateCodexChildren } from './codex-children/accumulate.js';
import {
  MAX_CHILD_CANDIDATES,
  MAX_CHILD_FILES
} from './codex-children/reader.js';
import {
  createCodexResponseLedger,
  registerCodexResponseRecord
} from './codex-children/response-ledger.js';
import {
  isoToEpochMs,
  normalizeCodexChildUsage,
  rolloutHeadIdentity,
  rolloutThreadIdentity
} from './codex-children/rollout.js';
import { codexRolloutDateDirs } from './codex-effort-observer.js';
import { agyUsage } from './runner/agy.js';
import { observedModelId } from './runner/model-observation.js';
import { claudeMessageUsage, codexUsage } from './session-observation.js';
import {
  locateCompareSessionFile,
  parseSessionRef,
  uuidV7StartedAt
} from './session-ref.js';

/**
 * @import { SessionRefEntry } from './session-ref.js'
 * @typedef {Record<string, any>} RecordData
 * @typedef {{ root_dir: string, attempts: RecordData[], issues?: Record<string, RecordData>, pr_observations?: Record<string, RecordData>, merge_observations?: Record<string, RecordData> }} DirectWorkspace
 * @typedef {{ locate?: (entry: SessionRefEntry) => Promise<string|null> }} DirectSources
 * @typedef {{ index: number, at: number|null, turn: string|null, row: RecordData }} Event
 * @typedef {{ index: number, at: number|null, turn: string|null, bead: string, repo: string|null, result: RecordData[], kind: 'claim'|'receipt'|'review'|'landing'|'handoff' }} Evidence
 * @typedef {{ repo: string|null, turn: string|null, updates: string[], receipt_beads: string[], claim: boolean, receipt: boolean, review: boolean, save_pr: boolean, read_pr: boolean, push: boolean, handoff: boolean }} PendingCall
 * @typedef {{ entry: SessionRefEntry, file: string, events: Event[], evidence: Evidence[], cwd: string|null }} Transcript
 * @typedef {{ attempt: RecordData, observe: () => Promise<RecordData> }} DirectInterval
 */

const SHA_RE = /^[a-f0-9]{40}$/u;
const PR_RE = /^https:\/\/[^/\s]+\/[^/\s]+\/[^/\s]+\/pull\/\d+$/u;
const MAX_READERS = 4;
/** @type {Map<string, Promise<Transcript|null>>} */
const pending_reads = new Map();
/** @type {Array<() => void>} */
const waiting_readers = [];
let active_readers = 0;

/** @param {unknown} value */
function string(value) {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/** @param {unknown} value */
function json(value) {
  if (typeof value !== 'string') {
    return value;
  }
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

/** @param {unknown} value */
function outputText(value) {
  return typeof value === 'string'
    ? value
    : Array.isArray(value)
      ? value
          .filter(
            (block) =>
              ['text', 'input_text', 'output_text'].includes(block?.type) &&
              typeof block.text === 'string'
          )
          .map((block) => block.text)
          .join('\n')
      : '';
}

/**
 * @param {string} output
 * @returns {RecordData[]}
 */
function jsonOutput(output) {
  /** @type {RecordData[]} */
  const records = [];
  const openings = /^\s*([[{])/gmu;
  let covered_until = 0;
  for (const opening of output.matchAll(openings)) {
    const start = opening.index + opening[0].length - 1;
    if (start < covered_until) {
      continue;
    }
    let end = start;
    let depth = 0;
    let quoted = false;
    for (; end < output.length; end += 1) {
      const char = output[end];
      if (quoted && char === '\\') {
        end += 1;
      } else if (char === '"') {
        quoted = !quoted;
      } else if (!quoted && (char === '{' || char === '[')) {
        depth += 1;
      } else if (!quoted && (char === '}' || char === ']')) {
        depth -= 1;
        if (depth === 0) {
          break;
        }
      }
    }
    const value = json(output.slice(start, end + 1));
    if (value !== null) {
      covered_until = end + 1;
    }
    for (const item of Array.isArray(value) ? value : [value]) {
      if (item && typeof item === 'object' && !Array.isArray(item)) {
        records.push(item);
      }
    }
  }
  return records;
}

/**
 * @param {Event} event
 * @param {SessionRefEntry} entry
 * @param {ReadonlyMap<string, PendingCall>} calls
 */
function toolsOf(event, entry, calls) {
  const { row } = event;
  if (entry.provider === 'codex' && row.type === 'response_item') {
    const item = row.payload;
    if (item?.type === 'function_call' && item.name === 'exec_command') {
      const args = json(item.arguments);
      return [
        {
          id: item.call_id,
          command: string(args?.cmd),
          cwd: string(args?.workdir)
        }
      ];
    }
    if (item?.type === 'custom_tool_call' && item.name === 'exec') {
      return [{ id: item.call_id, command: string(item.input), cwd: null }];
    }
    if (
      (item?.type === 'function_call_output' ||
        item?.type === 'custom_tool_call_output') &&
      calls.has(item.call_id)
    ) {
      const text = outputText(item.output);
      const structured = Array.isArray(item.output)
        ? item.output
            .map((/** @type {RecordData} */ block) => json(block?.text))
            .find(
              (/** @type {RecordData|null} */ data) =>
                Number.isInteger(data?.exit_code) &&
                typeof data?.output === 'string'
            )
        : null;
      const status =
        /^(?:Process exited with code |Exit code: )(\d+)\s*$/mu.exec(text);
      const output = structured
        ? structured.output
        : text.split(/^(?:Final output|Output):\s*$/mu).at(-1);
      return [
        {
          id: item.call_id,
          output,
          ok: structured ? structured.exit_code === 0 : status?.[1] === '0'
        }
      ];
    }
  }
  if (entry.provider === 'claude' && Array.isArray(row.message?.content)) {
    return row.message.content.flatMap((/** @type {RecordData} */ item) => {
      if (
        row.type === 'assistant' &&
        item.type === 'tool_use' &&
        item.name === 'Bash'
      ) {
        return [
          {
            id: item.id,
            command: string(item.input?.command),
            cwd: string(row.cwd)
          }
        ];
      }
      return row.type === 'user' &&
        item.type === 'tool_result' &&
        calls.has(item.tool_use_id)
        ? [
            {
              id: item.tool_use_id,
              output:
                string(row.toolUseResult?.stdout) ?? outputText(item.content),
              ok:
                item.is_error === false &&
                row.toolUseResult?.interrupted !== true
            }
          ]
        : [];
    });
  }
  if (entry.provider === 'agy') {
    if (
      row.type === 'PLANNER_RESPONSE' &&
      row.source === 'MODEL' &&
      row.status === 'DONE' &&
      Array.isArray(row.tool_calls)
    ) {
      return row.tool_calls
        .filter((/** @type {RecordData} */ item) => item.name === 'run_command')
        .map((/** @type {RecordData} */ item) => ({
          id: item.id,
          command: string(item.args?.CommandLine),
          cwd: string(item.args?.Cwd ?? row.cwd)
        }));
    }
    if (
      row.type === 'GENERIC' &&
      row.status === 'DONE' &&
      calls.has(row.tool_call_id)
    ) {
      return [
        {
          id: row.tool_call_id,
          output: outputText(row.content?.stdout),
          ok: row.content?.exit_code === 0
        }
      ];
    }
  }
  return [];
}

/**
 * @param {string} argument
 * @returns {string|null}
 */
function literalRepo(argument) {
  const quote = argument[0];
  const quoted = quote === "'" || quote === '"';
  if (quoted && (!argument.endsWith(quote) || argument.length < 2)) {
    return null;
  }
  const value = quoted ? argument.slice(1, -1) : argument;
  return value.startsWith('/') &&
    (quote === "'" || !/[$`\\]/u.test(value)) &&
    (quoted || !/[!"'*?[\]{}]/u.test(value))
    ? path.resolve(value)
    : null;
}

/**
 * @param {string} command
 * @returns {string|null|false}
 */
function commandRepo(command) {
  const bd_repos = [
    ...command.matchAll(
      /\bbd\s+-C\s+("[^"\n]*"|'[^'\n]*'|[^\s;&|]+)(?=[\s;&|]|$)/gu
    )
  ].map((match) => literalRepo(match[1]));
  if (bd_repos.includes(null)) {
    return false;
  }
  const receipt_repos = (
    command.match(/(?:"[^"\n]*"|'[^'\n]*'|[^"'\n;&|])+/gu) ?? []
  )
    .filter(
      (part) =>
        /\bland-quick-fix\.py\b|\bwrite-exec-receipt\.py\b/u.test(part) ||
        (/--bead\s/u.test(part) && /--receipt\s/u.test(part))
    )
    .flatMap((part) => [
      ...part.matchAll(
        /--repo(?:=|\s+)("[^"\n]*"|'[^'\n]*'|[^\s;&|,]+)(?=[\s;&|,]|$)/gu
      )
    ])
    .map((match) => match[1]);
  // Recorded receipt scripts can pass a shell variable and carry the root in
  // the tool cwd or transport locator.
  const receipt_literals = receipt_repos
    .filter(
      (argument) =>
        !/^(?:"\$(?:\w+|\{\w+\})"|\$(?:\w+|\{\w+\}))$/u.test(argument)
    )
    .map(literalRepo);
  if (receipt_literals.includes(null)) {
    return false;
  }
  const transport = [
    ...command.matchAll(
      /\bWORKFLOW_REPO_ROOT=("[^"\n]*"|'[^'\n]*'|[^\s;&|,`]+)/gu
    )
  ].map((match) => literalRepo(match[1]));
  const explicit = new Set(
    [...bd_repos, ...receipt_literals, ...transport].filter(Boolean)
  );
  if (explicit.size > 0) {
    return explicit.size === 1 ? [...explicit][0] : false;
  }
  const shell_dirs = [
    ...command.matchAll(
      /(?:^|[\n;&|])[ \t]*cd[ \t]+("[^"\n]*"|'[^'\n]*'|[^\s;&|,`]+)/gu
    )
  ].map((match) => literalRepo(match[1]));
  if (shell_dirs.includes(null)) {
    return false;
  }
  const tool_dirs = [
    ...command.matchAll(/\bworkdir:\s*("[^"\n]*"|'[^'\n]*'|[^\s;&|,`]+)/gu)
  ].map((match) => literalRepo(match[1]));
  const fallback = new Set([...shell_dirs, ...tool_dirs].filter(Boolean));
  return fallback.size > 1 ? false : ([...fallback][0] ?? null);
}

/**
 * @param {string} command
 * @param {string|null} cwd
 * @param {string|null} turn
 * @returns {PendingCall|null}
 */
function workflowCall(command, cwd, turn) {
  const updates = [
    ...new Set(
      [
        ...command.matchAll(
          /\bbd\s+(?:-C\s+(?:"[^"\n]*"|'[^'\n]*'|[^\s;&|]+)\s+)?update\s+["']?([\w.-]+)["']?(?=[\s;])/gu
        )
      ].map((match) => match[1])
    )
  ];
  const receipt_beads = [
    ...new Set(
      [...command.matchAll(/--bead\s+["']?([\w.-]+)["']?(?=\s)/gu)].map(
        (match) => match[1]
      )
    )
  ];
  const read_pr = /\bgh\s+pr\s+(?:create|view|merge)\b/u.test(command);
  const push =
    /\bland-quick-fix\.py\b/u.test(command) && /--base\s/u.test(command);
  const handoff =
    push ||
    /\bgh\s+pr\s+(?:create|merge)\b|\bgit\s+(?:push|merge)(?=\s|$)/u.test(
      command
    );
  if (
    updates.length === 0 &&
    receipt_beads.length === 0 &&
    !read_pr &&
    !handoff
  ) {
    return null;
  }
  const repo = commandRepo(command);
  if (repo === false) {
    return null;
  }
  return {
    repo: repo ?? cwd,
    turn,
    updates,
    receipt_beads,
    read_pr,
    push,
    handoff,
    claim: /(?:--status(?:=|\s+)["']?in_progress\b|--claim\b)/u.test(command),
    receipt: /\bexec_receipt=|--receipt\s/u.test(command),
    review: /\bimpl_review(?:_stats|_first)?=/u.test(command),
    save_pr: /\bpr_url=/u.test(command)
  };
}

/**
 * Pair known command forms with their own successful tool result. Bead IDs in
 * prompts, tool descriptions and unrelated command output carry no weight.
 *
 * @param {Event} event
 * @param {SessionRefEntry} entry
 * @param {Map<string, PendingCall>} calls
 * @param {Evidence[]} evidence
 */
function collectExecutionEvidence(event, entry, calls, evidence) {
  for (const item of toolsOf(event, entry, calls)) {
    if (!string(item.id)) {
      continue;
    }
    if (item.command) {
      const pending = workflowCall(item.command, item.cwd ?? null, event.turn);
      if (pending) {
        calls.set(item.id, pending);
        if (pending.handoff) {
          evidence.push({
            index: event.index,
            at: event.at,
            turn: event.turn,
            repo: pending.repo,
            bead: '',
            result: [],
            kind: 'handoff'
          });
        }
      }
      continue;
    }
    const call = calls.get(item.id);
    calls.delete(item.id);
    if (!call || item.ok !== true || typeof item.output !== 'string') {
      continue;
    }
    const base = {
      index: event.index,
      at: event.at,
      turn: call.turn,
      repo: call.repo
    };
    if (call.handoff) {
      evidence.push({ ...base, bead: '', result: [], kind: 'handoff' });
    }
    if (
      call.updates.length === 0 &&
      call.receipt_beads.length === 0 &&
      !call.read_pr &&
      !call.push
    ) {
      continue;
    }
    const result = jsonOutput(item.output).map(evidenceFields);
    for (const bead of call.updates) {
      const bead_results = result.filter(
        (row) =>
          (row.id ?? row.bead) === bead ||
          (call.updates.length === 1 &&
            row.id === undefined &&
            row.bead === undefined)
      );
      const bead_evidence = { ...base, result: bead_results, bead };
      const verified_status =
        bead_results.some((row) => row.status === 'in_progress') ||
        (call.updates.length === 1 &&
          /(?:^\s*in_progress\b|\bstatus=["']?in_progress\b)/u.test(
            item.output
          ));
      if (call.claim && verified_status) {
        evidence.push({ ...bead_evidence, kind: 'claim' });
      }
      if (call.receipt) {
        evidence.push({ ...bead_evidence, kind: 'receipt' });
      }
      if (call.review) {
        evidence.push({ ...bead_evidence, kind: 'review' });
      }
      if (call.save_pr) {
        for (const row of result) {
          const metadata = row.metadata;
          const receipt = parseExecReceipt(metadata?.exec_receipt);
          if (
            row.id === bead &&
            receipt &&
            metadata &&
            PR_RE.test(metadata.pr_url) &&
            referencesSession(metadata.session_ref, entry)
          ) {
            evidence.push({
              ...base,
              bead,
              result: [{ headRefOid: receipt.sha, url: metadata.pr_url }],
              kind: 'landing'
            });
          }
        }
      }
    }
    for (const bead of call.receipt_beads) {
      for (const row of result.filter((data) => data.bead === bead)) {
        if (call.receipt && typeof row.exec_receipt === 'string') {
          evidence.push({ ...base, result: [row], bead, kind: 'receipt' });
        }
        if (
          typeof row.impl_review === 'string' &&
          (typeof row.impl_review_stats === 'string' ||
            typeof row.verdict === 'string')
        ) {
          evidence.push({ ...base, result: [row], bead, kind: 'review' });
        }
      }
    }
    if (call.read_pr) {
      const prs = result.filter(
        (row) => SHA_RE.test(row.headRefOid) && PR_RE.test(row.url)
      );
      if (prs.length > 0) {
        evidence.push({ ...base, result: prs, bead: '', kind: 'landing' });
      }
    }
    if (call.push) {
      const pushes = result.filter(
        (row) =>
          row.result === 'landed' &&
          SHA_RE.test(row.candidate_sha) &&
          SHA_RE.test(row.remote_tip_sha)
      );
      if (pushes.length > 0) {
        evidence.push({ ...base, result: pushes, bead: '', kind: 'landing' });
      }
    }
  }
}

/**
 * @param {RecordData} row
 * @returns {RecordData}
 */
function evidenceFields(row) {
  const fields = [
    'id',
    'bead',
    'status',
    'head',
    'anchor',
    'verdict',
    'exec_receipt',
    'session_ref',
    'session_ref_readback',
    'impl_review',
    'impl_review_stats',
    'headRefOid',
    'url',
    'state',
    'candidate_sha',
    'remote_tip_sha',
    'result'
  ];
  return {
    ...Object.fromEntries(
      fields
        .filter((key) => ['string', 'boolean'].includes(typeof row[key]))
        .map((key) => [key, row[key]])
    ),
    ...(row.metadata
      ? {
          metadata: Object.fromEntries(
            ['session_ref', 'exec_receipt', 'impl_review', 'pr_url']
              .filter((key) => typeof row.metadata[key] === 'string')
              .map((key) => [key, row.metadata[key]])
          )
        }
      : {})
  };
}

/**
 * @template T
 * @param {() => Promise<T>} run
 * @returns {Promise<T>}
 */
async function withReadSlot(run) {
  if (active_readers === MAX_READERS) {
    await new Promise((resolve) =>
      waiting_readers.push(() => resolve(undefined))
    );
  } else {
    active_readers += 1;
  }
  try {
    return await run();
  } finally {
    const next = waiting_readers.shift();
    if (next) {
      next();
    } else {
      active_readers -= 1;
    }
  }
}

/**
 * @param {string} file
 * @param {SessionRefEntry} entry
 * @param {string} version
 */
async function readTranscript(file, entry, version) {
  const input = createReadStream(file, { encoding: 'utf8' });
  const lines = createInterface({ input, crlfDelay: Infinity });
  try {
    const created_at =
      entry.provider === 'codex' ? uuidV7StartedAt(entry.session_id) : null;
    let index = 0;
    let identified = entry.provider !== 'codex';
    /** @type {string|null} */
    let cwd = null;
    /** @type {string|null} */
    let turn = null;
    /** @type {Event[]} */
    const events = [];
    /** @type {Evidence[]} */
    const evidence = [];
    /** @type {Map<string, PendingCall>} */
    const calls = new Map();
    for await (const line of lines) {
      const ordinal = index++;
      const row = json(line);
      if (!row || typeof row !== 'object' || Array.isArray(row)) {
        continue;
      }
      if (entry.provider === 'codex' && row.type === 'session_meta') {
        const identity = rolloutThreadIdentity(row);
        if (identity?.thread_id !== entry.session_id) {
          return null;
        }
        identified = true;
        cwd = string(row.payload?.cwd);
      }
      if (
        entry.provider === 'claude' &&
        (row.sessionId !== entry.session_id ||
          row.isSidechain === true ||
          row.parent_tool_use_id)
      ) {
        continue;
      }
      if (
        entry.provider === 'agy' &&
        row.conversation_id &&
        row.conversation_id !== entry.session_id
      ) {
        continue;
      }
      if (
        entry.provider === 'codex' &&
        (row.type === 'turn_context' ||
          (row.type === 'event_msg' && row.payload?.type === 'task_started'))
      ) {
        turn = string(row.payload?.turn_id);
      }
      const event = {
        index: ordinal,
        row,
        at: isoToEpochMs(row.timestamp ?? row.created_at),
        turn: entry.provider === 'claude' ? string(row.promptId) : turn
      };
      if (
        identified &&
        (created_at === null || (event.at !== null && event.at >= created_at))
      ) {
        collectExecutionEvidence(event, entry, calls, evidence);
      }
      const observation = compactObservation(row, entry.provider);
      if (observation) {
        events.push({ ...event, row: observation });
      }
    }
    const after = await stat(file);
    const child =
      entry.provider === 'codex' &&
      rolloutThreadIdentity(events[0]?.row)?.parent_thread_id;
    if (
      !identified ||
      (evidence.length === 0 && !child) ||
      version !== fileVersion(after)
    ) {
      return null;
    }
    return { entry, file, events, evidence, cwd };
  } catch {
    return null;
  } finally {
    lines.close();
    input.destroy();
  }
}

/**
 * @param {RecordData} row
 * @param {SessionRefEntry['provider']} provider
 * @returns {RecordData|null}
 */
function compactObservation(row, provider) {
  if (provider === 'claude' && row.type === 'assistant') {
    const model = observedModelId(row.message?.model);
    return model
      ? {
          type: row.type,
          effort: string(row.perTurnEffort) ?? string(row.effort),
          message: {
            model,
            id: row.message?.id,
            usage: claudeMessageUsage(row.message)
          }
        }
      : null;
  }
  if (
    provider === 'agy' &&
    row.type === 'PLANNER_RESPONSE' &&
    row.source === 'MODEL' &&
    row.status === 'DONE'
  ) {
    const {
      type,
      source,
      status,
      step_index,
      model,
      effort,
      input_tokens,
      output_tokens,
      cache_read_tokens,
      thinking_tokens
    } = row;
    return {
      type,
      source,
      status,
      step_index,
      model,
      effort,
      input_tokens,
      output_tokens,
      cache_read_tokens,
      thinking_tokens
    };
  }
  if (provider !== 'codex' || !row.payload || typeof row.payload !== 'object') {
    return null;
  }
  const { type, timestamp, payload } = row;
  if (type === 'session_meta') {
    const identity = rolloutThreadIdentity(row);
    return identity
      ? {
          type,
          timestamp,
          payload: {
            id: identity.thread_id,
            parent_thread_id: identity.parent_thread_id,
            agent_path: identity.agent_path
          }
        }
      : null;
  }
  if (type === 'turn_context') {
    const { turn_id, model, effort } = payload;
    return { type, timestamp, payload: { turn_id, model, effort } };
  }
  if (type === 'token_usage_record') {
    const { thread_id, response_id, model, turn_id, response_model } = payload;
    return {
      type,
      timestamp,
      payload: {
        thread_id,
        response_id,
        model,
        turn_id,
        response_model: payload.response?.model ?? response_model,
        usage: normalizeCodexChildUsage(payload.usage)
      }
    };
  }
  if (
    type === 'event_msg' &&
    ['task_started', 'task_complete', 'task_failed', 'turn_failed'].includes(
      payload.type
    )
  ) {
    const { started_at, completed_at, turn_id } = payload;
    return {
      type,
      timestamp,
      payload: { type: payload.type, started_at, completed_at, turn_id }
    };
  }
  if (
    type === 'response_item' &&
    payload.type === 'function_call' &&
    payload.name === 'spawn_agent'
  ) {
    const args = json(payload.arguments);
    return {
      type,
      timestamp,
      payload: {
        type: payload.type,
        name: payload.name,
        call_id: payload.call_id,
        arguments: { model: args?.model, task_name: args?.task_name }
      }
    };
  }
  return null;
}

/** @param {import('node:fs').Stats} version */
function fileVersion(version) {
  return `${version.dev}:${version.ino}:${version.size}:${version.mtimeMs}:${version.ctimeMs}`;
}

/**
 * @param {SessionRefEntry} entry
 * @param {NonNullable<DirectSources['locate']>} locate
 */
async function loadTranscript(entry, locate) {
  try {
    const { file, info } = await withReadSlot(async () => {
      const file = await locate(entry);
      return { file, info: file ? await stat(file) : null };
    });
    if (!file || !info?.isFile()) {
      return null;
    }
    const version = fileVersion(info);
    const key = `${entry.provider}:${entry.session_id}:${file}:${version}`;
    const existing = pending_reads.get(key);
    if (existing) {
      return existing;
    }
    const read = withReadSlot(() =>
      readTranscript(file, entry, version)
    ).finally(() => pending_reads.delete(key));
    pending_reads.set(key, read);
    return read;
  } catch {
    return null;
  }
}

/**
 * @param {string} root_dir
 * @param {string|null} cwd
 */
function repositoryMatches(root_dir, cwd) {
  if (cwd === null || !path.isAbsolute(cwd)) {
    return false;
  }
  const relative = path.relative(root_dir, cwd);
  return relative === '' || relative.startsWith(`.worktrees${path.sep}`);
}

/**
 * @param {unknown} value
 * @param {SessionRefEntry} entry
 */
function referencesSession(value, entry) {
  return parseSessionRef(value).some(
    (item) =>
      item.provider === entry.provider && item.session_id === entry.session_id
  );
}

/**
 * @param {Evidence} evidence
 * @param {SessionRefEntry} entry
 */
function receiptAt(evidence, entry) {
  for (const row of evidence.result) {
    const metadata = row.metadata ?? row;
    if (
      (row.id ?? row.bead ?? evidence.bead) !== evidence.bead ||
      row.session_ref_readback === false ||
      !referencesSession(metadata.session_ref, entry)
    ) {
      continue;
    }
    const value = string(metadata.exec_receipt);
    const parsed = parseExecReceipt(value);
    if (parsed && (row.head === undefined || row.head === parsed.sha)) {
      return { value, parsed };
    }
  }
  return null;
}

/**
 * @param {Evidence} evidence
 * @param {string} sha
 */
function reviewedCommit(evidence, sha) {
  return evidence.result.some(
    (row) =>
      (row.bead ?? row.id ?? evidence.bead) === evidence.bead &&
      (row.anchor === sha ||
        parseReceipt(row.metadata?.impl_review ?? row.impl_review)?.sha === sha)
  );
}

/**
 * @param {DirectWorkspace} workspace
 * @param {RecordData} attempt
 */
function observedByWorker(workspace, attempt) {
  return workspace.attempts.some((worker) => {
    if (
      worker.bead_id !== attempt.bead_id ||
      worker.runner !== attempt.runner ||
      worker.session_id !== attempt.session_id ||
      (worker.kind ?? 'implementation') !== 'implementation'
    ) {
      return false;
    }
    const receipt = worker.receipt_check?.checks?.exec_receipt;
    const sha =
      typeof receipt === 'string'
        ? parseExecReceipt(receipt)?.sha
        : receipt?.sha;
    const exact_window =
      worker.started_at === attempt.started_at &&
      worker.finished_at === attempt.finished_at;
    return (
      Number.isFinite(attempt.started_at) &&
      Number.isFinite(attempt.finished_at) &&
      (exact_window ||
        (sha === attempt.direct_sha &&
          Number.isFinite(worker.started_at) &&
          Number.isFinite(worker.finished_at) &&
          worker.started_at <= attempt.started_at &&
          worker.finished_at >= attempt.finished_at))
    );
  });
}

/**
 * @param {Transcript} transcript
 * @param {DirectWorkspace} workspace
 * @param {Set<string>} beads
 */
function transcriptIntervals(transcript, workspace, beads) {
  const { entry, evidence, cwd } = transcript;
  const local = evidence.filter((event) =>
    repositoryMatches(workspace.root_dir, event.repo ?? cwd)
  );
  const claims = local.filter(
    (event) =>
      event.kind === 'claim' &&
      event.result.every((row) => {
        const ref = row.metadata?.session_ref ?? row.session_ref;
        return ref === undefined || referencesSession(ref, entry);
      })
  );
  /** @type {DirectInterval[]} */
  const intervals = [];
  for (let i = 0; i < claims.length; i += 1) {
    const claim = claims[i];
    const issue = workspace.issues?.[claim.bead];
    if (!beads.has(claim.bead) || !issue) {
      continue;
    }
    const next = claims.slice(i + 1).find((event) => event.bead === claim.bead);
    const candidates = local.filter(
      (event) =>
        event.kind === 'receipt' &&
        event.bead === claim.bead &&
        event.index > claim.index &&
        (!next || event.index < next.index)
    );
    for (const end of candidates.reverse()) {
      const receipt = receiptAt(end, entry);
      if (!receipt) {
        continue;
      }
      const sha = receipt.parsed.sha;
      const cached = workspace.pr_observations?.[claim.bead]?.pr;
      const landings = local
        .filter((event) => event.kind === 'landing' && event.index >= end.index)
        .flatMap((event) => event.result);
      const prs = landings.filter(
        (row) => row.headRefOid === sha && row.url === issue.pr_url
      );
      const pr =
        cached && cached.head_sha === sha && cached.url === issue.pr_url
          ? cached
          : (prs.find((row) => row.state === 'MERGED') ?? prs.at(-1));
      const done = workspace.merge_observations?.[claim.bead];
      const current_receipt = receipt.value === issue.exec_receipt;
      const other_head =
        cached?.url === issue.pr_url &&
        SHA_RE.test(cached?.head_sha) &&
        cached.head_sha !== sha;
      const merged_url =
        !other_head &&
        done &&
        done.pr_url === issue.pr_url &&
        PR_RE.test(done.pr_url) &&
        SHA_RE.test(done.merge_sha) &&
        (current_receipt || pr)
          ? done.pr_url
          : null;
      const merged = pr?.state === 'MERGED' || merged_url !== null;
      const current =
        current_receipt && ['closed', 'resolved'].includes(issue.status);
      const pushed = landings.some(
        (row) => row.candidate_sha === sha && row.result === 'landed'
      );
      if (!current && !pr && !pushed && !merged) {
        continue;
      }
      const stop = local.find(
        (event) =>
          ((event.kind === 'landing' || event.kind === 'handoff') &&
            event.index >= end.index) ||
          (event.index > end.index &&
            (event.kind === 'claim' ||
              (event.bead && event.bead !== claim.bead)))
      );
      const review = local
        .filter(
          (event) =>
            event.kind === 'review' &&
            event.bead === claim.bead &&
            event.index > end.index &&
            (!stop || event.index < stop.index) &&
            reviewedCommit(event, sha)
        )
        .at(-1);
      const finish = review ?? end;
      const ambiguous = claims.some(
        (other) =>
          other.bead !== claim.bead &&
          ((other.index >= claim.index && other.index <= finish.index) ||
            (other.turn !== null &&
              (other.turn === claim.turn || other.turn === finish.turn)) ||
            (other.index < claim.index &&
              !local.some(
                (event) =>
                  event.bead === other.bead &&
                  event.kind === 'receipt' &&
                  event.index > other.index &&
                  event.index < claim.index &&
                  receiptAt(event, entry)
              )))
      );
      const owned_turns = ambiguous
        ? new Set(
            local
              .filter(
                (event) =>
                  event.bead === claim.bead &&
                  event.index >= claim.index &&
                  event.index <= finish.index &&
                  event.turn &&
                  !local.some(
                    (other) =>
                      other.turn === event.turn &&
                      other.bead &&
                      other.bead !== claim.bead
                  )
              )
              .map((event) => event.turn)
          )
        : null;
      const id = createHash('sha256')
        .update(
          JSON.stringify([
            entry.provider,
            entry.session_id,
            claim.bead,
            claim.index
          ])
        )
        .digest('hex')
        .slice(0, 24);
      const attempt = {
        attempt_id: `direct-${id}`,
        bead_id: claim.bead,
        kind: 'implementation',
        status: 'done',
        runner: entry.provider,
        session_id: entry.session_id,
        started_at: ambiguous ? null : claim.at,
        finished_at: finish.at,
        observation_checked: true,
        direct_sha: sha,
        direct_outcome: pushed
          ? { kind: 'landed', evidence: 'push', head_sha: sha }
          : merged
            ? {
                kind: 'landed',
                evidence: 'closed',
                pr_url: pr?.url ?? merged_url
              }
            : {
                kind: 'in_flight',
                evidence: pr?.state === 'OPEN' ? 'pr_open' : null,
                ...(pr ? { pr_url: pr.url } : {})
              },
        receipt_check: { ok: true, checks: { exec_receipt: receipt.parsed } }
      };
      if (!observedByWorker(workspace, attempt)) {
        intervals.push({
          attempt,
          observe: () => observeInterval(transcript, claim, finish, owned_turns)
        });
      }
      break;
    }
  }
  return intervals;
}

/**
 * @param {Event} event
 * @param {'claude'|'codex'|'agy'|'hermes'} provider
 */
function responseOf(event, provider) {
  const { row } = event;
  if (provider === 'codex' && row.type === 'token_usage_record') {
    return {
      id: string(row.payload?.response_id),
      model: observedModelId(row.payload?.model),
      turn_id: string(row.payload?.turn_id) ?? event.turn,
      effort: null,
      usage: codexUsage(row.payload?.usage)
    };
  }
  if (provider === 'claude' && row.type === 'assistant') {
    return {
      id: string(row.message?.id),
      model: observedModelId(row.message?.model),
      turn_id: event.turn,
      effort: string(row.perTurnEffort) ?? string(row.effort),
      usage: claudeMessageUsage(row.message)
    };
  }
  if (
    provider === 'agy' &&
    row.type === 'PLANNER_RESPONSE' &&
    row.source === 'MODEL' &&
    row.status === 'DONE' &&
    Number.isInteger(row.step_index)
  ) {
    return {
      id: String(row.step_index),
      model: observedModelId(row.model),
      turn_id: null,
      effort: string(row.effort),
      usage: agyUsage(row)
    };
  }
  return null;
}

/**
 * @param {Transcript} transcript
 * @param {Evidence} claim
 * @param {Evidence} finish
 * @param {Set<string|null>|null} owned_turns
 */
async function observeInterval(transcript, claim, finish, owned_turns) {
  const { entry, events } = transcript;
  const provider = entry.provider;
  /** @type {Map<string, RecordData>} */
  const contexts = new Map();
  /** @type {Map<string, RecordData>} */
  const responses = new Map();
  /** @type {Set<string>} */
  const earlier_responses = new Set();
  const ledger = createCodexResponseLedger();
  for (const event of events) {
    const row = event.row;
    const payload = row.payload;
    if (provider === 'codex' && row.type === 'turn_context' && event.turn) {
      contexts.set(event.turn, payload);
    }
    if (provider === 'codex' && row.type === 'token_usage_record') {
      registerCodexResponseRecord(ledger, entry.session_id, row);
      if (payload?.thread_id !== entry.session_id) {
        continue;
      }
    }
    if (
      event.index > finish.index ||
      (owned_turns && !owned_turns.has(event.turn))
    ) {
      continue;
    }
    const response = responseOf(event, provider);
    if (response?.id && (provider !== 'claude' || response.model)) {
      if (event.index <= claim.index) {
        earlier_responses.add(response.id);
      } else if (!earlier_responses.has(response.id)) {
        responses.set(response.id, { ...response, at: event.at });
      }
    }
  }
  /** @type {RecordData[]} */
  const model_observations = [];
  /** @type {RecordData[]} */
  const usage_segments = [];
  const efforts = new Set();
  let missing_usage = false;
  for (const [id, response] of responses) {
    const context = contexts.get(response.turn_id);
    const model = response.model ?? observedModelId(context?.model);
    const effort = response.effort ?? string(context?.effort);
    if (effort) {
      efforts.add(effort);
    }
    model_observations.push({
      provider,
      source: provider === 'codex' && context ? 'turn_context' : 'response',
      turn_id: id,
      model:
        provider === 'codex'
          ? (observedModelId(context?.model) ?? model)
          : model
    });
    if (response.usage && (provider !== 'codex' || ledger.isValid(id))) {
      usage_segments.push({
        provider,
        model,
        turn_id: id,
        source_turn_id: response.turn_id,
        observed_at: response.at,
        scope_id: `${provider}:${provider === 'agy' ? entry.session_id + ':' : ''}${id}`,
        usage: response.usage
      });
    } else {
      missing_usage = true;
    }
  }
  if (provider === 'codex') {
    for (const turn of new Set([claim.turn, finish.turn])) {
      const context =
        turn && (!owned_turns || owned_turns.has(turn))
          ? contexts.get(turn)
          : null;
      if (context && turn) {
        model_observations.push({
          provider,
          source: 'turn_context',
          turn_id: turn,
          model: observedModelId(context.model)
        });
        if (context.effort) {
          efforts.add(context.effort);
        }
      }
    }
  }
  const codex_children =
    provider === 'codex' &&
    !owned_turns &&
    claim.at !== null &&
    finish.at !== null
      ? await codexChildren(transcript, claim.at, finish.at, ledger)
      : [];
  if (provider === 'codex') {
    for (let i = usage_segments.length - 1; i >= 0; i -= 1) {
      if (!ledger.isValid(usage_segments[i].turn_id)) {
        usage_segments.splice(i, 1);
        missing_usage = true;
      }
    }
  }
  if ((missing_usage || owned_turns) && usage_segments.length > 0) {
    usage_segments[0].partial = true;
    usage_segments[0].partial_reasons = ['usage_missing'];
  }
  const direct_models = new Map();
  for (const response of responses.values()) {
    const context = contexts.get(response.turn_id);
    const model = observedModelId(context?.model) ?? response.model;
    if (model) {
      const effort = response.effort ?? string(context?.effort);
      direct_models.set(JSON.stringify([model, effort]), { model, effort });
    }
  }
  return {
    model_observations,
    usage_segments,
    codex_children,
    ...(direct_models.size > 0
      ? { direct_models: [...direct_models.values()] }
      : {}),
    effort: efforts.size > 1 ? '여러 강도' : ([...efforts][0] ?? null)
  };
}

/**
 * @param {Transcript} transcript
 * @param {number} start
 * @param {number} finish
 * @param {ReturnType<typeof createCodexResponseLedger>} ledger
 */
async function codexChildren(transcript, start, finish, ledger) {
  const root = transcript.entry.session_id;
  const spawned = transcript.events.some(
    ({ row, at }) =>
      at !== null &&
      at >= start &&
      at <= finish &&
      row.payload?.type === 'function_call' &&
      row.payload.name === 'spawn_agent'
  );
  if (!spawned) {
    return [];
  }
  const sessions_root = path.resolve(path.dirname(transcript.file), '../../..');
  const days = new Set([
    ...codexRolloutDateDirs(start),
    ...codexRolloutDateDirs(finish)
  ]);
  /** @type {Array<{file: string, identity: NonNullable<ReturnType<typeof rolloutHeadIdentity>>}>} */
  const candidates = [];
  let inspected = 0;
  for (const date of days) {
    const dir = path.join(sessions_root, date);
    const names = await readdir(dir).catch(() => []);
    for (const name of names) {
      const id = /-([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\.jsonl$/u.exec(
        name
      )?.[1];
      const at = id ? uuidV7StartedAt(id) : null;
      if (
        !name.startsWith('rollout-') ||
        at === null ||
        at < start ||
        at > finish ||
        inspected >= MAX_CHILD_CANDIDATES
      ) {
        continue;
      }
      inspected += 1;
      const file = path.join(dir, name);
      const identity = await withReadSlot(() => readCodexIdentity(file));
      if (identity?.parent_thread_id) {
        candidates.push({ file, identity });
      }
    }
  }
  const linked = new Set([root]);
  /** @type {Transcript[]} */
  const entries = [transcript];
  for (
    let depth = 0;
    depth < 8 && entries.length <= MAX_CHILD_FILES;
    depth += 1
  ) {
    const children = candidates
      .filter(
        ({ identity }) =>
          identity.parent_thread_id &&
          linked.has(identity.parent_thread_id) &&
          !linked.has(identity.thread_id)
      )
      .slice(0, MAX_CHILD_FILES + 1 - entries.length);
    if (children.length === 0) {
      break;
    }
    for (const { file, identity } of children) {
      linked.add(identity.thread_id);
      const child = await loadTranscript(
        { ...transcript.entry, session_id: identity.thread_id },
        async () => file
      );
      if (child) {
        entries.push(child);
      }
    }
  }
  const children = accumulateCodexChildren({
    root_thread_id: root,
    records: entries.flatMap((entry) =>
      entry.events.map(({ row, index }) => ({
        thread_id: entry.entry.session_id,
        ordinal: index,
        record: row
      }))
    ),
    attempt_started_at: start,
    attempt_ended_at: finish,
    parent_terminated: true,
    responseLedger: ledger
  });
  return children.map((child) => {
    const source = entries.find(
      (entry) => entry.entry.session_id === child.thread_id
    );
    const contexts = new Map();
    /** @type {Map<string, RecordData>} */
    const segments = new Map();
    for (const { at, row } of source?.events ?? []) {
      const payload = row.payload;
      if (row.type === 'turn_context' && payload.turn_id) {
        contexts.set(payload.turn_id, payload.model);
      }
      if (
        row.type !== 'token_usage_record' ||
        at === null ||
        at < start ||
        at >= finish ||
        payload.thread_id !== child.thread_id ||
        !payload.response_id ||
        !payload.usage ||
        segments.has(payload.response_id) ||
        !ledger.isValid(payload.response_id)
      ) {
        continue;
      }
      segments.set(payload.response_id, {
        turn_id: payload.response_id,
        source_turn_id: payload.turn_id,
        model: payload.model ?? contexts.get(payload.turn_id) ?? child.model,
        scope_id: `codex:${payload.response_id}`,
        observed_at: at,
        usage: payload.usage
      });
    }
    return { ...child, usage: null, usage_segments: [...segments.values()] };
  });
}

/** @param {string} file */
async function readCodexIdentity(file) {
  try {
    const handle = await open(file, 'r');
    try {
      const buffer = Buffer.alloc(256 * 1024);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      return rolloutHeadIdentity(
        buffer.subarray(0, bytesRead).toString('utf8')
      );
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
}

/**
 * Resolve eligibility and time boundaries before the caller applies task filters.
 *
 * @param {DirectWorkspace[]} workspaces
 * @param {{ until: number|null }} bounds
 * @param {DirectSources} [sources]
 */
export async function prepareDirectIntervals(workspaces, bounds, sources = {}) {
  const locate = sources.locate ?? locateCompareSessionFile;
  /** @type {Map<RecordData, () => Promise<RecordData>>} */
  const observations = new Map();
  /** @type {Map<string, { entry: SessionRefEntry, workspaces: Map<DirectWorkspace, Set<string>> }>} */
  const refs = new Map();
  for (const workspace of workspaces) {
    for (const [bead, issue] of Object.entries(workspace.issues ?? {})) {
      const created_at = isoToEpochMs(issue.created_at);
      if (
        bounds.until !== null &&
        created_at !== null &&
        created_at >= bounds.until
      ) {
        continue;
      }
      for (const entry of parseSessionRef(issue.session_ref)) {
        if (entry.provider === 'hermes') {
          continue;
        }
        const key = `${entry.provider}:${entry.session_id}`;
        const ref = refs.get(key) ?? { entry, workspaces: new Map() };
        const beads = ref.workspaces.get(workspace) ?? new Set();
        beads.add(bead);
        ref.workspaces.set(workspace, beads);
        refs.set(key, ref);
      }
    }
  }
  const pending = refs.values();
  await Promise.all(
    Array.from({ length: MAX_READERS }, async () => {
      for (const ref of pending) {
        const transcript = await loadTranscript(ref.entry, locate);
        if (!transcript) {
          continue;
        }
        for (const [workspace, beads] of ref.workspaces) {
          try {
            for (const { attempt, observe } of transcriptIntervals(
              transcript,
              workspace,
              beads
            )) {
              workspace.attempts.push(attempt);
              observations.set(attempt, observe);
            }
          } catch {
            // A malformed transcript must not discard the existing Worker rows.
          }
        }
      }
    })
  );
  return observations;
}
