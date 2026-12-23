/**
 * Forced exits of the PR 대기 lane (worker-force-api spec §3): merge a row past
 * the Worker's own holds, finish or take down one, and pass a review hold.
 *
 * What GitHub refuses stays refused. The Worker's part ends at the merge
 * queue: it alone calls GitHub, one merge at a time, with the PR and commit
 * the caller named.
 *
 * @import { Queue } from '../queue-store.js'
 * @import { ForceContext } from './handler.js'
 * @import { ForceFollow } from './records.js'
 * @import { ForceRun } from './run.js'
 */
import { endStandingAttempts } from './attempts.js';
import { clearDiscard, detachOperations } from './beads.js';
import { clearConversations } from './conversations.js';
import { dropPrRow, prRowOf } from './pr-rows.js';
import { waitBehindRunning } from './repo-operations.js';
import { ForceFailure } from './run.js';

/**
 * How long the answer waits for GitHub's word on a merge that got its turn at
 * once. A merge behind others answers `started` and learns it later.
 */
const MERGE_VERDICT_WAIT_MS = 5_000;

/**
 * @param {ForceContext} ctx
 */
function prActionsOf(ctx) {
  const actions = ctx.att?.prActions;
  if (typeof actions?.confirmLanding !== 'function') {
    throw new ForceFailure('worker_not_attached');
  }
  return actions;
}

/**
 * The PR and commit the caller saw. The request was refused without them.
 *
 * @param {ForceContext} ctx
 */
function pinOf(ctx) {
  const { pr_number = 0, head_sha = '' } = ctx.request.pin ?? {};
  return { pr_number, head_sha };
}

/**
 * How a merge handed to the queue ended, or null while it is still under way.
 *
 * @param {Queue} queue
 * @param {ForceFollow} follow
 * @returns {{ outcome: 'applied', reason: null }|{ outcome: 'failed', reason: string }|null}
 */
export function mergeVerdict(queue, follow) {
  const { bead_id, authority_id, head_sha } = follow;
  const call = queue.direct_merges?.[bead_id];
  const own = call?.request_id === authority_id ? call : null;
  if (own?.state === 'merged') {
    return { outcome: 'applied', reason: null };
  }
  if (
    own?.state === 'calling' ||
    (!own &&
      queue.merge_queue.some((entry) => entry.authority?.id === authority_id))
  ) {
    return null;
  }
  const excluded = queue.auto_merge_skips[bead_id];
  const reason =
    own?.reason ??
    (own ? `merge_failed:${own.state}` : null) ??
    (excluded?.head_sha === head_sha ? excluded.reason : 'merge_withdrawn');
  return {
    outcome: 'failed',
    reason: reason === 'direct_target_changed' ? 'target_changed' : reason
  };
}

/**
 * Merge the PR the caller named, past every hold of the Worker itself. The
 * pin is read before anything is cleared, right before the merge is queued,
 * and by the queue again before it calls GitHub.
 *
 * A verification running for this row is neither waited for nor ended: the
 * merge does not use its result.
 *
 * @param {ForceContext} ctx
 * @param {ForceRun} run
 * @returns {Promise<'applied'|'started'>}
 */
