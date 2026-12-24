/**
 * Forced exits of a merged row's cleanup (worker-force-api spec §3): run the
 * stopped step again, or leave the rest out and finish the row.
 *
 * @import { ForceContext } from './handler.js'
 * @import { ForceRun } from './run.js'
 */
import { clearDiscard } from './beads.js';
import {
  coordinatorOf,
  operationLive,
  waitBehindRunning
} from './executions.js';
import { settlePr } from './pr-waits.js';
import { continueCleanup, runAgain } from './repo-operations.js';
import { ForceFailure } from './run.js';

/** Cleanup steps that run a script and so need the repository to be free. */
const SCRIPT_STEPS = new Set(['repo_operations', 'post_merge_jobs']);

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
  await clearDiscard(ctx, run, bead_id);
  const queue = ctx.store.snapshot(ctx.workspace);
  const row = queue.pr_wait.find((entry) => entry.bead_id === bead_id);
  const step = queue.cleanup_failed[bead_id]?.step ?? row?.cleanup_cursor;
  await waitBehindRunning(
    ctx,
    run,
    SCRIPT_STEPS.has(String(step))
      ? { repo_id: ctx.att?.repo ?? ctx.workspace }
      : { bead_id },
    { deploys: step === 'repo_operations' }
  );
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
 * confirmation as [완료로 내리기].
 *
 * @param {ForceContext} ctx
 * @param {ForceRun} run
 */
export function skipCleanup(ctx, run) {
  return settlePr(ctx, run);
}
