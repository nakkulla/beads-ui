/**
 * @import {Queue} from './queue-store.js'
 * @import {AdmissionResult} from './admission.js'
 * @import {PlacementStrategy} from '../placement/wire.js'
 * @import {Position} from '../../app/utils/placement/apply.js'
 */
import { registeredPosition } from '../../app/utils/placement/apply.js';
import {
  movablePositions,
  waitingLayout
} from '../../app/utils/placement/compute.js';
import {
  orderLaneByBlocks,
  settleSeats
} from '../../app/utils/placement/lane-order.js';
import { isPlacementStrategy } from '../placement/wire.js';
import { automaticPlan } from './placement-recommend.js';
import { targetKeys } from './queue-actions.js';
import { serialSeats } from './queue-store.js';
import { getWorkerRuntime } from './runtime.js';

export { registeredPosition };

/** @param {ReturnType<typeof waitingLayout>} before
 * @param {{chosen:string[],layout:Record<string,string[]>}} proposal */
export function replanChanges(before, proposal) {
  const proposed_ids = new Set(Object.values(proposal.layout).flat());
  const changed = new Set(proposal.chosen.filter((id) => proposed_ids.has(id)));
  for (const [lane, ids] of Object.entries(before)) {
    for (const [index, id] of ids.entries()) {
      if (proposal.layout[lane]?.[index] !== id) {
        changed.add(id);
      }
    }
  }
  return changed;
}

/**
 * Auto requests have no client-computed steps, moves, binds or preview that
 * could be mistaken for authority. Only the UI may explicitly change strategy.
 *
 * @param {any} body
 * @param {boolean} bundle
 * @param {boolean} [ui]
 */
export function validAutoPosition(body, bundle, ui = false) {
  if (body.auto_position === undefined) {
    return true;
  }
  const ids = bundle ? body.bead_ids : [body.bead_id];
  return (
    body.auto_position === true &&
    Number.isSafeInteger(body.expected_revision) &&
    body.expected_revision >= 0 &&
    Array.isArray(ids) &&
    ids.length > 0 &&
    new Set(ids).size === ids.length &&
    ids.every(
      (id) =>
        typeof id === 'string' &&
        /^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(id) &&
        !Object.hasOwn(Object.prototype, id)
    ) &&
    (bundle ? body.bead_id === undefined : body.bead_ids === undefined) &&
    (body.lane === undefined ||
      (typeof body.lane === 'string' &&
        /^(parallel|s[1-5])$/.test(body.lane))) &&
    (body.index === undefined ||
      (Number.isSafeInteger(body.index) && body.index >= 0)) &&
    body.binds === undefined &&
    body.steps === undefined &&
    body.append_preview === undefined &&
    (body.placement_strategy === undefined ||
      (ui && isPlacementStrategy(body.placement_strategy)))
  );
}

/** @param {AdmissionResult} admission
 * @param {string} id */
export function registrationRefusal(admission, id) {
  const issue = admission.issue;
  if (issue?.id && issue.id !== id) {
    return 'workspace_mismatch';
  }
  if (
    (issue?.status && issue.status !== 'open') ||
    Object.hasOwn(issue?.metadata || {}, 'awaiting_user')
  ) {
    return 'not_eligible';
  }
  return null;
}

/** @param {string} id
 * @param {AdmissionResult} admission */
export function registrationEdges(id, admission) {
  /** @type {{ blocker: string, blockee: string }[]} */
  const edges = [];
  const issue = admission.issue;
  for (const dep of Array.isArray(issue?.dependencies)
    ? issue.dependencies
    : []) {
    if (
      dep?.status !== 'closed' &&
      (dep?.dependency_type || dep?.type) === 'blocks'
    ) {
      edges.push({ blocker: dep.depends_on_id || dep.id, blockee: id });
    }
  }
  for (const dep of Array.isArray(issue?.dependents) ? issue.dependents : []) {
    if (
      dep?.status !== 'closed' &&
      (dep?.dependency_type || dep?.type) === 'blocks'
    ) {
      edges.push({ blocker: id, blockee: dep.issue_id || dep.id });
    }
  }
  return edges;
}

