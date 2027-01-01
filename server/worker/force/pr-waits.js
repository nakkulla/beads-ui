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
 * @import { ForceClosing, ForceFollow } from './records.js'
 * @import { ForceRun } from './run.js'
 */
import { endStandingAttempts } from './attempts.js';
import {
  LINK_KEPT,
  clearDiscard,
  clearTheWay,
  openOperations
} from './beads.js';
import { clearConversations } from './conversations.js';
import { waitForTurn } from './executions.js';
import {
  correctMergeCommit,
  dropPrRow,
  prActionsOf,
  prRowOf
} from './pr-rows.js';
import { ForceFailure, freeStepName, within } from './run.js';

const RESTORE_FAILED = 'bd_restore_failed';
const RESTORE_FAILED_NOTE = 'Bead를 원래 상태로 되돌리지 못했습니다';

/** @param {string} bead_id */
const restoreStep = (bead_id) => `restore:bead ${bead_id}`;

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
 * pin is read before anything is cleared and again after every wait, right
 * before the merge is queued, and by the queue once more before it calls
 * GitHub.
 *
 * A verification running for this PR is waited for, or ended when the caller
 * named that run (spec §2). What it answers is passed over: the merge does not
 * use its result.
 *
 * @param {ForceContext} ctx
 * @param {ForceRun} run
 * @returns {Promise<'applied'|'started'>}
 */
