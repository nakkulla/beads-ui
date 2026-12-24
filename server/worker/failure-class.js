/**
 * Classification of a SINGLE worker attempt outcome into a failure tier
 * (2026-08-28 `worker-failure-tiers-queue-hold` spec §3).
 *
 * This module is pure and deliberately blind to queue state: it never sees a
 * bead's retry history or the clock. Retry budgets live in `queue-hold.js`.
 *
 * Tier meaning (spec §3.1-§3.4):
 *   - `parked`     — the session ended successfully while waiting on a user
 *                    decision; not a failure, and the queue keeps running.
 *   - `waiting`    — the session refused to START because a prerequisite of
 *                    this bead is still open (2026-08-28
 *                    worker-prerequisite-wait-tier spec §4.3); not a failure,
 *                    and `bd ready` absence — not a fence — is what holds it.
 *   - `individual` — this bead failed; the queue keeps running.
 *   - `env`        — environment failure; this bead gets a backoff retry.
 */
import { stripVTControlCharacters } from 'node:util';
// The cause sentences of the landing/merge/cleanup contract tokens (spec §6
// row 4). Imported from the dependency-free leaf under `app/utils/`, the same
// direction `completion-intent.js` already takes: the map is pure data shared
// by both runtimes, so reading it here keeps this module pure.
import {
  failureSummaryWords,
  failureTokenSentence,
  reportedFailureSummary
} from '../../app/utils/failure-sentences.js';
import { timingLadder, timingSeconds } from '../timing-settings.js';
import { EXTERNAL_WAIT_CAUSE } from './external-wait/contract.js';

/**
 * @typedef {'parked' | 'waiting' | 'individual' | 'env'} FailureTier
 */

/**
 * @typedef {Object} FailureVerdict
 * @property {boolean} success
 * @property {string} [reason]
 * @property {string | null} [summary]
 */

/**
 * @typedef {Object} FailureInput
 * @property {string | null} cause
 * @property {Object | null} [cause_detail]
 * @property {FailureVerdict | null} [verdict]
 * @property {string | null} [bead_status]
 * @property {string | null} [pr_url]
 * @property {string | null} [awaiting_user]
 * @property {{ classify: (key: string) => { disposition: string, reason: string|null, next?: string|null }|null, resultLineReasons?: () => ReadonlyArray<string> }} [recovery]
 * @property {'waiting'} [tier_hint] - The caller's PROOF that it already
 * observed the four prerequisite-wait conditions (waiting-tier spec §4.2).
 * Without it a `prerequisite_unmet` cause classifies as the fail-quiet default,
 * so no caller can reach the tier by naming the cause alone.
 */

/**
 * @typedef {Object} FailureRetryPolicy
 * @property {number} max
 * @property {ReadonlyArray<number>} delays_ms
 */

/**
 * @typedef {Object} FailureClassification
 * @property {FailureTier} tier
 * @property {FailureRetryPolicy | null} retry
 * @property {string} cause
 * @property {string | null} summary
 * @property {string | null} env_group
 * @property {{ classification: string, disposition: string, reason: string|null }} [recovery]
 */

/**
 * Default backoff ladder for `env` retries. Owned here because it is part of
 * the classification output contract (spec §3); `queue-hold.js` re-exports it.
 * The ladder in effect is the server-global timing setting
 * `env_retry_delays_seconds` (UI-ny0h), read through {@link envRetryDelaysMs};
 * this constant equals that setting's default.
 *
 * @type {ReadonlyArray<number>}
 */
export const RETRY_DELAYS_MS = Object.freeze([120000, 300000, 900000]);

/**
 * The env retry ladder in effect right now, in ms. Read when a delay is
 * computed so a settings change reaches the next scheduling only.
 *
 * @returns {ReadonlyArray<number>}
 */
export function envRetryDelaysMs() {
  return Object.freeze(
    timingLadder('env_retry_delays_seconds').map((seconds) => seconds * 1000)
  );
}

