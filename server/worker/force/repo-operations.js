/**
 * Forced exits of repository operations (worker-force-api spec §2, §3): run
 * one again, fix its result, let a Bead go on without it, or end it.
 *
 * The coordinator owns the records and the scripts. This module decides which
 * operation is meant, whose result it is, and what goes on afterwards: a PR
 * row's cleanup, a quick_fix landing, or the merge queue.
 *
 * @import { Attempt, Queue, RepoOperation } from '../queue-store.js'
 * @import { ForceContext } from './handler.js'
 * @import { ForceTarget } from './records.js'
 * @import { ForceRun } from './run.js'
 */
import { isImplementationAttempt } from '../../../app/utils/active-attempts.js';
import { retryTipOf } from '../repo-operation-coordinator.js';
import {
  cleanupStepOf,
  coordinatorOf,
  liveExecutions,
  noteCutDeployment,
  unconfirmedExecutions,
  waitForTurn
} from './executions.js';
import { operationTakes } from './exits.js';
import { forcedLink } from './forced-links.js';
import { prActionsOf, requireLanding } from './pr-rows.js';
import { ForceFailure, ForceQueued, within } from './run.js';
import { attemptsOf, executionGeneration } from './targets.js';

const ENDED_STATES = new Set(['succeeded', 'failed', 'cancelled']);

/** @type {Readonly<Record<RepoOperation['kind'], string>>} */
const CLEANUP_STEP_OF = Object.freeze({
  verify: 'repo_operations',
  deploy: 'repo_operations',
  job: 'post_merge_jobs'
});

/** Where a cleanup stands while its deployment is still ahead of it. */
const UP_TO_DEPLOY = new Set([null, 'base_containment', 'repo_operations']);

/**
 * The record an identifier stands for now: the run a manual request launched,
 * and the end of a retry chain. A request nothing launched has none.
 *
 * @param {Queue} queue
 * @param {string} operation_id
 * @returns {string|null}
 */
export function currentOperation(queue, operation_id) {
  const id = queue.repo_operations[operation_id]
    ? operation_id
    : queue.manual_deploy_requests.find(
        (request) => request.operation_id === operation_id
      )?.execution_id;
  return id && queue.repo_operations[id]
    ? retryTipOf(queue.repo_operations, id)
    : null;
}

/**
 * The attempt whose quick_fix landing stopped at a repository operation, or
 * waits on one.
 *
 * @param {Queue} queue
 * @param {string} bead_id
 * @returns {Attempt|null}
 */
function stoppedLanding(queue, bead_id) {
  const attempt = attemptsOf(queue, bead_id)
    .filter(isImplementationAttempt)
    .at(-1);
  return attempt &&
    ['repo_operations', 'post_merge_jobs'].includes(
      String(attempt.quickfix_landing?.cursor)
    ) &&
    (attempt.status === 'failed' || attempt.status === 'waiting')
    ? attempt
    : null;
}

/**
 * Run a stopped landing again from the step it stopped at.
 *
 * @param {ForceContext} ctx
 * @param {ForceRun} run
 * @param {Attempt} attempt
 * @returns {Promise<'applied'|'started'>}
 */
