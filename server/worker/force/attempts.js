/**
 * Forced exits of attempts (worker-force-api spec §2, §3).
 *
 * @import { Attempt, Queue } from '../queue-store.js'
 * @import { ForceContext } from './handler.js'
 * @import { ForceRun } from './run.js'
 */
import { hubWindowPending } from '../hub-attempt.js';
import { TERMINAL_ATTEMPT_STATUSES } from '../queue-store.js';
import { ForceFailure } from './run.js';
import { attemptsOf } from './targets.js';

/** Statuses with nothing left to close. */
const CLOSED_STATUSES = new Set(['done', 'stopped', 'discarded', 'superseded']);

/**
 * The attempt together with every one that continued it, newest first, so a
 * continuation is never left running on a closed parent.
 *
 * @param {Queue} queue
 * @param {string} attempt_id
 * @returns {string[]}
 */
export function lineageOf(queue, attempt_id) {
  const attempts = Object.values(queue.attempts);
  const line = [attempt_id];
  for (const id of line) {
    for (const attempt of attempts) {
      if (
        attempt.resumed_from === id &&
        !line.includes(attempt.attempt_id) &&
        !CLOSED_STATUSES.has(String(attempt.status))
      ) {
        line.push(attempt.attempt_id);
      }
    }
  }
  return line.reverse();
}

/**
 * Whether an attempt still stands in the way: not over, or its window is
 * still to be closed.
 *
 * @param {Attempt} attempt
 */
export function attemptStanding(attempt) {
  return (
    !TERMINAL_ATTEMPT_STATUSES.has(String(attempt.status)) ||
    hubWindowPending(attempt)
  );
}

/**
 * Stop observing one external job and take its key off the Bead. The key is
 * what refuses the Bead's next admission, so one that could not be read or
 * written fails the request. The remote job is left running.
 *
 * @param {ForceContext} ctx
 * @param {ForceRun} run
 * @param {string} bead_id
 * @param {string} wait_id
 */
export async function stopExternalWait(ctx, run, bead_id, wait_id) {
  await run.step(`end:external_wait ${wait_id}`, async () => {
    const service = ctx.runtime?.externalWait;
    if (typeof service?.stop !== 'function') {
      throw new ForceFailure('worker_not_attached');
    }
    const stopped = await service.stop(ctx.workspace, wait_id, bead_id);
    if (['bead_write_failed', 'not_found'].includes(stopped?.error)) {
      throw new ForceFailure(stopped.error);
    }
    // Any other answer says the key is gone or names another wait.
    return stopped?.error
      ? { result: 'skipped', reason: 'already_released' }
      : undefined;
  });
}

/**
 * End the external wait an attempt stands on, before the attempt itself is
 * ended or continued. An attempt closed first would leave nobody to ask again
 * for a wait that could not be released.
 *
 * @param {ForceContext} ctx
 * @param {ForceRun} run
 * @param {Attempt} attempt
 */
export async function releaseExternalWait(ctx, run, attempt) {
  if (attempt.status !== 'waiting' || attempt.cause !== 'external_job') {
    return;
  }
  const wait_id =
    ctx.runtime?.externalWaitStore?.findByBead?.(ctx.workspace, attempt.bead_id)
      ?.wait_id ?? /** @type {any} */ (attempt.cause_detail)?.wait_id;
  if (typeof wait_id === 'string') {
    await stopExternalWait(ctx, run, attempt.bead_id, wait_id);
  }
}

/**
 * End one attempt: its process first, by the identity its own records prove,
 * then the record.
 *
 * @param {ForceContext} ctx
 * @param {ForceRun} run
 * @param {string} attempt_id
 */
async function endOne(ctx, run, attempt_id) {
  const standing = ctx.store.snapshot(ctx.workspace).attempts[attempt_id];
  if (standing) {
    await releaseExternalWait(ctx, run, standing);
  }
  await run.step(`end:attempt ${attempt_id}`, async () => {
    const scheduler = ctx.att?.scheduler;
    if (typeof scheduler?.forceEnd !== 'function') {
      const queue = ctx.store.snapshot(ctx.workspace);
      const attempt = queue.attempts[attempt_id];
      const unconfirmed =
        queue.process_unconfirmed[attempt?.bead_id]?.attempt_id === attempt_id;
      if (
        !unconfirmed &&
        (!attempt || CLOSED_STATUSES.has(String(attempt.status)))
      ) {
        return { result: 'skipped', reason: 'already_closed' };
      }
      if (
        unconfirmed ||
        (attemptStanding(attempt) && attempt.status !== 'paused')
      ) {
        // Nothing here can look at the process, so nothing here may say it
        // is over.
        throw new ForceFailure('worker_not_attached');
      }
      ctx.store.forceCloseAttempt(ctx.workspace, {
        attempt_id,
        unconfirmed: null
      });
      return undefined;
    }
    const ended = await scheduler.forceEnd(ctx.workspace, attempt_id);
    if (!ended.ok) {
      throw new ForceFailure(ended.reason);
    }
    if (ended.state === 'closed') {
      return { result: 'skipped', reason: 'already_closed' };
    }
    if (ended.state === 'unconfirmed') {
      run.note(
        '프로세스 종료를 확인하지 못해 이 작업 폴더의 새 실행을 막아 두었습니다'
      );
      return { result: 'unconfirmed', reason: ended.reason };
    }
    return ended.state === 'ended' ? { data: { ended: true } } : undefined;
  });
}

/**
 * End the named attempts and every one that continued them.
 *
 * @param {ForceContext} ctx
 * @param {ForceRun} run
 * @param {string[]} attempt_ids
 * @param {{ exact?: boolean }} [options] - `exact` ends only the named ones.
 */
export async function endAttempts(ctx, run, attempt_ids, options = {}) {
  const queue = ctx.store.snapshot(ctx.workspace);
  /** @type {string[]} */
  const line = [];
  for (const id of attempt_ids) {
    for (const member of options.exact ? [id] : lineageOf(queue, id)) {
      if (!line.includes(member)) {
        line.push(member);
      }
    }
  }
  // A resumed request already closed some of these; their steps answer it.
  for (const step of run.record.steps) {
    const id = /^end:attempt (.+)$/.exec(step.step)?.[1];
    if (id && !line.includes(id)) {
      line.push(id);
    }
  }
  for (const id of line) {
    await endOne(ctx, run, id);
  }
}

/**
 * End every attempt of a Bead that still stands in the way.
 *
 * @param {ForceContext} ctx
 * @param {ForceRun} run
 * @param {string} bead_id
 */
export async function endStandingAttempts(ctx, run, bead_id) {
  const queue = ctx.store.snapshot(ctx.workspace);
  await endAttempts(
    ctx,
    run,
    attemptsOf(queue, bead_id)
      .filter(attemptStanding)
      .map((attempt) => attempt.attempt_id)
  );
}

/**
 * @param {ForceContext} ctx
 * @param {ForceRun} run
 */
export async function endAttempt(ctx, run) {
  await endAttempts(ctx, run, [ctx.request.target.attempt_id ?? '']);
}