/**
 * The `base_moved` resume delay in effect right now, in ms. It is its own
 * setting and never borrows the env ladder's first rung.
 *
 * @returns {number}
 */
export function baseMovedRetryDelayMs() {
  return timingSeconds('base_moved_retry_seconds') * 1000;
}

/** Retry rungs available to a single env lineage. */
export const RETRY_MAX = 3;

/** Automatic continuations allowed between human resumes. */
export const ATTEMPT_FAILURE_RESUME_MAX = 2;

/** Longest summary line kept on an attempt record (spec §6). */
export const SUMMARY_MAX_CHARS = 200;

/** Cause written when the classifier is given no cause at all. */
export const UNKNOWN_CAUSE = 'unknown';

/**
 * Environment failure patterns (spec §3.3). `api` keeps transport faults only
 * and `runtime` covers a missing or unauthenticated CLI.
 *
 * `provider_capacity` was added by the 2026-09-09 harness-reduction spec D5: a
 * transient "at capacity"/529 refusal is not this bead's defect, and treating
 * it as `individual` killed a session whose implementation, tests, ADR and push
 * were already done (UI-hhju-1). It rides the same
 * {@link RETRY_DELAYS_MS} ladder every other env group does. This is a
 * DIFFERENT question from the provider-outage hold in `runner/`, which asks
 * whether one account is unusable; two answers about the same text are
 * intended, because holding the account and retrying the bead are both true.
 *
 * @type {ReadonlyArray<{ group: string, re: RegExp }>}
 */
export const ENV_ERROR_PATTERNS = Object.freeze([
  Object.freeze({
    group: 'api',
    re: /ECONNRESET|ETIMEDOUT|ENOTFOUND|socket hang up|fetch failed/i
  }),
  Object.freeze({
    group: 'runtime',
    re: /command not found|ENOENT|spawn .* ENOENT|login status|not authenticated/i
  }),
  Object.freeze({
    group: 'provider_capacity',
    re: /at capacity|overloaded|API Error: 529|unexpected status 5\d\d/i
  })
]);

export const HUB_TURN_FAILURE_CAUSES = new Set([
  'background_wait_timeout',
  'result_correction_failed',
  'result_correction_unknown',
  'result_correction_timeout',
  'result_line_missing_after_correction'
]);

/** Causes that are environmental regardless of the session's error text. */
const ALWAYS_ENV_CAUSES = new Set([
  'verify_failed:gh_observation_failed',
  'verify_failed:bd_read_failed',
  'quickfix_landing_failed:bd_read_failed',
  'verify_cmd_spawn_error',
  'spawn_failed',
  'codex_home_prepare_failed'
]);

/** Cause prefixes (`<prefix>:<detail>`) that are environmental. */
const ALWAYS_ENV_PREFIXES = ['spawn_failed'];

/** Session-level causes whose tier depends on the error text (spec §3.3). */
const PATTERN_SENSITIVE_CAUSES = new Set([
  'session_failed:is_error',
  'session_ended_unresolved',
  'session_ended_unresolved:background_shell',
  'session_hard_stop:environment'
]);

/**
 * Include the matched pattern group in the retry cause for session errors.
 */
const GROUP_KEYED_CAUSES = new Set([
  'session_failed:is_error',
  'session_hard_stop:environment'
]);

/**
 * Waiting causes do not identify an environment retry.
 */
const NON_ENV_RETRY_CAUSES = new Set([
  'prerequisite_unmet',
  'base_moved',
  EXTERNAL_WAIT_CAUSE
]);

/** Bead statuses that mean the work landed, so a successful end is not parked. */
const SETTLED_BEAD_STATUSES = new Set(['resolved', 'closed']);

/**
 * Causes the successful-session outcome rules (§3.1-§3.2) are allowed to
 * REPLACE. A caller that already carries a hard cause (`base_landing_detected`,
 * `cleanup_failed`, …) keeps it even when the session itself exited 0.
 */