export async function continueLanding(ctx, run, attempt) {
  const { attempt_id, bead_id } = attempt;
  const landed = await run.step(`continue:landing ${bead_id}`, async () => {
    const scheduler = ctx.att?.scheduler;
    if (typeof scheduler?.resume !== 'function') {
      throw new ForceFailure('worker_not_attached');
    }
    if (attempt.status === 'waiting') {
      // The landing reads the result by itself; this only makes it look now.
      scheduler.observeQuickfixDeployWaits(ctx.workspace);
      return { data: { running: true } };
    }
    if (ctx.guard) {
      ctx.guard.begin();
      // The confirmed answer can race a successful deployment. Adopt it
      // before registering a request that could authorize a fresh run.
      const covered = scheduler.coveredQuickfix?.(
        ctx.workspace,
        attempt_id,
        ctx.request.digest
      );
      const adopted = covered && (await covered);
      if (adopted?.ok) {
        return { data: { running: false } };
      }
      if (adopted && !adopted.uncovered) {
        throw new ForceFailure(adopted.reason);
      }
      // The landing starts its own deployment, which has to name this request.
      ctx.att.landingRequests?.set(bead_id, ctx.request.request_id);
    }
    const resuming = Promise.resolve(
      scheduler.resume(ctx.workspace, attempt_id, {
        job_retry_authorized: true
      })
    );
    if (ctx.guard) {
      const forget = () => ctx.att.landingRequests?.delete(bead_id);
      resuming.then(forget, forget);
    }
    const resumed = await within(resuming, ctx.answer_wait_ms);
    if (resumed && !resumed.ok) {
      throw new ForceFailure(resumed.reason || 'resume_failed');
    }
    return { data: { running: !resumed || !!resumed.pending } };
  });
  return landed.data.running ? 'started' : 'applied';
}

/**
 * Say that a retry goes on without a deployment, because this workspace turned
 * deployment off. The setting holds for a forced request too, so a person who
 * asked for a retry must not read the cleanup as a deployment.
 *
 * Only a cleanup that came past its deployment says it did not deploy. One that
 * still runs behind the answer may fail before that or find the setting
 * changed, so there only what the setting asks for now is said.
 *
 * @param {ForceContext} ctx
 * @param {ForceRun} run
 * @param {string} bead_id
 * @param {{ deploy_opted_out?: boolean }|null} result - Null while it runs.
 * @param {string|null} from - The step it went on from.
 */
async function sayUndeployed(ctx, run, bead_id, result, from) {
  if (result?.deploy_opted_out) {
    await run.step(`run:deploy ${bead_id}`, () => ({
      result: 'skipped',
      reason: 'deploy_opted_out'
    }));
    run.skip('deploy_opted_out');
    run.note('배포를 꺼 둔 저장소라 배포하지 않았습니다');
  } else if (
    result === null &&
    UP_TO_DEPLOY.has(from) &&
    ctx.store.snapshot(ctx.workspace).repo_ops_opt_out.deploy
  ) {
    run.note('배포를 꺼 둔 저장소라 배포 없이 정리합니다');
  }
}

/** How long a click in an issue thread stands behind a cleanup under way. */
const SLOT_WAIT_MS = 30_000;
const SLOT_POLL_MS = 100;

/**
 * Wait for the cleanup or merge the Worker itself runs on a Bead, when the
 * request answers a halt. What that one leaves behind may be another stop, so
 * the halt has to be judged after it and not before.
 *
 * @param {ForceContext} ctx
 * @param {string} bead_id
 */
export async function freeSlot(ctx, bead_id) {
  const { isInFlight } = prActionsOf(ctx);
  for (
    let waited = 0;
    ctx.guard && isInFlight?.(bead_id);
    waited += SLOT_POLL_MS
  ) {
    if (waited >= SLOT_WAIT_MS) {
      throw new ForceFailure('action_in_flight');
    }
    await new Promise((resolve) => setTimeout(resolve, SLOT_POLL_MS));
  }
}

/**
 * Run a merged row's cleanup: past the step whose result was just forced, or
 * the stopped step itself once more when `again`. `prepare` runs inside the
 * cleanup's own place, and the answer waits for it.
 *
 * @param {ForceContext} ctx
 * @param {ForceRun} run
 * @param {string} bead_id
 * @param {{ again?: boolean, prepare?: () => Promise<void> }} [options]
 * @returns {Promise<'applied'|'started'>}
 */
