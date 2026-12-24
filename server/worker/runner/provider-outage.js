/**
 * Claude provider-outage classifier (provider-outage-hold-resume §3).
 *
 * For classifyProviderOutage, only the final `result` event, or stderr when
 * no result exists, may supply a signal. This keeps quoted API errors in assistant/tool text from becoming
 * worker state. The one typed companion is the CLI's own `rate_limit_event`
 * in that result's turn: a `rejected` account-window verdict makes a
 * structured 429 an account usage limit whatever the result wording says.
 */
import fs from 'node:fs';
import { errorDetail } from '../error-detail.js';
import { AGY_RUN_ID, readAgyOuterReview } from './agy-review-source.js';
import { claudeTaskNotification } from './claude-task-notification.js';

/** @type {RegExp} */
export const LIMIT_RE =
  /\bhit your (?:session|usage|weekly|daily|monthly)?\s*limit\b|\busage limit\b|\blimit reached\b|\bout of (?:extra )?usage\b|\brequires usage credits\b/i;

export const CREDENTIAL_RE =
  /Failed to authenticate|OAuth session expired|could not be refreshed|invalid_grant|401 Unauthorized|Missing bearer/i;

const CSWAP_CREDENTIAL_RE =
  /\bsession login (?:is not valid|has not finished)\b|\bfailed validation\. Log in with that account\b/i;

// cswap emits this diagnostic from setup_session before exec'ing Claude.
const CSWAP_PRELAUNCH_LOGIN_RE =
  /^Error: Account-([1-9]\d*) \(([^()\s]+)\)'s session login (is not valid|has not finished) — run `cswap session login \1`( or `cswap session logout \1`)?\.$/;

/** @param {string} line */
export function claudePrelaunchLoginAccount(line) {
  const match = CSWAP_PRELAUNCH_LOGIN_RE.exec(line);
  return match && (match[3] === 'has not finished') === Boolean(match[4])
    ? match[2]
    : null;
}

/** @param {string|null} stderr_tail */
export function hasClaudePrelaunchLoginFailure(stderr_tail) {
  return sourceLines(stderr_tail).some(
    (line) => claudePrelaunchLoginAccount(line) !== null
  );
}

const ACCESS_DISABLED_RE = /organization has disabled.*subscription access/i;

/** @type {RegExp} */
const API_529_RE = /\bAPI Error: 529\b/i;
/** @type {RegExp} */
const OVERLOADED_RE = /\boverloaded\b/i;
/** @type {RegExp} */
const API_5XX_RE = /\bAPI Error: (5(?!29)\d{2})\b/i;
/** @type {RegExp} */
const API_429_RE = /\bAPI Error: 429\b/i;
/** @type {RegExp} */
const RESET_RE =
  /\bresets?\s+(?:at\s+)?(?<when>[^()]+?)\s*(?:\((?<tz>[A-Za-z_]+\/[A-Za-z_]+)\))?\s*$/i;
/** @type {RegExp} */
const WHEN_RE =
  /^(?:(?<month>Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+(?<day>\d{1,2}),?\s+)?(?<hour>\d{1,2})(?::(?<minute>\d{2}))?\s*(?<period>am|pm)$/i;

const HOUR_MS = 60 * 60 * 1000;

/** @type {Record<string, number>} */
const MONTHS = {
  jan: 1,
  feb: 2,
  mar: 3,
  apr: 4,
  may: 5,
  jun: 6,
  jul: 7,
  aug: 8,
  sep: 9,
  oct: 10,
  nov: 11,
  dec: 12
};

/**
 * @typedef {Object} ProviderOutage
 * @property {string} detail
 * @property {string} message
 * @property {'provider'|'account'} scope
 * @property {number|null} resets_at
 * @property {string} [rate_limit_type]
 */

/**
 * The identity a runner manifest gives one exhausted leaf
 * (UI-gggh §3.1). A field the manifest left invalid is null; the caller then
 * cannot resolve a hold target and keeps the recovery wait.
 *
 * @typedef {Object} BridgeLeafLimit
 * @property {'claude'|'codex'} runner
 * @property {number|null} account_number
 * @property {string|null} limit_kind
 * @property {string|null} requested_model
 */

/**
 * @typedef {{ launch_id: string, mode: 'review'|'implement', model: string, cwd: string, packet_file: string|null, packet_sha256: string|null, checkout_head: string|null, outer?: {run_id: string, packet: string} }} AgyReviewRequest
 * @typedef {{ runner: 'agy', launch_id: string|null, requested_model: string|null, account_key: string|null, limit_kind: string|null, request: AgyReviewRequest|null }} AgyReviewLimit
 * @typedef {ProviderOutage & { leaf?: BridgeLeafLimit|AgyReviewLimit }} ProviderRecoveryOutage
 */

/**
 * @typedef {Object} OutageMatch
 * @property {string} detail
 * @property {string} message
 * @property {'provider'|'account'} scope
 */

/**
 * @typedef {Object} AccountWindow
 * @property {number} pct
 * @property {string|null} resetsAt
 */

/**
 * @typedef {Object} AccountRow
 * @property {string} status
 * @property {AccountWindow[]} windows
 */

/**
 * Preserve non-empty source lines without interpreting other event fields.
 *
 * @param {unknown} value
 * @returns {string[]}
 */
function sourceLines(value) {
  if (typeof value !== 'string') {
    return [];
  }
  return value
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

/**
 * Return first original line matching `re`, else null.
 *
 * @param {string[]} lines
 * @param {RegExp} re
 * @returns {string|null}
 */
function matchingLine(lines, re) {
  for (const line of lines) {
    if (re.test(line)) {
      return line;
    }
  }
  return null;
}

/**
 * Build one capped classifier match from its source line.
 *
 * @param {string} detail
 * @param {'provider'|'account'} scope
 * @param {string|null} line
 * @returns {OutageMatch|null}
 */
function outageMatch(detail, scope, line) {
  if (line === null) {
    return null;
  }
  return { detail, scope, message: errorDetail(line) };
}

/**
 * Apply §3.2 in first-match order. A structured status bypasses conflicting
 * status strings; `LIMIT_RE` or a rejected account window refines structured
 * 429 into account usage exhaustion.
 *
 * @param {string[]} lines
 * @param {number|null} structured_status
 * @param {boolean} allow_limit
 * @param {boolean} [window_rejected]
 * @returns {OutageMatch|null}
 */
function classifyLines(
  lines,
  structured_status,
  allow_limit,
  window_rejected = false
) {
  const first_line = lines[0] ?? null;
  const credential_line =
    matchingLine(lines, CREDENTIAL_RE) ??
    matchingLine(lines, CSWAP_CREDENTIAL_RE);
  if (
    credential_line !== null &&
    (structured_status === null || structured_status === 401)
  ) {
    return outageMatch('credential', 'account', credential_line);
  }
  if (structured_status !== null) {
    if (structured_status === 403) {
      return outageMatch(
        'access_disabled',
        'account',
        matchingLine(lines, ACCESS_DISABLED_RE)
      );
    }
    if (structured_status === 529) {
      return outageMatch('overloaded_529', 'provider', first_line);
    }
    if (structured_status >= 500 && structured_status <= 599) {
      return outageMatch(`http_${structured_status}`, 'provider', first_line);
    }
    if (structured_status === 429) {
      const limit_line = allow_limit ? matchingLine(lines, LIMIT_RE) : null;
      if (limit_line !== null) {
        return outageMatch('usage_limit', 'account', limit_line);
      }
      if (window_rejected) {
        return outageMatch('usage_limit', 'account', first_line);
      }
      return outageMatch('rate_limited_429', 'provider', first_line);
    }
    return null;
  }

  const overloaded_line =
    matchingLine(lines, API_529_RE) ?? matchingLine(lines, OVERLOADED_RE);
  if (overloaded_line !== null) {
    return outageMatch('overloaded_529', 'provider', overloaded_line);
  }

  for (const line of lines) {
    const match = API_5XX_RE.exec(line);
    if (match) {
      return outageMatch(`http_${match[1]}`, 'provider', line);
    }
  }

  const rate_line = matchingLine(lines, API_429_RE);
  if (rate_line !== null) {
    const limit_line = allow_limit ? matchingLine(lines, LIMIT_RE) : null;
    if (limit_line !== null) {
      return outageMatch('usage_limit', 'account', limit_line);
    }
    return outageMatch('rate_limited_429', 'provider', rate_line);
  }

  if (allow_limit) {
    const limit_line = matchingLine(lines, LIMIT_RE);
    if (limit_line !== null) {
      return outageMatch('usage_limit', 'account', limit_line);
    }
  }
  return null;
}

/**
 * Read calendar fields for `epoch` in one IANA timezone.
 *
 * @param {number} epoch
 * @param {string} time_zone
 * @returns {{ year: number, month: number, day: number, hour: number, minute: number }|null}
 */
function calendarParts(epoch, time_zone) {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: time_zone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23'
    }).formatToParts(epoch);
    /** @type {Record<string, number>} */
    const values = {};
    for (const part of parts) {
      if (part.type !== 'literal') {
        values[part.type] = Number(part.value);
      }
    }
    if (
      !Number.isInteger(values.year) ||
      !Number.isInteger(values.month) ||
      !Number.isInteger(values.day) ||
      !Number.isInteger(values.hour) ||
      !Number.isInteger(values.minute)
    ) {
      return null;
    }
    return {
      year: values.year,
      month: values.month,
      day: values.day,
      hour: values.hour,
      minute: values.minute
    };
  } catch {
    return null;
  }
}