const OUTCOME_REPLACEABLE_CAUSES = new Set([
  '',
  'verify_failed:pr_missing',
  'session_ended_unresolved',
  'session_parked'
]);

/**
 * Every exact cause the rules above name. The force exit table is checked
 * against this list (worker-force-api §3), so a cause added to one of these
 * sets also needs a forced way out.
 *
 * @type {ReadonlySet<string>}
 */
export const CLASSIFIED_ATTEMPT_CAUSES = new Set(
  [
    ...ALWAYS_ENV_CAUSES,
    ...PATTERN_SENSITIVE_CAUSES,
    ...NON_ENV_RETRY_CAUSES,
    ...OUTCOME_REPLACEABLE_CAUSES,
    ...HUB_TURN_FAILURE_CAUSES,
    UNKNOWN_CAUSE
  ].filter((cause) => cause.length > 0)
);

/** Literal summary used when a runner produced no readable last line (§6). */
export const NO_RESULT_SUMMARY = 'no_result';

/**
 * First non-empty line of `text`, trimmed and capped at
 * {@link SUMMARY_MAX_CHARS}.
 *
 * @param {unknown} text
 * @returns {string | null}
 */
export function extractSummary(text) {
  if (typeof text !== 'string') {
    return null;
  }
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.length > 0) {
      return trimmed.slice(0, SUMMARY_MAX_CHARS);
    }
  }
  return null;
}

/**
 * The first line of an error without per-run data, so that two runs of the
 * same failure read the same.
 *
 * @param {string|null|undefined} message
 */