/**
 * Whether the serial lane the recommendation chose still takes the chosen beads
 * in their approved order, with the prerequisites just read. Otherwise they go
 * to the parallel tail instead of being refused (UI-ua50).
 *
 * @param {Queue} queue
 * @param {string} lane
 * @param {string[]} ids
 * @param {{blocker:string,blockee:string}[]} waits
 */
function canSeat(queue, lane, ids, waits) {
  if (lane === 'parallel') {
    return true;
  }
  const seats = serialSeats(queue);
  const { holders, rows } = seats[lane] || { holders: [], rows: [] };
  const settled = settleSeats(
    seats,
    { ...seats, [lane]: { holders, rows: [...rows, ...ids] } },
    ids,
    waits
  );
  return !!settled?.[lane].rows
    .filter((id) => ids.includes(id))
    .every((id, at) => id === ids[at]);
}

/**
 * @param {string} workspace
 * @param {Queue} queue
 * @param {string[]} ids
 * @param {{lane?:string,index?:number,expected_revision:number,placement_strategy?:PlacementStrategy,waits?:{blocker:string,blockee:string}[]}} input
 * @param {ReturnType<typeof import('./queue-store.js').createQueueStore>} [store]
 * @returns {{error:string,conflict:boolean}|{lane:string,index:number,positions:Position[]}}
 */
export function registrationSeats(
  workspace,
  queue,
  ids,
  input,
  store = getWorkerRuntime().queueStore
) {
  const keys = ids.flatMap(targetKeys);
  if (input.placement_strategy !== undefined) {
    keys.push('placement_strategy');
  }
  if (input.lane) {
    keys.push('exists:' + input.lane);
  }
  if (input.index !== undefined) {
    keys.push('lane:' + (input.lane || 'parallel'));
  }
  if (
    !store.actionRevisionMatches(workspace, input.expected_revision, keys) ||
    ids.some(
      (id) =>
        input.expected_revision <= (queue.followup_invalid_through[id] ?? -1) ||
        queue.followup_requests[id]?.state === 'pending'
    )
  ) {
    return { error: 'selection_changed', conflict: true };
  }
  const plan = automaticPlan(workspace, queue, ids, input.placement_strategy);
  const first = plan.order[0];
  const usable =
    first &&
    !plan.blocked &&
    ids.every(
      (id, i) =>
        plan.order[i]?.id === id &&
        !plan.order[i].fallback &&
        plan.order[i].lane === first.lane &&
        plan.order[i].final_index === first.final_index + i
    );
  const lane =
    input.lane ||
    (input.index === undefined &&
    usable &&
    canSeat(queue, first.lane, ids, input.waits || [])
      ? first.lane
      : 'parallel');
  const entries =
    lane === 'parallel'
      ? queue.queue
      : (queue.serial_lanes.find((l) => l.id === lane)?.entries ??
        // The store opens a requested lane in the same write that seats it.
        (input.lane && /^s[1-5]$/.test(input.lane) ? [] : undefined));
  if (!entries || (input.index !== undefined && input.index > entries.length)) {
    return { error: 'lane_invalid', conflict: false };
  }
  const recommended =
    usable && lane === first.lane && input.index === undefined;
  const index =
    input.index ?? (recommended ? first.final_index : entries.length);
  /** @type {Position[]} */
  const positions = ids.map((bead_id, i) => {
    const row = plan.by_id[bead_id];
    const risk =
      plan.merge_risks?.filter((r) => r.a === bead_id || r.b === bead_id) || [];
    const source =
      input.index !== undefined || input.lane
        ? 'specified'
        : recommended
          ? 'recommended'
          : 'fallback';
    const reason =
      recommended || input.index !== undefined
        ? undefined
        : row?.fallback || 'bundle_or_lane_constraint';
    return {
      bead_id,
      lane,
      index: index + i,
      state: 'waiting',
      source,
      ...(reason ? { reason } : {}),
      warnings: [
        ...(row?.warnings || []),
        ...risk,
        ...(reason ? [{ code: 'overlap_unknown' }] : []),
        ...(lane === 'parallel' ? [{ code: 'parallel_execution' }] : [])
      ]
    };
  });
  return { lane, index, positions };
}

