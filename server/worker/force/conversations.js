/**
 * Forced settlement of conversation records (worker-force-api spec §2, §3).
 * The record is what blocks the Worker, so only the record ends; the window a
 * person may be typing in is never closed.
 *
 * @import { ForceContext } from './handler.js'
 * @import { ForceRun } from './run.js'
 */

/**
 * Settle every conversation record of one Bead that is still open.
 *
 * @param {ForceContext} ctx
 * @param {ForceRun} run
 * @param {string} bead_id
 */
export async function clearConversations(ctx, run, bead_id) {
  const keys = Object.entries(
    ctx.store.snapshot(ctx.workspace).interactive_sessions
  )
    .filter(
      ([, record]) => record.bead_id === bead_id && record.settled_at === null
    )
    .map(([key]) => key);
  if (keys.length === 0) {
    return;
  }
  await run.step(
    'clear:conversation_record',
    () => {
      ctx.store.forceSettleConversations(ctx.workspace, keys);
    },
    { repeats: true }
  );
}

/**
 * @param {ForceContext} ctx
 * @param {ForceRun} run
 */
export async function settleConversation(ctx, run) {
  const key = ctx.request.target.conversation_key ?? '';
  await run.step(`settle:conversation ${key}`, () =>
    ctx.store.forceSettleConversations(ctx.workspace, [key]).ok
      ? undefined
      : { result: 'skipped', reason: 'already_settled' }
  );
}
