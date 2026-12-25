/**
 * Forced exits of a merged row's cleanup (worker-force-api spec §3): run the
 * stopped step again, or leave the rest out and finish the row.
 *
 * @import { ForceContext } from './handler.js'
 * @import { ForceRun } from './run.js'
 */
import { clearDiscard, detachOperation } from './beads.js';
import { clearConversations } from './conversations.js';
import {
  cleanupStepOf,
  operationLive,
  unconfirmedExecutions,
  waitForTurn
} from './executions.js';
import { requireLanding } from './pr-rows.js';
import { settlePr } from './pr-waits.js';
import { continueCleanup, freeSlot, runAgain } from './repo-operations.js';
import { ForceQueued } from './run.js';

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
  ctx.guard?.check();
  const before = ctx.store.snapshot(ctx.workspace);
  // This workspace may have turned deployment off, which holds here too: the
  // cleanup goes on without one and says so.
  const undeployed = before.repo_ops_opt_out.deploy;
  await waitForTurn(ctx, run, {
    deploys: !undeployed && cleanupStepOf(before, bead_id) === 'repo_operations'
  });
  // A request that cannot go on leaves the discard and the conversation alone.
  await requireLanding(ctx, run, bead_id);
  await freeSlot(ctx, bead_id);
  const held = heldOperations(ctx, bead_id);
  const queue = ctx.store.snapshot(ctx.workspace);
  for (const [operation_id, operation] of held) {
    const unconfirmed = unconfirmedExecutions(
      ctx.att,
      queue,
      operation.repo_id
    ).find((item) => item.operation_id === operation_id);
    if (operation.kind !== 'deploy' && unconfirmed) {
      // The cleanup would run the same script again beside this one.
      throw new ForceQueued(unconfirmed);
    }
  }
  if (ctx.guard) {
    return retryHalted(ctx, run, bead_id, { held, undeployed });
  }
  await clearDiscard(ctx, run, bead_id);
  await clearConversations(ctx, run, bead_id);
  for (const [operation_id, operation] of held) {
    if (operation.kind === 'deploy' && undeployed) {
      // Nothing delivers past the held record, so it stays as it is.
      continue;
    }
    if (operation.kind === 'deploy') {
      // The held record cannot be run again itself. A new deployment past it
      // delivers this row's commit, and the row goes on when it succeeded.
      return runAgain(ctx, run, operation_id);
    }
    // Another Bead may wait on the same record, which stays theirs.
    await detachOperation(ctx, run, bead_id, operation_id, { repeats: true });
  }
  return continueCleanup(ctx, run, bead_id, { again: true });
}

/**
 * The same for a click in an issue thread (UI-n22x). Its halt may be over by the
 * time the retry starts, so an open conversation and the held records leave the
 * issue only once the retry has it. An unfinished discard has turned the click
 * away before.
 *
 * @param {ForceContext} ctx
 * @param {ForceRun} run
 * @param {string} bead_id
 * @param {{ held: ReturnType<typeof heldOperations>, undeployed: boolean }} found
 * @returns {Promise<'applied'|'started'>}
 */
async function retryHalted(ctx, run, bead_id, { held, undeployed }) {
  const deploy = undeployed
    ? -1
    : held.findIndex(([, operation]) => operation.kind === 'deploy');
  const others = (deploy < 0 ? held : held.slice(0, deploy)).filter(
    ([, operation]) => operation.kind !== 'deploy'
  );
  async function setAside() {
    await clearConversations(ctx, run, bead_id);
    for (const [operation_id] of others) {
      await detachOperation(ctx, run, bead_id, operation_id, { repeats: true });
    }
  }
  if (deploy < 0) {
    return continueCleanup(ctx, run, bead_id, {
      again: true,
      prepare: setAside
    });
  }
  const outcome = await runAgain(ctx, run, held[deploy][0]);
  await setAside();
  return outcome;
}

/**
 * The held operations of a Bead whose script does not run.
 *
 * @param {ForceContext} ctx
 * @param {string} bead_id
 */
function heldOperations(ctx, bead_id) {
  const queue = ctx.store.snapshot(ctx.workspace);
  return Object.entries(queue.repo_operations).filter(
    ([operation_id, operation]) =>
      operation.execution_hold &&
      !operation.superseded_by &&
      !operationLive(ctx.att, queue, operation_id) &&
      operation.subjects.some((subject) => subject.bead_id === bead_id)
  );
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
