/**
 * Taking a PR 대기 row down (worker-force-api spec §3 `remove`): the row, the
 * registry entry a session's PR is drawn from, and the record that keeps the
 * next PR scan from drawing it back.
 *
 * @import { ForceContext } from './handler.js'
 * @import { ForceRun } from './run.js'
 */
import { resolvePrRef } from '../pr-poller.js';
import { ForceFailure } from './run.js';

/**
 * The PR actions of this workspace's attachment.
 *
 * @param {ForceContext} ctx
 */
export function prActionsOf(ctx) {
  const actions = ctx.att?.prActions;
  if (typeof actions?.confirmLanding !== 'function') {
    throw new ForceFailure('worker_not_attached');
  }
  return actions;
}

/**
 * Read again that a row's PR is merged as the commit the row recorded and that
 * the commit is on the remote base, before a cleanup is started for it
 * (UI-ttvg-2). A cleanup deletes the worktree and the branch, so a landing that
 * cannot be confirmed ends the request: nothing is cleaned up and the Bead
 * stays open.
 *
 * @param {ForceContext} ctx
 * @param {ForceRun} run
 * @param {string} bead_id
 */
export async function requireLanding(ctx, run, bead_id) {
  await run.step(`confirm:landing ${bead_id}`, async () => {
    const found = await prActionsOf(ctx).confirmLanding(bead_id);
    if (!found.ok) {
      throw new ForceFailure(found.reason);
    }
    const recorded = ctx.store
      .snapshot(ctx.workspace)
      .pr_wait.find((row) => row.bead_id === bead_id)?.merge_sha;
    if (recorded && recorded !== found.merge_sha) {
      throw new ForceFailure('merge_commit_mismatch');
    }
  });
}

/**
 * Which PR a Bead's row stands for, or null when no row is drawn for it.
 *
 * @param {ForceContext} ctx
 * @param {string} bead_id
 * @returns {{ pr_url: string|null, pr_number: number|null }|null}
 */
export function prRowOf(ctx, bead_id) {
  const queue = ctx.store.snapshot(ctx.workspace);
  const external =
    ctx.runtime?.externalPrs?.get(ctx.workspace, bead_id) ?? null;
  if (
    !external &&
    !queue.pr_wait.some((row) => row.bead_id === bead_id) &&
    !queue.merge_queue.some((row) => row.bead_id === bead_id)
  ) {
    return null;
  }
  const ref = resolvePrRef(queue, bead_id, external);
  return {
    pr_url: ref?.url || external?.pr_url || null,
    pr_number: ref?.number ?? external?.pr_number ?? null
  };
}

/**
 * @param {ForceContext} ctx
 * @param {string} bead_id
 * @param {{ pr_url: string|null, pr_number: number|null }} row
 */
export function dropPrRow(ctx, bead_id, row) {
  ctx.store.forceDropPrWait(ctx.workspace, {
    bead_id,
    request_id: ctx.request.request_id,
    ...row
  });
  ctx.runtime?.externalPrs?.drop(ctx.workspace, bead_id);
}
