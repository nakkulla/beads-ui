/**
 * Forced exits of repository operations (worker-force-api spec §2, §3).
 *
 * @import { RepoOperation } from '../queue-store.js'
 * @import { ForceContext } from './handler.js'
 * @import { ForceRun } from './run.js'
 */
import { ForceQueued } from './run.js';
import { executionGeneration } from './targets.js';

/**
 * Whether a script of this operation may be running right now.
 *
 * @param {RepoOperation} operation
 */
export function executing(operation) {
  return (
    (operation.state === 'running' &&
      operation.execution_hold !== 'deployment_unconfirmed') ||
    (operation.state === 'queued' &&
      operation.deploy_launch_requested_at !== undefined)
  );
}

/**
 * Stand behind a verification or deployment script that runs for this Bead.
 *
 * Waiting is the default: two deployments that overlap, or one cut off
 * half-way, can leave the shared server broken. A person who wants it ended
 * says so and names the run (`interrupt` with its `pin`).
 *
 * @param {ForceContext} ctx
 * @param {ForceRun} _run
 * @param {{ bead_id: string }} scope
 */
export async function waitBehindRunning(ctx, _run, scope) {
  const found = Object.entries(
    ctx.store.snapshot(ctx.workspace).repo_operations
  ).find(
    ([, operation]) =>
      executing(operation) &&
      operation.subjects.some((subject) => subject.bead_id === scope.bead_id)
  );
  if (found) {
    const [operation_id, operation] = found;
    throw new ForceQueued({
      operation_id,
      generation: executionGeneration(operation),
      kind: operation.kind,
      bead_ids: operation.subjects.map((subject) => subject.bead_id)
    });
  }
}