export async function continueCleanup(ctx, run, bead_id, options = {}) {
  await requireLanding(ctx, run, bead_id);
  const from = cleanupStepOf(ctx.store.snapshot(ctx.workspace), bead_id);
  const cleaned = await run.step(
    `${options.again ? 'run' : 'continue'}:cleanup ${bead_id}`,
    async () => {
      await freeSlot(ctx, bead_id);
      // The cleanup takes the slot in this very turn.
      ctx.guard?.begin();
      const { prepare } = options;
      let ready = () => {};
      const prepared = new Promise(
        (/** @type {(value?: any) => void} */ resolve) => {
          ready = resolve;
        }
      );
      const cleaning = prActionsOf(ctx).forceCleanup(bead_id, {
        ...(options.again ? { again: ctx.request.request_id } : {}),
        ...(prepare ? { prepare: () => prepare().then(ready) } : {})
      });
      if (prepare) {
        await Promise.race([prepared, cleaning]);
      }
      const result = await within(cleaning, ctx.answer_wait_ms);
      if (options.again) {
        await sayUndeployed(ctx, run, bead_id, result, from);
      }
      if (result && !result.ok) {
        throw new ForceFailure(
          [result.step, result.reason].filter(Boolean).join(':') ||
            'cleanup_failed'
        );
      }
      return { data: { running: !result || result.pending === true } };
    }
  );
  return cleaned.data.running ? 'started' : 'applied';
}

/**
 * Whether a Bead's merged row is being cleaned up, so that a pass or a skip
 * lets that cleanup go on. Only a merged row has a cleanup to stand in, also
 * when it recorded no merge commit.
 *
 * @param {Queue} queue
 * @param {string} bead_id
 */
function inCleanup(queue, bead_id) {
  const row = queue.pr_wait.find((entry) => entry.bead_id === bead_id);
  return !!row && !!(row.cleanup_cursor || queue.cleanup_failed[bead_id]);
}

/**
 * Let a Bead go on after a pass or a skip, wherever it stood on the result.
 *
 * @param {ForceContext} ctx
 * @param {ForceRun} run
 * @param {string} bead_id
 * @returns {Promise<'applied'|'started'>}
 */
async function goOn(ctx, run, bead_id) {
  const queue = ctx.store.snapshot(ctx.workspace);
  if (inCleanup(queue, bead_id)) {
    return continueCleanup(ctx, run, bead_id);
  }
  const landing = stoppedLanding(queue, bead_id);
  if (landing) {
    return continueLanding(ctx, run, landing);
  }
  // Before the merge the gate reads the result on the queue's next pass.
  void ctx.att?.mergeQueue?.kick?.()?.catch(() => {});
  return 'applied';
}

/**
 * Stop a Bead on a result a person called failed, as on any settled failure.
 *
 * @param {ForceContext} ctx
 * @param {string} bead_id
 * @param {string} operation_id
 */
async function stopOn(ctx, bead_id, operation_id) {
  await ctx.att?.prActions?.stopOnForcedFailure?.(bead_id, operation_id);
  ctx.att?.scheduler?.observeQuickfixDeployWaits?.(ctx.workspace);
}

/**
 * Fix the result of one operation, for one Bead or for everyone on it, and
 * let each Bead go on from there.
 *
 * Each Bead stands for itself. One whose merge cannot be confirmed keeps its
 * link to the real result and is not cleaned up, and one whose cleanup fails
 * holds nobody else back. The request then ends with the first of these
 * failures; the steps name every Bead.
 *
 * @param {ForceContext} ctx
 * @param {ForceRun} run
 * @param {string} operation_id
 * @param {string|null} only - The Bead a Bead-scoped request names.
 * @returns {Promise<'applied'|'started'>}
 */