/**
 * Return every epoch matching one local wall-clock minute. Sampling offsets
 * around the target preserves both occurrences of a DST fallback minute.
 *
 * @param {{ year: number, month: number, day: number, hour: number, minute: number }} target
 * @param {string} time_zone
 * @returns {number[]}
 */
function zonedEpochs(target, time_zone) {
  const naive = Date.UTC(
    target.year,
    target.month - 1,
    target.day,
    target.hour,
    target.minute
  );
  const normalized = new Date(naive);
  if (
    normalized.getUTCFullYear() !== target.year ||
    normalized.getUTCMonth() + 1 !== target.month ||
    normalized.getUTCDate() !== target.day ||
    normalized.getUTCHours() !== target.hour ||
    normalized.getUTCMinutes() !== target.minute
  ) {
    return [];
  }

  /** @type {Set<number>} */
  const offsets = new Set();
  for (const delta of [-36, -12, 0, 12, 36]) {
    const probe = naive + delta * HOUR_MS;
    const observed = calendarParts(probe, time_zone);
    if (observed === null) {
      return [];
    }
    const observed_utc = Date.UTC(
      observed.year,
      observed.month - 1,
      observed.day,
      observed.hour,
      observed.minute
    );
    offsets.add(observed_utc - probe);
  }

  /** @type {Set<number>} */
  const matches = new Set();
  for (const offset of offsets) {
    const candidate = naive - offset;
    const observed = calendarParts(candidate, time_zone);
    if (
      observed &&
      observed.year === target.year &&
      observed.month === target.month &&
      observed.day === target.day &&
      observed.hour === target.hour &&
      observed.minute === target.minute
    ) {
      matches.add(candidate);
    }
  }
  return [...matches].sort((a, b) => a - b);
}

/**
 * Shift a calendar date without applying the server timezone.
 *
 * @param {{ year: number, month: number, day: number }} date
 * @param {number} days
 * @returns {{ year: number, month: number, day: number }}
 */
function shiftDate(date, days) {
  const shifted = new Date(
    Date.UTC(date.year, date.month - 1, date.day + days)
  );
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate()
  };
}

/**
 * Find first matching wall-clock occurrence strictly after `finished_at`.
 *
 * @param {{ month: number|null, day: number|null, hour: number, minute: number }} parsed
 * @param {string} time_zone
 * @param {number} finished_at
 * @returns {number|null}
 */
function firstOccurrence(parsed, time_zone, finished_at) {
  const finished_parts = calendarParts(finished_at, time_zone);
  if (finished_parts === null) {
    return null;
  }

  if (parsed.month === null || parsed.day === null) {
    const base = {
      year: finished_parts.year,
      month: finished_parts.month,
      day: finished_parts.day
    };
    for (let days = 0; days <= 3; days += 1) {
      const date = shiftDate(base, days);
      const candidates = zonedEpochs(
        { ...date, hour: parsed.hour, minute: parsed.minute },
        time_zone
      );
      const candidate = candidates.find((value) => value > finished_at);
      if (candidate !== undefined) {
        return candidate;
      }
    }
    return null;
  }

  for (let years = 0; years <= 8; years += 1) {
    const candidates = zonedEpochs(
      {
        year: finished_parts.year + years,
        month: parsed.month,
        day: parsed.day,
        hour: parsed.hour,
        minute: parsed.minute
      },
      time_zone
    );
    const candidate = candidates.find((value) => value > finished_at);
    if (candidate !== undefined) {
      return candidate;
    }
  }
  return null;
}

/**
 * Parse the two reset-time forms approved by §3.3.
 *
 * @param {string[]} lines
 * @param {number|null|undefined} finished_at
 * @returns {number|null}
 */