export async function mergePr(ctx, run) {
  const bead_id = /** @type {string} */ (ctx.bead_id);
  const actions = prActionsOf(ctx);
  const pin = pinOf(ctx);
  const seen = await run.step(
    'check:pr',
    async () => {
      const found = await actions.confirmPin(bead_id, pin);
      if (!found.ok) {
        throw new ForceFailure(found.reason);
      }
      return found.merged
        ? { reason: 'already_merged', data: { merged: true } }
        : undefined;
    },
    // The commit may have moved while the request waited.
    { stands: () => false }
  );
  if (seen.data.merged === true) {
    return 'applied';
  }
  const queued_before = run.record.steps.some(
    (step) => step.step === 'merge:pr' && step.result === 'ok'
  );
  if (!queued_before) {
    await waitForTurn(ctx, run);
    await clearDiscard(ctx, run, bead_id);
    await clearConversations(ctx, run, bead_id);
    await endStandingAttempts(ctx, run, bead_id);
    // The merge gate may have started one meanwhile.
    await waitForTurn(ctx, run);
  }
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
      external: target.external,
      seen_revision: ctx.request.seen_revision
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
    // A merge that got its turn at once has GitHub's word soon. One behind
    // others answers `started` and learns it later.
    await within(ctx.att.mergeQueue?.kick(), ctx.answer_wait_ms);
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
 * @param {{ landed_only?: boolean }} [options] - `landed_only` fails on what
 * could not be confirmed and leaves the row where it is.
 */
export async function settlePr(ctx, run, { landed_only = false } = {}) {
  const bead_id = /** @type {string} */ (ctx.bead_id);
  const actions = prActionsOf(ctx);
  if (landed_only) {
    // It may still fail on the landing, so nothing is given up before that.
    // `finishRow` clears the way.
    await waitForTurn(ctx, run);
  } else {
    await clearTheWay(ctx, run, bead_id);
  }
  const landing = await run.step(
    'confirm:landing',
    async () => {
      const found = await actions.confirmLanding(
        bead_id,
        landed_only
          ? (/** @type {string} */ merge_sha) =>
              correctMergeCommit(ctx, run, bead_id, merge_sha)
          : undefined
      );
      if (!found.ok && landed_only) {
        throw new ForceFailure(found.reason);
      }
      return found.ok
        ? { data: { merge_sha: found.merge_sha } }
        : { result: 'unconfirmed', reason: found.reason };
    },
    // What could not be confirmed before a wait may be confirmed after it.
    { stands: (prior) => prior.result === 'ok' }
  );
  const { merge_sha } = landing.data;
  if (typeof merge_sha === 'string') {
    await run.step('settle:pr_wait', async () => {
      const slot = await actions.withActionSlot(bead_id, () =>
        finishRow(ctx, run, bead_id, merge_sha)
      );
      if (!slot.ok) {
        throw new ForceFailure(slot.reason);
      }
    });
    return;
  }
  // Reading GitHub took a moment, in which something new may have come up.
  await clearTheWay(ctx, run, bead_id);
  run.note(
    '병합과 base 반영이 확인되지 않아 행만 내리고 Bead는 열어 두었습니다'
  );
  await removePr(ctx, run);
}

/**
 * Close the Bead and move its row to `done`, with the Bead's action slot held
 * so no cleanup or merge acts on the row meanwhile.
 *
 * The way is cleared again on both sides of the close. Before it, so a request
 * that has to wait or fails here never touched the Bead. After it, because the
 * close takes a moment too: with nothing left to clear, no other work comes
 * between that pass and the write. A Bead closed for a row that then stays is
 * put back, or it would read as finished beside an unfinished row. The mark
 * written before the close lets the next start put it back when this server
 * stops in between.
 *
 * @param {ForceContext} ctx
 * @param {ForceRun} run
 * @param {string} bead_id
 * @param {string} merge_sha
 */
async function finishRow(ctx, run, bead_id, merge_sha) {
  const actions = prActionsOf(ctx);
  await clearTheWay(ctx, run, bead_id);
  const closed = await actions.closeLanded(
    bead_id,
    (/** @type {string} */ status) => markClosing(ctx, { bead_id, status }),
    merge_sha
  );
  if (!closed.ok) {
    throw new ForceFailure(closed.reason);
  }
  try {
    await clearTheWay(ctx, run, bead_id);
    if (openOperations(ctx, bead_id).length > 0) {
      // Linked while the last ones were taken off. It would deploy or verify
      // once more for a finished row. One that runs is stood behind.
      await waitForTurn(ctx, run);
      throw new ForceFailure(LINK_KEPT);
    }
    // Nothing is awaited between that look and the write.
    const landed = actions.settleLanded(bead_id, merge_sha);
    if (!landed.ok) {
      throw new ForceFailure(landed.reason);
    }
  } catch (error) {
    if (closed.wrote) {
      await restoreBead(ctx, run, bead_id, closed.prior_status);
    }
    throw error;
  }
}

/**
 * @param {ForceContext} ctx
 * @param {ForceClosing} closing
 * @returns {boolean} Whether a restart would find the mark.
 */
function markClosing(ctx, closing) {
  try {
    return ctx.store.markForceClosing(
      ctx.workspace,
      ctx.request.request_id,
      closing
    ).ok;
  } catch {
    return false;
  }
}

/**
 * Put a Bead this request closed back to what it was. A Bead that stays closed
 * is said in the steps and in the line; the failure that led here stays the
 * request's own.
 *
 * @param {ForceContext} ctx
 * @param {ForceRun} run
 * @param {string} bead_id
 * @param {string} status
 */
async function restoreBead(ctx, run, bead_id, status) {
  try {
    await run.step(
      restoreStep(bead_id),
      async () => {
        if (!(await prActionsOf(ctx).restoreStatus(bead_id, status))) {
          throw new ForceFailure(RESTORE_FAILED);
        }
        return { reason: status };
      },
      { repeats: true, reopens: true }
    );
  } catch {
    run.note(RESTORE_FAILED_NOTE);
  }
}

/**
 * Put the Bead back that a request closed before the server stopped, with the
 * row's action slot held: a cleanup under way on the row is let through first,
 * and when it finished the row the mark is gone and the Bead stays closed.
 *
 * A Bead that cannot be put back ends the request on that step, in the write
 * that takes the mark away, so no later start tries again.
 *
 * @param {{ workspace: string, store: ForceContext['store'], actions: any }} where
 * - `actions` are the PR actions of the attachment, if there is one.
 * @param {string} request_id
 * @returns {Promise<boolean>} Whether there was a mark, and it is gone.
 */
export async function reopenCutOff(where, request_id) {
  const { workspace, store, actions } = where;
  const marked = () => {
    const record = store.snapshot(workspace).force_requests[request_id];
    return record?.closing && record.state !== 'done' ? record : null;
  };
  const bead_id = marked()?.closing?.bead_id;
  if (bead_id === undefined || typeof actions?.reopenClosed !== 'function') {
    return false;
  }
  const work = async () => {
    const record = marked();
    if (!record?.closing) {
      return;
    }
    const { status } = record.closing;
    const step = freeStepName(restoreStep(bead_id), (name) =>
      record.steps.some((item) => item.step === name)
    );
    const reopened = await actions.reopenClosed(bead_id, status);
    if (reopened === 'not_closed') {
      store.settleForceClosing(workspace, request_id, {});
    } else if (reopened === 'restored') {
      store.settleForceClosing(workspace, request_id, {
        step: { step, result: 'ok', reason: status }
      });
    } else {
      store.settleForceClosing(workspace, request_id, {
        step: { step, result: 'failed', reason: RESTORE_FAILED },
        ends: true,
        notes: [...(record.notes ?? []), RESTORE_FAILED_NOTE]
      });
    }
  };
  // Giving up on the slot would leave the Bead closed with nobody to ask again.
  while (!(await actions.withActionSlot(bead_id, work)).ok) {
    // The slot was held for the whole wait. Look again.
  }
  return true;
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
