/**
 * Forced exits from everything that waits (worker-force-api spec §3): a seat
 * in a lane, a prerequisite, a provider hold, an external job, and an attempt
 * that stands on any of them.
 *
 * A question a person has not answered is never answered here. The wait record
 * goes, and the person is taken back to the question (spec §3 `resume`).
 *
 * @import { Attempt } from '../queue-store.js'
 * @import { ForceContext } from './handler.js'
 * @import { ForceRun } from './run.js'
 */
import { isImplementationAttempt } from '../../../app/utils/active-attempts.js';
import { humanResumeOf } from '../wait-judgment.js';
import {
  endAttempts,
  releaseExternalWait,
  stopExternalWait
} from './attempts.js';
import { clearDiscard } from './beads.js';
import { clearConversations } from './conversations.js';
import { continueLanding } from './repo-operations.js';
import { ForceFailure } from './run.js';
import { attemptsOf } from './targets.js';

/**
 * @param {ForceContext} ctx
 * @param {string} method
 */
function schedulerOf(ctx, method) {
  const scheduler = ctx.att?.scheduler;
  if (typeof scheduler?.[method] !== 'function') {
    throw new ForceFailure('worker_not_attached');
  }
  return scheduler;
}

/**
 * @param {ForceContext} ctx
 * @param {string} bead_id
 * @returns {Attempt|null}
 */
function latestImplementation(ctx, bead_id) {
  return (
    attemptsOf(ctx.store.snapshot(ctx.workspace), bead_id)
      .filter(isImplementationAttempt)
      .at(-1) ?? null
  );
}

/**
 * What still waits for a person's word on this attempt, or null. An answer
 * that already arrived (`awaiting_user` gone from the Bead) is no question.
 *
 * @param {ForceContext} ctx
 * @param {Attempt} attempt
 * @returns {Promise<string|null>}
 */
async function openQuestion(ctx, attempt) {
  if (ctx.store.humanWaitBlocked(ctx.workspace, attempt.bead_id)) {
    return 'human_wait';
  }
  if (attempt.worker_decision?.outcome?.action === 'ask') {
    return 'worker_question';
  }
  if (
    attempt.continuity?.phase === 'conversation' ||
    attempt.continuity?.question === true
  ) {
    return 'conversation_question';
  }
  if (attempt.interactive?.awaiting_answer === true) {
    return 'window_question';
  }
  const recovery = /** @type {{ reason?: string }|undefined} */ (
    attempt.cause_detail?.recovery
  );
  if (attempt.status === 'waiting' && recovery) {
    return recovery.reason === 'provider' ? null : 'recovery_question';
  }
  if (attempt.status !== 'parked') {
    return null;
  }
  // The answer to a park is the key leaving the Bead. One that never carried
  // the key, or cannot be read, still stands on its question.
  if (!attempt.awaiting_user_present || !ctx.att?.bd) {
    return 'awaiting_user';
  }
  try {
    const waiting = await ctx.att.bd.readMetadata(
      attempt.bead_id,
      'awaiting_user'
    );
    return waiting === null || waiting === undefined ? null : 'awaiting_user';
  } catch {
    return 'awaiting_user';
  }
}

/**
 * Take the person back to the question an attempt stands on. The window that
 * asked it is brought forward and takes a new answer (UI-rkhm); without one,
 * the same-session conversation is opened. Nothing is run and nothing is
 * answered.
 *
 * @param {ForceContext} ctx
 * @param {ForceRun} run
 * @param {Attempt} attempt
 * @param {string} question
 */
async function returnToQuestion(ctx, run, attempt, question) {
  await run.step('returned_to_question', async () => {
    if (question === 'human_wait') {
      // Another session asked it and still shows it; there is no window here
      // to open.
      return { reason: question };
    }
    const { bead_id, attempt_id } = attempt;
    const queue = ctx.store.snapshot(ctx.workspace);
    const kind =
      attempt.continuity?.phase === 'conversation' ? 'session_lane' : 'inquiry';
    const record = queue.interactive_sessions[`${bead_id}:${kind}`];
    if (record && record.settled_at === null) {
      const focused = await schedulerOf(
        ctx,
        'reenterConversation'
      ).reenterConversation(ctx.workspace, {
        bead_id,
        attempt_id,
        kind,
        revision: queue.revision,
        launched_at: record.launched_at,
        beforeFocus: async () => {}
      });
      if (focused) {
        return { reason: question };
      }
    }
    const launcher = ctx.runtime?.directionInquiry;
    if (typeof launcher?.launchForClick !== 'function') {
      throw new ForceFailure('question_window_unavailable');
    }
    const launched = await launcher.launchForClick(
      {
        workspace: ctx.workspace,
        bead_id,
        attempt_id,
        repo: attempt.repo || ctx.workspace,
        awaiting_user: attempt.cause_detail?.awaiting_user ?? null,
        ...(attempt.cause_detail?.recovery
          ? { recovery: attempt.cause_detail.recovery }
          : {})
      },
      async () => {}
    );
    if (!launched?.launched && launched?.session !== 'already_running') {
      throw new ForceFailure(launched?.reason || 'question_window_unavailable');
    }
    return { reason: question };
  });
}

