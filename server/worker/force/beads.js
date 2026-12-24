/**
 * Forced exits that act on everything the Worker holds for one Bead
 * (worker-force-api spec §2, §3).
 *
 * @import { ForceContext } from './handler.js'
 * @import { ForceRun } from './run.js'
 */
import { discardOperationActive } from '../discard-phase.js';
import { heldWithoutBead } from '../queue-store.js';
import { endAttempts, endStandingAttempts } from './attempts.js';
import { clearConversations } from './conversations.js';
import { abandonDiscard } from './discards.js';
import { operationLive, waitBehindRunning, waitForTurn } from './executions.js';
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
 * The operations that are not over yet and still have the Bead on them.
 *
 * @param {ForceContext} ctx
 * @param {string} bead_id
 */
export function openOperations(ctx, bead_id) {
  return Object.entries(
    ctx.store.snapshot(ctx.workspace).repo_operations
  ).filter(
    ([, operation]) =>
      !['succeeded', 'failed', 'cancelled'].includes(operation.state) &&
      operation.subjects.some((subject) => subject.bead_id === bead_id)
  );
}

/** Why a step that takes the Bead off an operation fails when it is still on. */
export const LINK_KEPT = 'repo_operation_link_kept';

/**
 * Take the Bead off every repository operation nothing runs for it any more:
 * a waiting one, one whose run is over, and one held because nobody confirmed
 * its end. Another Bead on the same operation keeps it. A script that started
 * since the request took its turn is stood behind once more.
 *
 * @param {ForceContext} ctx
 * @param {ForceRun} run
 * @param {string} bead_id
 * @param {{ ended?: boolean }} [options] - `ended` also covers operations that
 * already finished, which `clear` takes away and `settle` leaves as history.
 */
export async function detachOperations(ctx, run, bead_id, options = {}) {
  await waitForTurn(ctx, run);
  const queue = ctx.store.snapshot(ctx.workspace);
  const operations = Object.entries(queue.repo_operations).filter(
    ([operation_id, operation]) =>
      operation.subjects.some((subject) => subject.bead_id === bead_id) &&
      (operation.state === 'failed' || operation.state === 'cancelled'
        ? options.ended === true
        : operation.state !== 'succeeded' &&
          !operationLive(ctx.att, queue, operation_id))
  );
  for (const [operation_id] of operations) {
    // An ended operation keeps its Bead, so it is found again without having
    // come back; a waiting one is only found when it was linked again.
    await detachOperation(ctx, run, bead_id, operation_id, {
      repeats: options.ended !== true
    });
  }
}

/**
 * Take the Bead off one repository operation. The operation is ended only when
 * no other Bead is on it and its script is known to be over: one that may still
 * run stays in the way of the next, and the answer says so. The step goes by
 * what is stored afterwards, so a link that stays fails it.
 *
 * @param {ForceContext} ctx
 * @param {ForceRun} run
 * @param {string} bead_id
 * @param {string} operation_id
 * @param {{ repeats: boolean }} options
 */
export async function detachOperation(
  ctx,
  run,
  bead_id,
  operation_id,
  { repeats }
) {
  const coordinator = ctx.att?.repoOperationCoordinator;
  await run.step(
    `detach:repo_operation ${operation_id}`,
    async () => {
      const operation = ctx.store.snapshot(ctx.workspace).repo_operations[
        operation_id
      ];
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
        ctx.store.detachRepoOperation(ctx.workspace, {
          operation_id,
          bead_id
        });
      }
      if (openOperations(ctx, bead_id).some(([id]) => id === operation_id)) {
        throw new ForceFailure(LINK_KEPT);
      }
      if (others) {
        return undefined;
      }
      const kept = ctx.store.snapshot(ctx.workspace).repo_operations[
        operation_id
      ];
      if (heldWithoutBead(kept)) {
        run.note(
          '종료를 확인하지 못한 작업의 기록은 남아 뒤의 실행을 막습니다'
        );
        return { reason: `operation_${operation.kind}_unconfirmed` };
      }
      return {
        reason: `operation_${operation.kind}_${
          kept.state === 'succeeded' ? 'succeeded' : 'ended'
        }`
      };
    },
    { repeats }
  );
}

/**
 * Clear everything that would keep a Bead's row from being finished now
 * (spec §2): stand behind a script that runs, then the discard, the
 * conversations, the attempts and the waiting operations.
 *
 * @param {ForceContext} ctx
 * @param {ForceRun} run
 * @param {string} bead_id
 */
export async function clearTheWay(ctx, run, bead_id) {
  await waitForTurn(ctx, run);
  await clearDiscard(ctx, run, bead_id);
  await clearConversations(ctx, run, bead_id);
  await endStandingAttempts(ctx, run, bead_id);
  await detachOperations(ctx, run, bead_id);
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
  await waitForTurn(ctx, run);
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
    if (openOperations(ctx, bead_id).length > 0) {
      // Linked again while the others were taken off.
      throw new ForceFailure(LINK_KEPT);
    }
    const row = prRowOf(ctx, bead_id);
    ctx.store.forceClearBead(ctx.workspace, bead_id);
    if (row) {
      dropPrRow(ctx, bead_id, row);
    }
  });
}
