/**
 * The queue `place-bundle` mutation body, shared by the WS handler and the
 * HTTP route (UI-blx2 §3.4) — the same shape `queue-place.js` gives `place`.
 *
 * A placement bundle is one 묶음 of the placement plan: at most one lane-less
 * occupant to bind to a serial lane, plus the steps to move or add into it in
 * order. Writing it as ONE store CAS leaves no gap between the steps for a
 * partner or the candidate to start in, and no half-applied bundle.
 *
 * Automatic requests name the approved members only. Both paths share admission → CAS write →
 * admission-record → fanout → tick sequence both entry points must run alike.
 *
 * @import { Queue } from './queue-store.js'
 * @import { AdmissionResult } from './admission.js'
 * @import { PlacementAuthorization } from './authoring-placement.js'
 */
import { debug } from '../logging.js';
import { writePrerequisites } from '../placement/prerequisites.js';
// Import cycle accepted for the same reason `queue-place.js` accepts it: both
// symbols are function declarations called only after both modules load.
import { fanout, laneBlocksEdges } from '../ws/worker-handlers.js';
import { checkWorkerQueueAdmission, tickWorkerQueue } from './attach.js';
import { authoringFailure } from './authoring-placement.js';
import {
  actualPositions,
  registeredPosition,
  registrationEdges,
  registrationRefusal,
  registrationSeats
} from './queue-registration.js';
import { getWorkerRuntime } from './runtime.js';
import { matchesSharedRequest } from './shared-design.js';

const log = debug('worker:queue-place-bundle');

/**
 * @typedef {Object} PlaceBundleInput
 * @property {boolean} [auto_position]
 * @property {number} [index]
 * @property {string} lane - The serial lane (`s1`..`s5`) the bundle seats in.
 * @property {string[]} binds - At most one bead to bind to the lane.
 * @property {Array<{ bead_id: string, index: number }>} steps - The beads to
 * move or add, in order; `index` counts the lane's rows at that moment without
 * the bound bead's own row.
 * @property {import('./request-origin.js').RequestedStep} [requested_step]
 * @property {number} expected_revision
 * @property {(queue: Queue) => boolean} [matches_preview]
 * @property {Queue['placement_strategy']} [placement_strategy]
 * @property {PlacementAuthorization} [authoring]
 * @property {import('./shared-design.js').SharedRequest} [shared_request]
 * @property {string} [shared_placement_id]
 * @property {{group:string,targets:Array<{id:string,revision:string,needs:string[]}>}} [shared_selection]
 */

/**
 * @typedef {Object} PlaceBundleOutcome
 * @property {import('../../app/utils/placement/apply.js').Position[]} [positions]
 * @property {boolean} applied - True when the whole bundle was written.
 * @property {boolean} conflict - True when the revision CAS rejected it.
 * @property {string} [reason] - The store's reason when it refused the bundle
 * for a non-CAS cause (see `queue-store.js` `placeBundle`).
 * @property {string} [admission_reason] - Why admission refused a step bead
 * the bundle would newly add. REPLY-ONLY: nothing is written.
 * @property {string} [bead_id] - The step bead `admission_reason` names.
 * @property {Queue} queue - The snapshot the caller should project.
 */

/**
 * @returns {ReturnType<typeof import('./queue-store.js').createQueueStore>}
 */
function queueStore() {
  return getWorkerRuntime().queueStore;
}

/**
 * Run the server's queue-entry admission for one bead; a thrown check reads
 * as a `git_error` refusal, as in `queue-place.js`.
 *
 * @param {string} workspace_key
 * @param {string} bead_id
 * @returns {Promise<AdmissionResult>}
 */
async function admitBead(workspace_key, bead_id) {
  try {
    return await checkWorkerQueueAdmission(workspace_key, bead_id, true);
  } catch (err) {
    log('admission check failed for %s/%s: %o', workspace_key, bead_id, err);
    return { ok: false, reason: 'git_error' };
  }
}

/**
 * The admission record a placement leaves behind — the non-blocking stale
 * mark (UI-dlim §3.2), else the clearing of a prior refusal. The same rule
 * `queue-place.js` applies after a single placement.
 *
 * @param {string} workspace_key
 * @param {string} bead_id
 * @param {AdmissionResult} admission
 * @returns {import('./queue-store.js').QueueOpResult}
 */
function settleAdmission(workspace_key, bead_id, admission) {
  return admission.stale
    ? queueStore().recordAdmission(workspace_key, {
        bead_id,
        reason: 'spec_review_stale',
        stale: true
      })
    : queueStore().clearAdmission(workspace_key, bead_id);
}

