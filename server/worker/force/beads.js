/**
 * Forced exits that act on everything the Worker holds for one Bead
 * (worker-force-api spec §2, §3).
 *
 * @import { ForceContext } from './handler.js'
 * @import { ForceRun } from './run.js'
 */
import { discardOperationActive } from '../discard-phase.js';
import { endAttempts } from './attempts.js';
import { clearConversations } from './conversations.js';
import { abandonDiscard } from './discards.js';
import { operationLive, waitBehindRunning } from './executions.js';
import { dropPrRow, prRowOf } from './pr-rows.js';
import { ForceFailure } from './run.js';
import { attemptsOf } from './targets.js';

/** Statuses `clear` does not have to end before it takes the record away. */
const SETTLED_STATUSES = new Set(['done', 'discarded', 'superseded']);

/**
 * Give up the Bead's discard when one is under way: it would go on closing the
 * PR and deleting the branch under the request.
 *
 * @param {ForceContext} ctx
 * @param {ForceRun} run
 * @param {string} bead_id
 */
export async function clearDiscard(ctx, run, bead_id) {
  const operation = Object.values(
    ctx.store.snapshot(ctx.workspace).discard_operations
  ).find((item) => item.bead_id === bead_id && discardOperationActive(item));
  if (operation) {
    await abandonDiscard(ctx, run, operation.operation_id);
  }
}

/**
 * Take the Bead off every repository operation nothing runs for it any more:
 * a waiting one, and one held because nobody confirmed its end. Another Bead
 * on the same operation keeps it.
 *
 * @param {ForceContext} ctx
 * @param {ForceRun} run
 * @param {string} bead_id
 * @param {{ ended?: boolean }} [options] - `ended` also covers operations that
 * already finished, which `clear` takes away and `settle` leaves as history.
 */
export async function detachOperations(ctx, run, bead_id, options = {}) {
  const queue = ctx.store.snapshot(ctx.workspace);
  const operations = Object.entries(queue.repo_operations).filter(
    ([operation_id, operation]) =>
      operation.subjects.some((subject) => subject.bead_id === bead_id) &&
      (operation.state === 'failed' || operation.state === 'cancelled'
        ? options.ended === true
        : operation.state !== 'succeeded' &&
          !operationLive(ctx.att, queue, operation_id))
  );
  const coordinator = ctx.att?.repoOperationCoordinator;
  for (const [operation_id, operation] of operations) {
    await run.step(`detach:repo_operation ${operation_id}`, async () => {
      const others = operation.subjects.some(
        (subject) => subject.bead_id !== bead_id
      );
      if (typeof coordinator?.forceDetach === 'function') {
        const detached = await coordinator.forceDetach({
          operation_id,
          bead_id
        });
        if (!detached.ok) {
          // Its script started between the check and the lock.
          await waitBehindRunning(ctx, run, { operation_id });
          throw new ForceFailure(detached.code);
        }
      } else {
        ctx.store.detachRepoOperation(ctx.workspace, { operation_id, bead_id });
      }
      return others
        ? undefined
        : { reason: `operation_${operation.kind}_ended` };
    });
  }
}

/**
 * Clear everything the Worker keeps for a Bead, in or out of the queue. The
 * worktree and branch are not touched.
 *
 * @param {ForceContext} ctx
 * @param {ForceRun} run
 */
export async function clearBead(ctx, run) {
  const bead_id = /** @type {string} */ (ctx.bead_id);
  await waitBehindRunning(ctx, run, { bead_id });
  await clearDiscard(ctx, run, bead_id);
  await clearConversations(ctx, run, bead_id);
  await endAttempts(
    ctx,
    run,
    attemptsOf(ctx.store.snapshot(ctx.workspace), bead_id)
      .filter((attempt) => !SETTLED_STATUSES.has(String(attempt.status)))
      .map((attempt) => attempt.attempt_id)
  );
  await detachOperations(ctx, run, bead_id, { ended: true });
  await run.step('clear:bead_records', () => {
    const row = prRowOf(ctx, bead_id);
    ctx.store.forceClearBead(ctx.workspace, bead_id);
    if (row) {
      dropPrRow(ctx, bead_id, row);
    }
  });
}