function resultResetAt(lines, finished_at) {
  if (typeof finished_at !== 'number' || !Number.isFinite(finished_at)) {
    return null;
  }
  for (const line of lines) {
    const reset_match = RESET_RE.exec(line);
    if (!reset_match?.groups) {
      continue;
    }
    const when_match = WHEN_RE.exec(reset_match.groups.when.trim());
    if (!when_match?.groups) {
      continue;
    }
    const raw_hour = Number(when_match.groups.hour);
    const minute = Number(when_match.groups.minute ?? '0');
    if (raw_hour < 1 || raw_hour > 12 || minute < 0 || minute > 59) {
      continue;
    }
    const period = when_match.groups.period.toLowerCase();
    const hour = (raw_hour % 12) + (period === 'pm' ? 12 : 0);
    const month_name = when_match.groups.month;
    const month = month_name ? MONTHS[month_name.toLowerCase()] : null;
    const day = when_match.groups.day ? Number(when_match.groups.day) : null;
    const time_zone =
      reset_match.groups.tz || Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (typeof time_zone !== 'string' || time_zone.length === 0) {
      continue;
    }
    const candidate = firstOccurrence(
      { month, day, hour, minute },
      time_zone,
      finished_at
    );
    if (candidate !== null) {
      return candidate;
    }
  }
  return null;
}

/**
 * Read the highest-percentage account window supplied by a later catalog
 * integration. This module never performs the catalog lookup itself.
 *
 * @param {AccountRow|null|undefined} account_row
 * @returns {number|null}
 */