/** @param {Queue} queue
 * @param {Position[]} positions */
export function actualPositions(queue, positions) {
  return positions.map((position) => {
    const current = registeredPosition(queue, position.bead_id);
    return { ...position, ...current, source: position.source };
  });
}

/**
 * Validate the new selection separately from advisory recommendations.
 * Every waiting ID must appear once, and a pin must describe a real source
 * seat. The user can exclude an existing row only by pinning that seat.
 *
 * @param {Queue} queue
 * @param {any} payload
 */
export function validReplanSelection(queue, payload) {
  const { chosen, display_order, unchecked, layout, pins } = payload;
  const before = waitingLayout(queue);
  const waiting = new Set(Object.values(before).flat());
  const movable = movablePositions(queue);
  const available = new Set(display_order);
  const excluded = new Set(unchecked);
  if (
    Array.isArray(pins) ||
    Array.isArray(layout) ||
    payload.append_preview !== undefined ||
    payload.binds !== undefined ||
    payload.steps !== undefined ||
    available.size !== display_order.length ||
    excluded.size !== unchecked.length ||
    Object.keys(before).length !== Object.keys(layout).length ||
    Object.keys(before).some(
      (lane) => !Object.hasOwn(layout, lane) || !Array.isArray(layout[lane])
    )
  ) {
    return false;
  }
  const selected = display_order.filter(
    (/** @type {string} */ id) => !excluded.has(id)
  );
  if (
    selected.length !== chosen.length ||
    selected.some(
      (/** @type {string} */ id, /** @type {number} */ i) =>
        chosen[i] !== id ||
        !/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(id) ||
        Object.hasOwn(Object.prototype, id) ||
        registeredPosition(queue, id) ||
        queue.followup_requests[id]?.state === 'pending' ||
        queue.session_handoffs[id]
    )
  ) {
    return false;
  }
  for (const id of unchecked) {
    if (waiting.has(id) ? !Object.hasOwn(pins, id) : !available.has(id)) {
      return false;
    }
  }
  for (const [id, pin] of Object.entries(pins)) {
    if (
      !excluded.has(id) ||
      !Object.hasOwn(movable, id) ||
      pin.index !== movable[id].index ||
      pin.lane !== movable[id].lane ||
      layout[pin.lane]?.[pin.index] !== id
    ) {
      return false;
    }
  }
  const proposed = Object.values(layout).flat();
  const expected = new Set([...waiting, ...chosen]);
  return (
    proposed.length === expected.size &&
    new Set(proposed).size === proposed.length &&
    proposed.every((id) => expected.has(id))
  );
}

/**
 * Why an automatic replan leaves a changed bead out, or null to keep it. Only
 * a new bead must also be an open one this workspace can register.
 *
 * @param {string} id
 * @param {AdmissionResult} admission
 * @param {string[]} chosen
 * @param {Set<string>} available - Candidates this workspace offers now.
 * @returns {string|null}
 */
export function replanDropReason(id, admission, chosen, available) {
  if (!admission.ok) {
    return admission.reason || 'git_error';
  }
  if (!chosen.includes(id)) {
    return null;
  }
  const { issue } = admission;
  return (
    registrationRefusal(admission, id) ||
    (available.has(id) || (issue?.id === id && issue?.status === 'open')
      ? null
      : 'issue_not_open')
  );
}

/**
 * The selection left when the server treats failed beads like unchecked ones.
 * A waiting row the proposal did not move is held too: its admission was never
 * read, so the recalculation must not move it (UI-rj2g).
 *
 * @template {{chosen:string[],unchecked:string[],pins:Record<string,{lane:string,index:number}>}} T
 * @param {Queue} queue
 * @param {T} selection
 * @param {Set<string>} changed - Beads the original proposal seats or moves.
 * @param {ReadonlyMap<string,string>} dropped
 * @returns {T}
 */
