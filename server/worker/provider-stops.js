/**
 * What a saved queue says about the attempts a provider stopped (UI-r7q6): who
 * still waits, who was started again, and who stopped until a person acts. The
 * provider posts are built from this reading alone.
 */
import {
  isImplementationAttempt,
  isWithdrawnAttempt,
  latestImplementationAttempts
} from '../../app/utils/active-attempts.js';
import {
  STORED_LOGIN_REFUSED,
  isProviderUsageLimitDetail
} from './claude-hub-continuation.js';
import {
  continuationRefusalClass,
  isRetryableRefusal
} from './continuation-refusal.js';
import { discardOperationActive } from './discard-phase.js';
import { activeAccountOf } from './instructions-restart.js';
import { providerTargetScope } from './provider-holds.js';

/** @import {Attempt, Queue} from './queue-store.js' */

/** A start older than this is history, announced or not. */
const FRESH_START_MS = 24 * 60 * 60 * 1000;

const TRANSCRIPT_MISSING = 'resume_failed:transcript_missing';

/** Refusals nobody has to act on: a person ended the resume, or its review is no
 * longer wanted. */
const CANCELLED = new Set([
  'withdrawn',
  'resume_cancelled',
  'discard_in_progress',
  'already_resumed',
  'binding_gone'
]);

/** @type {Record<string, string>} */
const WINDOWS = { '5h': '5시간', '7d': '7일' };

/** Causes in the card's words. An unlisted one reads as an outage. */
/** @type {Record<string, string>} */
const CAUSES = {
  credential: '로그인 만료 (credential)',
  access_disabled: '접근 중지 (access_disabled)',
  [STORED_LOGIN_REFUSED]: `로그인 거부 (${STORED_LOGIN_REFUSED})`,
  overloaded_529: '과부하 (overloaded_529)',
  rate_limited_429: '요청 한도 (rate_limited_429)'
};

/**
 * What the saved queue says now about one attempt a provider stopped. `same`
 * says nothing new: its receipt or its new run is still under way.
 *
 * @typedef {Object} Stopped
 * @property {string} attempt_id
 * @property {string} bead_id
 * @property {string|null} repo
 * @property {string} runner
 * @property {string|null} account
 * @property {string|null} own - The account the attempt itself ran on.
 * @property {string} cause
 * @property {number|null} resets_at
 * @property {boolean} leaf
 * @property {number|null} since
 * @property {boolean} held
 * @property {'same'|'waiting'|'stopped'|'started'} now
 * @property {boolean} [switching] - A switch is reserved, so it does not wait.
 * @property {string} [reason] - Why it waits or stopped, when not for the hold.
 * @property {string} [reservation] - What tells one failed resume from the next.
 * @property {{ id: string, at: number, kind: string, from: string|null, to: string|null }} [child]
 */
/**
 * The facts the queue does not hold.
 *
 * @typedef {Object} ProviderChange
 * @property {{ attempt_id: string, reason: string }} [deferred] - Its receipt
 * was kept for later, and why.
 * @property {{ attempt_id: string, reason: string }} [refused] - Its automatic
 * substitute was refused for good.
 * @property {{ attempt_id: string, account: string }} [moved] - The account a
 * new run follows, when its own record names none: Codex on its active login.
 * @property {boolean} [boot] - The first reading after a server start, when no
 * step of the last process is still under way.
 */
/**
 * The run each one follows: the one it resumed, or the rung below it. A retry
 * can be a fresh dispatch, which names only the first rung of its ladder.
 *
 * @param {Record<string, Attempt>} attempts
 * @returns {Map<string, Attempt>}
 */
function precedingRuns(attempts) {
  /** @type {Map<string, Attempt>} */
  const preceding = new Map();
  /** The newest rung of each ladder, by its first one. */
  /** @type {Map<string, string>} */
  const rungs = new Map();
  for (const attempt of Object.values(attempts)) {
    const { attempt_id, resumed_from } = attempt;
    const origin = attempt.retry?.origin_attempt_id;
    const rung = origin ? (rungs.get(origin) ?? origin) : null;
    const source = attempts[resumed_from ?? rung ?? ''];
    if (source && source !== attempt) {
      preceding.set(attempt_id, source);
    }
    if (origin) {
      rungs.set(origin, attempt_id);
    }
  }
  return preceding;
}

/**
 * The automatic resume this run belongs to: the run itself, or the resume it
 * retries after that one never started. Null for a run a person or a queue
 * started, which the ordinary start and failure posts tell. Only a resume whose
 * retries are over is `failed`, so a run after one was started by a person.
 *
 * @param {Record<string, Attempt>} attempts
 * @param {Attempt|undefined} attempt
 * @param {Map<string, Attempt>} [preceding]
 * @returns {Attempt|null}
 */
