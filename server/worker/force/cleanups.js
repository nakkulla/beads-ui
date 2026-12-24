/**
 * Forced exits of a merged row's cleanup (worker-force-api spec §3): run the
 * stopped step again, or leave the rest out and finish the row.
 *
 * @import { ForceContext } from './handler.js'
 * @import { ForceRun } from './run.js'
 */
import { clearDiscard } from './beads.js';
import { clearConversations } from './conversations.js';
import {
  cleanupStepOf,
  coordinatorOf,
  operationLive,
  waitForTurn
} from './executions.js';
import { requireLanding } from './pr-rows.js';
import { settlePr } from './pr-waits.js';
import { continueCleanup, runAgain } from './repo-operations.js';
import { ForceFailure } from './run.js';

/**
 * Run the cleanup again from the step it stopped at, past a condition wait
 * and past a run whose end nobody could confirm.
 *
 * @param {ForceContext} ctx
 * @param {ForceRun} run
 * @returns {Promise<'applied'|'started'>}
 */
export async function runCleanupAgain(ctx, run) {
  const bead_id = /** @type {string} */ (ctx.bead_id);
  const { forcedRun } = ctx.att?.repoOperationCoordinator ?? {};
  if (forcedRun?.(ctx.request.request_id)) {
    // A restart or a wait came between; the run this request made is there.
    return runAgain(ctx, run, bead_id);
  }
  const before = ctx.store.snapshot(ctx.workspace);
  // This workspace may have turned deployment off, which holds here too: the
  // cleanup goes on without one and says so.
  const undeployed = before.repo_ops_opt_out.deploy;
  await waitForTurn(ctx, run, {
    deploys: !undeployed && cleanupStepOf(before, bead_id) === 'repo_operations'
  });
  // A request that cannot go on leaves the discard and the conversation alone.
  await requireLanding(ctx, run, bead_id);
  await clearDiscard(ctx, run, bead_id);
  await clearConversations(ctx, run, bead_id);
  const queue = ctx.store.snapshot(ctx.workspace);
  for (const [operation_id, operation] of Object.entries(
    queue.repo_operations
  )) {
    if (
      !operation.execution_hold ||
      operation.superseded_by ||
      operationLive(ctx.att, queue, operation_id) ||
      !operation.subjects.some((subject) => subject.bead_id === bead_id)
    ) {
      continue;
    }
    if (operation.kind === 'deploy' && undeployed) {
      // Nothing delivers past the held record, so it stays as it is.
      continue;
    }
    if (operation.kind === 'deploy') {
      // The held record cannot be run again itself. A new deployment past it
      // delivers this row's commit, and the row goes on when it succeeded.
      return runAgain(ctx, run, operation_id);
    }
    await run.step(`cancel:repo_operation ${operation_id}`, async () => {
      const ended = await coordinatorOf(ctx).forceEnd({
        operation_id,
        reason: 'user_request'
      });
      if (!ended.ok) {
        throw new ForceFailure(ended.code);
      }
    });
  }
  return continueCleanup(ctx, run, bead_id, { again: true });
}

/**
 * Leave out what is left of the cleanup and finish the row, on the same
 * confirmation as [완료로 내리기]. Without it the request fails instead of
 * taking the row down: what was asked is to finish the cleanup.
 *
 * @param {ForceContext} ctx
 * @param {ForceRun} run
 */
export function skipCleanup(ctx, run) {
  return settlePr(ctx, run, { landed_only: true });
}
