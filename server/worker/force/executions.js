/**
 * Verification, deployment and job scripts that run right now, and what a
 * forced request does about them (worker-force-api spec §2).
 *
 * @import { Queue, RepoOperation } from '../queue-store.js'
 * @import { ForceContext } from './handler.js'
 * @import { ForceRun } from './run.js'
 */
import { forceExit } from './exits.js';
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
 * The held operations of a repository whose script nobody can say has ended.
 * A forced deployment goes past one on the deploy lock; a verification and a
 * job have nothing that would tell them the script is over, so they wait.
 *
 * @param {any} att
 * @param {Queue} queue
 * @param {string} repo_id
 * @returns {import('./records.js').ForceWaiting[]}
 */
export function unconfirmedExecutions(att, queue, repo_id) {
  const { executionState } = att?.repoOperationCoordinator ?? {};
  return typeof executionState === 'function'
    ? Object.entries(queue.repo_operations)
        .filter(
          ([operation_id, operation]) =>
            operation.repo_id === repo_id &&
            executionState(operation_id) === 'unknown'
        )
        .map(([operation_id, operation]) => ({
          ...executionOf(operation_id, operation),
          unconfirmed: /** @type {const} */ (true)
        }))
    : [];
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
 * What a request may touch: everything of one Bead, one operation, the
 * verification of one Bead's open PR, or — for a run, which needs the
 * repository's one execution slot — the repository.
 *
 * @typedef {{ bead_id: string }|{ operation_id: string }|{ pr_of: string }|{ repo_id: string }} ExecutionScope
 */

/**
 * @param {string} operation_id
 * @param {RepoOperation} operation
 * @param {ExecutionScope} scope
 */
function inScope(operation_id, operation, scope) {
  /** @param {string} bead_id */
  const about = (bead_id) =>
    operation.subjects.some((subject) => subject.bead_id === bead_id);
  if ('bead_id' in scope) {
    return about(scope.bead_id);
  }
  if ('operation_id' in scope) {
    return operation_id === scope.operation_id;
  }
  if ('pr_of' in scope) {
    // PRs with the same candidate tree share one run, whose subjects name only
    // the first of them.
    return (
      operation.kind === 'verify' &&
      operation.verify_stage === 'pre_merge' &&
      (about(scope.pr_of) ||
        Object.hasOwn(operation.pr_verifications ?? {}, scope.pr_of))
    );
  }
  return operation.repo_id === scope.repo_id;
}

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
        inScope(operation_id, operation, scope) &&
        operationLive(att, queue, operation_id)
    )
    .map(([operation_id, operation]) => executionOf(operation_id, operation));
}

/** Cleanup steps that run a script and so need the repository to be free. */
const SCRIPT_STEPS = new Set(['repo_operations', 'post_merge_jobs']);

/**
 * The step a Bead's cleanup stopped at, or goes on from.
 *
 * @param {Queue} queue
 * @param {string} bead_id
 * @returns {string|null}
 */
export function cleanupStepOf(queue, bead_id) {
  return (
    queue.cleanup_failed[bead_id]?.step ??
    queue.pr_wait.find((row) => row.bead_id === bead_id)?.cleanup_cursor ??
    null
  );
}

/**
 * What an exit of the table stands behind here, or null when it waits for
 * nothing. The exit itself and the 강제 조작 창 both read it, so the window
 * offers to end exactly the run the request would wait for.
 *
 * @param {{ att: any, workspace: string, queue: Queue }} where
 * @param {{ kind: string, action: string, bead_id?: string|null, operation_id?: string|null }} about
 * @returns {ExecutionScope|null}
 */
export function executionScope(where, about) {
  const { att, workspace, queue } = where;
  const { kind, action, bead_id, operation_id } = about;
  const bead = { bead_id: bead_id ?? '' };
  const repository = {
    repo_id:
      queue.repo_operations[operation_id ?? '']?.repo_id ??
      att?.repo ??
      workspace
  };
  switch (forceExit(kind, action)?.waits_for) {
    case 'bead':
      return bead;
    case 'operation':
      return { operation_id: operation_id ?? '' };
    case 'repository':
      return repository;
    case 'pre_merge_verify':
      return { pr_of: bead.bead_id };
    case 'cleanup':
      return SCRIPT_STEPS.has(String(cleanupStepOf(queue, bead.bead_id)))
        ? repository
        : bead;
    default:
      return null;
  }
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
 * Stand behind whatever the table says this very request waits for.
 * `operation_id` names the operation the request turned out to mean.
 *
 * @param {ForceContext} ctx
 * @param {ForceRun} run
 * @param {{ operation_id?: string, deploys?: boolean }} [options]
 */
export async function waitForTurn(ctx, run, { operation_id, deploys } = {}) {
  const scope = executionScope(
    {
      att: ctx.att,
      workspace: ctx.workspace,
      queue: ctx.store.snapshot(ctx.workspace)
    },
    {
      kind: ctx.request.target.kind,
      action: ctx.request.action,
      bead_id: ctx.bead_id,
      operation_id
    }
  );
  if (scope) {
    await waitBehindRunning(ctx, run, scope, { deploys });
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