async function fixResult(ctx, run, operation_id, only) {
  const { action, request_id, actor, reason, skipped_checks } = ctx.request;
  await waitForTurn(ctx, run, { operation_id });
  const queue = ctx.store.snapshot(ctx.workspace);
  const operation = /** @type {RepoOperation} */ (
    queue.repo_operations[operation_id]
  );
  if (!operationTakes(operation, action)) {
    // The Bead went on to another operation while the request waited.
    throw new ForceFailure('action_unknown');
  }
  const affected = operation.subjects
    .map((subject) => subject.bead_id)
    .filter((bead_id) => only === null || bead_id === only);
  const shared = only !== null && operation.subjects.length > affected.length;
  /** @type {Map<string, unknown>} */
  const failures = new Map();
  /**
   * @param {string} bead_id
   * @param {() => Promise<unknown>} work
   */
  const apart = async (bead_id, work) => {
    try {
      await work();
    } catch (error) {
      failures.set(bead_id, error);
    }
  };
  /** @type {Record<string, string>} */
  const merged_shas = {};
  if (action !== 'fail') {
    // Before the result is written, not only before the cleanup: the Worker
    // reads a fixed result by itself, after a restart too, and would clean up
    // on it.
    for (const bead_id of affected) {
      if (inCleanup(queue, bead_id)) {
        await apart(bead_id, async () => {
          const merged_sha = await requireLanding(ctx, run, bead_id);
          if (merged_sha) {
            merged_shas[bead_id] = merged_sha;
          }
        });
      }
    }
  }
  const left_out = [...failures.keys()];
  if (left_out.length > 0 && left_out.length === affected.length) {
    throw failures.get(left_out[0]);
  }
  const fixed = await run.step(
    `${action}:repo_operation ${operation_id}`,
    async () => {
      const result = await coordinatorOf(ctx).forceResult({
        operation_id,
        forced: { request_id, action, actor, reason, skipped_checks },
        ...(shared ? { bead_ids: [only] } : {}),
        except_bead_ids: left_out,
        merged_shas
      });
      if (!result.ok) {
        const [started] = liveExecutions(
          ctx.att,
          ctx.store.snapshot(ctx.workspace),
          { operation_id }
        );
        throw started
          ? new ForceQueued(started)
          : new ForceFailure(result.code);
      }
      const data = { bead_ids: result.bead_ids };
      if (result.already) {
        return { result: 'skipped', reason: 'already_succeeded', data };
      }
      return 'observed_sha' in result
        ? {
            reason: result.observed_sha
              ? `service_commit:${result.observed_sha}`
              : 'service_commit_unconfirmed',
            data: { ...data, observed_sha: result.observed_sha ?? null }
          }
        : { data };
    },
    {
      // A Bead confirmed only after a restart still needs its mark.
      stands: (prior) =>
        affected.every(
          (bead_id) =>
            left_out.includes(bead_id) ||
            /** @type {string[]} */ (prior.data?.bead_ids ?? []).includes(
              bead_id
            )
        )
    }
  );
  if ('observed_sha' in fixed.data) {
    run.note(`서버가 답한 커밋: ${fixed.data.observed_sha || '확인 못 함'}`);
  }
  /** @type {'applied'|'started'} */
  let outcome = 'applied';
  const marked = /** @type {string[]} */ (fixed.data.bead_ids);
  for (const bead_id of marked) {
    await apart(bead_id, async () => {
      await run.step(`${action}:bead ${bead_id}`, async () => {
        if (action === 'fail') {
          await stopOn(ctx, bead_id, operation_id);
        }
      });
      if (action !== 'fail' && (await goOn(ctx, run, bead_id)) === 'started') {
        outcome = 'started';
      }
    });
  }
  const [failed] = failures.values();
  if (failures.size > 0) {
    const handled = marked.filter((bead_id) => !failures.has(bead_id));
    if (handled.length > 0) {
      run.note(`나머지 Bead는 처리했습니다: ${handled.join(', ')}`);
    }
    throw (
      [...failures.values()].find((error) => error instanceof ForceQueued) ??
      failed
    );
  }
  return outcome;
}

/**
 * `pass`, `fail` and `skip` of a whole operation: every Bead on it is listed
 * in the steps.
 *
 * @param {ForceContext} ctx
 * @param {ForceRun} run
 */