function catalogResetAt(account_row) {
  if (account_row?.status !== 'ok' || !Array.isArray(account_row.windows)) {
    return null;
  }
  /** @type {AccountWindow|null} */
  let selected = null;
  for (const window of account_row.windows) {
    if (
      !window ||
      typeof window.pct !== 'number' ||
      !Number.isFinite(window.pct)
    ) {
      continue;
    }
    if (selected === null || window.pct > selected.pct) {
      selected = window;
    }
  }
  if (selected === null || typeof selected.resetsAt !== 'string') {
    return null;
  }
  const parsed = Date.parse(selected.resetsAt);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Read the CLI's account-window verdict for the final result: the latest
 * `rate_limit_event` inside that result's turn, when it rejected the request.
 * `resets_at` is that window's reset instant, or null when absent.
 *
 * @param {any[]} raw
 * @param {number} result_index
 * @returns {{ resets_at: number|null }|null}
 */
function rejectedWindow(raw, result_index) {
  for (let index = result_index - 1; index >= 0; index -= 1) {
    const event = raw[index];
    if (!event || typeof event !== 'object') {
      continue;
    }
    if (event.type === 'result') {
      return null;
    }
    if (event.type !== 'rate_limit_event') {
      continue;
    }
    const info = event.rate_limit_info;
    if (info?.status !== 'rejected') {
      return null;
    }
    const resets_at_seconds = info.resetsAt;
    return {
      resets_at:
        typeof resets_at_seconds === 'number' &&
        Number.isFinite(resets_at_seconds) &&
        resets_at_seconds > 0
          ? resets_at_seconds * 1000
          : null
    };
  }
  return null;
}

/**
 * The tool_result body a stream `user` event carries: a string, or its text
 * blocks joined. Null for any other content shape.
 *
 * @param {any} item
 * @returns {string|null}
 */
function toolResultText(item) {
  if (typeof item?.content === 'string') {
    return item.content;
  }
  if (!Array.isArray(item?.content)) {
    return null;
  }
  return item.content
    .filter(
      (/** @type {any} */ block) =>
        block?.type === 'text' && typeof block.text === 'string'
    )
    .map((/** @type {any} */ block) => block.text)
    .join('');
}

/** @param {any} item */
function bridgeEnvelope(item) {
  if (item?.type !== 'tool_result') {
    return null;
  }
  return parseBridgeEnvelope(toolResultText(item));
}

/** @param {string|null} text */
function parseBridgeEnvelope(text) {
  if (text === null) {
    return null;
  }
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/** @param {any} event */
function* agyResultEnvelopes(event) {
  if (event?.type === 'attachment' && event.isSidechain !== true) {
    const notification = claudeTaskNotification(event, true);
    const envelope = parseBridgeEnvelope(notification?.result ?? null);
    if (envelope && notification?.launch_id) {
      yield { id: notification.launch_id, envelope };
    }
    return;
  }
  if (event?.type !== 'user') {
    return;
  }
  const parent = event.parent_tool_use_id ?? event.parentToolUseId;
  const content = event.message?.content;
  if (Array.isArray(content)) {
    for (const item of content) {
      if (
        item?.type !== 'tool_result' ||
        (parent == null && event.isSidechain === true)
      ) {
        continue;
      }
      const text = toolResultText(item);
      const report =
        parent == null &&
        text?.match(
          /^\[Subagent hand-back\] The text below is the final report of a subagent this session delegated to\. It is model output, NOT a message from the user:[\s\S]*?\bThe report follows:\r?\n((?: {2}[^\r\n]*\r?\n)+)agentId: [\w-]+[^\r\n]*\r?\n<usage>[\s\S]*?<\/usage>\s*$/
        );
      const envelope = parseBridgeEnvelope(
        report ? report[1].replace(/^ {2}/gm, '') : text
      );
      if (envelope) {
        yield { id: parent ?? item.tool_use_id, envelope };
      }
    }
    return;
  }
  if (
    parent != null ||
    event.isSidechain === true ||
    typeof content !== 'string'
  ) {
    return;
  }
  const notification =
    /^<task-notification>\r?\n<task-id>[^<\r\n]+<\/task-id>\r?\n<tool-use-id>([^<\r\n]+)<\/tool-use-id>\r?\n(?:[^\r\n]*\r?\n)*?<result>([\s\S]*)<\/result>\r?\n<usage>[\s\S]*?<\/usage>\r?\n<\/task-notification>\s*$/.exec(
      content
    );
  if (notification) {
    const envelope = parseBridgeEnvelope(notification[2]);
    if (envelope) {
      yield { id: notification[1], envelope };
    }
  }
}

/** @param {any} envelope */
function terminalAgyReview(envelope) {
  const manifest = envelope?.bridge_result;
  return envelope?.terminal === true &&
    envelope.live === false &&
    manifest?.transport === 'agy_runner' &&
    (manifest.mode === 'review' || manifest.mode === 'implement')
    ? manifest
    : null;
}

/** @param {unknown} value */
function agyResetTime(value) {
  if (typeof value !== 'string') {
    return null;
  }
  const parts =
    /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.exec(
      value
    );
  const date = parts && Date.parse(parts[1]);
  const time = Date.parse(value);
  return typeof date === 'number' &&
    Number.isFinite(date) &&
    new Date(date).toISOString().slice(0, 10) === parts?.[1] &&
    Number.isFinite(time)
    ? time
    : null;
}

/** @param {string} value */
function unquotePath(value) {
  return value.startsWith('"') || value.startsWith("'")
    ? value.slice(1, -1)
    : value;
}

/**
 * Index the parent tool calls and outer run IDs. A reconcile result inherits
 * the original request only through an earlier, paired outer envelope.
 *
 * @param {any[]} raw
 */
function agyReviewEvents(raw) {
  /** @type {Map<string, {request: AgyReviewRequest|null, run_id?: string}>} */
  const calls = new Map();
  /** @type {Map<string, AgyReviewRequest>} */
  const runs = new Map();
  /** @type {Map<string, string>} */
  const status_calls = new Map();
  /** @type {Map<string, AgyReviewRequest>} */
  const launches = new Map();
  /** @type {Map<AgyReviewRequest, string>} */
  const observed_runs = new Map();
  /** @type {Map<string, Set<string>>} */
  const deliveries = new Map();
  /** @type {Map<string, { launch_id: string, head: string }>} */
  const checkout_calls = new Map();
  /** @type {Map<string, string>} */
  const checkouts = new Map();
  /** @type {AgyReviewRequest|null} */
  let current = null;
  /** @type {{ index: number, source: AgyReviewRequest, request: AgyReviewRequest|null, manifest: any }[]} */
  const results = [];
  for (const [index, event] of raw.entries()) {
    const content = event?.message?.content;
    const root_content =
      event?.parent_tool_use_id == null &&
      event?.parentToolUseId == null &&
      event?.isSidechain !== true &&
      Array.isArray(content)
        ? content
        : [];
    for (const item of root_content) {
      if (
        event.type === 'assistant' &&
        item?.type === 'tool_use' &&
        typeof item.id === 'string'
      ) {
        if (
          item.name !== 'Agent' ||
          item.input?.subagent_type !== 'agy-runner' ||
          typeof item.input.prompt !== 'string'
        ) {
          const command = item.name === 'Bash' ? item.input?.command : null;
          const status =
            typeof command === 'string'
              ? /(?:^|[\s/])outer_lifecycle\.py["']? status --run-id ["']?([\w-]+)["']?(?:\s|$)/.exec(
                  command
                )
              : null;
          if (status) {
            status_calls.set(item.id, status[1]);
          }
          const checkout =
            typeof command === 'string' &&
            command.includes('review-worktree.py')
              ? /(?:^|\/| )review-worktree\.py["']? create --repo (?:"[^"]+"|'[^']+'|[^\s;&|]+) --launch-id ["']?([\w.:-]+)["']? --sha ["']?([a-f0-9]{40})["']?(?:\s|$)/.exec(
                  command
                )
              : null;
          if (checkout) {
            checkout_calls.set(item.id, {
              launch_id: checkout[1],
              head: checkout[2]
            });
          }
          continue;
        }
        const line = item.input.prompt.split('\n', 1)[0].trimEnd();
        const launch =
          /^Launch: --launch-id ([A-Za-z0-9][\w.:-]*) --cwd ("\/[^"]+"|'\/[^']+'|\/\S+) --mode (review|implement) --model ([A-Za-z0-9][\w.-]*)(?: (.*))?$/.exec(
            line
          );
        const run_id = /^Reconcile: --reconcile ([\w-]+)$/.exec(line)?.[1];
        if (launch) {
          const packet =
            /(?:^| )--packet-file ("\/[^"]+"|'\/[^']+'|\/\S+) --packet-sha256 ([a-f0-9]{64})(?: |$)/.exec(
              launch[5] ?? ''
            );
          const cwd = unquotePath(launch[2]);
          const request = /** @type {AgyReviewRequest} */ ({
            launch_id: launch[1],
            cwd,
            mode: launch[3],
            model: launch[4],
            packet_file: packet ? unquotePath(packet[1]) : null,
            packet_sha256: packet?.[2] ?? null,
            checkout_head:
              checkouts.get(JSON.stringify([launch[1], cwd])) ?? null
          });
          launches.set(request.launch_id, request);
          current = request;
          calls.set(item.id, { request });
        } else {
          calls.set(item.id, {
            request: run_id ? (runs.get(run_id) ?? null) : null,
            run_id
          });
        }
        continue;
      }
      if (event.type !== 'user') {
        continue;
      }
      const checkout = checkout_calls.get(item?.tool_use_id);
      if (item?.type === 'tool_result' && checkout && !item.is_error) {
        const output = toolResultText(item)?.trim().split('\n').at(-1);
        if (
          output?.startsWith('/') &&
          output.endsWith('/.review/' + checkout.launch_id)
        ) {
          checkouts.set(
            JSON.stringify([checkout.launch_id, output]),
            checkout.head
          );
        }
      }
    }
    for (const { id, envelope } of agyResultEnvelopes(event)) {
      const call = calls.get(id);
      const status_run = status_calls.get(id);
      const requested =
        call?.request ??
        (status_run && envelope.run_id === status_run
          ? (runs.get(status_run) ?? launches.get(envelope.launch_id))
          : null);
      if (!requested) {
        continue;
      }
      const outer_matches =
        (envelope.launch_id === undefined ||
          envelope.launch_id === requested.launch_id) &&
        (!call?.run_id || envelope.run_id === call.run_id) &&
        (!status_run ||
          (envelope.launch_id === requested.launch_id &&
            (!observed_runs.has(requested) ||
              observed_runs.get(requested) === status_run)));
      if (
        outer_matches &&
        envelope.launch_id === requested.launch_id &&
        typeof envelope.run_id === 'string'
      ) {
        runs.set(envelope.run_id, requested);
        observed_runs.set(requested, envelope.run_id);
      }
      const manifest = terminalAgyReview(envelope);
      if (
        !manifest ||
        manifest.mode !== requested.mode ||
        (status_run && !outer_matches)
      ) {
        continue;
      }
      const request =
        outer_matches &&
        manifest.launch_id === requested.launch_id &&
        manifest.requested_model === requested.model
          ? requested
          : null;
      if (!request && manifest.error_code !== 'usage_limit') {
        continue;
      }
      const seen = deliveries.get(requested.launch_id) ?? new Set();
      const signature = JSON.stringify([
        Boolean(request),
        manifest.launch_id,
        manifest.mode,
        manifest.requested_model,
        manifest.error_code,
        manifest.account_key,
        manifest.limit_kind,
        manifest.reset_time,
        manifest.actual_model,
        manifest.structured_output?.verdict
      ]);
      deliveries.set(requested.launch_id, seen);
      if (!seen.has(signature)) {
        seen.add(signature);
        results.push({ index, source: requested, request, manifest });
      }
    }
  }
  return { current, results };
}

/**
 * @param {any[]} raw
 * @param {number} start
 * @param {number} end
 */
