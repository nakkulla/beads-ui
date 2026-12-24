/**
 * Forced exits that belong to the discard coordinator (worker-force-api spec
 * §2 폐기, §3). It owns the phases, so the attempt's status is never changed
 * ahead of it: an attempt already `stopped` is one it would not take.
 *
 * @import { ForceContext } from './handler.js'
 * @import { ForceRun } from './run.js'
 */
import { isImplementationSource } from '../implementation-attempt.js';
import { attemptStanding, endAttempts } from './attempts.js';
import { ForceFailure } from './run.js';
import { attemptsOf } from './targets.js';

/** @param {ForceContext} ctx */
function coordinatorOf(ctx) {
  const coordinator = ctx.att?.discardCoordinator;
  if (typeof coordinator?.forceAbandon !== 'function') {
    throw new ForceFailure('worker_not_attached');
  }
  return coordinator;
}

/**
 * Read a discard drive's answer. A phase that waits on something outside —
 * a revert PR to merge, a window to close — was started, not finished.
 *
 * @param {{ ok: boolean, reason?: string, pending?: string, operation_id?: string }} result
 */
function driven(result) {
  if (!result.ok) {
    throw new ForceFailure(result.reason ?? 'discard_failed');
  }
  return {
    ...(result.pending ? { reason: result.pending } : {}),
    data: {
      pending: result.pending ?? null,
      operation_id: result.operation_id ?? null
    }
  };
}

/** @type {Readonly<Record<string, string>>} */
const PENDING_WORDS = Object.freeze({
  merged_revert: '되돌리는 PR의 병합을 기다립니다',
  hub_close_wait: '세션 창이 닫히기를 기다립니다'
});

/**
 * Add what is left of a discard to the result line. The row a person clicked
 * is gone by then, so the line is the one place that still names the backup.
 *
 * @param {ForceContext} ctx
 * @param {ForceRun} run
 * @param {Record<string, unknown>} data
 * @returns {'applied'|'started'}
 */
function reportDiscard(ctx, run, data) {
  if (data.pending) {
    run.note(PENDING_WORDS[String(data.pending)] ?? String(data.pending));
    return 'started';
  }
  const operation = /** @type {any} */ (
    ctx.store.snapshot(ctx.workspace).discard_operations[
      String(data.operation_id ?? ctx.request.target.operation_id)
    ]
  );
  for (const [name, value] of [
    ['백업', operation?.backup?.path],
    ['원본 PR', operation?.original_pr?.url],
    ['되돌리는 PR', operation?.revert_pr?.url]
  ]) {
    if (typeof value === 'string' && value) {
      run.note(`${name} ${value}`);
    }
  }
  return 'applied';
}

/**
 * @param {ForceContext} ctx
 * @param {ForceRun} run
 * @param {string} operation_id
 */
export async function abandonDiscard(ctx, run, operation_id) {
  return await run.step(`abandon:discard ${operation_id}`, async () => {
    const result = await coordinatorOf(ctx).forceAbandon(operation_id);
    if (!result.ok) {
      throw new ForceFailure(result.reason ?? 'abandon_failed');
    }
    return result.already
      ? { result: 'skipped', reason: 'already_ended' }
      : { data: { done: result.done } };
  });
}

/**
 * @param {ForceContext} ctx
 * @param {ForceRun} run
 */
export async function abandonDiscardOperation(ctx, run) {
  const { data } = await abandonDiscard(
    ctx,
    run,
    ctx.request.target.operation_id ?? ''
  );
  const done = /** @type {string[]|undefined} */ (data.done) ?? [];
  if (done.length > 0) {
    run.note(`끝난 단계는 되돌리지 않았습니다: ${done.join(', ')}`);
  }
}

/**
 * @param {ForceContext} ctx
 * @param {ForceRun} run
 */
export async function finishDiscardOperation(ctx, run) {
  const operation_id = ctx.request.target.operation_id ?? '';
  const { data } = await run.step(
    `finish:discard ${operation_id}`,
    async () => {
      const result = await coordinatorOf(ctx).forceFinish(operation_id);
      return result.already
        ? { result: 'skipped', reason: 'already_ended' }
        : driven(result);
    }
  );
  return reportDiscard(ctx, run, data);
}

/**
 * Discard the Bead behind an attempt. Its newest implementation attempt is the
 * source; every other one still standing is ended first.
 *
 * @param {ForceContext} ctx
 * @param {ForceRun} run
 */
export async function discardAttempt(ctx, run) {
  const bead_id = /** @type {string} */ (ctx.bead_id);
  const attempts = attemptsOf(ctx.store.snapshot(ctx.workspace), bead_id);
  const source =
    attempts.filter(isImplementationSource).at(-1)?.attempt_id ??
    ctx.request.target.attempt_id ??
    '';
  await endAttempts(
    ctx,
    run,
    attempts
      .filter(
        (attempt) => attempt.attempt_id !== source && attemptStanding(attempt)
      )
      .map((attempt) => attempt.attempt_id),
    { exact: true }
  );
  const { data } = await run.step(`discard:bead ${bead_id}`, async () =>
    driven(
      await coordinatorOf(ctx).forceDiscard({ bead_id, attempt_id: source })
    )
  );
  return reportDiscard(ctx, run, data);
}