export function providerResumeOf(
  attempts,
  attempt,
  preceding = precedingRuns(attempts)
) {
  const seen = new Set();
  let cursor = attempt;
  while (cursor && !seen.has(cursor.attempt_id)) {
    if (cursor.auto_resume_kind) {
      return cursor.resumed_by_hand ? null : cursor;
    }
    seen.add(cursor.attempt_id);
    const source = preceding.get(cursor.attempt_id);
    if (
      !cursor.retry ||
      !source ||
      source.started_at !== null ||
      source.status === 'failed'
    ) {
      return null;
    }
    cursor = source;
  }
  return null;
}

/**
 * Whether a run really worked. One that never started, or whose conversation was
 * gone, only leads to the next run.
 *
 * @param {Attempt} attempt
 */
function ran(attempt) {
  return (
    !!attempt.cause?.startsWith('provider_outage:') ||
    (attempt.started_at !== null && attempt.cause !== TRANSCRIPT_MISSING)
  );
}

/**
 * @param {Attempt} attempt
 * @param {any} target - The hold target it waits on, if any.
 */
function causeWords(attempt, target) {
  const cause = attempt.cause ?? '';
  if (!target && cause.startsWith('account_preempt:')) {
    const intent = /** @type {any} */ (attempt.control)?.intent;
    return intent
      ? `${WINDOWS[intent.window] ?? intent.window} 사용량 ${Math.round(intent.pct)}%`
      : '사용량 기준 초과';
  }
  const code = target?.detail || cause.replace(/^provider_outage:/, '');
  if (isProviderUsageLimitDetail(code)) {
    return '사용량 한도';
  }
  return Object.hasOwn(CAUSES, code)
    ? CAUSES[code]
    : target?.kind === 'usage_limit'
      ? '사용량 한도'
      : `장애${code ? ` (${code})` : ''}`;
}

/**
 * Every attempt of one queue that a provider stopped, with what became of it.
 * An attempt a person took down, discarded or continued is not among them.
 *
 * @param {Queue} q
 * @param {number} at
 * @param {ProviderChange} change
 * @returns {Stopped[]}
 */