export async function fixOperation(ctx, run) {
  const { operation_id = '' } = ctx.request.target;
  const current = currentOperation(
    ctx.store.snapshot(ctx.workspace),
    operation_id
  );
  if (current === null) {
    // A deployment asked for and never launched has no result to fix. Taking
    // the request back is all any of the three can mean.
    return endOperation(ctx, run);
  }
  return fixResult(ctx, run, current, null);
}

/**
 * The operation a request on a Bead or an operation means: the one it names,
 * or the one the Bead waits on or stopped at, or its newest.
 *
 * @param {Queue} queue
 * @param {ForceTarget} target
 * @param {string|null} bead_id
 * @returns {string|null}
 */
export function operationMeant(queue, target, bead_id) {
  const { operation_id } = target;
  if (operation_id) {
    return currentOperation(queue, operation_id);
  }
  if (bead_id === null) {
    return null;
  }
  const stop = queue.cleanup_failed[bead_id];
  const linked = Object.entries(queue.repo_operations)
    .filter(
      ([, operation]) =>
        !operation.superseded_by &&
        operation.subjects.some((subject) => subject.bead_id === bead_id)
    )
    .sort(([, a], [, b]) => b.requested_at - a.requested_at)
    .map(([id]) => id);
  const standing = linked.find(
    (id) => !ENDED_STATES.has(queue.repo_operations[id].state)
  );
  const stopped = [stop?.deploy_operation_id, stop?.verify_operation_id].find(
    (id) => id && queue.repo_operations[id]
  );
  return (
    standing ??
    (stopped ? retryTipOf(queue.repo_operations, stopped) : linked[0]) ??
    null
  );
}

/**
 * `pass`, `fail` and `skip` of one Bead alone. An operation other Beads share
 * keeps its state and their links.
 *
 * @param {ForceContext} ctx
 * @param {ForceRun} run
 */
export async function fixForBead(ctx, run) {
  const bead_id = /** @type {string} */ (ctx.bead_id);
  const { action } = ctx.request;
  const operation_id = operationMeant(
    ctx.store.snapshot(ctx.workspace),
    ctx.request.target,
    bead_id
  );
  if (operation_id !== null) {
    return fixResult(ctx, run, operation_id, bead_id);
  }
  await run.step(`${action}:bead ${bead_id}`, () => ({
    result: 'skipped',
    reason: 'no_repo_operation'
  }));
  return action === 'fail' ? 'applied' : goOn(ctx, run, bead_id);
}

/**
 * End an operation: a waiting one leaves the queue, a running one is ended
 * and its end confirmed.
 *
 * @param {ForceContext} ctx
 * @param {ForceRun} run
 * @returns {Promise<'applied'>}
 */
export async function endOperation(ctx, run) {
  const { operation_id: named = '' } = ctx.request.target;
  const operation_id =
    currentOperation(ctx.store.snapshot(ctx.workspace), named) ?? named;
  const { pin } = ctx.request;
  const ended = await run.step(
    `cancel:repo_operation ${operation_id}`,
    async () => {
      const result = await coordinatorOf(ctx).forceEnd({
        operation_id,
        reason: 'user_request',
        ...(pin?.operation_id === named && pin.generation
          ? { generation: pin.generation }
          : {})
      });
      if (!result.ok) {
        throw new ForceFailure(result.code);
      }
      if (result.state === 'replaced') {
        throw new ForceFailure('target_changed');
      }
      if (result.state === 'already_ended') {
        return { result: 'skipped', reason: 'already_ended' };
      }
      return {
        reason: [result.kind, result.bead_ids.join(', ')]
          .filter(Boolean)
          .join(' · '),
        data: { cut: result.state === 'ended' ? result.kind : null }
      };
    }
  );
  noteCutDeployment(run, String(ended.data.cut ?? ''));
  ctx.att?.scheduler?.observeQuickfixDeployWaits?.(ctx.workspace);
  return 'applied';
}