export async function mergePr(ctx, run) {
  const bead_id = /** @type {string} */ (ctx.bead_id);
  const actions = prActionsOf(ctx);
  const pin = pinOf(ctx);
  const seen = await run.step('check:pr', async () => {
    const found = await actions.confirmPin(bead_id, pin);
    if (!found.ok) {
      throw new ForceFailure(found.reason);
    }
    return found.merged
      ? { reason: 'already_merged', data: { merged: true } }
      : undefined;
  });
  if (seen.data.merged === true) {
    return 'applied';
  }
  await clearDiscard(ctx, run, bead_id);
  await clearConversations(ctx, run, bead_id);
  await endStandingAttempts(ctx, run, bead_id);
  const merged = await run.step('merge:pr', async () => {
    const target = await actions.forceMergeTarget(bead_id, pin);
    if (!target.ok) {
      throw new ForceFailure(target.reason);
    }
    if (target.merged) {
      return { reason: 'already_merged', data: { landed: true } };
    }
    const queued = ctx.store.forceDirectMerge(ctx.workspace, {
      ...target.direct,
      external: target.external
    });
    if (!queued.authority_id) {
      throw new ForceFailure(queued.reason ?? 'merge_not_queued');
    }
    /** @type {ForceFollow} */
    const follow = {
      kind: 'merge',
      bead_id,
      authority_id: queued.authority_id,
      head_sha: pin.head_sha
    };
    /** @type {ReturnType<typeof setTimeout>|undefined} */
    let timer;
    await Promise.race([
      ctx.att.mergeQueue?.kick(),
      new Promise((resolve) => {
        timer = setTimeout(resolve, MERGE_VERDICT_WAIT_MS);
      })
    ]);
    clearTimeout(timer);
    const verdict = mergeVerdict(ctx.store.snapshot(ctx.workspace), follow);
    if (verdict?.outcome === 'failed') {
      throw new ForceFailure(verdict.reason);
    }
    return { data: verdict ? { landed: true } : { follow } };
  });
  if (merged.data.landed === true) {
    return 'applied';
  }
  run.follow(/** @type {ForceFollow} */ (merged.data.follow));
  return 'started';
}

/**
 * Take the row down and leave the PR and the Bead as they are.
 *
 * @param {ForceContext} ctx
 * @param {ForceRun} run
 */
export async function removePr(ctx, run) {
  const bead_id = /** @type {string} */ (ctx.bead_id);
  await clearDiscard(ctx, run, bead_id);
  await run.step(`remove:pr_wait ${bead_id}`, () => {
    const row = prRowOf(ctx, bead_id);
    if (!row) {
      return { result: 'skipped', reason: 'already_removed' };
    }
    dropPrRow(ctx, bead_id, row);
    // The row may have held a serial lane; whoever waits there can go now.
    void ctx.att?.scheduler?.tick?.(ctx.workspace)?.catch(() => {});
    return undefined;
  });
}

/**
 * Finish the row without a deployment. Only a merge GitHub and the remote base
 * both confirm closes the Bead; anything less takes the row down and says what
 * could not be confirmed.
 *
 * @param {ForceContext} ctx
 * @param {ForceRun} run
 */
export async function settlePr(ctx, run) {
  const bead_id = /** @type {string} */ (ctx.bead_id);
  const actions = prActionsOf(ctx);
  await waitBehindRunning(ctx, run, { bead_id });
  await clearDiscard(ctx, run, bead_id);
  await clearConversations(ctx, run, bead_id);
  await endStandingAttempts(ctx, run, bead_id);
  await detachOperations(ctx, run, bead_id);
  const landing = await run.step('confirm:landing', async () => {
    const found = await actions.confirmLanding(bead_id);
    return found.ok
      ? { data: { merge_sha: found.merge_sha } }
      : { result: 'unconfirmed', reason: found.reason };
  });
  if (typeof landing.data.merge_sha === 'string') {
    await run.step('settle:pr_wait', async () => {
      const done = await actions.finishLanded(bead_id, landing.data.merge_sha);
      if (!done.ok) {
        throw new ForceFailure(done.reason);
      }
    });
    return;
  }
  run.note(
    '병합과 base 반영이 확인되지 않아 행만 내리고 Bead는 열어 두었습니다'
  );
  await removePr(ctx, run);
}

/**
 * Pass the review receipt condition for the commit the caller saw.
 *
 * @param {ForceContext} ctx
 * @param {ForceRun} run
 */
export async function releaseReviewHold(ctx, run) {
  const bead_id = /** @type {string} */ (ctx.bead_id);
  await run.step('release:review_receipt', async () => {
    const waived = await prActionsOf(ctx).waiveReview(
      bead_id,
      pinOf(ctx),
      ctx.request.request_id
    );
    if (!waived.ok) {
      throw new ForceFailure(waived.reason);
    }
  });
  void ctx.att.mergeQueue?.kick()?.catch(() => {});
}