/**
 * Whether this very request already started an attempt, before a restart cut
 * off its answer. The attempt names the request from its first write, so it is
 * found also when the step that started it was never recorded. How that attempt
 * went since is not this request's to repeat.
 *
 * @param {ForceContext} ctx
 * @param {ForceRun} run
 * @returns {Promise<boolean>}
 */
async function startedBefore(ctx, run) {
  const recorded = run.record.steps.some(
    (step) => step.result === 'ok' && typeof step.data?.attempt_id === 'string'
  );
  if (recorded) {
    return true;
  }
  const attempt = attemptsOf(
    ctx.store.snapshot(ctx.workspace),
    /** @type {string} */ (ctx.bead_id)
  ).find((item) => item.force_request === ctx.request.request_id);
  if (!attempt) {
    return false;
  }
  await run.step(
    attempt.resumed_from
      ? `resume:attempt ${attempt.resumed_from}`
      : `start:bead ${attempt.bead_id}`,
    () => ({ data: { attempt_id: attempt.attempt_id } })
  );
  return true;
}

/**
 * The stop this request was first judged on, from its own record. A request
 * run again after a restart answers for that stop alone: the same attempt can
 * have gone on and stopped on something else since.
 *
 * @param {ForceRun} run
 * @returns {{ stop_id: string, stopped: string }|null}
 */
function pinnedStop(run) {
  const data = run.record.steps.find(
    (step) => typeof step.data?.stop_id === 'string'
  )?.data;
  return data
    ? { stop_id: String(data.stop_id), stopped: String(data.stopped) }
    : null;
}

/**
 * Continue the newest attempt of a line now, or take the person back to the
 * question it stands on.
 *
 * @param {ForceContext} ctx
 * @param {ForceRun} run
 * @param {string} attempt_id
 * @returns {Promise<'applied'|'started'>}
 */
async function continueAttempt(ctx, run, attempt_id) {
  if (
    run.record.steps.some(
      (step) => step.result === 'ok' && step.data?.covered === true
    )
  ) {
    return 'applied';
  }
  if (await startedBefore(ctx, run)) {
    return 'started';
  }
  const bead_id = /** @type {string} */ (ctx.bead_id);
  const queue = ctx.store.snapshot(ctx.workspace);
  const pinned = pinnedStop(run);
  if (pinned) {
    if (!queue.attempts[pinned.stopped]) {
      throw new ForceFailure('attempt_not_found');
    }
    await clearDiscard(ctx, run, bead_id);
    return resumeNow(ctx, run, queue.attempts[pinned.stopped], pinned.stop_id);
  }
  // The attempt a person points at may already have been continued. Its newest
  // continuation is the one there is to go on with.
  let current = queue.attempts[attempt_id];
  for (let next = current; next; ) {
    current = next;
    next = /** @type {Attempt} */ (
      Object.values(queue.attempts).find(
        (attempt) => attempt.resumed_from === current.attempt_id
      )
    );
  }
  if (!current) {
    throw new ForceFailure('attempt_not_found');
  }
  // A stop a person may continue asks nothing (UI-npf7 §8): it goes on by the
  // resume its own button calls, which still checks the owner, the work folder,
  // the prerequisites and the original conversation. A conversation already
  // open on it holds the session, so the person is taken there.
  const stop =
    !ctx.store.humanWaitBlocked(ctx.workspace, bead_id) &&
    !(queue.interactive_sessions[`${bead_id}:inquiry`]?.settled_at === null) &&
    humanResumeOf(current, queue);
  if (stop) {
    const { stop_id } = stop;
    // Named before anything is awaited, so what happens meanwhile, a restart
    // included, never turns this request on to another stop.
    await run.step(`stop:attempt ${current.attempt_id}`, () => ({
      data: { stop_id, stopped: current.attempt_id }
    }));
    await clearDiscard(ctx, run, bead_id);
    return resumeNow(ctx, run, current, stop_id);
  }
  const question = await openQuestion(ctx, current);
  if (question !== null) {
    await returnToQuestion(ctx, run, current, question);
    run.note('답하지 않은 질문으로 돌아갔습니다');
    return 'applied';
  }
  if (ctx.request.action === 'resume' && current.quickfix_lane) {
    const covered = ctx.att?.scheduler?.coveredQuickfix?.(
      ctx.workspace,
      current.attempt_id,
      ctx.request.digest
    );
    // A linked success that does not contain this commit is none. The stop
    // goes on below as it did before the link was read.
    const result = covered && (await covered);
    if (result && (result.ok || !result.uncovered)) {
      await run.step(`continue:landing ${bead_id}`, () => {
        if (!result.ok) {
          throw new ForceFailure(result.reason);
        }
        return { data: { covered: true } };
      });
      return 'applied';
    }
  }
  if (current.status === 'running' || current.status === 'pending') {
    run.note('이미 실행 중입니다');
    await run.step(`resume:attempt ${current.attempt_id}`, () => ({
      result: 'skipped',
      reason: 'already_running'
    }));
    return 'applied';
  }
  await clearDiscard(ctx, run, bead_id);
  await clearConversations(ctx, run, bead_id);
  await releaseExternalWait(ctx, run, current);
  return resumeNow(ctx, run, current);
}