/**
 * The Bead whose stopped cleanup is what a run of this operation answers, or
 * null when nothing stands on it.
 *
 * @param {Queue} queue
 * @param {RepoOperation} operation
 * @returns {string|null}
 */
function cleanupStoppedOn(queue, operation) {
  if (
    operation.kind === 'deploy' ||
    (operation.state !== 'failed' && operation.state !== 'cancelled') ||
    operation.verify_stage === 'pre_merge'
  ) {
    return null;
  }
  return (
    operation.subjects.find(
      ({ bead_id }) =>
        !forcedLink(
          operation,
          bead_id,
          queue.pr_wait.find((row) => row.bead_id === bead_id)?.merge_sha
        ) &&
        queue.cleanup_failed[bead_id]?.step === CLEANUP_STEP_OF[operation.kind]
    )?.bead_id ?? null
  );
}

/**
 * Start one run of an operation and wait only for its turn.
 *
 * @param {ForceContext} ctx
 * @param {ForceRun} run
 * @param {string} operation_id
 * @returns {Promise<'started'>}
 */
export async function runAgain(ctx, run, operation_id) {
  await run.step(`run:repo_operation ${operation_id}`, async () => {
    const { guard } = ctx;
    const started = await coordinatorOf(ctx).forceRun({
      operation_id,
      request_id: ctx.request.request_id,
      ...(guard ? { begin: guard.begin } : {})
    });
    const queue = ctx.store.snapshot(ctx.workspace);
    if (!started.ok) {
      const repo_id =
        queue.repo_operations[operation_id]?.repo_id ?? ctx.att.repo;
      const blocked = ['repo_operation_running', 'repo_operation_busy'];
      const [blocking] = [
        ...liveExecutions(ctx.att, queue, { repo_id }),
        ...(blocked.includes(started.code)
          ? unconfirmedExecutions(ctx.att, queue, repo_id)
          : [])
      ];
      throw blocking
        ? new ForceQueued(blocking)
        : new ForceFailure(started.code);
    }
    if (started.state === 'waiting') {
      // It has its place and starts by itself. The request follows it only to
      // say when it did.
      const own = queue.repo_operations[started.operation_id];
      throw new ForceQueued({
        operation_id: started.operation_id,
        generation: own ? executionGeneration(own) : 'requested',
        kind: own?.kind ?? 'deploy',
        bead_ids: own?.subjects.map((subject) => subject.bead_id) ?? [],
        own: true
      });
    }
    return {
      reason: `started:${started.operation_id}`,
      data: { operation_id: started.operation_id }
    };
  });
  return 'started';
}

/**
 * `run` of a repository operation, whatever its record says.
 *
 * @param {ForceContext} ctx
 * @param {ForceRun} run
 * @returns {Promise<'applied'|'started'>}
 */
export async function runOperation(ctx, run) {
  const { operation_id: named = '' } = ctx.request.target;
  if (coordinatorOf(ctx).forcedRun(ctx.request.request_id)) {
    // A restart or a wait came between. The run is already there, and may be
    // the very script that is running now.
    return runAgain(ctx, run, named);
  }
  ctx.guard?.check();
  const queue = ctx.store.snapshot(ctx.workspace);
  const operation_id = currentOperation(queue, named) ?? named;
  const operation = queue.repo_operations[operation_id];
  await waitForTurn(ctx, run, {
    operation_id,
    deploys: (operation?.kind ?? 'deploy') === 'deploy'
  });
  const stopped = operation ? cleanupStoppedOn(queue, operation) : null;
  if (stopped !== null) {
    return continueCleanup(ctx, run, stopped, { again: true });
  }
  const landing =
    operation?.kind === 'job' && operation.state !== 'succeeded'
      ? stoppedLanding(queue, operation.subjects[0].bead_id)
      : null;
  if (landing?.quickfix_landing?.cursor === 'post_merge_jobs') {
    return continueLanding(ctx, run, landing);
  }
  return runAgain(ctx, run, operation_id);
}