/**
 * Whether a bead stands in a waiting area (parallel or serial) of a snapshot.
 *
 * @param {Queue} queue
 * @param {string} bead_id
 * @returns {boolean}
 */
function isWaiting(queue, bead_id) {
  return (
    queue.queue.some((entry) => entry.bead_id === bead_id) ||
    queue.serial_lanes.some((lane) =>
      lane.entries.some((entry) => entry.bead_id === bead_id)
    )
  );
}

/**
 * The `binds`/`steps` of a `place-bundle` payload, or null when either is not
 * the documented shape: `binds` an array of bead ids, `steps` a non-empty
 * array of `{ bead_id, index }` with an integer index ≥ 0.
 *
 * Both entry points validate their body with this one check.
 *
 * @param {any} payload
 * @returns {{ binds: string[], steps: Array<{ bead_id: string, index: number }> }|null}
 */
export function placeBundleShapeOf(payload) {
  if (payload.auto_position === true && Array.isArray(payload.bead_ids)) {
    return {
      binds: [],
      steps: payload.bead_ids.map(
        (/** @type {string} */ bead_id, /** @type {number} */ index) => ({
          bead_id,
          index
        })
      )
    };
  }
  const binds = payload.binds;
  const steps = payload.steps;
  if (
    !Array.isArray(binds) ||
    !binds.every((id) => typeof id === 'string' && id.length > 0) ||
    !Array.isArray(steps) ||
    steps.length === 0 ||
    !steps.every(
      (step) =>
        step &&
        typeof step.bead_id === 'string' &&
        step.bead_id.length > 0 &&
        Number.isInteger(step.index) &&
        step.index >= 0
    )
  ) {
    return null;
  }
  return {
    binds: [...binds],
    steps: steps.map((step) => ({ bead_id: step.bead_id, index: step.index }))
  };
}

/**
 * Seat one placement bundle in a serial lane, admission-gated for the beads it
 * newly adds and written in ONE revision-checked store mutation.
 *
 * A stale view is refused before any admission work, as a plan placement is.
 * Admission runs only for steps that stand in no waiting area (a `done` row
 * counts as new, exactly as for `place`); moves and the bind are already in
 * the queue or running. Any refusal returns that bead and its reason and
 * writes NOTHING — no refusal record either, since the bundle as a whole is
 * what was refused. On success each added bead's admission is settled the way
 * a single placement settles it, the final snapshot fans out once, and the
 * Worker is kicked once.
 *
 * @param {string} workspace_key
 * @param {PlaceBundleInput} input
 * @returns {Promise<PlaceBundleOutcome>}
 */