export function readStopped(q, at, change) {
  const { attempts } = q;
  const preceding = precedingRuns(attempts);
  /** @type {Map<string, Attempt>} */
  const children = new Map();
  for (const [attempt_id, source] of preceding) {
    children.set(source.attempt_id, attempts[attempt_id]);
  }
  /** @type {Map<string, { runner: string, target: any }>} */
  const holds = new Map();
  for (const [runner, hold] of Object.entries(q.provider_hold)) {
    for (const target of hold.targets) {
      for (const attempt_id of target.attempt_ids) {
        holds.set(attempt_id, { runner, target });
      }
    }
  }
  const pending = new Map(
    q.auto_resume_pending.map((entry) => [entry.attempt_id, entry])
  );
  const latest = latestImplementationAttempts(attempts);
  const finished = new Set(q.done.map((entry) => entry.bead_id));

  /** @param {Attempt} attempt */
  const takenDown = (attempt) =>
    isWithdrawnAttempt(attempt) ||
    Object.values(q.discard_operations).some(
      (operation) =>
        operation.bead_id === attempt.bead_id &&
        discardOperationActive(operation)
    );

  /**
   * The newest run that continues an attempt, past the ones that never worked.
   *
   * @param {Attempt} attempt
   */
  function newestRun(attempt) {
    const seen = new Set([attempt.attempt_id]);
    let run = children.get(attempt.attempt_id);
    while (run && !seen.has(run.attempt_id)) {
      seen.add(run.attempt_id);
      const next = children.get(run.attempt_id);
      if (!next || ran(run)) {
        return run;
      }
      run = next;
    }
    return run ?? null;
  }

  /**
   * @param {Attempt} attempt
   * @returns {Pick<Stopped, 'now'|'reason'|'reservation'|'child'|'switching'>|null}
   */
  function verdict(attempt) {
    const { attempt_id, bead_id } = attempt;
    const run = newestRun(attempt);
    if (run) {
      const resume = providerResumeOf(attempts, run, preceding);
      if (!resume) {
        return null;
      }
      if (run.started_at !== null && ran(run)) {
        return at - run.started_at < FRESH_START_MS
          ? {
              now: 'started',
              child: {
                id: run.attempt_id,
                at: run.started_at,
                kind: /** @type {string} */ (resume.auto_resume_kind),
                from: run.account_switched_from ?? activeAccountOf(attempt),
                to: activeAccountOf(run)
              }
            }
          : null;
      }
      if (takenDown(run)) {
        return null;
      }
      if (run.status === 'retry_wait' || run.status === 'waiting') {
        return { now: 'waiting', reason: run.cause ?? 'spawn_failed' };
      }
      if (run.status !== 'failed') {
        return ['running', 'pending', null].includes(run.status)
          ? { now: 'same' }
          : null;
      }
      const refused =
        change.refused?.attempt_id === run.attempt_id
          ? change.refused.reason
          : run.auto_resume_refused;
      // The receipt goes only after its resume is over, and a run whose
      // conversation is missing is followed by a new one: until then the
      // failure is not the last word. No new one comes from a process that is
      // gone.
      if (
        pending.has(attempt_id) ||
        (run.cause === TRANSCRIPT_MISSING && !refused && !change.boot)
      ) {
        return { now: 'same' };
      }
      // Its own notice tells how a refused login ended.
      if (
        (attempt.cause === STORED_LOGIN_REFUSED &&
          !attempt.auto_resume_refused) ||
        CANCELLED.has(run.cause ?? '')
      ) {
        return null;
      }
      return {
        now: 'stopped',
        reason: refused ?? run.cause ?? 'spawn_failed',
        reservation: run.attempt_id
      };
    }
    const last = latest.get(bead_id);
    if (
      takenDown(attempt) ||
      typeof attempt.dismissed_at === 'number' ||
      finished.has(bead_id) ||
      !['paused', 'waiting', 'failed', 'running'].includes(
        attempt.status ?? ''
      ) ||
      (isImplementationAttempt(attempt) &&
        last &&
        last.attempt_id !== attempt_id &&
        (last.started_at ?? 0) > (attempt.finished_at ?? 0))
    ) {
      return null;
    }
    const target = holds.get(attempt_id)?.target;
    if (target) {
      const reason =
        providerTargetScope(target) === 'unresolved'
          ? 'account_unresolved'
          : target.detail;
      return ['account_unresolved', 'credential', 'access_disabled'].includes(
        reason
      )
        ? { now: 'stopped', reason, reservation: reason }
        : { now: 'waiting' };
    }
    const receipt = pending.get(attempt_id);
    if (receipt) {
      return {
        now: 'same',
        ...(receipt.kind === 'account_switch' ? { switching: true } : {})
      };
    }
    // A delegated review keeps its own end: given up, finished, or no longer
    // wanted.
    const review = attempt.cause_detail?.agy_review;
    if (review?.state === 'unconfirmed' && attempt.status === 'waiting') {
      const reason = review.reason ?? 'review_input_unavailable';
      return { now: 'stopped', reason, reservation: `review:${reason}` };
    }
    if (review?.state === 'completed' || review?.state === 'discarded') {
      return null;
    }
    const refused = attempt.auto_resume_refused;
    if (refused) {
      const kind =
        attempt.auto_resume_refusal?.kind ?? continuationRefusalClass(refused);
      if (kind === 'closed' || CANCELLED.has(refused)) {
        return null;
      }
      // Only these are taken up again by the scheduler's own sweep.
      return isRetryableRefusal(kind) &&
        attempt.status === 'paused' &&
        attempt.cause?.startsWith('provider_outage:') &&
        isImplementationAttempt(attempt)
        ? { now: 'waiting', reason: refused }
        : { now: 'stopped', reason: refused, reservation: refused };
    }
    return attempt.status === 'paused' ||
      attempt.status === 'waiting' ||
      attempt.leaf_limit_question?.ready
      ? { now: 'same' }
      : null;
  }

  /** @type {Stopped[]} */
  const stopped = [];
  for (const attempt of Object.values(attempts)) {
    const { attempt_id, bead_id } = attempt;
    // A resume that never worked is told with the attempt it resumed.
    if (
      preceding.has(attempt_id) &&
      !ran(attempt) &&
      providerResumeOf(attempts, attempt, preceding)
    ) {
      continue;
    }
    const hold = holds.get(attempt_id);
    if (
      !hold &&
      !pending.has(attempt_id) &&
      !attempt.auto_resume_refused &&
      !attempt.leaf_limit_question &&
      !attempt.cause_detail?.agy_review &&
      /** @type {any} */ (attempt.cause_detail)?.recovery?.reason !==
        'provider' &&
      !/^(?:provider_outage:|account_preempt:)/.test(attempt.cause ?? '') &&
      !children.get(attempt_id)?.auto_resume_kind
    ) {
      continue;
    }
    const seen = verdict(attempt);
    if (!seen) {
      continue;
    }
    const own = activeAccountOf(attempt);
    const code = (attempt.cause ?? '').replace(/^provider_outage:/, '');
    stopped.push({
      attempt_id,
      bead_id,
      repo: attempt.repo ?? null,
      runner: hold?.runner ?? attempt.runner ?? 'claude',
      account: hold
        ? providerTargetScope(hold.target) === 'account'
          ? hold.target.account
          : null
        : isProviderUsageLimitDetail(code) || Object.hasOwn(CAUSES, code)
          ? own
          : null,
      own,
      cause: causeWords(attempt, hold?.target),
      resets_at:
        hold?.target.resets_at ?? attempt.cause_detail?.resets_at ?? null,
      leaf:
        q.provider_hold_members[attempt_id]?.cross_runner === true ||
        !!attempt.leaf_limit_question,
      since: attempt.leaf_limit_question?.at ?? attempt.finished_at,
      held: !!hold,
      ...seen
    });
  }
  return stopped;
}