export function failureHead(message) {
  return (message ?? '')
    .trimStart()
    .split(/\r?\n/, 1)[0]
    .replace(/\b\d{4}-\d{2}-\d{2}[T ][\d:.]+(?:Z|[+-]\d{2}:?\d{2})?/gi, '')
    .replace(/\b\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?\b/g, '')
    .replace(
      /(?:\/private)?\/(?:tmp|var\/tmp|var\/folders)\/[^\s"'`<>]+/g,
      '<tmp>'
    )
    .replace(/\b[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}\b/gi, '<id>')
    .replace(/\b[A-Za-z]+-[a-z0-9]+-\d{13}-\d+\b/g, '<id>')
    .replace(/\b(?:[a-f0-9]{40}|[a-f0-9]{7})\b/gi, '<id>')
    .replace(
      /\b((?:run|request|trace|session|attempt)[_ -]?id|pid)(\s*[:=#]\s*|\s+)[\w-]+/gi,
      '$1$2<id>'
    )
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, SUMMARY_MAX_CHARS);
}

/**
 * Identify a failure by its cause and error head, independent of per-run data.
 *
 * @param {{ tier: 'env'|'individual', cause: string, exit?: number|null, message?: string|null }} failure
 */
export function attemptFailureFingerprint({ tier, cause, exit, message }) {
  return JSON.stringify([tier, cause, exit ?? null, failureHead(message)]);
}

/**
 * Read the files a judged check found failing, with the error of each.
 *
 * @param {unknown} value
 * @returns {{ file: string, error: string }[]|null} null unless every entry
 * names its file.
 */
export function failedFiles(value) {
  return Array.isArray(value) &&
    value.length > 0 &&
    value.every(
      (entry) =>
        typeof entry?.file === 'string' && typeof entry.error === 'string'
    )
    ? value.map(({ file, error }) => ({ file, error }))
    : null;
}

/**
 * Lines a verify/deploy script prints when it is announcing its own failure
 * (spec §6 row 2). Matched against the TRIMMED line so an indented test-runner
 * failure is not missed by the anchor.
 *
 * @type {RegExp}
 */
export const SCRIPT_FAILURE_LINE_RE =
  /^(FAIL|✗|Error|error:|npm ERR!|Traceback|AssertionError)/;

/**
 * The one line that says why a verify/deploy script failed (spec §6 row 2):
 * the first line that announces a failure, and otherwise the last non-empty
 * line — a script that ends by printing its own error needs no pattern, and a
 * script that fails in the middle of a long run does.
 *
 * A `[deploy]` run that ended on the contract's `condition_wait` (exit 75,
 * dotfiles-rnyd9) owes its refusal reason as the LAST line, so for it the
 * last non-empty line is the summary even when an earlier line looks like a
 * failure.
 *
 * @param {unknown} output - The script's captured stdout+stderr.
 * @param {{ code?: string|null }} [options] - The settled failure code.
 * @returns {string | null} null when there is no non-empty line at all.
 */
export function scriptSummary(output, options = {}) {
  if (typeof output !== 'string') {
    return null;
  }
  const last_line_wins = options.code === 'condition_wait';
  /** @type {string | null} */
  let last_non_empty = null;
  for (const line of stripVTControlCharacters(output).split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.length === 0) {
      continue;
    }
    if (!last_line_wins && SCRIPT_FAILURE_LINE_RE.test(trimmed)) {
      return trimmed.slice(0, SUMMARY_MAX_CHARS);
    }
    last_non_empty = trimmed;
  }
  return last_non_empty === null
    ? null
    : last_non_empty.slice(0, SUMMARY_MAX_CHARS);
}

/**
 * The message a guard kill announces (spec §6 row 3), verbatim. It lives here
 * rather than at either kill site because there are two of them — the live
 * engine (`runner/session.js`) and the restart monitor (`session-monitor.js`,
 * whose evidence the scheduler later turns into a `loud_fail_blocker`) — and a
 * second copy of the sentence is exactly how one kill starts reading as two
 * different facts.
 *
 * A kill with no command is the interactive-request kill, whose message has
 * always been the reason itself.
 *
 * @param {{ reason?: unknown, command?: unknown } | null | undefined} detail
 * @returns {string}
 */
export function guardKillMessage(detail) {
  const reason = typeof detail?.reason === 'string' ? detail.reason : '';
  const command = typeof detail?.command === 'string' ? detail.command : null;
  if (command === null) {
    return reason;
  }
  if (reason === 'merge_to_base_blocked') {
    return `landing on the base branch is never permitted: ${command}`;
  }
  if (reason === 'hook_bypass_blocked') {
    return `disabling the git hooks is never permitted: ${command}`;
  }
  // Unreachable while the effect table names only the two kinds above as
  // kills; kept so a NEW kind still says something.
  return `the session engine refused this command: ${command}`;
}

/**
 * The landing/merge/cleanup summary for a failure token (spec §6 row 4): the
 * token's `failure-sentences.js` sentence, with the detail token appended when
 * the cause carries one the sentence does not already name.
 *
 * Segment lookup runs front-to-back and keeps the LAST match, mirroring
 * `app/views/worker/failure-labels.js failureSentence` so the server and the
 * card say the same thing about the same code. An unknown token is never
 * guessed at: it yields `null` and the caller keeps showing the raw cause.
 *
 * @param {unknown} cause
 * @returns {string | null}
 */
export function failureTokenSummary(cause) {
  const text = failureTokenSentence(cause);
  return text === null ? null : text.slice(0, SUMMARY_MAX_CHARS);
}

/**
 * The words of an `attempt_failed` line (UI-lx9o §4.3): the classifier's own
 * summary when it is a real sentence, otherwise the code in dictionary words.
 * A summary that is only the code, the code's token sentence, or any
 * dictionary sentence carrying a raw token the dictionary does not know, is a
 * code ({@link reportedFailureSummary}).
 *
 * @param {{ cause?: string|null, summary?: string|null }} classification
 * @returns {string}
 */
export function failedEventWords(classification) {
  const cause =
    typeof classification.cause === 'string' ? classification.cause : '';
  const summary = reportedFailureSummary(classification.summary, cause);
  return summary.length > 0 ? summary : failureSummaryWords(cause);
}

/**
 * Name of the environment pattern group `summary` matches, or `null`.
 *
 * @param {unknown} summary
 * @returns {string | null}
 */
export function matchEnvPattern(summary) {
  if (typeof summary !== 'string') {
    return null;
  }
  for (const entry of ENV_ERROR_PATTERNS) {
    if (entry.re.test(summary)) {
      return entry.group;
    }
  }
  return null;
}

/**
 * Retry cause key: retain the first two cause segments and the error group.
 *
 * @param {string | null | undefined} cause
 * @param {string | null} [env_group]
 * @returns {string | null} null for a waiting cause.
 */
export function causeKey(cause, env_group) {
  if (typeof cause !== 'string' || cause.length === 0) {
    return UNKNOWN_CAUSE;
  }
  const head =
    cause === 'session_ended_unresolved:background_shell'
      ? 'session_ended_unresolved'
      : cause.split(':').slice(0, 2).join(':');
  if (NON_ENV_RETRY_CAUSES.has(head)) {
    return null;
  }
  if (GROUP_KEYED_CAUSES.has(head) && typeof env_group === 'string') {
    return `${head}:${env_group}`;
  }
  return head;
}

/**
 * @param {string} cause
 * @param {ReadonlyArray<string>} prefixes
 */
function hasPrefix(cause, prefixes) {
  return prefixes.some((prefix) => cause.startsWith(`${prefix}:`));
}

/**
 * @param {FailureInput} input
 * @returns {string | null}
 */
function readSummary(input) {
  const from_verdict = extractSummary(input.verdict?.summary);
  if (from_verdict !== null) {
    return from_verdict;
  }
  const detail = /** @type {{ summary?: unknown } | null | undefined} */ (
    input.cause_detail
  );
  return extractSummary(detail?.summary);
}

/**
 * @param {FailureInput} input
 * @returns {boolean}
 */
function endedWithoutDelivery(input) {
  return (
    input.verdict?.success === true &&
    !SETTLED_BEAD_STATUSES.has(String(input.bead_status ?? '')) &&
    !input.pr_url
  );
}

/**
 * `summary` falls back to the cause token's own sentence (§6 row 4) — the
 * landing, merge and cleanup failures have no session text to quote, so the
 * contract token is the only thing that can say what happened. The fallback is
 * applied HERE and not in {@link readSummary} on purpose: the env-pattern match
 * must keep reading the failure's real text, never a Korean sentence this
 * module synthesized.
 *
 * @param {FailureTier} tier
 * @param {string} cause
 * @param {string | null} summary
 * @param {string | null} env_group
 * @returns {FailureClassification}
 */
function classification(tier, cause, summary, env_group) {
  return {
    tier,
    retry:
      tier === 'env' ? { max: RETRY_MAX, delays_ms: envRetryDelaysMs() } : null,
    cause,
    summary: summary ?? failureTokenSummary(cause),
    env_group
  };
}

/**
 * Classify one attempt outcome (spec §3).
 *
 * @param {FailureInput} input
 * @returns {FailureClassification}
 */
export function classifyFailure(input) {
  const summary = readSummary(input);
  const raw_cause = typeof input.cause === 'string' ? input.cause : '';
  if (HUB_TURN_FAILURE_CAUSES.has(raw_cause)) {
    return classification('individual', raw_cause, summary, null);
  }

  if (raw_cause === 'loud_fail_blocker') {
    return classification('individual', raw_cause, summary, null);
  }
  if (raw_cause === 'gh_unavailable' || raw_cause === 'bd_unreachable') {
    return classification('env', raw_cause, summary, 'api');
  }
  if (raw_cause === 'session_failed:turn_failed') {
    return classification(
      'env',
      raw_cause,
      summary,
      matchEnvPattern(summary) ?? 'unknown'
    );
  }

  // Waiting-tier spec §4.3, ahead of every other rule: a prerequisite wait is
  // an ending the CALLER proved, and its inputs (exit 0, bead still open, no
  // PR) are exactly the ones §3.1-§3.2 below would otherwise read as an
  // undelivered session. The proof is the hint plus the blockers the caller
  // observed; either missing falls through to the fail-quiet default.
  if (raw_cause === 'prerequisite_unmet') {
    const detail = /** @type {{ blockers?: unknown } | null | undefined} */ (
      input.cause_detail
    );
    if (
      input.tier_hint === 'waiting' &&
      Array.isArray(detail?.blockers) &&
      detail.blockers.length > 0
    ) {
      return classification('waiting', raw_cause, summary, null);
    }
  }

  if (raw_cause === 'base_moved') {
    const detail =
      /** @type {{ candidate_sha?: unknown, base_sha?: unknown } | null | undefined} */ (
        input.cause_detail
      );
    if (
      input.tier_hint === 'waiting' &&
      typeof detail?.candidate_sha === 'string' &&
      /^[0-9a-f]{40}$/i.test(detail.candidate_sha) &&
      typeof detail.base_sha === 'string' &&
      /^[0-9a-f]{40}$/i.test(detail.base_sha)
    ) {
      return classification('waiting', raw_cause, summary, null);
    }
  }

  // The policy classifies unfinished work; its absence preserves legacy tiers.
  // A successful park still belongs to the existing user-decision path.
  if (
    input.recovery &&
    !(
      OUTCOME_REPLACEABLE_CAUSES.has(raw_cause) &&
      endedWithoutDelivery(input) &&
      typeof input.awaiting_user === 'string'
    )
  ) {
    const env_group = matchEnvPattern(summary);
    let key = '';
    if (
      raw_cause === 'session_ended_unresolved' ||
      raw_cause === 'session_ended_unresolved:background_shell'
    ) {
      key = 'finished_without_result_line';
    } else if (raw_cause === 'session_failed:reported_failure') {
      key = 'past_failure_line';
    } else if (raw_cause === 'session_hard_stop:environment') {
      key = 'environment_line';
    } else if (raw_cause.startsWith('session_failed:')) {
      key = 'unknown_error';
    } else if (raw_cause === 'session_recovery_wait') {
      key = 'unknown_error';
    }
    const mapped = key ? input.recovery.classify(key) : null;
    if (
      mapped?.reason === 'unclassified' &&
      raw_cause !== 'session_recovery_wait'
    ) {
      return classification('env', raw_cause, summary, env_group ?? 'unknown');
    }
    if (
      mapped &&
      (mapped.disposition === 'wait' || mapped.disposition === 'reconcile')
    ) {
      if (
        env_group !== null &&
        (key === 'environment_line' ||
          (key === 'unknown_error' && raw_cause !== 'session_recovery_wait'))
      ) {
        return classification('env', raw_cause, summary, env_group);
      }
      let recovery = {
        classification: key,
        disposition: mapped.disposition,
        reason: mapped.reason
      };
      if (raw_cause === 'session_recovery_wait') {
        const detail =
          /** @type {{ reason_token?: unknown }|null|undefined} */ (
            input.cause_detail
          );
        const token = detail?.reason_token;
        // The reason vocabulary is INJECTED, never imported: this module is
        // reachable from the browser bundle through `lane-model.js`, and the
        // policy module that owns the list reads the pinned contract off disk.
        // An absent injection leaves the legacy classification untouched.
        const line_reasons = input.recovery.resultLineReasons
          ? input.recovery.resultLineReasons()
          : [];
        if (typeof token === 'string' && line_reasons.includes(token)) {
          recovery = {
            classification: 'session_recovery_wait',
            disposition: token === 'reconcile' ? 'reconcile' : 'wait',
            reason: token
          };
        }
      }
      return {
        ...classification('waiting', raw_cause, summary, env_group),
        recovery
      };
    }
  }

  // §3.1-§3.2: a session that exited 0 without delivering is judged by its
  // ending, not by the placeholder cause the caller carried in.
  if (
    OUTCOME_REPLACEABLE_CAUSES.has(raw_cause) &&
    endedWithoutDelivery(input)
  ) {
    if (typeof input.awaiting_user === 'string') {
      return classification('parked', 'session_parked', summary, null);
    }
    const recovered = input.recovery?.classify('finished_without_result_line');
    if (recovered?.reason === 'unclassified') {
      return classification(
        'env',
        'session_ended_unresolved',
        summary,
        matchEnvPattern(summary) ?? 'unknown'
      );
    }
    if (
      recovered &&
      (recovered.disposition === 'wait' ||
        recovered.disposition === 'reconcile')
    ) {
      return {
        ...classification('waiting', 'session_ended_unresolved', summary, null),
        recovery: {
          classification: 'finished_without_result_line',
          disposition: recovered.disposition,
          reason: recovered.reason
        }
      };
    }
    const env_group = matchEnvPattern(summary);
    return classification(
      env_group === null ? 'individual' : 'env',
      'session_ended_unresolved',
      summary,
      env_group
    );
  }

  const cause = raw_cause === '' ? UNKNOWN_CAUSE : raw_cause;

  if (PATTERN_SENSITIVE_CAUSES.has(cause)) {
    const env_group = matchEnvPattern(summary);
    return classification(
      env_group === null ? 'individual' : 'env',
      cause,
      summary,
      env_group
    );
  }

  if (ALWAYS_ENV_CAUSES.has(cause) || hasPrefix(cause, ALWAYS_ENV_PREFIXES)) {
    return classification('env', cause, summary, null);
  }

  // Fail-quiet default (spec §3.2): an unknown cause fails its own bead only.
  return classification('individual', cause, summary, null);
}

/**
 * Last reportable sentence of a codex session (spec §6): `turn.failed` error
 * message first, then the last `agent_message`, then the literal `no_result`.
 *
 * @param {unknown} raw_events - raw codex jsonl objects, in emission order.
 * @returns {string}
 */
export function codexSummary(raw_events) {
  if (!Array.isArray(raw_events)) {
    return NO_RESULT_SUMMARY;
  }
  /** @type {string | null} */
  let turn_failed = null;
  /** @type {string | null} */
  let agent_message = null;
  for (const event of raw_events) {
    if (!event || typeof event !== 'object') {
      continue;
    }
    const record = /** @type {Record<string, any>} */ (event);
    if (record.type === 'turn.failed') {
      const message = extractSummary(record.error?.message);
      if (message !== null) {
        turn_failed = message;
      }
      continue;
    }
    if (
      record.type === 'item.completed' &&
      record.item?.type === 'agent_message'
    ) {
      const text = extractSummary(record.item?.text);
      if (text !== null) {
        agent_message = text;
      }
    }
  }
  return turn_failed ?? agent_message ?? NO_RESULT_SUMMARY;
}

/**
 * Last reportable sentence of a claude session (spec §6): the final `result`
 * event's text, or its error text when the run is flagged `is_error`.
 *
 * @param {unknown} raw_events - raw claude stream-json objects, in order.
 * @returns {string}
 */
export function claudeSummary(raw_events) {
  if (!Array.isArray(raw_events)) {
    return NO_RESULT_SUMMARY;
  }
  /** @type {Record<string, any> | null} */
  let last_result = null;
  for (const event of raw_events) {
    if (event && typeof event === 'object') {
      const record = /** @type {Record<string, any>} */ (event);
      if (record.type === 'result') {
        last_result = record;
      }
    }
  }
  if (last_result === null) {
    return NO_RESULT_SUMMARY;
  }
  const from_result = extractSummary(last_result.result);
  if (last_result.is_error === true) {
    return (
      from_result ?? extractSummary(last_result.error) ?? NO_RESULT_SUMMARY
    );
  }
  return from_result ?? NO_RESULT_SUMMARY;
}
