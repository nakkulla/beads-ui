/**
 * Verification, deployment and job scripts that run right now, and what a
 * forced request does about them (worker-force-api spec §2).
 *
 * @import { Queue, RepoOperation } from '../queue-store.js'
 * @import { ForceContext } from './handler.js'
 * @import { ForceRun } from './run.js'
 */
import { ForceFailure, ForceQueued } from './run.js';
import { executionGeneration } from './targets.js';

/** A deployment cut off half-way with nothing to redeploy after it (spec §2). */
const CUT_DEPLOYMENT_NOTE = '배포 중단됨, 서버 상태 확인 필요';

/**
 * The repository operations of this workspace's attachment.
 *
 * @param {ForceContext} ctx
 */
export function coordinatorOf(ctx) {
  const coordinator = ctx.att?.repoOperationCoordinator;
  if (typeof coordinator?.forceResult !== 'function') {
    throw new ForceFailure('worker_not_attached');
  }
  return coordinator;
}

/**
 * Whether a script of this operation may be running right now. The
 * coordinator can ask the process itself; without one only the record speaks.
 *
 * @param {any} att - The workspace attachment, or null.
 * @param {Queue} queue
 * @param {string} operation_id
 * @returns {boolean}
 */
export function operationLive(att, queue, operation_id) {
  const operation = queue.repo_operations[operation_id];
  if (!operation) {
    return false;
  }
  const { executionLive } = att?.repoOperationCoordinator ?? {};
  return typeof executionLive === 'function'
    ? executionLive(operation_id)
    : !operation.execution_hold &&
        (operation.state === 'running' ||
          (operation.state === 'queued' &&
            operation.deploy_launch_requested_at !== undefined));
}

/**
 * @param {string} operation_id
 * @param {RepoOperation} operation
 * @returns {import('./records.js').ForceWaiting}
 */
function executionOf(operation_id, operation) {
  return {
    operation_id,
    generation: executionGeneration(operation),
    kind: operation.kind,
    bead_ids: operation.subjects.map((subject) => subject.bead_id)
  };
}

/**
 * What a request may touch: everything of one Bead, one operation, or — for a
 * run, which needs the repository's one execution slot — the repository.
 *
 * @typedef {{ bead_id: string }|{ operation_id: string }|{ repo_id: string }} ExecutionScope
 */

/**
 * The executions running in a scope, as the pins that name them.
 *
 * @param {any} att
 * @param {Queue} queue
 * @param {ExecutionScope} scope
 */
export function liveExecutions(att, queue, scope) {
  return Object.entries(queue.repo_operations)
    .filter(
      ([operation_id, operation]) =>
        ('bead_id' in scope
          ? operation.subjects.some(
              (subject) => subject.bead_id === scope.bead_id
            )
          : 'operation_id' in scope
            ? operation_id === scope.operation_id
            : operation.repo_id === scope.repo_id) &&
        operationLive(att, queue, operation_id)
    )
    .map(([operation_id, operation]) => executionOf(operation_id, operation));
}

/**
 * Stand behind the script that runs in this scope, or end it when the caller
 * asked for that and named the run.
 *
 * Waiting is the default: two deployments that overlap, or one cut off
 * half-way, can leave the shared server broken. `interrupt` ends the pinned
 * run alone. One that already ended needs nothing, and another run that
 * started meanwhile was never named, so the request stands behind it.
 *
 * @param {ForceContext} ctx
 * @param {ForceRun} run
 * @param {ExecutionScope} scope
 * @param {{ deploys?: boolean }} [options] - `deploys` when this very request
 * deploys next, so a cut deployment is not left half-done.
 */
export async function waitBehindRunning(ctx, run, scope, options = {}) {
  const live = () =>
    liveExecutions(ctx.att, ctx.store.snapshot(ctx.workspace), scope);
  const { pin, interrupt } = ctx.request;
  const name = `interrupt:repo_operation ${pin?.operation_id}`;
  if (
    interrupt &&
    (live().some(
      (execution) =>
        execution.operation_id === pin?.operation_id &&
        execution.generation === pin.generation
    ) ||
      ctx.request.steps.some(
        (step) => step.step === name && step.result !== 'failed'
      ))
  ) {
    const ended = await run.step(name, async () => {
      const result = await coordinatorOf(ctx).forceEnd({
        operation_id: pin?.operation_id,
        generation: pin?.generation,
        reason: 'forced_interrupt'
      });
      if (!result.ok) {
        throw new ForceFailure(result.code);
      }
      return result.state === 'ended'
        ? {
            reason: `${result.kind} · ${result.bead_ids.join(', ')}`,
            data: { cut: result.kind }
          }
        : { result: 'skipped', reason: result.state };
    });
    if (ended.data.cut === 'deploy' && !options.deploys) {
      run.note(CUT_DEPLOYMENT_NOTE);
    }
  }
  const [blocking] = live();
  if (blocking) {
    throw new ForceQueued(blocking);
  }
}

/**
 * @param {ForceRun} run
 * @param {string} kind
 */
export function noteCutDeployment(run, kind) {
  if (kind === 'deploy') {
    run.note(CUT_DEPLOYMENT_NOTE);
  }
}