/**
 * @param {ForceContext} ctx
 * @param {ForceRun} run
 * @param {Attempt} current
 * @param {string} [stop_id] - The stop a person may continue it from.
 * @returns {Promise<'applied'|'started'>}
 */
async function resumeNow(ctx, run, current, stop_id) {
  /** @type {string|undefined} */
  let pending;
  let already = false;
  await run.step(`resume:attempt ${current.attempt_id}`, async () => {
    const resumed = await schedulerOf(ctx, 'forceResume').forceResume(
      ctx.workspace,
      current.attempt_id,
      ctx.request.request_id,
      ...(stop_id ? [stop_id] : [])
    );
    if (!resumed.ok) {
      throw new ForceFailure(resumed.reason);
    }
    if (resumed.already) {
      already = true;
      return { result: 'skipped', reason: 'already_resumed' };
    }
    pending = resumed.pending;
    return {
      ...(resumed.fresh ? { reason: `started_again:${resumed.fresh}` } : {}),
      data: { attempt_id: resumed.attempt_id }
    };
  });
  if (already) {
    run.note('이미 이어진 작업입니다');
    return 'applied';
  }
  if (!pending) {
    return 'started';
  }
  run.note(
    pending === 'slot_wait'
      ? '재개를 예약했습니다 · 자리가 나면 이어집니다'
      : '재개를 예약했습니다 · 확인되면 이어집니다'
  );
  return 'applied';
}

/**
 * A click in an issue thread names the failed landing of a direct push and
 * nothing else (UI-n22x). It goes on by the very resume of the card's [정리
 * 재시도], which leaves conversations and the seat as they are.
 *
 * @param {ForceContext} ctx
 * @param {ForceRun} run
 */
export async function resumeAttempt(ctx, run) {
  const attempt_id = ctx.request.target.attempt_id ?? '';
  if (!ctx.guard) {
    return continueAttempt(ctx, run, attempt_id);
  }
  ctx.guard.check();
  return continueLanding(
    ctx,
    run,
    ctx.store.snapshot(ctx.workspace).attempts[attempt_id]
  );
}

/**
 * `start`: run a Bead now. Asking for this by name is also what lifts the mark
 * a closed attempt left when nobody could say whether its process is gone
 * (worker-force-api §2). No other way on lifts it: they start nothing in that
 * work folder until this one, or an `end` that confirmed the end.
 *
 * @param {ForceContext} ctx
 * @param {ForceRun} run
 * @returns {Promise<'applied'|'started'>}
 */
export function startSeat(ctx, run) {
  return startBead(ctx, run, { lifts: true });
}

/**
 * Start a Bead. An attempt of it that still stands is continued instead of run
 * beside: two runs of one Bead share one work folder.
 *
 * @param {ForceContext} ctx
 * @param {ForceRun} run
 * @param {{ lifts?: boolean }} [options] - `lifts` when the request may take
 * the unconfirmed process mark away.
 * @returns {Promise<'applied'|'started'>}
 */