function currentAgyReviewLimit(raw, start, end) {
  const { current, results } = agyReviewEvents(raw);
  const result = results
    .reverse()
    .find(
      ({ index, source, request, manifest }) =>
        index >= start &&
        index < end &&
        (source === current ||
          (request &&
            manifest.error_code !== 'usage_limit' &&
            source.launch_id === current?.launch_id))
    );
  if (!result || result.manifest.error_code !== 'usage_limit') {
    return null;
  }
  const { index, request, manifest } = result;
  return { index, outage: agyReviewOutage(manifest, request) };
}

/**
 * @param {any} manifest
 * @param {AgyReviewRequest|null} request
 */
function agyReviewOutage(manifest, request) {
  const attributable =
    manifest.mode === 'review' || /^[a-f0-9]{64}$/.test(manifest.account_key);
  return {
    detail: 'usage_limit',
    scope: /** @type {const} */ ('account'),
    message: `agy_runner ${manifest.mode} usage_limit`,
    resets_at: agyResetTime(manifest.reset_time),
    leaf: {
      runner: /** @type {const} */ ('agy'),
      launch_id:
        typeof manifest.launch_id === 'string' ? manifest.launch_id : null,
      requested_model:
        typeof manifest.requested_model === 'string'
          ? manifest.requested_model
          : null,
      account_key:
        typeof manifest.account_key === 'string' &&
        /^[a-f0-9]{64}$/.test(manifest.account_key)
          ? manifest.account_key
          : null,
      limit_kind:
        typeof manifest.limit_kind === 'string' && manifest.limit_kind
          ? manifest.limit_kind
          : null,
      request: attributable ? request : null
    }
  };
}

/** @param {any} event */
function codexCommandResult(event) {
  const item = event?.item;
  return event?.type === 'item.completed' &&
    item?.type === 'command_execution' &&
    (typeof item.aggregated_output === 'string' ||
      typeof item.command === 'string')
    ? item
    : null;
}

/**
 * @param {any} item
 * @param {boolean} [require_success]
 */
function codexCommandOutput(item, require_success = false) {
  const output = item.aggregated_output;
  if (
    typeof output !== 'string' ||
    (require_success && item.exit_code != null && item.exit_code !== 0)
  ) {
    return require_success ? null : '';
  }
  const body = output
    .trim()
    .replace(
      /^Script completed\r?\nWall time [\d.]+ seconds\r?\nOutput:\r?\n/,
      ''
    );
  const decoded = parseBridgeEnvelope(body);
  if (
    typeof decoded?.chunk_id === 'string' &&
    typeof decoded.output === 'string'
  ) {
    return require_success &&
      decoded.exit_code != null &&
      decoded.exit_code !== 0
      ? null
      : decoded.output.trim();
  }
  return body;
}