export async function placeBundleInQueue(workspace_key, input) {
  const { binds, expected_revision } = input;
  let { lane, steps } = input;
  const before = queueStore().snapshot(workspace_key);
  if (
    !input.auto_position &&
    !queueStore().placementRevisionMatches(workspace_key, expected_revision)
  ) {
    return { applied: false, conflict: true, queue: before };
  }
  /** @type {Array<{ id: string, admission: AdmissionResult }>} */
  const added = [];
  let refusal;
  /** @type {AdmissionResult[]} */
  const checked_steps = [];
  for (const step of steps) {
    const waiting = isWaiting(before, step.bead_id);
    if (waiting && !input.shared_request && !input.auto_position) {
      continue;
    }
    const admission = await admitBead(workspace_key, step.bead_id);
    checked_steps.push(admission);
    if (
      waiting &&
      !input.auto_position &&
      !admission.shared &&
      !admission.reason?.startsWith('shared_spec_')
    ) {
      continue;
    }
    if (
      !admission.ok ||
      (admission.shared && !waiting && admission.issue?.status !== 'open')
    ) {
      refusal = {
        admission_reason: admission.reason || 'git_error',
        bead_id: step.bead_id
      };
      break;
    }
    if (!waiting) {
      added.push({ id: step.bead_id, admission });
    }
  }
  const selection = input.shared_selection;
  if (
    !refusal &&
    (input.shared_request || selection) &&
    ((selection
      ? !checked_steps.every(
          (entry, i) =>
            entry.shared?.group === selection.group &&
            entry.shared.revision === selection.targets[i]?.revision &&
            steps[i].bead_id === selection.targets[i]?.id
        )
      : !matchesSharedRequest(input.shared_request, checked_steps)) ||
      (checked_steps.some((entry) => entry.shared) &&
        (binds.length ||
          checked_steps.length !== steps.length ||
          steps.some(
            (step, index) => index > 0 && step.index <= steps[index - 1].index
          ))))
  ) {
    return {
      applied: false,
      conflict: false,
      reason: 'shared_spec_version',
      queue: before
    };
  }
  const incoming = [...binds, ...steps.map((step) => step.bead_id)];
  const prerequisites = writePrerequisites(
    workspace_key,
    incoming,
    refusal ? 'parallel' : lane
  );
  while (prerequisites.now() === null && (await prerequisites.read())) {
    // Ask again: a bead may have joined a chain meanwhile.
  }
  if (input.authoring) {
    const store = queueStore();
    const checked = store.snapshot(workspace_key);
    const valid = await input.authoring.verify(checked);
    const failure = authoringFailure(
      store,
      workspace_key,
      expected_revision,
      input.authoring.proof.session,
      checked,
      valid,
      input.auto_position
        ? { proof: input.authoring.proof, admissions: checked_steps }
        : undefined
    );
    if (failure) {
      return failure;
    }
  }
  const current = queueStore().snapshot(workspace_key);
  if (refusal) {
    return { applied: false, conflict: false, ...refusal, queue: current };
  }
  // Nothing below waits before the queue write.
  const waits = prerequisites.now();
  if (waits === null) {
    return { applied: false, conflict: true, queue: current };
  }
  if (input.matches_preview && !input.matches_preview(current)) {
    return { applied: false, conflict: true, queue: current };
  }
  /** @type {PlaceBundleOutcome['positions']} */
  let positions;
  if (input.auto_position) {
    const existing = incoming.flatMap(
      (id) => registeredPosition(current, id) || []
    );
    if (
      existing.length === incoming.length &&
      expected_revision >= 0 &&
      expected_revision <= current.revision
    ) {
      return {
        applied: true,
        conflict: false,
        positions: existing,
        queue: current
      };
    }
    if (existing.length || binds.length) {
      return {
        applied: false,
        conflict: true,
        reason: 'bundle_changed',
        queue: current
      };
    }
    for (const [i, admission] of checked_steps.entries()) {
      const reason = registrationRefusal(admission, incoming[i]);
      if (reason) {
        return {
          applied: false,
          conflict: false,
          reason,
          bead_id: incoming[i],
          queue: current
        };
      }
    }
    const choice = registrationSeats(workspace_key, current, incoming, {
      ...input,
      waits
    });
    if ('error' in choice) {
      return {
        applied: false,
        conflict: choice.conflict,
        reason: choice.error,
        queue: current
      };
    }
    lane = choice.lane;
    positions = choice.positions;
    steps = incoming.map((bead_id, i) => ({
      bead_id,
      index: choice.index + i
    }));
  }
  const blocks_edges = laneBlocksEdges(workspace_key, current, lane, incoming);
  for (const { id, admission } of added) {
    blocks_edges.push(...registrationEdges(id, admission));
  }
  for (const target of selection?.targets || []) {
    for (const blocker of target.needs) {
      if (
        !blocks_edges.some(
          (edge) => edge.blocker === blocker && edge.blockee === target.id
        )
      ) {
        blocks_edges.push({ blocker, blockee: target.id });
      }
    }
  }
  const result = queueStore().placeBundle(workspace_key, {
    expected_revision: input.auto_position
      ? current.revision
      : expected_revision,
    auto_position: input.auto_position,
    lane,
    binds,
    steps,
    requested_step: input.requested_step,
    authoring: input.authoring?.proof,
    append_only: !!input.matches_preview && !selection,
    ...(selection ? { shared_placement_id: input.shared_placement_id } : {}),
    placement_strategy: input.placement_strategy,
    blocks_edges,
    waits
  });
  if (!result.ok) {
    return {
      applied: false,
      conflict: result.conflict,
      ...(result.conflict ? {} : { reason: result.reason || 'rejected' }),
      queue: result.queue
    };
  }
  let queue = result.queue;
  for (const entry of added) {
    const settled = settleAdmission(workspace_key, entry.id, entry.admission);
    if (settled.ok) {
      queue = settled.queue;
    }
  }
  fanout(workspace_key, queue);
  Promise.resolve(tickWorkerQueue(workspace_key)).catch((err) => {
    log('worker tick after bundle place failed for %s: %o', workspace_key, err);
  });
  return {
    applied: true,
    conflict: false,
    ...(positions ? { positions: actualPositions(queue, positions) } : {}),
    queue
  };
}