async function startBead(ctx, run, { lifts = false } = {}) {
  if (await startedBefore(ctx, run)) {
    return 'started';
  }
  const bead_id = /** @type {string} */ (ctx.bead_id);
  const marks = ctx.store.snapshot(ctx.workspace).process_unconfirmed;
  if (lifts && Object.hasOwn(marks, bead_id)) {
    await run.step(`lift:process_unconfirmed ${bead_id}`, () => {
      ctx.store.clearProcessUnconfirmed(ctx.workspace, bead_id);
    });
  }
  const latest = latestImplementation(ctx, bead_id);
  if (
    latest &&
    [
      'running',
      'pending',
      'paused',
      'parked',
      'waiting',
      'retry_wait'
    ].includes(String(latest.status))
  ) {
    return continueAttempt(ctx, run, latest.attempt_id);
  }
  await clearDiscard(ctx, run, bead_id);
  await run.step(`start:bead ${bead_id}`, async () => {
    const started = await schedulerOf(ctx, 'forceStart').forceStart(
      ctx.workspace,
      bead_id,
      ctx.request.request_id
    );
    if (!started.ok) {
      throw new ForceFailure(started.reason);
    }
    return { data: { attempt_id: started.attempt_id } };
  });
  return 'started';
}

/**
 * @param {ForceContext} ctx
 * @param {ForceRun} run
 */
export async function removeSeat(ctx, run) {
  const bead_id = /** @type {string} */ (ctx.bead_id);
  await clearDiscard(ctx, run, bead_id);
  await run.step(`remove:queue_entry ${bead_id}`, () => {
    const removed = ctx.store.remove(ctx.workspace, {
      bead_id,
      expected_revision: ctx.store.snapshot(ctx.workspace).revision
    });
    if (!removed.ok) {
      return { result: 'skipped', reason: removed.reason ?? 'already_removed' };
    }
    return undefined;
  });
}

/**
 * Go on although the prerequisite is not closed.
 *
 * @param {ForceContext} ctx
 * @param {ForceRun} run
 */
export function skipPrerequisite(ctx, run) {
  return startBead(ctx, run);
}

/**
 * Release a provider hold without waiting for its probe.
 *
 * @param {ForceContext} ctx
 * @param {ForceRun} run
 */
export async function releaseProviderHold(ctx, run) {
  const { runner = '', target_id } = ctx.request.target;
  await run.step(`release:provider_hold ${runner}`, async () => {
    const local =
      target_id === undefined &&
      ctx.store.forceReleaseLocalHold(ctx.workspace, runner).ok;
    const released =
      (await ctx.att?.providerHealth?.forceRelease?.(runner, target_id))
        ?.released ?? 0;
    if (local) {
      await ctx.att?.scheduler?.consumeProviderAutoResume?.(ctx.workspace);
    }
    return local || released > 0
      ? undefined
      : { result: 'skipped', reason: 'already_released' };
  });
}

/**
 * End an external wait and the attempt that stood on it. The remote job is
 * left running.
 *
 * @param {ForceContext} ctx
 * @param {ForceRun} run
 */
export async function endExternalWait(ctx, run) {
  const wait_id = ctx.request.target.wait_id ?? '';
  const bead_id = /** @type {string} */ (ctx.bead_id);
  const owner = ctx.runtime?.externalWaitStore?.get(
    ctx.workspace,
    wait_id
  )?.owner;
  await stopExternalWait(ctx, run, bead_id, wait_id);
  if (
    owner?.kind === 'worker' &&
    ctx.store.snapshot(ctx.workspace).attempts[owner.attempt_id]?.status ===
      'waiting'
  ) {
    await endAttempts(ctx, run, [owner.attempt_id]);
  }
}

/**
 * Go on without waiting for the external job.
 *
 * @param {ForceContext} ctx
 * @param {ForceRun} run
 * @returns {Promise<'applied'|'started'>}
 */
export async function resumeExternalWait(ctx, run) {
  const wait_id = ctx.request.target.wait_id ?? '';
  const record = ctx.runtime?.externalWaitStore?.get(ctx.workspace, wait_id);
  if (record?.owner?.kind === 'worker') {
    return continueAttempt(ctx, run, record.owner.attempt_id);
  }
  if (record?.stage === 'completing') {
    await run.step(`resume:external_wait ${wait_id}`, async () => {
      const resumed = await ctx.runtime.externalWait.resume(
        ctx.workspace,
        wait_id,
        'session'
      );
      if (!resumed?.ok) {
        throw new ForceFailure(resumed?.error || resumed?.reason || 'error');
      }
      return undefined;
    });
    return 'started';
  }
  // A person's own session registered this wait and goes on by itself once
  // the wait is gone; there is no Worker run to start.
  await endExternalWait(ctx, run);
  run.note('세션이 맡은 대기라 실행을 시작하지 않고 대기만 풀었습니다');
  return 'applied';
}