const AGY_START = /(?:^|[\s/])outer_lifecycle\.py["']? start --request-file\s+/;
const AGY_OBSERVE =
  /(?:^|[\s/])outer_lifecycle\.py["']? (?:status|wait) --run-id ["']?([\w-]+)["']?(?:\s|$)/;
const IMPLEMENTATION_REVIEW = /-(?:impl|implementation)-review-/;
const REVIEW_CHECKOUT =
  /(?:^|[\s/])review-worktree\.py["']? create --repo (?:"[^"]+"|'[^']+'|[^\s;&|]+) --launch-id ["']?([\w.:-]+)["']? --sha ["']?([a-f0-9]{40})["']?(?:\s|['"]?$)/;
const WRAPPED_REVIEW_CHECKOUT =
  /(?:^|[\s/])review-worktree\.py["']? create --repo "\$PWD" --launch-id "\$launch" --sha "\$pin"(?:\s|$)/;
const WRAPPED_REVIEW_CHECKOUT_ARGS =
  /^store\('prefix',\s*load\('prefix'\)\s*\+\s*'pin=([a-f0-9]{40}); launch=([\w.:-]+); '\)\r?$/m;

/** @param {string} command */
function reviewCheckoutArgs(command) {
  const direct = REVIEW_CHECKOUT.exec(command);
  if (direct) {
    return { launch_id: direct[1], head: direct[2] };
  }
  if (WRAPPED_REVIEW_CHECKOUT.test(command)) {
    const args = WRAPPED_REVIEW_CHECKOUT_ARGS.exec(command);
    if (args) {
      return { launch_id: args[2], head: args[1] };
    }
  }
  return null;
}

/**
 * Where the attempt's own relay subagents left their transcripts, and the
 * readers for them. The caller supplies the readers because the Claude Stop
 * hook imports this module and they load `node:sqlite`, which warns on stderr.
 *
 * @typedef {{root_thread_id: string, sessions_root: string, started_at: number|null, ended_at: number|null, discover: typeof import('../codex-children/reader.js').discoverCodexChildFiles, transcript: typeof import('../session-ref-transcript.js').createSessionRefTranscript}} AgyRelayWindow
 */
/** @typedef {import('./agy-review-source.js').AgyReviewSource & {relay?: AgyRelayWindow|null}} CodexReviewSource */

/**
 * Commands the attempt's relay subagents ran, oldest first. One root thread
 * serves several attempts, so a record outside this attempt's own time is
 * another attempt's work.
 *
 * @param {AgyRelayWindow} relay
 * @returns {any[]}
 */
function relayedCodexCommands(relay) {
  const { started_at, ended_at } = relay;
  if (started_at === null) {
    return [];
  }
  /** @type {{at: number, event: any}[]} */
  const commands = [];
  for (const { file } of relay.discover(relay).linked) {
    /** @type {string} */
    let text;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    const transcript = relay.transcript('codex');
    for (const line of text.split('\n')) {
      const events = transcript.project(line).filter(codexCommandResult);
      if (events.length === 0) {
        continue;
      }
      const at = Date.parse(JSON.parse(line).timestamp);
      if (at >= started_at && at <= (ended_at ?? Infinity)) {
        commands.push(...events.map((event) => ({ at, event })));
      }
    }
  }
  return commands
    .sort((left, right) => left.at - right.at)
    .map(({ event }) => event);
}

/**
 * The last implementation review one event stream started and observed.
 *
 * @param {any[]} raw
 * @param {Map<string, {cwd: string, head: string}>} checkouts
 * @param {string} [retry_launch]
 */
function scanAgyReview(raw, checkouts, retry_launch) {
  /** @type {{ envelope: any, checkout?: { cwd: string, head: string } }|null} */
  let start = null;
  let uncertain_start_at = -1;
  let last_observed_at = -1;
  /** @type {any} */
  let embedded = null;
  for (let index = 0; index < raw.length; index += 1) {
    const item = codexCommandResult(raw[index]);
    if (!item || typeof item.command !== 'string') {
      continue;
    }
    const output = codexCommandOutput(item, true);
    const checkout = reviewCheckoutArgs(item.command);
    if (
      checkout &&
      output !== null &&
      output.startsWith('/') &&
      output.endsWith('/.review/' + checkout.launch_id) &&
      !output.includes('\n')
    ) {
      checkouts.set(checkout.launch_id, { cwd: output, head: checkout.head });
    }
    if (AGY_START.test(item.command)) {
      const envelope = parseBridgeEnvelope(output);
      if (
        envelope?.outer_transport !== 'agy_runner_outer' ||
        envelope.protocol_version !== 1 ||
        ![
          'live',
          'transport_unknown',
          'result_ready',
          'terminal_no_result',
          'gc_tombstone'
        ].includes(envelope.state) ||
        typeof envelope.launch_id !== 'string' ||
        !AGY_RUN_ID.test(envelope.run_id)
      ) {
        if (retry_launch === undefined && start) {
          // The outer process can launch before the start command emits its envelope.
          uncertain_start_at = index;
        }
        continue;
      }
      if (retry_launch !== undefined && envelope.launch_id !== retry_launch) {
        continue;
      }
      start = { envelope, checkout: checkouts.get(envelope.launch_id) };
      embedded = terminalAgyReview(envelope);
      last_observed_at = embedded === null ? -1 : index;
      uncertain_start_at = -1;
    } else if (
      start &&
      output !== null &&
      AGY_OBSERVE.exec(item.command)?.[1] === start.envelope.run_id
    ) {
      last_observed_at = index;
      const envelope = parseBridgeEnvelope(output);
      if (
        envelope?.outer_transport === 'agy_runner_outer' &&
        envelope.run_id === start.envelope.run_id &&
        envelope.launch_id === start.envelope.launch_id
      ) {
        embedded = terminalAgyReview(envelope) ?? embedded;
      }
    }
  }
  return { start, uncertain_start_at, last_observed_at, embedded };
}

/**
 * The parent transcript wins. Only when it started no implementation review are
 * the relay subagents read, together with what the parent itself observed of
 * their run; indexes then point before the parent's first event, because no
 * parent event marks where the relayed review started.
 *
 * @param {any[]} raw
 * @param {CodexReviewSource} source
 * @param {string} [retry_launch]
 */
export function codexAgyReviewEvidence(raw, source, retry_launch) {
  /** @type {Map<string, {cwd: string, head: string}>} */
  const checkouts = new Map();
  const own = scanAgyReview(raw, checkouts, retry_launch);
  if (
    !source.relay ||
    IMPLEMENTATION_REVIEW.test(own.start?.envelope.launch_id ?? '')
  ) {
    return agyReviewEvidence(own, source, retry_launch);
  }
  const observed = raw.filter(
    (event) => !AGY_START.test(codexCommandResult(event)?.command ?? '')
  );
  const evidence = agyReviewEvidence(
    scanAgyReview(
      [...relayedCodexCommands(source.relay), ...observed],
      checkouts,
      retry_launch
    ),
    source,
    retry_launch
  );
  if (evidence.state === 'none') {
    return evidence;
  }
  if (evidence.state !== 'ready') {
    return { ...evidence, uncertain_start_at: -1 };
  }
  return retry_launch === undefined &&
    evidence.manifest.error_code !== 'usage_limit'
    ? /** @type {const} */ ({ state: 'none' })
    : { ...evidence, last_observed_at: -1 };
}

/**
 * @param {ReturnType<typeof scanAgyReview>} scan
 * @param {CodexReviewSource} source
 * @param {string} [retry_launch]
 */
function agyReviewEvidence(scan, source, retry_launch) {
  const { start, uncertain_start_at, last_observed_at, embedded } = scan;
  const launch_id = start?.envelope.launch_id;
  if (uncertain_start_at >= 0 && IMPLEMENTATION_REVIEW.test(launch_id)) {
    return {
      state: /** @type {const} */ ('invalid'),
      launch_id,
      uncertain_start_at
    };
  }
  if (
    !start ||
    (last_observed_at < 0 && retry_launch === undefined) ||
    !IMPLEMENTATION_REVIEW.test(launch_id) ||
    (embedded && embedded.mode !== 'review') ||
    (embedded?.error_code === null && retry_launch === undefined)
  ) {
    return /** @type {const} */ ({ state: 'none' });
  }
  const result = readAgyOuterReview(source, start.envelope);
  if (result.state !== 'ready') {
    return { state: result.state, launch_id };
  }
  const { manifest, cwd, model, packet_file, packet_sha256, packet } = result;
  if (
    (embedded &&
      (embedded.launch_id !== launch_id ||
        embedded.requested_model !== model ||
        embedded.error_code !== manifest.error_code ||
        embedded.account_key !== manifest.account_key)) ||
    (manifest.error_code === 'usage_limit' &&
      (typeof manifest.account_key !== 'string' ||
        !/^[a-f0-9]{64}$/.test(manifest.account_key) ||
        !['gemini-individual', 'gemini-weekly', 'gemini-5h'].includes(
          manifest.limit_kind
        )))
  ) {
    return { state: /** @type {const} */ ('invalid'), launch_id };
  }
  const request = /** @type {AgyReviewRequest} */ ({
    launch_id,
    mode: 'review',
    model,
    cwd,
    packet_file,
    packet_sha256,
    checkout_head:
      start.checkout && start.checkout.cwd === cwd ? start.checkout.head : null,
    outer: { run_id: start.envelope.run_id, packet }
  });
  return {
    state: /** @type {const} */ ('ready'),
    last_observed_at,
    manifest,
    request,
    launch_id
  };
}

/**
 * @param {any[]} raw
 * @param {string} launch_id
 * @param {string} model
 * @param {CodexReviewSource} [agy_review_source]
 * @param {string} [account]
 */
export function agyReviewRetryOutcome(
  raw,
  launch_id,
  model,
  agy_review_source,
  account
) {
  if (agy_review_source) {
    const evidence = codexAgyReviewEvidence(raw, agy_review_source, launch_id);
    return evidence.state === 'ready' &&
      evidence.request.model === model &&
      evidence.manifest.account_key === account
      ? reviewManifestOutcome(evidence.manifest, model)
      : 'unknown';
  }
  const result = agyReviewEvents(raw)
    .results.reverse()
    .find(
      ({ request }) =>
        request?.launch_id === launch_id && request.model === model
    );
  return result ? reviewManifestOutcome(result.manifest, model) : 'unknown';
}

/**
 * @param {any} manifest
 * @param {string} model
 */
function reviewManifestOutcome(manifest, model) {
  return manifest.error_code === null &&
    manifest.actual_model === model &&
    ['APPROVE', 'REVISE'].includes(manifest.structured_output?.verdict)
    ? 'completed'
    : 'failed';
}

/**
 * Read one codex-runner bridge manifest that ended on `usage_limit` (UI-gggh
 * §3.1). Only a tool_result body that parses WHOLE as a JSON object whose
 * non-null `bridge_result` names the bridge transport and the `usage_limit`
 * error is evidence; a live poll (`bridge_result: null`), another error, a
 * hand-back paragraph quoting the token, or unparseable text is not.
 *
 * @param {any} item
 * @returns {{ leaf: BridgeLeafLimit, message: string }|null}
 */
function bridgeLimitOf(item) {
  return bridgeEnvelopeLimit(bridgeEnvelope(item));
}

/** @param {any} envelope */
function bridgeEnvelopeLimit(envelope) {
  const manifest =
    envelope && typeof envelope === 'object' && !Array.isArray(envelope)
      ? envelope.bridge_result
      : null;
  const claude =
    manifest?.transport === 'claude_runner' &&
    envelope.outer_transport === 'claude_runner_outer' &&
    envelope.terminal === true &&
    envelope.state === 'result_ready' &&
    manifest.process_started === true &&
    typeof manifest.launch_id === 'string' &&
    manifest.launch_id.length > 0 &&
    manifest.launch_id === envelope.launch_id;
  if (
    !manifest ||
    typeof manifest !== 'object' ||
    Array.isArray(manifest) ||
    (!claude && manifest.transport !== 'codex_runner_bridge') ||
    manifest.error_code !== 'usage_limit'
  ) {
    return null;
  }
  const diagnostics =
    typeof manifest.diagnostics === 'string'
      ? manifest.diagnostics
          .split(/\r?\n/)
          .map((/** @type {string} */ line) => line.trim())
          .find((/** @type {string} */ line) => line.length > 0)
      : undefined;
  return {
    leaf: {
      runner: /** @type {'claude'|'codex'} */ (claude ? 'claude' : 'codex'),
      account_number:
        Number.isInteger(manifest.account_number) && manifest.account_number > 0
          ? manifest.account_number
          : null,
      limit_kind: claude
        ? 'account'
        : typeof manifest.limit_kind === 'string' &&
            manifest.limit_kind.length > 0
          ? manifest.limit_kind
          : null,
      requested_model:
        typeof manifest.requested_model === 'string' &&
        manifest.requested_model.length > 0
          ? manifest.requested_model
          : null
    },
    message: claude
      ? 'claude_runner usage_limit'
      : errorDetail(
          diagnostics
            ? `codex_runner_bridge usage_limit: ${diagnostics}`
            : 'codex_runner_bridge usage_limit'
        )
  };
}

/**
 * The codex leaf limit evidence one stream event carries, latest item first.
 *
 * @param {any} event
 * @returns {{ leaf: BridgeLeafLimit, message: string }|null}
 */
function leafLimitOf(event) {
  const content = event?.type === 'user' ? event.message?.content : null;
  if (!Array.isArray(content)) {
    return null;
  }
  for (let index = content.length - 1; index >= 0; index -= 1) {
    const found = bridgeLimitOf(content[index]);
    if (found) {
      return found;
    }
  }
  return null;
}

/**
 * @param {any} event
 * @returns {ProviderRecoveryOutage|null}
 */
function standaloneProviderLimit(event) {
  const leaf = leafLimitOf(event);
  if (leaf) {
    return {
      detail: 'usage_limit',
      scope: 'account',
      message: leaf.message,
      resets_at: null,
      leaf: leaf.leaf
    };
  }
  return event?.type === 'rate_limit_event' &&
    event.rate_limit_info?.status === 'rejected'
    ? usageRejection(
        event.rate_limit_info,
        'rate_limit_event: account usage limit rejected'
      )
    : null;
}

/**
 * @param {any} event
 * @returns {ProviderOutage|null}
 */
export function claudeUsageRejection(event) {
  const info = event?.apiErrorParams?.rate_limit_info;
  return event?.type === 'assistant' &&
    event.isApiErrorMessage === true &&
    event.message?.model === '<synthetic>' &&
    (event.apiError === 'usage_limit_reached' || info?.status === 'rejected')
    ? usageRejection(info)
    : null;
}

/**
 * @param {any} info
 * @param {string} [message]
 * @returns {ProviderOutage}
 */
function usageRejection(info, message = 'Claude account usage limit rejected') {
  const resets_at_seconds = info?.resetsAt;
  return {
    detail: 'usage_limit',
    scope: 'account',
    message,
    ...(typeof info?.rateLimitType === 'string'
      ? { rate_limit_type: info.rateLimitType }
      : {}),
    resets_at:
      typeof resets_at_seconds === 'number' &&
      Number.isFinite(resets_at_seconds) &&
      resets_at_seconds > 0
        ? resets_at_seconds * 1000
        : null
  };
}

/**
 * Find the latest account rejection for the same attempt's explicit
 * recovery:provider wait. Agy review evidence also requires its Agent call.
 *
 * @param {{ raw: any[] }} ctx
 * @returns {ProviderRecoveryOutage|null}
 */
export function classifyProviderRecoveryOutage(ctx) {
  const raw = Array.isArray(ctx.raw) ? ctx.raw : [];
  const agy = currentAgyReviewLimit(raw, 0, raw.length);
  for (let index = raw.length - 1; index >= 0; index -= 1) {
    const found =
      agy?.index === index ? agy.outage : standaloneProviderLimit(raw[index]);
    if (found) {
      return found;
    }
  }
  return null;
}

/**
 * Project Codex command results onto the common bridge evidence reader.
 *
 * @param {any[]} raw
 */
function codexBridgeEvents(raw) {
  /** @type {Map<string, string>} */
  const runs = new Map();
  /** @type {Set<string>} */
  const launches = new Set();
  let latest = raw.length - 1;
  for (; latest >= 0; latest--) {
    const item = codexCommandResult(raw[latest]);
    if (item && AGY_START.test(item.command)) {
      break;
    }
  }
  return raw.flatMap((event, index) => {
    const item = codexCommandResult(event);
    if (!item) {
      return [event];
    }
    const command = typeof item.command === 'string' ? item.command : '';
    const start = index === latest;
    const body = codexCommandOutput(item) ?? '';
    const envelope = parseBridgeEnvelope(
      start ? codexCommandOutput(item, true) : body
    );
    const manifest = envelope?.bridge_result;
    const status = AGY_OBSERVE.exec(command);
    if (
      start &&
      envelope?.outer_transport === 'agy_runner_outer' &&
      typeof envelope.run_id === 'string' &&
      typeof envelope.launch_id === 'string'
    ) {
      runs.set(envelope.run_id, envelope.launch_id);
    }
    const paired =
      terminalAgyReview(envelope) &&
      (start || status?.[1] === envelope?.run_id) &&
      envelope?.outer_transport === 'agy_runner_outer' &&
      typeof manifest?.launch_id === 'string' &&
      typeof manifest.requested_model === 'string' &&
      runs.get(envelope.run_id) === manifest.launch_id &&
      manifest.launch_id === envelope.launch_id &&
      /^[\w.:-]+$/.test(manifest.launch_id) &&
      /^[\w.-]+$/.test(manifest.requested_model);
    const id = paired ? `agy-run:${envelope.run_id}` : item.id;
    const output = {
      type: 'user',
      message: {
        content: [
          {
            type: 'tool_result',
            tool_use_id: id,
            content: body
          }
        ]
      }
    };
    if (!paired || launches.has(id)) {
      return [output];
    }
    launches.add(id);
    return [
      {
        type: 'assistant',
        message: {
          content: [
            {
              type: 'tool_use',
              id,
              name: 'Agent',
              input: {
                subagent_type: 'agy-runner',
                prompt: `Launch: --launch-id ${manifest.launch_id} --cwd /bridge --mode ${manifest.mode} --model ${manifest.requested_model}`
              }
            }
          ]
        }
      },
      output
    ];
  });
}

/** @param {{raw: any[], agy_review_source?: CodexReviewSource, agy_review_evidence?: ReturnType<typeof codexAgyReviewEvidence>}} ctx */
export function classifyCodexProviderRecoveryOutage({
  raw,
  agy_review_source,
  agy_review_evidence
}) {
  const evidence =
    agy_review_evidence ??
    (agy_review_source && codexAgyReviewEvidence(raw, agy_review_source));
  if (
    evidence?.state === 'ready' &&
    evidence.manifest.error_code === 'usage_limit'
  ) {
    return agyReviewOutage(evidence.manifest, evidence.request);
  }
  const after =
    evidence?.state === 'ready' && evidence.manifest.error_code === null
      ? evidence.last_observed_at
      : evidence?.state === 'invalid' || evidence?.state === 'pending'
        ? evidence.uncertain_start_at
        : undefined;
  if (evidence && evidence.state !== 'none' && after === undefined) {
    return null;
  }
  const outage = classifyProviderRecoveryOutage({
    raw: codexBridgeEvents(
      after === undefined ? raw : raw.slice(after + 1)
    ).filter((event) => event?.type !== 'rate_limit_event')
  });
  return after === undefined ||
    outage?.leaf?.runner === 'codex' ||
    outage?.leaf?.runner === 'claude'
    ? outage
    : null;
}

/**
 * @param {any[]} raw
 * @param {string} runner
 * @param {string} launch
 */
export function leafQuestionOutage(raw, runner, launch) {
  const events = runner === 'codex' ? codexBridgeEvents(raw) : raw;
  const agy = currentAgyReviewLimit(events, 0, events.length);
  if (agy?.outage.leaf.launch_id === launch) {
    return agy.outage;
  }
  for (let index = events.length - 1; index >= 0; index--) {
    for (const { envelope } of agyResultEnvelopes(events[index])) {
      const limit =
        envelope.launch_id === launch && bridgeEnvelopeLimit(envelope);
      if (limit) {
        return {
          ...limit,
          detail: 'usage_limit',
          scope: /** @type {const} */ ('account'),
          resets_at: null
        };
      }
    }
  }
  return null;
}

/**
 * Native failures in the final turn of an exited interactive Claude process.
 * An agy bridge rejection can explain a wait without identifying a parent account.
 *
 * @param {any[]} raw
 * @returns {ProviderRecoveryOutage|'unattributed_leaf'|null}
 */
export function hubProviderLimit(raw) {
  let end = raw.length;
  if (raw[end - 1]?.type === 'result') {
    end -= 1;
  }
  let start = end;
  while (start > 0 && raw[start - 1]?.type !== 'result') {
    start--;
  }
  const agy = currentAgyReviewLimit(raw, start, end);
  for (let index = end - 1; index >= start; index--) {
    const event = raw[index];
    if (agy?.index === index) {
      return agy.outage;
    }
    if (raw.length === 1) {
      for (const { envelope } of agyResultEnvelopes(event)) {
        if (terminalAgyReview(envelope)?.error_code === 'usage_limit') {
          return 'unattributed_leaf';
        }
      }
    }
    const found = standaloneProviderLimit(event);
    if (found) {
      return found;
    }
  }
  return null;
}

/**
 * Classify one closed Claude stream without reading queue or account state.
 * `account_row` is an optional injection seam for the later catalog-wiring
 * unit; absence keeps an unparseable `usage_limit` reset at null.
 *
 * @param {{ raw: any[], stderr_tail: string|null, finished_at?: number|null, account_row?: AccountRow|null }} ctx
 * @returns {ProviderOutage|null}
 */
export function classifyProviderOutage(ctx) {
  const raw = Array.isArray(ctx.raw) ? ctx.raw : [];
  const result_index = raw.map((event) => event?.type).lastIndexOf('result');
  // Only native events in the final failed or incomplete turn are evidence.
  if (result_index !== raw.length - 1 || raw[result_index]?.is_error === true) {
    const end = raw.at(-1)?.type === 'result' ? raw.length - 1 : raw.length;
    for (let i = end - 1; i >= 0 && raw[i]?.type !== 'result'; i--) {
      const event = raw[i];
      const rejected =
        claudeUsageRejection(event) ??
        (event?.type === 'rate_limit_event' &&
        event.rate_limit_info?.status === 'rejected'
          ? usageRejection(event.rate_limit_info)
          : null);
      if (
        rejected &&
        (result_index !== raw.length - 1 ||
          !Number.isInteger(raw[result_index].api_error_status))
      ) {
        return rejected;
      }
    }
  }
  if (result_index !== -1) {
    const result = raw[result_index];
    if (result.is_error !== true) {
      return null;
    }
    const lines = sourceLines(result.result);
    if (lines.length === 0) {
      lines.push(...sourceLines(result.error));
    }
    const structured_status = Number.isInteger(result.api_error_status)
      ? result.api_error_status
      : null;
    const rejected =
      structured_status === 429 ? rejectedWindow(raw, result_index) : null;
    const match = classifyLines(
      lines,
      structured_status,
      true,
      rejected !== null
    );
    if (match === null) {
      return null;
    }
    const resets_at =
      match.detail === 'usage_limit'
        ? (rejected?.resets_at ??
          resultResetAt(lines, ctx.finished_at) ??
          catalogResetAt(ctx.account_row))
        : null;
    return { ...match, resets_at };
  }

  const lines = sourceLines(ctx.stderr_tail);
  const match = classifyLines(lines, null, false);
  return match === null ? null : { ...match, resets_at: null };
}