export function reduceReplan(queue, selection, changed, dropped) {
  const pins = {
    ...selection.pins,
    ...Object.fromEntries(
      Object.entries(movablePositions(queue)).filter(
        ([id]) => dropped.has(id) || !changed.has(id)
      )
    )
  };
  return {
    ...selection,
    chosen: selection.chosen.filter((id) => !dropped.has(id)),
    unchecked: [
      ...new Set([
        ...selection.unchecked,
        ...selection.chosen.filter((id) => dropped.has(id)),
        ...Object.keys(pins)
      ])
    ],
    pins
  };
}

/**
 * Recheck the destination of every incumbent. Without current material it
 * may stay in its original seat. It cannot move to a third, unselected seat.
 *
 * @param {Queue} queue
 * @param {import('../../app/utils/placement/compute.js').PlacementPlan} plan
 * @param {Record<string,string[]>} proposed
 * @param {{blocker:string, blockee:string}[]} edges
 * @param {{blocker:string, blockee:string}[]} [waits] - Prerequisites read
 * just now. Only the new beads move to follow them.
 */
export function finalizeReplan(queue, plan, proposed, edges, waits = []) {
  const before = waitingLayout(queue);
  const old = new Set(Object.values(before).flat());
  const layout = /** @type {Record<string,string[]>} */ (plan.layout);
  if (
    plan.blocked ||
    Object.keys(layout).some((lane) => !Object.hasOwn(before, lane))
  ) {
    return false;
  }
  const pins = plan.pins || {};
  for (const [lane, ids] of Object.entries(layout)) {
    // Two pinned rows stand where they stood, so this change orders neither.
    const relevant = edges.filter(
      (edge) =>
        !(pins[edge.blocker] && pins[edge.blockee]) &&
        (lane !== 'parallel' ||
          (!old.has(edge.blocker) && !old.has(edge.blockee)))
    );
    const ordered = orderLaneByBlocks(ids, relevant);
    if (ordered.cycle) {
      return false;
    }
    layout[lane] = ordered.order;
  }
  const seats = serialSeats(queue);
  const settled = settleSeats(
    seats,
    Object.fromEntries(
      Object.entries(seats).map(([lane, { holders }]) => [
        lane,
        { holders, rows: layout[lane] || [] }
      ])
    ),
    plan.added || [],
    waits
  );
  // The store refuses what no order of the new beads can settle.
  for (const [lane, { rows }] of Object.entries(settled || {})) {
    if (layout[lane]) {
      layout[lane] = rows;
    }
  }
  for (const [lane, ids] of Object.entries(layout)) {
    for (const [index, id] of ids.entries()) {
      if (
        old.has(id) &&
        proposed[lane]?.[index] !== id &&
        before[
          /** @type {import('../../app/utils/placement/compute.js').PlacementLane} */ (
            lane
          )
        ]?.[index] !== id
      ) {
        return false;
      }
    }
  }
  return (
    (plan.selected || []).every((id) => plan.added?.includes(id)) &&
    Object.entries(pins).every(
      ([id, pin]) => layout[pin.lane]?.[pin.index] === id
    )
  );
}

/** @param {Queue} queue
 * @param {import('../../app/utils/placement/compute.js').PlacementPlan} plan
 * @returns {Position[]} */
export function replanPositions(queue, plan) {
  /** @type {Position[]} */
  const positions = [];
  for (const row of plan.order) {
    const seat = registeredPosition(queue, row.id);
    if (seat) {
      positions.push({
        ...seat,
        source: row.fallback ? 'fallback' : 'recommended',
        ...(row.fallback ? { reason: row.fallback } : {}),
        warnings: [
          ...row.warnings,
          ...(plan.merge_risks || []).filter(
            (risk) => risk.a === row.id || risk.b === row.id
          ),
          ...(row.fallback ? [{ code: 'overlap_unknown' }] : []),
          ...(seat.lane === 'parallel' ? [{ code: 'parallel_execution' }] : [])
        ]
      });
    }
  }
  return positions;
}
