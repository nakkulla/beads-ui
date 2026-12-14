/** Read evidence for completed interactive implementation intervals. */
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import fs from 'node:fs';
import { open, readdir, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { createGunzip } from 'node:zlib';
import { parseExecReceipt, parseReceipt } from '../workflow-enrich.js';
import { accumulateCodexChildren } from './codex-children/accumulate.js';
import {
  HEAD_BYTES,
  MAX_CHILD_CANDIDATES,
  MAX_CHILD_FILES,
  discoverCodexChildFiles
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
import { evidenceKey, knownEfforts } from './compare-evidence-store.js';
import {
  commandDirectory,
  createEditFacts,
  createImplementationFacts,
  implementationIn,
  predecessors
} from './compare-implementation.js';
import { parseUnitPlanNames, parseUnitReceipts } from './receipt-check.js';
import { agyUsage } from './runner/agy.js';
import {
  liftModelObservation,
  normalizeModelObservations,
  observedModelId
} from './runner/model-observation.js';
import { resolveSessionLogRead } from './session-log.js';
import {
  claudeMessageUsage,
  codexUsage,
  projectBoundedCodexAttempt
} from './session-observation.js';
import {
  locateCompareSessionFile,
  parseSessionRef,
  uuidV7StartedAt
} from './session-ref.js';

/**
 * @import { SessionRefEntry } from './session-ref.js'
 * @typedef {Record<string, any>} RecordData
 * @typedef {{ root_dir: string, attempts: RecordData[], issues?: Record<string, RecordData>, pr_observations?: Record<string, RecordData>, merge_observations?: Record<string, RecordData> }} DirectWorkspace
 * @typedef {{ locate?: (entry: SessionRefEntry) => Promise<string|null>, reuse?: boolean }} DirectSources
 * @typedef {{ index: number, at: number|null, turn: string|null, row: RecordData }} Event
 * @typedef {{ index: number, at: number|null, turn: string|null, bead: string, repo: string|null, result: RecordData[], kind: 'claim'|'receipt'|'review'|'landing'|'handoff'|'writer' }} Evidence
 * @typedef {{ repo: string|null, turn: string|null, updates: string[], receipt_beads: string[], claim: boolean, receipt: boolean, writer: boolean, review: boolean, save_pr: boolean, read_pr: boolean, push: boolean, handoff: boolean }} PendingCall
 * @typedef {{ entry: SessionRefEntry, file: string, version: string, events: Event[], evidence: Evidence[], cwd: string|null, identified: boolean, identity: ReturnType<typeof rolloutThreadIdentity>, history: Array<{ ordinal: number, record: RecordData }>, models: Array<{ at: number|null, fact: NonNullable<ReturnType<typeof liftModelObservation>> }>, implementation: ReturnType<typeof createImplementationFacts>['facts']|null }} Transcript
 * @typedef {ReturnType<typeof createCompareSources>} CompareSources
 * @typedef {{ attempt: RecordData, observe: () => Promise<RecordData> }} DirectInterval
 */

const SHA_RE = /^[a-f0-9]{40}$/u;
const PR_RE = /^https:\/\/[^/\s]+\/[^/\s]+\/[^/\s]+\/pull\/\d+$/u;
const MAX_READERS = 4;
/** @type {Map<string, Promise<Transcript|null>>} */
const pending_reads = new Map();
/** @type {Map<string, { transcript: Transcript, bytes: number }>} */
const transcripts = new Map();
const MAX_BYTES = 64 * 1024 * 1024;
const MAX_ENTRIES = 512;
let transcript_bytes = 0;
let evictions = 0;
let body_reads = 0;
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
    writer:
      /^\s*python3\s+\S*\bwrite-exec-receipt\.py["']?\s/u.test(command) &&
      /--receipt\s/u.test(command) &&
      receipt_beads.length === 1,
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
  // Codex's outer tool can omit the exit status. Only the completed
  // command itself binds its stdout and exit code to this thread.
  const payload = event.row.payload;
  const completed = payload?.item;
  if (
    entry.provider === 'codex' &&
    event.row.type === 'event_msg' &&
    payload?.type === 'item_completed' &&
    (!payload.thread_id || payload.thread_id === entry.session_id) &&
    (!payload.turn_id || payload.turn_id === event.turn) &&
    completed?.type === 'CommandExecution' &&
    completed.status === 'completed' &&
    completed.exit_code === 0 &&
    Array.isArray(completed.command) &&
    typeof completed.aggregated_output === 'string'
  ) {
    const command = string(completed.command.at(-1));
    const cwd = commandDirectory(completed.cwd);
    const call =
      command?.includes('write-exec-receipt.py') && cwd
        ? workflowCall(command, cwd, event.turn)
        : null;
    if (call?.writer && call.repo === cwd) {
      evidence.push({
        index: event.index,
        at: event.at,
        turn: event.turn,
        repo: cwd,
        bead: call.receipt_beads[0],
        kind: 'writer',
        result: jsonOutput(completed.aggregated_output).map(evidenceFields)
      });
    }
  }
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
          const receipt = writtenReceipt(metadata?.exec_receipt);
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
          if (call.writer) {
            evidence.push({ ...base, result: [row], bead, kind: 'writer' });
          }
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
    'unit_plan',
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
            [
              'session_ref',
              'exec_receipt',
              'unit_plan',
              'impl_review',
              'pr_url'
            ]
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
 * @param {boolean} gzipped
 * @param {boolean} models_only
 * @param {import('node:fs/promises').FileHandle} handle
 * @param {string} version
 */
async function readTranscript(
  file,
  entry,
  gzipped,
  models_only,
  handle,
  version
) {
  const input = createReadStream(file, {
    fd: handle.fd,
    // Keep the descriptor available for the final version check.
    autoClose: false,
    fs: { read: fs.read, close: (_fd, callback) => callback(null) },
    highWaterMark: 512 * 1024
  });
  const compressed = gzipped ? createGunzip() : null;
  if (compressed) {
    input.on('error', (error) => compressed.destroy(error));
    input.pipe(compressed);
  }
  try {
    const created_at =
      entry.provider === 'codex' ? uuidV7StartedAt(entry.session_id) : null;
    let index = 0;
    let identified = entry.provider !== 'codex';
    let is_child = false;
    /** @type {Transcript['identity']} */
    let first_identity = null;
    const agent =
      entry.provider === 'claude'
        ? /^agent-([\w-]+)\.jsonl$/u.exec(path.basename(file))?.[1]
        : null;
    /** @type {{ implementation: ReturnType<typeof createImplementationFacts>|ReturnType<typeof createEditFacts>|null }} */
    const analysis = { implementation: null };
    /** @type {Transcript['history']} */
    const history = [];
    /** @type {Transcript['models']} */
    const models = [];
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
    /** @param {string} line */
    function consume(line) {
      const ordinal = index++;
      if (
        entry.provider === 'claude' &&
        line.startsWith('{') &&
        !(
          /"type"\s*:\s*"assistant"/u.test(line) ||
          (!models_only && /"type"\s*:\s*"user"/u.test(line)) ||
          line.includes('\\u')
        )
      ) {
        return true;
      }
      const row = json(line);
      if (!row || typeof row !== 'object' || Array.isArray(row)) {
        return true;
      }
      if (entry.provider === 'codex' && row.type === 'session_meta') {
        const identity = rolloutThreadIdentity(row);
        if (identity && identity.thread_id !== entry.session_id) {
          return false;
        }
        identified ||= identity !== null;
        is_child ||= Boolean(identity?.parent_thread_id);
        const directory = string(row.payload?.cwd);
        if (!first_identity && identity) {
          first_identity = identity;
          cwd = directory;
          if (cwd && path.isAbsolute(cwd) && !models_only) {
            analysis.implementation = createImplementationFacts(cwd);
          }
        } else if (!identity || !sameIdentity(identity, first_identity)) {
          return false;
        } else if (cwd !== directory) {
          analysis.implementation = null;
        }
      }
      const at = isoToEpochMs(row.timestamp ?? row.created_at);
      const session_id = row.sessionId ?? row.session_id ?? row.conversation_id;
      if (
        (!session_id || session_id === entry.session_id) &&
        !(
          entry.provider === 'codex' &&
          row.type === 'token_usage_record' &&
          row.payload?.thread_id &&
          row.payload.thread_id !== entry.session_id
        )
      ) {
        const fact = liftModelObservation(entry.provider, row);
        if (fact) {
          models.push({ at, fact });
        }
      }
      if (models_only) {
        return true;
      }
      if (
        entry.provider === 'claude' &&
        ((row.sessionId ?? row.session_id) !== entry.session_id ||
          (agent
            ? row.isSidechain !== true || row.agentId !== agent
            : row.isSidechain === true && !row.parent_tool_use_id))
      ) {
        return true;
      }
      if (
        entry.provider === 'agy' &&
        row.conversation_id &&
        row.conversation_id !== entry.session_id
      ) {
        return true;
      }
      if (entry.provider === 'claude' || entry.provider === 'agy') {
        const directory = string(row.cwd);
        if (!cwd && directory && path.isAbsolute(directory)) {
          cwd = directory;
          analysis.implementation = createEditFacts(cwd, entry.provider);
          if (agent) {
            analysis.implementation.facts.parent = entry.session_id;
          }
        }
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
        at,
        turn: entry.provider === 'claude' ? string(row.promptId) : turn
      };
      if (entry.provider === 'codex' || !row.cwd || cwd === row.cwd) {
        analysis.implementation?.apply(row, at, turn);
      }
      if (entry.provider === 'claude' && (agent || row.parent_tool_use_id)) {
        return true;
      }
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
      if (entry.provider === 'codex') {
        const compact = compactHistorical(row, observation);
        if (compact.type || is_child) {
          history.push({ ordinal, record: compact });
        }
      }
      return true;
    }
    const decoder = new StringDecoder('utf8');
    let partial = '';
    for await (const bytes of compressed ?? input) {
      const chunk = decoder.write(bytes);
      let start = 0;
      let end = chunk.indexOf('\n');
      while (end !== -1) {
        if (!consume(partial + chunk.slice(start, end))) {
          return null;
        }
        partial = '';
        start = end + 1;
        end = chunk.indexOf('\n', start);
      }
      partial += chunk.slice(start);
    }
    if (!consume(partial + decoder.end())) {
      return null;
    }
    return {
      entry,
      file,
      version,
      events,
      evidence,
      cwd,
      identified,
      identity: first_identity,
      history,
      models,
      implementation: analysis.implementation?.facts ?? null
    };
  } catch {
    return null;
  } finally {
    compressed?.destroy();
    if (!input.readableEnded) {
      input.destroy();
    }
  }
}

/**
 * Preserve the inputs to the historical usage and child accumulators.
 *
 * @param {RecordData} row
 * @param {RecordData|null} observation
 */
function compactHistorical(row, observation) {
  const { type, timestamp, payload } = row;
  if (type === 'token_usage_record' && observation) {
    return {
      ...observation,
      payload: {
        ...observation.payload,
        turn_token_usage:
          payload.turn_token_usage == null
            ? null
            : (normalizeCodexChildUsage(payload.turn_token_usage) ?? {}),
        thread_token_usage: normalizeCodexChildUsage(payload.thread_token_usage)
      }
    };
  }
  if (type === 'event_msg' && payload?.type === 'token_count') {
    return {
      type,
      timestamp,
      payload: {
        type: 'token_count',
        info: {
          total_token_usage: normalizeCodexChildUsage(
            payload.info?.total_token_usage
          )
        }
      }
    };
  }
  if (type === 'turn.completed') {
    return { type, timestamp, usage: normalizeCodexChildUsage(row.usage) };
  }
  if (type === 'token_usage_record' && !observation) {
    return { type, timestamp };
  }
  if (type === 'response_item' && payload?.type === 'function_call_output') {
    const task_name =
      string(json(payload.output)?.task_name) ??
      string(payload.output?.task_name);
    if (task_name) {
      return {
        type,
        timestamp,
        payload: {
          type: 'function_call_output',
          call_id: payload.call_id,
          output: { task_name }
        }
      };
    }
  }
  return observation ?? { timestamp };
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
            agent_path: identity.agent_path,
            thread_source: identity.subagent ? 'subagent' : undefined,
            ...(identity.depth === null
              ? {}
              : {
                  source: {
                    subagent: { thread_spawn: { depth: identity.depth } }
                  }
                })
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
    const args = json(payload.arguments) ?? payload.arguments;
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

/** @param {import('node:fs').BigIntStats} version */
function fileVersion(version) {
  return `${version.dev}:${version.ino}:${version.size}:${version.mtimeNs}:${version.ctimeNs}`;
}

/**
 * @param {Transcript['identity']} actual
 * @param {Transcript['identity']} expected
 */
function sameIdentity(actual, expected) {
  return (
    actual !== null &&
    expected !== null &&
    actual.thread_id === expected.thread_id &&
    actual.parent_thread_id === expected.parent_thread_id &&
    actual.agent_path === expected.agent_path &&
    actual.subagent === expected.subagent &&
    actual.depth === expected.depth
  );
}

/**
 * @param {SessionRefEntry} entry
 * @param {string} file
 * @param {string} owner
 * @param {boolean} [gzipped]
 * @param {boolean} [models_only]
 * @param {boolean} [reuse]
 * @param {string} [verified_file]
 */
async function readCompareTranscript(
  entry,
  file,
  owner,
  gzipped = false,
  models_only = false,
  reuse = true,
  verified_file = file
) {
  try {
    for (let retry = 0; retry < 2; retry++) {
      const info = await stat(verified_file, { bigint: true });
      if (!info.isFile()) {
        return null;
      }
      await fs.promises.access(verified_file, fs.constants.R_OK);
      const version = fileVersion(info);
      /** @returns {Promise<boolean>} */
      async function currentVersion() {
        const [after, location] = await Promise.all([
          stat(file, { bigint: true }),
          realpath(file)
        ]);
        return location === verified_file && version === fileVersion(after);
      }
      const key = JSON.stringify([
        owner,
        entry.provider,
        entry.session_id,
        file,
        verified_file,
        version,
        gzipped,
        models_only,
        reuse
      ]);
      const cached = reuse ? transcripts.get(key) : null;
      if (cached) {
        if (!(await currentVersion())) {
          continue;
        }
        // Revalidation can yield long enough for another read to evict this entry.
        if (transcripts.get(key) === cached) {
          transcripts.delete(key);
          transcripts.set(key, cached);
        }
        return cached.transcript;
      }
      let read = pending_reads.get(key);
      if (!read) {
        read = withReadSlot(async () => {
          const handle = await open(
            verified_file,
            fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW
          );
          const transcript = await (async () => {
            try {
              if (
                version !== fileVersion(await handle.stat({ bigint: true }))
              ) {
                return null;
              }
              body_reads += 1;
              const parsed = await readTranscript(
                file,
                entry,
                gzipped,
                models_only,
                handle,
                version
              );
              return parsed &&
                version === fileVersion(await handle.stat({ bigint: true })) &&
                (await currentVersion())
                ? parsed
                : null;
            } finally {
              await handle.close();
            }
          })();
          if (!transcript) {
            return null;
          }
          if (!reuse) {
            return transcript;
          }
          const bytes = Buffer.byteLength(JSON.stringify([key, transcript]));
          if (bytes <= MAX_BYTES) {
            for (const [oldest, held] of transcripts) {
              if (
                transcripts.size < MAX_ENTRIES &&
                transcript_bytes + bytes <= MAX_BYTES
              ) {
                break;
              }
              transcripts.delete(oldest);
              transcript_bytes -= held.bytes;
              evictions++;
            }
            transcripts.set(key, { transcript, bytes });
            transcript_bytes += bytes;
          }
          return transcript;
        })
          .catch(() => null)
          .finally(() => pending_reads.delete(key));
        pending_reads.set(key, read);
      }
      const transcript = await read;
      if (transcript) {
        return transcript;
      }
    }
    return null;
  } catch {
    return null;
  }
}

export function compareTranscriptStats() {
  return {
    entries: transcripts.size,
    bytes: transcript_bytes,
    body_reads,
    evictions
  };
}

/** @param {string} file */
function codexRootOf(file) {
  return path.resolve(path.dirname(file), '../../..');
}

/** @param {DirectSources} [sources] */
export function createCompareSources(sources = {}) {
  /** @type {WeakMap<RecordData,RecordData>} */
  const written = new WeakMap();
  /** @type {Map<string, string[]>} */
  const directories = new Map();
  /** @type {Map<string, Promise<string[]>>} */
  const pending_directories = new Map();
  /** @type {Map<string, Set<string>|null>} */
  const names_by_directory = new Map();
  /** @type {Map<string, import('node:fs').Stats>} */
  const metadata = new Map();
  /** @type {Map<string, { version: string, identity: ReturnType<typeof rolloutHeadIdentity> }>} */
  const identities = new Map();
  /** @type {Map<string, Promise<string>>} */
  const owners = new Map();
  /** @param {string} dir */
  function listDirectory(dir) {
    const previous = directories.get(dir);
    if (previous) {
      return previous;
    }
    /** @type {string[]} */
    let names = [];
    try {
      names = fs.readdirSync(dir);
    } catch (err) {
      if (/** @type {NodeJS.ErrnoException} */ (err).code !== 'ENOENT') {
        throw err;
      }
    }
    directories.set(dir, names);
    return names;
  }
  /** @param {string} dir */
  async function listDirectoryAsync(dir) {
    const ready = directories.get(dir);
    if (ready) {
      return ready;
    }
    let pending = pending_directories.get(dir);
    if (!pending) {
      pending = readdir(dir)
        .catch((error) => {
          if (error.code === 'ENOENT') {
            return [];
          }
          throw error;
        })
        .then((names) => {
          directories.set(dir, names);
          return names;
        })
        .finally(() => pending_directories.delete(dir));
      pending_directories.set(dir, pending);
    }
    return pending;
  }
  /**
   * @param {string} dir
   * @param {string} name
   */
  function hasEntry(dir, name) {
    const ready = names_by_directory.get(dir);
    if (ready !== undefined) {
      return ready?.has(name) ?? true;
    }
    return listDirectoryAsync(dir).then(
      (names) => {
        let indexed = names_by_directory.get(dir);
        if (!indexed) {
          indexed = new Set(names);
          names_by_directory.set(dir, indexed);
        }
        return indexed.has(name);
      },
      () => {
        names_by_directory.set(dir, null);
        return true;
      }
    );
  }
  /** @param {string} file */
  function candidateStat(file) {
    let info = metadata.get(file);
    if (!info) {
      info = fs.statSync(file);
      metadata.set(file, info);
    }
    return info;
  }
  /** @param {string} file */
  function readIdentity(file) {
    const original = fs.statSync(file, { bigint: true });
    const version = fileVersion(original);
    if (identities.get(file)?.version !== version) {
      const fd = fs.openSync(
        file,
        fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW
      );
      try {
        if (
          !original.isFile() ||
          version !== fileVersion(fs.fstatSync(fd, { bigint: true }))
        ) {
          return null;
        }
        const buffer = Buffer.alloc(HEAD_BYTES);
        const size = fs.readSync(fd, buffer, 0, buffer.length, 0);
        if (
          version !== fileVersion(fs.fstatSync(fd, { bigint: true })) ||
          version !== fileVersion(fs.statSync(file, { bigint: true }))
        ) {
          return null;
        }
        const identity = rolloutHeadIdentity(
          buffer.subarray(0, size).toString('utf8')
        );
        if (identity && !file.endsWith('-' + identity.thread_id + '.jsonl')) {
          return null;
        }
        identities.set(file, { version, identity });
      } finally {
        fs.closeSync(fd);
      }
    }
    return identities.get(file) ?? null;
  }
  /** @param {SessionRefEntry} entry */
  async function locate(entry) {
    return sources.locate
      ? sources.locate(entry)
      : locateCompareSessionFile(entry, {
          listDirectory: listDirectoryAsync,
          hasEntry
        });
  }
  /**
   * @param {SessionRefEntry} entry
   * @param {string} file
   * @param {string} owner
   * @param {boolean} [gzipped]
   * @param {boolean} [models_only]
   */
  async function read(entry, file, owner, gzipped, models_only) {
    try {
      const verified_file = await realpath(file);
      if (path.isAbsolute(owner)) {
        let owner_path = owners.get(owner);
        if (!owner_path) {
          owner_path = realpath(owner);
          owners.set(owner, owner_path);
        }
        const relative = path.relative(await owner_path, verified_file);
        if (
          path.isAbsolute(relative) ||
          relative === '..' ||
          relative.startsWith(`..${path.sep}`)
        ) {
          return null;
        }
      }
      return readCompareTranscript(
        entry,
        file,
        owner,
        gzipped,
        models_only,
        sources.reuse,
        verified_file
      );
    } catch {
      return null;
    }
  }
  /**
   * @param {RecordData} attempt
   * @param {string} sessions_root
   */
  function discover(attempt, sessions_root) {
    let failed = false;
    const discovery = discoverCodexChildFiles(
      {
        root_thread_id: attempt.session_id,
        sessions_root,
        started_at: attempt.started_at,
        ended_at: attempt.finished_at
      },
      {
        listDirectory(dir) {
          try {
            return listDirectory(dir);
          } catch {
            failed = true;
            return [];
          }
        },
        candidateMtime(file) {
          try {
            return candidateStat(file).mtimeMs;
          } catch (err) {
            failed = true;
            throw err;
          }
        },
        readIdentity(file) {
          try {
            return readIdentity(file)?.identity ?? null;
          } catch {
            failed = true;
            return null;
          }
        }
      }
    );
    return !failed && discovery.root_file ? discovery : null;
  }
  return {
    written,
    listDirectory,
    listDirectoryAsync,
    candidateStat,
    readIdentity,
    locate,
    read,
    /**
     * @param {RecordData} attempt
     * @param {DirectWorkspace} workspace
     * @param {string} sessions_root
     */
    async implementation(attempt, workspace, sessions_root) {
      const { session_id, started_at: start, finished_at: end } = attempt;
      if (
        !['codex', 'claude', 'agy'].includes(attempt.runner) ||
        !Number.isFinite(start) ||
        !Number.isFinite(end) ||
        start >= end ||
        typeof session_id !== 'string'
      ) {
        return null;
      }
      /** @type {Transcript|null} */
      let parent = null;
      /** @param {string} thread_id */
      async function load(thread_id) {
        if (attempt.runner !== 'codex') {
          const entry = {
            provider: attempt.runner,
            session_id,
            host: '',
            index: 0
          };
          const file = parent
            ? path.join(
                path.dirname(parent.file),
                session_id,
                'subagents',
                'agent-' + thread_id + '.jsonl'
              )
            : await locate(entry);
          return file
            ? read(
                entry,
                file,
                parent ? path.dirname(parent.file) : path.dirname(file)
              )
            : null;
        }
        const entry = {
          provider: /** @type {const} */ ('codex'),
          session_id: thread_id,
          host: '',
          index: 0
        };
        const file = await locateCompareSessionFile(entry, {
          sessions_root,
          unique: true,
          listDirectory: listDirectoryAsync
        });
        return file ? read(entry, file, sessions_root) : null;
      }
      parent = await load(session_id);
      if (!parent && attempt.runner !== 'codex' && attempt.attempt_id) {
        const log = resolveSessionLogRead({
          workspace: workspace.root_dir,
          bead_id: attempt.bead_id,
          attempt_id: attempt.attempt_id,
          log_path: attempt.log_path
        });
        if (log.status === 'unreadable') {
          return { executors: [], reason: 'read_failure' };
        }
        if (log.status === 'ok' && log.path) {
          parent = await read(
            { provider: attempt.runner, session_id, host: '', index: 0 },
            log.path,
            JSON.stringify([workspace.root_dir, attempt.codex_account ?? null]),
            log.gzipped
          );
          if (!parent) {
            return { executors: [], reason: 'read_failure' };
          }
        }
      }
      if (!parent) {
        return { executors: [], reason: 'source_missing' };
      }
      if (
        !parent?.implementation ||
        parent.implementation.parent !== null ||
        !parent.cwd ||
        !repositoryMatches(workspace.root_dir, parent.cwd)
      ) {
        return null;
      }
      const relative = path.relative(workspace.root_dir, parent.cwd);
      if (
        relative !== '' &&
        relative !== path.join('.worktrees', attempt.bead_id) &&
        relative !== path.join('.worktrees.nosync', attempt.bead_id)
      ) {
        return null;
      }
      const peers = workspace.attempts.filter(
        (entry) =>
          !entry.direct_sha &&
          entry.runner === attempt.runner &&
          entry.session_id === session_id &&
          (entry.codex_account ?? null) === (attempt.codex_account ?? null) &&
          (entry.claude_account ?? null) === (attempt.claude_account ?? null) &&
          (entry.agy_slot_key ?? null) === (attempt.agy_slot_key ?? null)
      );
      if (
        peers.some(
          (peer) =>
            peer !== attempt &&
            (peer.attempt_id === attempt.attempt_id ||
              (Number.isFinite(peer.started_at) &&
                Number.isFinite(peer.finished_at) &&
                peer.started_at < end &&
                peer.finished_at > start))
        )
      ) {
        return null;
      }
      const chain = predecessors(attempt, workspace.attempts);
      if (!chain) {
        return null;
      }
      /** @type {Array<[number, number]>} */
      const ancestors = chain
        .filter((item) => item.session_id === session_id)
        .map((item) => [item.started_at, item.finished_at]);
      // A reused root needs the recorded predecessor, even when a new child
      // was created during the new turn.
      if (
        ancestors.length === 0 &&
        peers.some(
          (peer) =>
            peer !== attempt &&
            peer.bead_id === attempt.bead_id &&
            peer.started_at < start
        )
      ) {
        return null;
      }
      if (!attempt.receipt_check) {
        const check = workerReadback(
          parent,
          attempt,
          start,
          end,
          workspace.issues?.[attempt.bead_id]?.unit_plan
        );
        if (check) {
          written.set(attempt, check);
        }
      }
      return attributeImplementation(
        parent,
        start,
        end,
        ancestors,
        load,
        null,
        attempt
      );
    },
    /**
     * @param {RecordData} attempt
     * @param {string} sessions_root
     */
    async historical(attempt, sessions_root) {
      const discovery = discover(attempt, sessions_root);
      if (!discovery || !discovery.root_file) {
        return null;
      }
      const files = [
        { thread_id: attempt.session_id, file: discovery.root_file },
        ...discovery.linked
      ];
      const identities_before = files
        .slice(1)
        .map(({ file }) => identities.get(file));
      const trees = await Promise.all(
        files.map(({ file, thread_id }) =>
          read(
            { provider: 'codex', session_id: thread_id, host: '', index: 0 },
            file,
            sessions_root
          )
        )
      );
      if (
        trees.some((tree) => !tree) ||
        // Older root logs can have thread-scoped usage without session_meta.
        trees[0]?.identity?.parent_thread_id ||
        files.some(({ file }, index) => {
          const tree = trees[index];
          const before = identities_before[index - 1];
          try {
            return (
              !tree ||
              tree.version !==
                fileVersion(fs.statSync(file, { bigint: true })) ||
              (index > 0 &&
                (!before ||
                  tree.version !== before.version ||
                  !sameIdentity(tree.identity, before.identity)))
            );
          } catch {
            return true;
          }
        })
      ) {
        return null;
      }
      return projectBoundedCodexAttempt(attempt, {
        root_file: discovery.root_file,
        files: files.map(({ file }) => file),
        records: trees.flatMap((tree, i) =>
          (tree?.history ?? []).map((record) => ({
            ...record,
            thread_id: files[i].thread_id
          }))
        )
      });
    },
    /**
     * @param {RecordData} attempt
     * @param {string} file
     * @param {string} owner
     * @param {boolean} gzipped
     * @param {boolean} dedicated
     * @param {boolean} models_only
     */
    async models(attempt, file, owner, gzipped, dedicated, models_only) {
      if (
        !dedicated &&
        (!Number.isFinite(attempt.started_at) ||
          !Number.isFinite(attempt.finished_at))
      ) {
        return [];
      }
      const transcript = await read(
        {
          provider: attempt.runner,
          session_id: attempt.session_id ?? '',
          host: '',
          index: 0
        },
        file,
        owner,
        gzipped,
        models_only
      );
      return normalizeModelObservations(
        transcript?.models
          .filter(
            ({ at }) =>
              (at === null && dedicated) ||
              (at !== null &&
                !(at < attempt.started_at) &&
                !(
                  Number.isFinite(attempt.finished_at) &&
                  at >= attempt.finished_at
                ))
          )
          .map(({ fact }) => fact)
      );
    }
  };
}

/**
 * @param {Transcript} root
 * @param {number} start
 * @param {number} end
 * @param {Array<[number, number]>} ancestors
 * @param {(thread_id: string) => Promise<Transcript|null>} load
 * @param {Set<string|null>|null} [owned]
 * @param {RecordData} [attempt]
 */
async function attributeImplementation(
  root,
  start,
  end,
  ancestors,
  load,
  owned = null,
  attempt
) {
  /** @type {import('./compare-implementation.js').Implementer[]} */
  const executors = [];
  /** @type {RecordData[]} */
  const commands = [];
  const seen = new Set();
  let ambiguous = false;
  let verified = false;
  let missing_link = false;
  /**
   * @param {Transcript} transcript
   * @param {number} began
   * @param {boolean} delegated
   */
  async function collect(transcript, began, delegated) {
    const facts = transcript.implementation;
    if (!facts) {
      ambiguous = true;
      return;
    }
    const { session_id } = transcript.entry;
    if (seen.has(transcript.file) || seen.size >= MAX_CHILD_FILES) {
      ambiguous = true;
      return;
    }
    seen.add(transcript.file);
    const owned_turns = delegated ? null : owned;
    const observed = implementationIn(
      facts,
      began,
      end,
      delegated,
      owned_turns
    );
    executors.push(
      ...observed.found.map((item) => ({
        ...item,
        execution: evidenceKey(
          transcript.entry.provider === 'claude' && delegated
            ? path.basename(transcript.file)
            : session_id
        )
      }))
    );
    if (delegated && attempt && root.entry.provider === 'codex') {
      for (const write of facts.commands) {
        const models = facts.turns.filter((item) => item.id === write.turn);
        const model = models[0];
        if (
          write.started >= began &&
          write.finished < end &&
          model?.model &&
          model.at <= write.started &&
          models.every(
            (item) => item.model === model.model && item.effort === model.effort
          )
        ) {
          commands.push({
            execution: evidenceKey(session_id),
            model: model.model,
            effort: model.effort,
            at: write.finished,
            turn: evidenceKey(write.turn),
            targets: write.targets
          });
        }
      }
    }
    ambiguous ||= observed.ambiguous;
    for (const activity of facts.activity) {
      if (
        activity.at >= began &&
        activity.at < end &&
        (!owned_turns || owned_turns.has(activity.turn))
      ) {
        verified ||= activity.kind === 'verify';
        missing_link ||= activity.kind === 'missing';
        ambiguous ||=
          activity.kind === 'unknown' || activity.kind === 'missing';
      }
    }
    const children = new Map();
    for (const link of facts.links) {
      if (
        link.at < began ||
        link.at >= end ||
        (owned_turns && !owned_turns.has(link.turn)) ||
        link.thread_id === facts.parent
      ) {
        continue;
      }
      if (
        link.action === 'started' ||
        facts.links.some(
          (prior) =>
            prior.thread_id === link.thread_id &&
            prior.action === 'started' &&
            ancestors.some(
              ([from, until]) => prior.at >= from && prior.at < until
            )
        )
      ) {
        if (!children.has(link.thread_id)) {
          children.set(link.thread_id, link.at);
        }
      } else if (!children.has(link.thread_id)) {
        ambiguous = true;
      }
    }
    for (const [thread_id, at] of children) {
      const role = attempt?.codex_children?.find(
        (/** @type {RecordData} */ item) => item.thread_id === thread_id
      )?.agent_path;
      if (
        /review|advisor|consult|(?:^|[-_:/])(?:spec|plan)(?:[-_:/]|$)/iu.test(
          role ?? ''
        )
      ) {
        continue;
      }
      const child = await load(thread_id);
      if (
        /review|advisor|consult|(?:^|[-_:/])(?:spec|plan)(?:[-_:/]|$)/iu.test(
          child?.identity?.agent_path ?? ''
        )
      ) {
        continue;
      }
      if (
        !child?.implementation ||
        child.implementation.parent !== session_id ||
        child.cwd !== root.cwd
      ) {
        ambiguous = true;
        continue;
      }
      await collect(child, at, true);
    }
  }
  await collect(root, start, false);
  const distinct = new Map(
    executors.map((executor) => [JSON.stringify(executor), executor])
  );
  return {
    executors: [...distinct.values()],
    commands,
    commits:
      root.implementation?.commits
        .filter((item) => item.at >= start && item.at < end)
        .map(({ sha, ...item }) => ({ ...item, commit: evidenceKey(sha) })) ??
      [],
    changes:
      root.implementation?.changes.filter(
        (item) => item.at >= start && item.at < end
      ) ?? [],
    efforts: knownEfforts(
      root.implementation?.turns
        .filter((item) => item.at >= start && item.at < end)
        .map((item) => item.effort) ?? []
    ),
    responses:
      root.implementation?.turns
        .filter(
          (item) =>
            item.at >= start && item.at < end && (!owned || owned.has(item.id))
        )
        .map((item) => ({
          turn_id: item.id,
          at: item.at,
          model: item.model,
          effort: item.effort,
          source: root.entry.provider === 'codex' ? 'turn_context' : 'response'
        })) ?? [],
    reason: executors.length
      ? null
      : missing_link
        ? 'link_missing'
        : observedConflict(root)
          ? 'conflict'
          : 'insufficient_change',
    non_implementation: executors.length === 0 && verified && !ambiguous
  };
}

/** @param {Transcript} transcript */
function observedConflict(transcript) {
  const facts = transcript.implementation;
  return facts?.writes.some(
    (write) =>
      new Set(
        facts.turns
          .filter((turn) => turn.id === write.turn)
          .map((turn) => turn.model)
      ).size > 1
  );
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
  return (
    relative === '' ||
    relative.startsWith('.worktrees' + path.sep) ||
    relative.startsWith('.worktrees.nosync' + path.sep)
  );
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
 * The writer returns the full value and HEAD. A unit list is in commit
 * order, with its last unit anchoring the interval.
 *
 * @param {unknown} value
 * @param {unknown} [plan]
 */
function writtenReceipt(value, plan) {
  const unit_plan = parseUnitPlanNames(plan);
  const single = parseExecReceipt(value);
  if (single) {
    return { sha: single.sha, checks: { exec_receipt: single, unit_plan } };
  }
  const items = typeof value === 'string' ? parseUnitReceipts(value) : null;
  if (!items) {
    return null;
  }
  /** @type {RecordData[]} */
  const units = [];
  for (const { unit, receipt } of items) {
    const parsed = parseExecReceipt(receipt);
    if (!parsed) {
      return null;
    }
    units.push({ unit, ...parsed });
  }
  // Unlike a preserved successful check, a writer alone cannot attest
  // that the unit list is complete.
  return {
    sha: units[units.length - 1].sha,
    checks: { units, unit_plan: unit_plan ?? [] }
  };
}

/**
 * @param {Transcript} transcript
 * @param {RecordData} attempt
 * @param {number} start
 * @param {number} end
 * @param {unknown} plan
 */
function workerReadback(transcript, attempt, start, end, plan) {
  /** @type {Map<string,RecordData>} */
  const receipts = new Map();
  for (const event of transcript.evidence) {
    if (
      event.kind !== 'writer' ||
      event.bead !== attempt.bead_id ||
      event.at === null ||
      event.at < start ||
      event.at >= end ||
      (event.repo ?? transcript.cwd) !== transcript.cwd
    ) {
      continue;
    }
    for (const row of event.result) {
      const receipt = writtenReceipt(
        row.exec_receipt,
        row.unit_plan ?? attempt.receipt_baseline?.unit_plan ?? plan
      );
      if (
        row.bead === attempt.bead_id &&
        row.session_ref_readback !== false &&
        receipt &&
        receipt.sha === row.head
      ) {
        receipts.set(row.exec_receipt, receipt.checks);
      }
    }
  }
  if (!receipts.size) {
    return null;
  }
  return {
    ok: true,
    checks: receipts.size === 1 ? [...receipts.values()][0] : {}
  };
}

/**
 * @param {Evidence} evidence
 * @param {SessionRefEntry} entry
 * @param {unknown} [plan]
 */
function receiptAt(evidence, entry, plan) {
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
    const parsed = writtenReceipt(value, metadata.unit_plan ?? plan);
    if (parsed && (row.head === undefined || row.head === parsed.sha)) {
      return { value, ...parsed };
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
export function observedByWorker(workspace, attempt) {
  return workspace.attempts.some((worker) => {
    if (
      worker.bead_id !== attempt.bead_id ||
      worker.runner !== attempt.runner ||
      worker.session_id !== attempt.session_id ||
      (worker.kind ?? 'implementation') !== 'implementation'
    ) {
      return false;
    }
    const checks = worker.receipt_check?.checks;
    const receipt =
      checks?.exec_receipt ??
      (Array.isArray(checks?.units) ? checks.units.at(-1) : null);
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
 * @param {CompareSources} sources
 */
function transcriptIntervals(transcript, workspace, beads, sources) {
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
      const receipt = receiptAt(end, entry, issue.unit_plan);
      if (!receipt) {
        continue;
      }
      const sha = receipt.sha;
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
        source_version: evidenceKey(transcript.version),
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
        receipt_check: { ok: true, checks: receipt.checks }
      };
      if (!observedByWorker(workspace, attempt)) {
        intervals.push({
          attempt,
          observe: () =>
            observeInterval(transcript, claim, finish, owned_turns, sources)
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
 * @param {CompareSources} sources
 */
async function observeInterval(
  transcript,
  claim,
  finish,
  owned_turns,
  sources
) {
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
    const effort = knownEfforts([response.effort, context?.effort])[0];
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
        const effort = knownEfforts([context.effort])[0];
        if (effort) {
          efforts.add(effort);
        }
      }
    }
  }
  const codex_children =
    provider === 'codex' &&
    !owned_turns &&
    claim.at !== null &&
    finish.at !== null
      ? await codexChildren(transcript, claim.at, finish.at, ledger, sources)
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
      const effort =
        knownEfforts([response.effort, context?.effort])[0] ?? null;
      direct_models.set(JSON.stringify([model, effort]), { model, effort });
    }
  }
  const implementation =
    claim.at !== null &&
    finish.at !== null &&
    transcript.implementation?.parent === null &&
    transcript.cwd !== null &&
    repositoryMatches(claim.repo ?? transcript.cwd, transcript.cwd)
      ? await attributeImplementation(
          transcript,
          claim.at,
          finish.at,
          [],
          async (session_id) => {
            if (provider === 'claude') {
              const owner = path.dirname(transcript.file);
              return sources.read(
                transcript.entry,
                path.join(
                  owner,
                  transcript.entry.session_id,
                  'subagents',
                  'agent-' + session_id + '.jsonl'
                ),
                owner
              );
            }
            const owner = codexRootOf(transcript.file);
            const entry = { ...transcript.entry, session_id };
            const file = await locateCompareSessionFile(entry, {
              sessions_root: owner,
              unique: true,
              listDirectory: sources.listDirectoryAsync
            });
            return file ? sources.read(entry, file, owner) : null;
          },
          owned_turns
        )
      : null;
  return {
    model_observations,
    usage_segments,
    codex_children,
    ...(direct_models.size > 0
      ? { direct_models: [...direct_models.values()] }
      : {}),
    effort: efforts.size > 1 ? '여러 강도' : ([...efforts][0] ?? null),
    implementation
  };
}

/**
 * @param {Transcript} transcript
 * @param {number} start
 * @param {number} finish
 * @param {ReturnType<typeof createCodexResponseLedger>} ledger
 * @param {CompareSources} sources
 */
async function codexChildren(transcript, start, finish, ledger, sources) {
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
  const sessions_root = codexRootOf(transcript.file);
  const days = new Set([
    ...codexRolloutDateDirs(start),
    ...codexRolloutDateDirs(finish)
  ]);
  /** @type {Array<{file: string, version: string, identity: NonNullable<ReturnType<typeof rolloutHeadIdentity>>}>} */
  const candidates = [];
  let inspected = 0;
  for (const date of days) {
    const dir = path.join(sessions_root, date);
    const names = await sources.listDirectoryAsync(dir).catch(() => []);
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
      let header;
      try {
        header = sources.readIdentity(file);
      } catch {
        continue;
      }
      if (header?.identity?.parent_thread_id) {
        candidates.push({
          file,
          version: header.version,
          identity: header.identity
        });
      }
    }
  }
  const linked = new Set([root]);
  const seen_candidates = new Set();
  const duplicate_candidates = new Set();
  for (const { identity } of candidates) {
    if (seen_candidates.has(identity.thread_id)) {
      duplicate_candidates.add(identity.thread_id);
    }
    seen_candidates.add(identity.thread_id);
  }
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
          !linked.has(identity.thread_id) &&
          !duplicate_candidates.has(identity.thread_id)
      )
      .slice(0, MAX_CHILD_FILES + 1 - entries.length);
    if (children.length === 0) {
      break;
    }
    for (const { file, identity, version } of children) {
      const child = await sources.read(
        { ...transcript.entry, session_id: identity.thread_id },
        file,
        sessions_root
      );
      if (
        child?.version === version &&
        sameIdentity(child.identity, identity)
      ) {
        linked.add(identity.thread_id);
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

/**
 * Resolve eligibility and time boundaries before the caller applies task filters.
 *
 * @param {DirectWorkspace[]} workspaces
 * @param {{ until: number|null }} bounds
 * @param {CompareSources} [sources]
 */
export async function prepareDirectIntervals(
  workspaces,
  bounds,
  sources = createCompareSources()
) {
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
        const file = await sources.locate(ref.entry).catch(() => null);
        const transcript = file
          ? await sources.read(
              ref.entry,
              file,
              ref.entry.provider === 'codex'
                ? codexRootOf(file)
                : path.dirname(file)
            )
          : null;
        if (!transcript?.identified || transcript.evidence.length === 0) {
          continue;
        }
        for (const [workspace, beads] of ref.workspaces) {
          try {
            for (const { attempt, observe } of transcriptIntervals(
              transcript,
              workspace,
              beads,
              sources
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
