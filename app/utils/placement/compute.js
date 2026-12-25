/**
 * Compute waiting-lane placement from a queue snapshot, judgments and the
 * reader's selection. Append simulates the existing place/bundle writes.
 * Replan solves for a final layout shared by the preview and store validation.
 *
 * @import { PlacementRelation, PlacementStrategy } from '../../../server/placement/wire.js'
 */
import {
  REFERENCE_CONFIDENCE,
  placementPairKey,
  placementStrategy,
  projectRelation,
  projectStatuses
} from '../../../server/placement/wire.js';
import { activeBeadIds } from '../active-attempts.js';
import { mutualWait, orderLaneByBlocks, settleSeats } from './lane-order.js';
import { occupancyReader } from './occupancy.js';

/**
 * @typedef {'parallel'|'s1'|'s2'|'s3'|'s4'|'s5'} PlacementLane
 */

/**
 * A relation read from the candidate's side: `c_first` means the candidate
 * must land before the other item, `x_first` the other way round.
 *
 * @typedef {'independent'|'c_first'|'x_first'|'conflict'|'merge_only'|'unknown'} CandidateRelationKind
 */

/**
 * One relation of a candidate, oriented to it.
 *
 * @typedef {Object} RelationLine
 * @property {string} other - The other bead id.
 * @property {'member'|'chosen'|'outside'} side - `member`: a waiting or
 * lane-occupying item; `chosen`: another candidate of this plan; `outside`: a
 * candidate this plan does not place.
 * @property {PlacementLane|null} other_lane - Where a member stands.
 * @property {CandidateRelationKind} relation
 * @property {'fixed'|'jev'} source
 * @property {'blocks'|'file'} [basis]
 * @property {string[]} [overlap]
 * @property {string[]} [shared_files]
 * @property {string} [file_fallback]
 * @property {true} [overlap_guard] - A conflict an overlapping pair's
 * short jev answer decided (UI-lsr4 §3.2).
 * @property {number|null} confidence
 * @property {CandidateRelationKind|null} jev_choice - jev's first choice,
 * candidate-oriented.
 * @property {number|null} judged_at
 * @property {string} [prefer_first] - The bead an adopted jev preference
 * would land first (UI-unf5 §3.3); absent without one.
 * @property {number} [prefer_confidence]
 */

/**
 * Every pair the candidate was compared on, by kind (UI-lsr4 §3.4): `total`
 * counts them all; a constraint with an unplaced candidate counts as
 * `conflict`.
 *
 * @typedef {{ total: number, conflict: number, order: number, independent: number, unknown: number }} PairCounts
 */

/**
 * Why an `uncovered` partner stays where it is (UI-blx2 §3.8):
 * `occupied_other_lane` — it holds another serial lane; `predecessor` — it
 * directly blocks other work; `waits_in_lane` — binding it would make it wait
 * on an item waiting in the lane; `lane_occupied` — the lane already has (or
 * gets) another occupant; `discard_active` — a lane-less occupant whose
 * discard is in flight; `not_holdable` — a lane-less occupant with no
 * unshelved PR wait and no lane-holding implementation attempt (a waiting bead
 * whose review session runs, a session's external PR wait); `no_serial_lane` — the snapshot has no serial
 * lane to move or bind it into.
 *
 * @typedef {'occupied_other_lane'|'predecessor'|'waits_in_lane'|'lane_occupied'|'discard_active'|'not_holdable'|'no_serial_lane'} UncoveredReason
 * @typedef {'order_cycle'|'order_unsatisfiable'|'uncovered'|'blocks_reordered'|'predecessor_parallel'|'concurrent'|'recommended_order'} PlacementWarningCode
 * @typedef {{ code: PlacementWarningCode, other?: string, other_lane?: PlacementLane, reason?: UncoveredReason }} PlacementWarning
 */

/**
 * One step of a bundle (UI-blx2 §3.3): `bind` seats a lane-less occupant as the
 * lane's occupant, `move` takes a waiting partner out of another lane, `place`
 * puts a candidate in.
 *
 * @typedef {Object} BundleStep
 * @property {'bind'|'move'|'place'} kind
 * @property {string} id
 * @property {PlacementLane|null} from_lane - `move`: the lane it waits in.
 * @property {number|null} from_index - `move`: its index there.
 * @property {string|null} from_state - `bind`: what it is doing now
 * (`running`·`paused`·`failed`·`pr_wait`·…).
 * @property {number|null} index - `move`·`place`: the index the store splices
 * it at, counted among the lane's waiting entries at that moment without the
 * bound bead's row; null for `bind`.
 * @property {number|null} final_index - `move`·`place`: its position among the
 * lane's waiting entries after the bundle; null for `bind`.
 * @property {string|null} before - `move`·`place`: the waiting entry right
 * before it then, null at the lane head and for `bind`.
 * @property {number|null} number - `move`·`place`: 1-based apply number, the
 * number drawn; null for `bind`.
 */

/**
 * One bundle of the plan, the unit one send carries.
 *
 * @typedef {Object} PlannedBundle
 * @property {number} bundle - 0-based bundle order.
 * @property {PlacementLane} lane
 * @property {string[]} members - Its candidates, apply order.
 * @property {BundleStep[]} steps - The bind first, then the moves and places
 * in insertion order.
 */

/**
 * One candidate's place in the plan.
 *
 * @typedef {Object} PlannedPlacement
 * @property {string} [fallback] - Why the selected candidate uses the parallel tail.
 * @property {string} id
 * @property {number} number - 1-based apply order among every `move` and
 * `place` step; also the number drawn.
 * @property {number} bundle - 0-based bundle order.
 * @property {PlacementLane} lane
 * @property {number} index - The `worker-queue-place` (or `place-bundle` step)
 * index: where the store splices the entry BEFORE its blocks correction, so
 * the store reproduces `final_index` exactly.
 * @property {number} final_index - Position after the blocks correction, in
 * the lane's waiting entries.
 * @property {string|null} before - The waiting entry right before the
 * candidate after the correction; null at the lane head.
 * @property {RelationLine[]} reasons - Constraint relations that decided the
 * place, plus at most one representative adopted `independent`.
 * @property {RelationLine[]} references - 참고 lines: unadopted jev answers
 * whose first choice is not `independent`, at {@link REFERENCE_CONFIDENCE} or
 * above. Never used for placement.
 * @property {RelationLine[]} outside - Constraint relations with candidates
 * this plan does not place (the "함께 넣으려면 전체 배치안" line).
 * @property {PairCounts} pair_counts
 * @property {PlacementWarning[]} warnings
 * @property {boolean} only_unknown - Every relation of the candidate is a jev
 * answer below the adoption confidence.
 * @property {number|null} judged_at - Latest jev answer time among its
 * relations.
 * @property {BundleStep[]} bundle_steps - Every step of its bundle, the same
 * list on each member: what `[적용]` sends and compares (UI-blx2 §3.7).
 * @property {BundleStep[]} pulled - The `move`·`bind` steps of partners this
 * candidate pulled in, drawn under its row; a partner two members share is
 * drawn under the first in apply order.
 */

/** @typedef {{id:string,other:string,reason:string}} PlacementIssue */

/**
 * @typedef {{a:string,b:string,paths:string[],reason:'merge_only'|'independent'|'unknown'}} MergeRisk
 * @typedef {Object} PlacementPlan
 * @property {boolean} [auto_position]
 * @property {PlacementStrategy} [placement_strategy]
 * @property {PlacementStrategy} [saved_strategy]
 * @property {MergeRisk[]} [merge_risks]
 * @property {'append'|'replan'} [mode]
 * @property {Record<string,{lane:PlacementLane,index:number}>} [user_pins]
 * @property {string[]} [unchecked]
 * @property {string[]} [added]
 * @property {string[]} [selected]
 * @property {string[]} [display_order]
 * @property {boolean} [blocked]
 * @property {boolean} [awaiting_judgments]
 * @property {PlacementIssue[]} [excluded]
 * @property {PlacementIssue[]} [retained]
 * @property {Record<string, PlacementWarning[]>} [pinned_warnings]
 * @property {Record<string,{lane:PlacementLane,index:number}>} [pins]
 * @property {number} revision - The snapshot revision the plan was computed on.
 * @property {PlannedPlacement[]} order - Apply order.
 * @property {PlannedBundle[]} bundles - Apply order.
 * @property {Record<string, PlannedPlacement>} by_id
 * @property {Partial<Record<PlacementLane, string[]>>} layout - Every lane's
 * waiting entries after the whole plan went in, candidates and moved partners
 * included.
 * @property {number} configured_lane_count - The serial lanes the snapshot
 * has.
 * @property {number} lane_count - The serial lanes the plan needs: its highest
 * lane number or the configured count, whichever is larger (UI-lsr4 §3.3).
 */

/**
 * @typedef {Object} PlacementInput
 * @property {PlacementStrategy} [placement_strategy]
 * @property {any} queue - `worker-queue` snapshot (revision, queue,
 * serial_lanes, serial_lane_count, lane_states, pr_wait, merge_shelved,
 * attempts).
 * @property {Record<string, PlacementRelation>|null|undefined} relations -
 * `placement_relations`.
 * @property {string[]} display_order - Candidate ids in the lane's sort order.
 * @property {Record<string, number>} [priority] - Candidate priority (0..4) by
 * id, the base order's first key; an id without a number sorts after 4.
 * @property {'append'|'replan'} [mode]
 * @property {'automatic'} [policy] - Preserve the legacy recommendation policy for callers without a preview.
 * @property {Record<string,{lane:PlacementLane,index:number}>} [pins]
 * @property {Iterable<string>} [foundation]
 * @property {Iterable<string>} chosen - Candidates to place.
 * @property {Iterable<string>} [candidates] - Every placeable candidate; the
 * ones not chosen become `outside` lines. Defaults to the keys of
 * `queue.placement_status`.
 */

/** @type {ReadonlySet<CandidateRelationKind>} */
const CONSTRAINTS = new Set(['c_first', 'x_first', 'conflict']);

/** @type {ReadonlyArray<'s1'|'s2'|'s3'|'s4'|'s5'>} */
const SERIAL_IDS = ['s1', 's2', 's3', 's4', 's5'];

const MUTUAL_WAIT_REASON = '서로 끝나기를 기다리는 배치가 됩니다';

/**
 * @param {unknown} value
 * @returns {Record<string, any>}
 */
function objectOf(value) {
  return value && typeof value === 'object'
    ? /** @type {Record<string, any>} */ (value)
    : {};
}

/**
 * @param {unknown} entries
 * @returns {string[]}
 */
function idsOf(entries) {
  return (Array.isArray(entries) ? entries : [])
    .map((/** @type {any} */ entry) => entry && entry.bead_id)
    .filter(
      (/** @type {unknown} */ id) => typeof id === 'string' && id.length > 0
    );
}

/**
 * Orient a small-id relation kind to the candidate `c`.
 *
 * @param {string|null} kind
 * @param {boolean} c_is_a
 * @returns {CandidateRelationKind|null}
 */
function orient(kind, c_is_a) {
  if (kind === 'a_first') {
    return c_is_a ? 'c_first' : 'x_first';
  }
  if (kind === 'b_first') {
    return c_is_a ? 'x_first' : 'c_first';
  }
  if (
    kind === 'independent' ||
    kind === 'conflict' ||
    kind === 'merge_only' ||
    kind === 'unknown'
  ) {
    return kind;
  }
  return null;
}

/**
 * The bead an adopted preference of a wire relation lands first, or null
 * without one. The server adopts (UI-unf5 §3.3); `prefer` names `a` or `b`.
 *
 * @param {PlacementRelation|undefined} raw
 * @returns {string|null}
 */
function preferredOf(raw) {
  if (!raw || typeof raw !== 'object') {
    return null;
  }
  if (raw.prefer === 'a') {
    return raw.a;
  }
  if (raw.prefer === 'b') {
    return raw.b;
  }
  return null;
}

/**
 * Whether an adopted preference lands `x` before `y`.
 *
 * @param {Record<string, PlacementRelation>} relations
 * @param {string} x
 * @param {string} y
 * @returns {boolean}
 */
function prefersFirst(relations, x, y) {
  return x !== y && preferredOf(relations[placementPairKey(x, y)]) === x;
}

/**
 * The relation between the candidate and another bead, oriented to the
 * candidate, or null when the wire carries none.
 *
 * @param {Record<string, PlacementRelation>} relations
 * @param {string} c
 * @param {string} x
 * @returns {Omit<RelationLine, 'side'|'other_lane'>|null}
 */
function relationBetween(relations, c, x) {
  const raw = relations[placementPairKey(c, x)];
  if (!raw || typeof raw !== 'object') {
    return null;
  }
  const c_is_a = raw.a === c;
  const relation = orient(raw.relation, c_is_a);
  if (relation === null) {
    return null;
  }
  const prefer_first = preferredOf(raw);
  return {
    other: x,
    relation,
    source: raw.source === 'fixed' ? 'fixed' : 'jev',
    ...(raw.basis ? { basis: raw.basis } : {}),
    ...(raw.shared_files ? { shared_files: raw.shared_files } : {}),
    ...(raw.file_fallback ? { file_fallback: raw.file_fallback } : {}),
    ...(Array.isArray(raw.overlap) ? { overlap: raw.overlap } : {}),
    ...(raw.overlap_guard === true ? { overlap_guard: true } : {}),
    confidence: typeof raw.confidence === 'number' ? raw.confidence : null,
    jev_choice: orient(raw.jev_choice, c_is_a),
    judged_at: typeof raw.judged_at === 'number' ? raw.judged_at : null,
    ...(prefer_first !== null && typeof raw.prefer_confidence === 'number'
      ? { prefer_first, prefer_confidence: raw.prefer_confidence }
      : {})
  };
}

/**
 * The configured serial lanes, in number order (the `[↴ 대기로]` menu's rule:
 * `serial_lane_count` bounds `serial_lanes`).
 *
 * @param {Record<string, any>} queue
 * @returns {Array<{ id: 's1'|'s2'|'s3'|'s4'|'s5', entries: string[] }>}
 */
function serialLanesOf(queue) {
  const count =
    typeof queue.serial_lane_count === 'number' &&
    Number.isInteger(queue.serial_lane_count) &&
    queue.serial_lane_count > 0
      ? Math.min(queue.serial_lane_count, 5)
      : 0;
  /** @type {Array<{ id: 's1'|'s2'|'s3'|'s4'|'s5', entries: string[] }>} */
  const lanes = [];
  for (const lane of Array.isArray(queue.serial_lanes)
    ? queue.serial_lanes
    : []) {
    if (lanes.length >= count) {
      break;
    }
    if (
      lane &&
      typeof lane.id === 'string' &&
      SERIAL_IDS.includes(/** @type {any} */ (lane.id)) &&
      Array.isArray(lane.entries)
    ) {
      lanes.push({
        id: /** @type {'s1'|'s2'|'s3'|'s4'|'s5'} */ (lane.id),
        entries: idsOf(lane.entries)
      });
    }
  }
  return lanes;
}

/** @param {any} snapshot */
export function waitingLayout(snapshot) {
  const queue = objectOf(snapshot);
  return /** @type {Partial<Record<PlacementLane,string[]>>} */ (
    Object.fromEntries([
      ['parallel', idsOf(queue.queue)],
      ...serialLanesOf(queue).map((l) => [l.id, l.entries])
    ])
  );
}

/** @param {any} snapshot */
export function movablePositions(snapshot) {
  const queue = objectOf(snapshot);
  const done = new Map(
    (queue.done || []).map((/** @type {any} */ row) => [
      row.bead_id,
      row.added_at
    ])
  );
  const occupancy = occupancyReader(queue, done);
  /** @type {Record<string,{lane:PlacementLane,index:number}>} */
  const result = {};
  for (const [lane, ids] of Object.entries(waitingLayout(queue))) {
    ids.forEach((id, index) => {
      if (!occupancy(id).occupant) {
        result[id] = { lane: /** @type {PlacementLane} */ (lane), index };
      }
    });
  }
  return result;
}

/**
 * The number of a serial lane id, 0 for the parallel lane.
 *
 * @param {PlacementLane} lane
 * @returns {number}
 */
export function serialLaneNumber(lane) {
  return lane === 'parallel' ? 0 : Number(lane.slice(1));
}

/**
 * Count every compared pair of a candidate by kind.
 *
 * @param {RelationLine[]} lines
 * @returns {PairCounts}
 */
function pairCountsOf(lines) {
  /** @type {PairCounts} */
  const counts = {
    total: lines.length,
    conflict: 0,
    order: 0,
    independent: 0,
    unknown: 0
  };
  for (const line of lines) {
    if (
      line.relation === 'conflict' ||
      (line.side === 'outside' && CONSTRAINTS.has(line.relation))
    ) {
      counts.conflict += 1;
    } else if (line.relation === 'c_first' || line.relation === 'x_first') {
      counts.order += 1;
    } else if (
      line.relation === 'independent' ||
      line.relation === 'merge_only'
    ) {
      counts.independent += 1;
    } else {
      counts.unknown += 1;
    }
  }
  return counts;
}

/**
 * Display rank of a candidate: its place in the sort order, ids the order does
 * not name after it in id order.
 *
 * @param {string[]} display_order
 * @returns {(a: string, b: string) => number}
 */
function byDisplay(display_order) {
  const rank = new Map(display_order.map((id, index) => [id, index]));
  return (a, b) => {
    const ra = rank.has(a) ? Number(rank.get(a)) : Number.MAX_SAFE_INTEGER;
    const rb = rank.has(b) ? Number(rank.get(b)) : Number.MAX_SAFE_INTEGER;
    if (ra !== rb) {
      return ra - rb;
    }
    return a < b ? -1 : a > b ? 1 : 0;
  };
}

/**
 * Base rank of a candidate (UI-unf5 §3.1): priority ascending — an id without
 * a 0..4 priority after 4 — then foundation, display rank and id.
 *
 * @param {string[]} display_order
 * @param {Record<string, number>} priority
 * @param {Set<string>} foundation
 * @returns {(a: string, b: string) => number}
 */
function byBase(display_order, priority, foundation) {
  const display = byDisplay(display_order);
  /**
   * @param {string} id
   * @returns {number}
   */
  const level = (id) => {
    const value = Object.hasOwn(priority, id) ? priority[id] : null;
    return Number.isInteger(value) && Number(value) >= 0 && Number(value) <= 4
      ? Number(value)
      : 5;
  };
  return (a, b) =>
    level(a) - level(b) ||
    Number(foundation.has(b)) - Number(foundation.has(a)) ||
    display(a, b);
}

/**
 * The units `start` reaches over both edge kinds, inside `live` only.
 *
 * @param {number} start
 * @param {number[]} live
 * @param {boolean[][]} must
 * @param {boolean[][]} prefer
 * @returns {Set<number>}
 */
function reachableFrom(start, live, must, prefer) {
  const seen = new Set([start]);
  const stack = [start];
  while (stack.length > 0) {
    const from = /** @type {number} */ (stack.pop());
    for (const to of live) {
      if (!seen.has(to) && (must[from][to] || prefer[from][to])) {
        seen.add(to);
        stack.push(to);
      }
    }
  }
  return seen;
}

/**
 * Greedy topological order under mandatory and preferred edges (UI-unf5
 * §3.5). Every step looks only at the units still left (R) and the edges
 * inside R: of the units with no mandatory predecessor in R, the first by tie
 * key with no preferred predecessor in R goes next. When every such unit has
 * one, the preferences run in a cycle; then a unit qualifies when each of its
 * preferred predecessors in R shares its strongly connected component (both
 * edge kinds, inside R), so only the preferences inside the cycle are dropped
 * and one coming in from outside it still holds. Without a mandatory cycle in
 * R such a unit always exists — a mandatory source of a component nothing
 * else in R reaches. A mandatory cycle in R breaks the same way, one unit at
 * a time: the first by tie key with no mandatory predecessor in R, else the
 * first of R by tie key, and `cycle` reports it. Keeping the units already
 * chosen, rather than starting over in tie-key order, is what keeps the
 * prefix property below on a cycle too.
 *
 * Each choice depends on R and the edges inside it only, so dropping a prefix
 * of the order and sorting the rest again gives the rest of the order —
 * `[전체 적용]` recomputes on each reply and relies on it (§3.8).
 *
 * A preference between two units a mandatory edge already relates is dropped:
 * mandatory order decides that pair, and a contradicting preference must not
 * pull an unrelated unit into a cycle with it.
 *
 * @template T
 * @param {T[]} units - In tie-key order.
 * @param {(u: T, v: T) => boolean} mustBefore - `u` must land before `v`.
 * @param {(u: T, v: T) => boolean} preferBefore - `u` is better landed before
 * `v`.
 * @returns {{ order: T[], cycle: boolean }}
 */
function softOrder(units, mustBefore, preferBefore) {
  /** @type {boolean[][]} */
  const must = units.map((u, i) =>
    units.map((v, j) => i !== j && mustBefore(u, v))
  );
  /** @type {boolean[][]} */
  const prefer = units.map((u, i) =>
    units.map(
      (v, j) => i !== j && !must[i][j] && !must[j][i] && preferBefore(u, v)
    )
  );
  /** @type {number[]} */
  let rest = units.map((_, i) => i);
  /** @type {T[]} */
  const order = [];
  let cycle = false;
  while (rest.length > 0) {
    const live = rest;
    const possible = live.filter((j) => !live.some((i) => must[i][j]));
    let next = possible.find((j) => !live.some((i) => prefer[i][j]));
    if (next === undefined) {
      next = possible.find((j) => {
        const back = reachableFrom(j, live, must, prefer);
        return live.every((i) => !prefer[i][j] || back.has(i));
      });
    }
    if (next === undefined) {
      cycle = true;
      next = possible.length > 0 ? possible[0] : live[0];
    }
    const chosen = next;
    order.push(units[chosen]);
    rest = live.filter((i) => i !== chosen);
  }
  return { order, cycle };
}

/**
 * Compute the placement plan.
 *
 * @param {PlacementInput} input
 * @returns {PlacementPlan}
 */
export function computePlacement(input) {
  const strategy =
    input.placement_strategy ||
    placementStrategy(input.queue?.placement_strategy);
  const selection = {
    ...input,
    placement_strategy: strategy,
    relations: Object.fromEntries(
      Object.entries(input.relations || {})
        .filter(([, raw]) => !!raw)
        .map(([key, raw]) => [key, projectRelation(raw, strategy)])
    ),
    chosen: [...input.chosen],
    candidates: input.candidates && [...input.candidates],
    foundation: input.foundation && [...input.foundation]
  };
  /** @type {PlacementIssue[]} */
  const retained = [];
  /** @type {PlacementIssue[]} */
  const omitted = [];
  for (;;) {
    const result = computePass(selection, retained, omitted);
    if ('layout' in result) {
      return result;
    }
    // Each retry fixes or removes one member, then plans its partners afresh.
    (result.waiting ? retained : omitted).push(result.issue);
  }
}

/**
 * A recommendation can choose a seat only for the selected candidates. Run
 * the planner with the usable subset first, then append the rest in the
 * caller's order. Unjudged waiting rows stay pinned during a full replan.
 *
 * @param {PlacementInput} input
 * @param {string} [failure]
 * @returns {PlacementPlan}
 */
export function registrationPlan(input, failure) {
  const { queue, mode } = input;
  const strategy =
    input.placement_strategy || placementStrategy(queue.placement_strategy);
  const chosen = [...new Set(input.chosen)];
  const statuses = projectStatuses(queue.placement_status, strategy);
  const waiting = projectStatuses(queue.placement_waiting_status, strategy);
  /** @param {string|undefined} state */
  const ready = (state) =>
    ['ready', 'fixed_only', 'no_counterpart'].includes(state || '');
  const pins = { ...input.pins };
  if (mode === 'replan') {
    for (const [id, position] of Object.entries(movablePositions(queue))) {
      if (!ready(waiting[id]?.state)) {
        pins[id] = position;
      }
    }
  }
  const usable = chosen.filter((id) => ready(statuses[id]?.state));
  const plan = computePlacement({
    ...input,
    pins,
    chosen: usable,
    placement_strategy: strategy
  });
  const unsupported = plan.order.filter(
    (row) =>
      usable.includes(row.id) &&
      (serialLaneNumber(row.lane) > plan.configured_lane_count ||
        (mode !== 'replan' &&
          row.bundle_steps.some((step) => step.kind !== 'place')))
  );
  if (unsupported.length) {
    const omitted = new Set(unsupported.map((row) => row.id));
    return registrationPlan(
      {
        ...input,
        queue: {
          ...queue,
          placement_status: Object.fromEntries(
            Object.entries(statuses).filter(([id]) => !omitted.has(id))
          )
        },
        chosen
      },
      'lane_or_move_required'
    );
  }
  plan.user_pins = input.pins || {};
  plan.auto_position = queue.auto_position === true;
  plan.selected = chosen;
  const parallel = plan.layout.parallel || [];
  const seated = new Set(Object.values(plan.layout).flat());
  const active = new Set([
    ...idsOf(queue.pr_wait),
    ...activeBeadIds(objectOf(queue.attempts), new Map())
  ]);
  for (const id of chosen) {
    if (seated.has(id) || active.has(id)) {
      continue;
    }
    const index = parallel.length;
    const before = parallel[index - 1] ?? null;
    const number = plan.order.length + 1;
    const bundle = plan.bundles.length;
    /** @type {BundleStep[]} */
    const steps = [
      {
        kind: 'place',
        id,
        from_lane: null,
        from_index: null,
        from_state: null,
        index,
        final_index: index,
        before,
        number
      }
    ];
    /** @type {PlannedPlacement} */
    const row = {
      id,
      number,
      bundle,
      lane: 'parallel',
      index,
      final_index: index,
      before,
      reasons: [],
      references: [],
      outside: [],
      pulled: [],
      warnings: [],
      pair_counts: {
        total: 0,
        conflict: 0,
        order: 0,
        independent: 0,
        unknown: 0
      },
      only_unknown: true,
      judged_at: null,
      bundle_steps: steps,
      fallback:
        statuses[id]?.reason ||
        (ready(statuses[id]?.state)
          ? 'no_placeable_candidate'
          : statuses[id]?.state) ||
        failure ||
        (queue.placement_status
          ? 'candidate_missing'
          : 'placement_service_missing')
    };
    plan.bundles.push({ bundle, lane: 'parallel', members: [id], steps });
    plan.by_id[id] = row;
    plan.order.push(row);
    plan.added?.push(id);
    parallel.push(id);
  }
  plan.layout.parallel = parallel;
  return plan;
}

/**
 * @param {PlacementInput} input
 * @param {PlacementIssue[]} retained
 * @param {PlacementIssue[]} omitted
 * @returns {PlacementPlan|{waiting:boolean,issue:PlacementIssue}}
 */
function computePass(input, retained, omitted) {
  const preview = input.policy !== 'automatic';
  const queue = objectOf(input.queue);
  const relations = /** @type {Record<string, PlacementRelation>} */ (
    objectOf(input.relations)
  );
  // The simulated waiting lanes and the lane occupants (which stand before
  // every waiting entry of their lane: they already run or wait on a PR).
  /** @type {Map<PlacementLane, string[]>} */
  const lanes = new Map([['parallel', idsOf(queue.queue)]]);
  /** @type {Map<string, PlacementLane>} */
  const occupant_lane = new Map();
  const serial = serialLanesOf(queue);
  const lane_states = objectOf(queue.lane_states);
  for (const lane of serial) {
    lanes.set(lane.id, [...lane.entries]);
    const occupied = objectOf(lane_states[lane.id]).occupied_by;
    for (const id of Array.isArray(occupied) ? occupied : []) {
      if (typeof id === 'string') {
        occupant_lane.set(id, lane.id);
      }
    }
  }
  // Occupants of lanes beyond the configured count (`hidden` lane states) weigh
  // only on which new lane opens; everything else reads them where it reads
  // any other running bead.
  /** @type {Map<PlacementLane, number>} */
  const hidden_load = new Map();
  for (const id of SERIAL_IDS) {
    const state = objectOf(lane_states[id]);
    if (state.hidden !== true || serial.some((lane) => lane.id === id)) {
      continue;
    }
    const occupied = Array.isArray(state.occupied_by) ? state.occupied_by : [];
    hidden_load.set(
      id,
      occupied.filter((/** @type {unknown} */ x) => typeof x === 'string')
        .length
    );
  }
  /** @type {Map<string, number>} */
  const done_at_by_bead = new Map();
  for (const entry of Array.isArray(queue.done) ? queue.done : []) {
    if (
      entry &&
      typeof entry.bead_id === 'string' &&
      typeof entry.added_at === 'number'
    ) {
      done_at_by_bead.set(entry.bead_id, entry.added_at);
    }
  }
  // The server's comparison set (`placementFor`): the 실행중 winners of
  // `activeAttemptStates` and the `pr_wait` entries not shelved — a shelved
  // entry (`merge_shelved`) holds no lane, so it constrains nothing. One
  // without a serial lane occupancy stands in the parallel lane.
  const shelved = objectOf(queue.merge_shelved);
  for (const id of [
    ...idsOf(queue.pr_wait).filter((id) => !Object.hasOwn(shelved, id)),
    ...activeBeadIds(objectOf(queue.attempts), done_at_by_bead)
  ]) {
    if (!occupant_lane.has(id)) {
      occupant_lane.set(id, 'parallel');
    }
  }
  // Active lineages can retain waiting rows. Their positions are immutable.
  const occupancy = occupancyReader(queue, done_at_by_bead);

  /**
   * Whether a bead occupies a lane now: the store's step refusal, or a bind
   * an earlier bundle of this plan made.
   *
   * @param {string} id
   * @returns {boolean}
   */
  const isOccupant = (id) => occupant_lane.has(id) || occupancy(id).occupant;

  /**
   * The serial lane an occupant holds now, or null for a lane-less one.
   *
   * @param {string} id
   * @returns {PlacementLane|null}
   */
  const heldLaneOf = (id) => {
    const at = occupant_lane.get(id);
    if (at && at !== 'parallel') {
      return at;
    }
    return /** @type {PlacementLane|null} */ (occupancy(id).held_lane);
  };

  /**
   * Where a bead stands now: its lane and its index among that lane's waiting
   * entries; -1 for an occupant. The members are the server's comparison set
   * — waiting rows and `occupant_lane` — and occupancy is read before the
   * waiting arrays (UI-blx2 §3.1): a Worker-started run, a latest failure or a
   * `retry_wait` keeps its waiting row and is still an occupant.
   *
   * @param {string} id
   * @returns {{ lane: PlacementLane, index: number }|null}
   */
  const locate = (id) => {
    /** @type {{ lane: PlacementLane, index: number }|null} */
    let waiting = null;
    for (const [lane, entries] of lanes) {
      const index = entries.indexOf(id);
      if (index >= 0) {
        waiting = { lane, index };
        break;
      }
    }
    if (occupant_lane.has(id) || (waiting !== null && isOccupant(id))) {
      return { lane: heldLaneOf(id) || 'parallel', index: -1 };
    }
    return waiting;
  };

  const mode = input.mode || 'append';
  const original = new Map(lanes);
  const waiting = [...lanes.values()].flat();
  const compare = byBase(
    [...new Set([...input.display_order, ...waiting])],
    { ...input.priority, ...queue.placement_priority },
    new Set(input.foundation || queue.placement_foundation || [])
  );
  const user_pins = input.pins || {};
  const pins = { ...user_pins };
  const excluded = [...omitted];
  const retained_ids = new Set(retained.map(({ id }) => id));
  const omitted_ids = new Set(omitted.map(({ id }) => id));
  let blocked = false;
  for (const [lane, entries] of lanes) {
    entries.forEach((id, index) => {
      if (mode === 'append' || isOccupant(id) || retained_ids.has(id)) {
        pins[id] = { lane, index };
      }
    });
  }
  const movable = waiting.filter((id) => !Object.hasOwn(pins, id));
  const chosen = [...new Set([...movable, ...input.chosen])]
    .filter(
      (id) =>
        !isOccupant(id) && !Object.hasOwn(pins, id) && !omitted_ids.has(id)
    )
    .sort(compare);
  const chosen_set = new Set(chosen);
  const candidates = new Set(
    input.candidates || Object.keys(objectOf(queue.placement_status))
  );
  for (const id of waiting) {
    candidates.delete(id);
  }
  /** @type {Map<string, RelationLine[]>} */
  const lines_by_candidate = new Map();
  for (const c of chosen) {
    /** @type {RelationLine[]} */
    const lines = [];
    for (const key of Object.keys(relations)) {
      const raw = relations[key];
      if (!raw || (raw.a !== c && raw.b !== c)) {
        continue;
      }
      const x = raw.a === c ? raw.b : raw.a;
      const line = relationBetween(relations, c, x);
      if (!line) {
        continue;
      }
      if (chosen_set.has(x)) {
        lines.push({ ...line, side: 'chosen', other_lane: null });
      } else if (candidates.has(x)) {
        lines.push({ ...line, side: 'outside', other_lane: null });
      } else {
        const at = locate(x);
        if (at) {
          lines.push({ ...line, side: 'member', other_lane: at.lane });
        }
      }
    }
    lines.sort((p, q) => (p.other < q.other ? -1 : p.other > q.other ? 1 : 0));
    lines_by_candidate.set(c, lines);
  }

  /**
   * @param {string} c
   * @param {string} x
   * @returns {CandidateRelationKind|null}
   */
  const kindOf = (c, x) => relationBetween(relations, c, x)?.relation ?? null;

  /**
   * @param {string} first
   * @param {string} next
   */
  const blocksBefore = (first, next) => {
    const line = relationBetween(relations, first, next);
    return (
      line?.basis === 'blocks' &&
      (line.relation === 'c_first' || line.relation === 'conflict')
    );
  };
  /**
   * @param {string} first
   * @param {string} next
   */
  const recommendsBefore = (first, next) => {
    const kind = kindOf(first, next);
    return (
      kind === 'c_first' ||
      (kind !== 'x_first' && prefersFirst(relations, first, next))
    );
  };

  // Every required order of the wire, as waits outside this queue's lanes. The
  // server follows them through other repositories (UI-ua50).
  const waits = Object.values(relations)
    .filter((raw) => raw?.basis === 'blocks')
    .flatMap(({ a, b, relation }) => [
      ...(relation === 'a_first' || relation === 'conflict'
        ? [{ blocker: a, blockee: b }]
        : []),
      ...(relation === 'b_first' || relation === 'conflict'
        ? [{ blocker: b, blockee: a }]
        : [])
    ]);
  /** @param {Map<PlacementLane, string[]>} rows_by_lane */
  const seatsOf = (rows_by_lane) =>
    Object.fromEntries(
      SERIAL_IDS.map((id) => {
        const occupied = objectOf(lane_states[id]).occupied_by;
        return [
          id,
          {
            holders: Array.isArray(occupied) ? occupied : [],
            rows: rows_by_lane.get(id) || []
          }
        ];
      })
    );
  /**
   * A bundle's order behind the rows of a lane, or null when it would make
   * beads wait on each other there. A fixed row cannot make room for a member
   * that must go first. A direct prerequisite is let through all the same,
   * because the pin it contradicts is reported on its own; `strict` refuses
   * that lane too.
   *
   * @param {PlacementLane} lane
   * @param {string[]} members
   * @param {boolean} [strict]
   * @returns {string[]|null}
   */
  const settledIn = (lane, members, strict = false) => {
    if (lane === 'parallel' || waits.length === 0) {
      return members;
    }
    const seats = seatsOf(lanes);
    const { holders, rows } = seats[lane];
    const order = settleSeats(
      seats,
      { ...seats, [lane]: { holders, rows: [...rows, ...members] } },
      members,
      waits
    )?.[lane].rows;
    if (
      !order ||
      rows.some(
        (id) =>
          pins[id] &&
          order.indexOf(id) > pins[id].index &&
          (strict || !members.some((member) => blocksBefore(member, id)))
      )
    ) {
      return null;
    }
    return order.filter((id) => members.includes(id));
  };

  // A direct blocker of an incumbent must be able to start even if the
  // incumbent holds its lane until that blocker finishes (UI-ey6v).
  const predecessors = new Set(
    chosen.filter((id) => {
      const is_waiting = waiting.includes(id);
      return (lines_by_candidate.get(id) || []).some(
        (line) =>
          line.basis === 'blocks' &&
          line.relation === 'c_first' &&
          (is_waiting
            ? preview && mode === 'replan' && isOccupant(line.other)
            : waiting.includes(line.other) || isOccupant(line.other))
      );
    })
  );
  /** @type {Map<string, string>} */
  const parent = new Map(chosen.map((id) => [id, id]));
  /**
   * @param {string} id
   * @returns {string}
   */
  const find = (id) => {
    let root = id;
    while (parent.get(root) !== root) {
      root = /** @type {string} */ (parent.get(root));
    }
    return root;
  };
  /**
   * @param {string} a
   * @param {string} b
   */
  const join = (a, b) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) {
      parent.set(rb, ra);
    }
  };
  /** @type {Map<string,string>} */
  const sharing = new Map();
  const can_bundle =
    !preview ||
    mode !== 'append' ||
    (serial.length > 0 && SERIAL_IDS.some(canAppendTo));
  for (const c of chosen) {
    for (const line of lines_by_candidate.get(c) || []) {
      if (
        !can_bundle ||
        predecessors.has(c) ||
        predecessors.has(line.other) ||
        !CONSTRAINTS.has(line.relation)
      ) {
        continue;
      }
      if (line.side === 'chosen') {
        join(c, line.other);
      } else if (
        !preview &&
        line.side === 'member' &&
        line.basis !== 'blocks'
      ) {
        const first = sharing.get(line.other);
        if (first) {
          join(c, first);
        }
        sharing.set(line.other, c);
      }
    }
  }
  /** @type {Map<string, string[]>} */
  const bundle_members = new Map();
  for (const c of chosen) {
    const root = find(c);
    const list = bundle_members.get(root) || [];
    list.push(c);
    bundle_members.set(root, list);
  }
  const bundles = [false, true].flatMap(
    (trailing) =>
      softOrder(
        [...bundle_members.values()].filter(
          (members) => predecessors.has(members[0]) === trailing
        ),
        (p, q) => p.some((c) => q.some((x) => kindOf(c, x) === 'c_first')),
        (p, q) => p.some((c) => q.some((x) => prefersFirst(relations, c, x)))
      ).order
  );
  for (const [lane, entries] of lanes) {
    lanes.set(
      lane,
      entries.filter((id) => Object.hasOwn(pins, id))
    );
  }

  /**
   * Waiting entries plus occupants of one serial lane.
   *
   * @param {PlacementLane} lane
   * @returns {number}
   */
  const loadOf = (lane) => {
    const ids = new Set(lanes.get(lane) || []);
    for (const [id, at] of occupant_lane) {
      if (at === lane) {
        ids.add(id);
      }
    }
    return ids.size;
  };

  /**
   * The least loaded of all five serial lanes, lowest number first on a tie
   * (UI-lsr4 §3.3): an empty configured lane before a new one, a new one
   * before a busy configured one. A lane beyond the configured count has no
   * waiting entries of its own, only hidden occupants and this plan's own
   * candidates. A snapshot without serial lanes keeps the parallel lane.
   *
   * @returns {PlacementLane}
   */
  const emptiestSerial = () => {
    if (serial.length === 0) {
      return 'parallel';
    }
    /** @type {PlacementLane} */
    let best = 'parallel';
    let best_load = Number.POSITIVE_INFINITY;
    for (const id of SERIAL_IDS) {
      const load = loadOf(id) + (hidden_load.get(id) || 0);
      if (load < best_load) {
        best = id;
        best_load = load;
      }
    }
    return best;
  };

  /**
   * The store's blocks correction must leave the incumbent prefix unchanged.
   *
   * @param {PlacementLane} lane
   */
  function canAppendTo(lane) {
    if (mode !== 'append' || lane === 'parallel') {
      return true;
    }
    const existing = lanes.get(lane) || [];
    const edges = existing.flatMap((blocker) =>
      existing
        .filter((blockee) => blocksBefore(blocker, blockee))
        .map((blockee) => ({ blocker, blockee }))
    );
    const correction = orderLaneByBlocks(existing, edges);
    return (
      correction.cycle || correction.order.every((id, i) => id === existing[i])
    );
  }

  /**
   * @param {Array<{id: string, line: RelationLine}>} constraints
   * @param {boolean} serial_needed
   * @param {string[]} members
   * @returns {PlacementLane}
   */
  const previewLaneOf = (constraints, serial_needed, members) => {
    if (
      !serial_needed &&
      constraints.every(
        ({ line }) => line.basis === 'blocks' && line.other_lane === 'parallel'
      )
    ) {
      return 'parallel';
    }
    const open = serial.length === 0 ? [] : SERIAL_IDS.filter(canAppendTo);
    const closes_wait = open.some((lane) => settledIn(lane, members) === null);
    const choices = closes_wait
      ? open.filter((lane) => settledIn(lane, members, true) !== null)
      : open;
    const ranked = choices.map((lane) => {
      /** @type {Set<string>} */
      const advisory = new Set();
      /** @type {Set<string>} */
      const required = new Set();
      for (const { line } of constraints) {
        if (line.other_lane === lane) {
          (line.basis === 'blocks' ? required : advisory).add(line.other);
        }
      }
      return {
        lane,
        advisory: advisory.size,
        required: required.size,
        load: loadOf(lane) + (hidden_load.get(lane) || 0)
      };
    });
    const best = ranked.sort(
      (a, b) =>
        b.advisory - a.advisory ||
        b.required - a.required ||
        a.load - b.load ||
        serialLaneNumber(a.lane) - serialLaneNumber(b.lane)
    )[0];
    // A lane without the partner separates nothing the parallel lane does not.
    return !best ||
      (closes_wait && !serial_needed && best.advisory + best.required === 0)
      ? 'parallel'
      : best.lane;
  };

  /** @type {PlannedPlacement[]} */
  const order = [];
  /** @type {PlannedBundle[]} */
  const planned_bundles = [];
  for (const members of bundles) {
    const constraints = members.flatMap((id) =>
      (lines_by_candidate.get(id) || [])
        .filter(
          (line) => line.side === 'member' && CONSTRAINTS.has(line.relation)
        )
        .map((line) => ({ id, line }))
    );
    const predecessor = predecessors.has(members[0]);
    const anchor =
      constraints.find(({ line }) => line.basis !== 'blocks') ||
      constraints.find(({ line }) => line.relation !== 'c_first');
    const serial_needed =
      members.length > 1 ||
      members.some((id) =>
        (lines_by_candidate.get(id) || []).some(
          (line) => line.side === 'outside' && CONSTRAINTS.has(line.relation)
        )
      );
    const ordered = softOrder(
      members,
      (u, v) => kindOf(u, v) === 'c_first' || (preview && blocksBefore(u, v)),
      (u, v) => prefersFirst(relations, u, v)
    );
    // A cycle involving inferred order must never override direct blocks.
    const sorted = ordered.cycle
      ? softOrder(members, blocksBefore, recommendsBefore)
      : ordered;
    const wanted_lane = predecessor
      ? 'parallel'
      : preview
        ? previewLaneOf(constraints, serial_needed, sorted.order)
        : anchor?.line.other_lane ||
          (serial_needed ? emptiestSerial() : 'parallel');
    const settled = settledIn(wanted_lane, sorted.order);
    // Only a required order asked for this lane, and parallel keeps that too.
    const lane =
      settled === null &&
      !serial_needed &&
      constraints.every(({ line }) => line.basis === 'blocks')
        ? 'parallel'
        : wanted_lane;
    const stuck = settled === null && lane !== 'parallel';
    const unsafe = constraints.find(({ line }) => {
      const same = lane === line.other_lane;
      if (
        line.relation === 'c_first' &&
        (isOccupant(line.other) || (mode === 'append' && same))
      ) {
        return true;
      }
      return line.basis !== 'blocks' && (!same || lane === 'parallel');
    });
    if (
      !preview &&
      !predecessor &&
      (unsafe || stuck || (members.length > 1 && lane === 'parallel'))
    ) {
      const culprit = unsafe?.id || members[0];
      const other =
        unsafe?.line.other || members[1] || constraints[0]?.line.other || '';
      const reason =
        unsafe?.line.relation === 'c_first'
          ? '기존 항목보다 먼저 실행해야 합니다'
          : stuck && !unsafe
            ? MUTUAL_WAIT_REASON
            : isOccupant(other)
              ? '점유 중인 상대의 레인을 바꿔야 합니다'
              : '동시 실행을 피하려면 기존 대기 항목을 옮겨야 합니다';
      if (mode === 'replan') {
        return {
          waiting: waiting.includes(culprit),
          issue: { id: culprit, other, reason }
        };
      }
      if (members.length > 1) {
        const removed = new Set([culprit]);
        // A required successor must not be appended ahead of its omitted prerequisite.
        for (let pass = 0; pass < chosen.length; pass++) {
          for (const id of chosen) {
            if (
              !predecessors.has(id) &&
              [...removed].some((x) => kindOf(x, id) === 'c_first')
            ) {
              removed.add(id);
            }
          }
        }
        const rest = computePlacement({
          ...input,
          chosen: chosen.filter((id) => !removed.has(id)),
          candidates: [...new Set([...candidates, ...chosen])]
        });
        rest.excluded = [
          ...(rest.excluded || []),
          ...[...removed].map((id) => ({
            id,
            other: id === culprit ? other : culprit,
            reason:
              id === culprit ? reason : '선행 후보가 이번 배치에서 빠졌습니다'
          }))
        ];
        return rest;
      }
      for (const id of members) {
        excluded.push({ id, other, reason });
      }
      continue;
    }
    if (!preview && mode === 'append' && lane !== 'parallel') {
      const existing = lanes.get(lane) || [];
      const edges = Object.values(relations)
        .filter(
          (line) =>
            line.source === 'fixed' &&
            line.basis === 'blocks' &&
            existing.includes(line.a) &&
            existing.includes(line.b)
        )
        .flatMap((line) => [
          ...(line.relation === 'a_first' || line.relation === 'conflict'
            ? [{ blocker: line.a, blockee: line.b }]
            : []),
          ...(line.relation === 'b_first' || line.relation === 'conflict'
            ? [{ blocker: line.b, blockee: line.a }]
            : [])
        ]);
      const correction = orderLaneByBlocks(existing, edges);
      if (
        !correction.cycle &&
        correction.order.some((id, index) => id !== existing[index])
      ) {
        const other =
          correction.order.find((id, index) => id !== existing[index]) || '';
        excluded.push(
          ...members.map((id) => ({
            id,
            other,
            reason: '적용하면 기존 대기 순서가 바뀝니다'
          }))
        );
        continue;
      }
    }
    // The preview reports the reversed pairs below. Automatic placement
    // still needs the original cycle warning after breaking an inferred edge.
    const report_cycle = preview ? sorted.cycle : ordered.cycle;
    const bundle_index = planned_bundles.length;
    const entries = lanes.get(lane) || [];
    /** @type {BundleStep[]} */
    const steps = [];
    const final_order = settled || sorted.order;
    planned_bundles.push({
      lane,
      bundle: bundle_index,
      members: final_order,
      steps
    });
    for (const c of final_order) {
      const index = entries.length;
      const step = {
        kind: /** @type {const} */ ('place'),
        id: c,
        from_lane: null,
        from_index: null,
        from_state: null,
        index,
        final_index: index,
        before: entries.at(-1) || null,
        number: order.length + 1
      };
      steps.push(step);
      entries.push(c);
      lanes.set(lane, entries);
      const warnings = /** @type {PlacementWarning[]} */ (
        report_cycle ? [{ code: 'order_cycle' }] : []
      );
      const lines = lines_by_candidate.get(c) || [];
      const constraint_lines = lines.filter(
        (line) => line.side !== 'outside' && CONSTRAINTS.has(line.relation)
      );
      if (predecessor && !preview) {
        for (const line of constraint_lines) {
          if (line.basis !== 'blocks') {
            warnings.push({
              code: 'predecessor_parallel',
              other: line.other,
              ...(line.other_lane ? { other_lane: line.other_lane } : {})
            });
          }
        }
      }
      const independent = lines
        .filter(
          (line) =>
            line.side !== 'outside' &&
            (line.relation === 'independent' ||
              line.relation === 'merge_only') &&
            line.source === 'jev'
        )
        .sort((p, q) => Number(q.confidence) - Number(p.confidence))[0];
      const judged = lines
        .map((line) => line.judged_at)
        .filter((at) => typeof at === 'number');
      order.push({
        id: c,
        number: /** @type {number} */ (step.number),
        bundle: bundle_index,
        lane,
        index: /** @type {number} */ (step.index),
        final_index: step.final_index,
        before: step.before,
        reasons: independent
          ? [...constraint_lines, independent]
          : constraint_lines,
        references: lines.filter(
          (line) =>
            line.relation === 'unknown' &&
            line.jev_choice !== null &&
            line.jev_choice !== 'independent' &&
            typeof line.confidence === 'number' &&
            line.confidence >= REFERENCE_CONFIDENCE
        ),
        outside: lines.filter(
          (line) => line.side === 'outside' && CONSTRAINTS.has(line.relation)
        ),
        pair_counts: pairCountsOf(lines),
        warnings,
        only_unknown:
          lines.length > 0 &&
          lines.every((line) => line.relation === 'unknown'),
        judged_at: judged.length > 0 ? Math.max(...judged) : null,
        bundle_steps: steps,
        pulled: []
      });
    }
  }
  if (mode === 'replan') {
    if (preview) {
      // The old prefix supplies any seats still needed to keep a fixed index.
      // Its movable members can stay while their preferred partners move.
      const placed = new Map(order.map((item) => [item.id, item]));
      for (const [lane, prior] of original) {
        const entries = /** @type {string[]} */ (lanes.get(lane));
        const minimum = Math.max(
          0,
          ...prior.map((id) => (pins[id]?.index ?? -1) + 1)
        );
        for (const id of prior.slice(0, minimum)) {
          if (entries.length >= minimum) {
            break;
          }
          const item = placed.get(id);
          if (!item || item.lane === lane) {
            continue;
          }
          const from = lanes.get(item.lane);
          if (from) {
            from.splice(from.indexOf(id), 1);
          }
          entries.push(id);
          item.lane = lane;
        }
      }
    }
    // A retained wait cannot precede a partner that has already started,
    // even when that partner still has a waiting row.
    /**
     * @param {string} id
     * @param {string} other
     */
    const alreadyRunning = (id, other) =>
      (retained_ids.has(id) && isOccupant(other)) ||
      (retained_ids.has(other) && isOccupant(id));
    for (const [lane, all_entries] of lanes) {
      if (!all_entries.some((id) => pins[id])) {
        continue;
      }
      // The blocks edge governs execution in parallel, even when an occupant
      // still has a fixed waiting row.
      /**
       * @param {string} id
       * @param {string} next
       */
      const mustPrecede = (id, next) =>
        !alreadyRunning(id, next) &&
        !(pins[id] && pins[next]) &&
        (preview
          ? (lane !== 'parallel' || !isOccupant(next)) && blocksBefore(id, next)
          : kindOf(id, next) === 'c_first');
      const entries = all_entries.filter((id) => !predecessors.has(id));
      const remaining = new Set(entries);
      /** @type {string[]} */
      const sorted = [];
      // A movable ancestor inherits its earliest pinned descendant's deadline.
      const deadlines = new Map(
        entries.map((id) => [id, pins[id]?.index ?? Infinity])
      );
      for (let pass = 0; pass < entries.length; pass++) {
        let changed = false;
        for (const id of entries) {
          for (const next of entries) {
            if (
              mustPrecede(id, next) &&
              Number(deadlines.get(id)) > Number(deadlines.get(next))
            ) {
              deadlines.set(id, Number(deadlines.get(next)));
              changed = true;
            }
          }
        }
        if (!changed) {
          break;
        }
      }
      while (remaining.size) {
        const at = sorted.length;
        const fixed = entries.find((id) => pins[id]?.index === at);
        const available = [...remaining].filter(
          (id) =>
            (fixed ? id === fixed : !pins[id]) &&
            ![...remaining].some((x) => mustPrecede(x, id))
        );
        /** @param {string} id */
        const reversals = (id) =>
          entries.filter(
            (other) =>
              pins[other] &&
              (at < pins[other].index
                ? recommendsBefore(other, id)
                : at > pins[other].index && recommendsBefore(id, other))
          ).length;
        available.sort(
          (x, y) =>
            Number(deadlines.get(x)) - Number(deadlines.get(y)) ||
            (preview ? reversals(x) - reversals(y) : 0)
        );
        if (!available.length) {
          const id = fixed || [...remaining][0];
          blocked = true;
          excluded.push({
            id,
            other: [...remaining].find((x) => mustPrecede(x, id)) || id,
            reason: '고정 순번과 필수 관계가 충돌합니다'
          });
          break;
        }
        sorted.push(available[0]);
        remaining.delete(available[0]);
      }
      if (!remaining.size) {
        lanes.set(lane, [
          ...sorted,
          ...all_entries.filter((id) => predecessors.has(id))
        ]);
      }
    }
    for (const [id, pin] of Object.entries(pins)) {
      if (lanes.get(pin.lane)?.[pin.index] !== id) {
        blocked = true;
        excluded.push({
          id,
          other: id,
          reason: '고정한 레인과 순번을 유지할 수 없습니다'
        });
      }
      for (const other of Object.keys(pins)) {
        if (
          other <= id ||
          (!Object.hasOwn(user_pins, id) && !Object.hasOwn(user_pins, other))
        ) {
          continue;
        }
        const line = relationBetween(relations, id, other);
        if (
          !preview &&
          line &&
          CONSTRAINTS.has(line.relation) &&
          line.basis !== 'blocks' &&
          !alreadyRunning(id, other) &&
          (pin.lane === 'parallel' || pin.lane !== pins[other].lane)
        ) {
          blocked = true;
          excluded.push({
            id,
            other,
            reason: '고정한 두 항목이 동시에 실행될 수 있습니다'
          });
        }
      }
    }
    for (const item of order) {
      const entries = lanes.get(item.lane) || [];
      item.index = item.final_index = entries.indexOf(item.id);
      item.before = entries[item.index - 1] || null;
      const step = item.bundle_steps.find((entry) => entry.id === item.id);
      if (step) {
        Object.assign(step, {
          index: item.index,
          final_index: item.index,
          before: item.before
        });
      }
    }
  }

  // Two lanes can wait on each other although each keeps its own order.
  const stuck_pair = mutualWait(seatsOf(original), seatsOf(lanes), waits);
  if (stuck_pair) {
    blocked = true;
    excluded.push({
      id: stuck_pair.blockee,
      other: stuck_pair.blocker,
      reason: MUTUAL_WAIT_REASON
    });
  }

  /** @type {Record<string, PlacementWarning[]>} */
  const pinned_warnings = {};
  if (preview) {
    const placed = new Map(order.map((item) => [item.id, item]));
    for (const raw of Object.values(relations)) {
      const { a, b } = raw;
      if (
        ![a, b].some((id) => placed.has(id) || Object.hasOwn(user_pins, id))
      ) {
        continue;
      }
      const first = locate(a);
      const second = locate(b);
      const line = relationBetween(relations, a, b);
      if (!first || !second || !line) {
        continue;
      }
      const same_serial =
        first.lane === second.lane && first.lane !== 'parallel';
      const preferred_first =
        line.relation === 'c_first'
          ? a
          : line.relation === 'x_first'
            ? b
            : line.prefer_first;
      const reversed =
        preferred_first === a
          ? (same_serial || second.index === -1) && first.index > second.index
          : preferred_first === b &&
            (same_serial || first.index === -1) &&
            second.index > first.index;
      if (line.basis === 'blocks') {
        if (pins[a] && pins[b]) {
          // Both kept the seats they had, so this plan made no violation.
          continue;
        }
        const predecessor_lane =
          preferred_first === a ? first.lane : second.lane;
        if (
          line.relation === 'conflict' ||
          (reversed && predecessor_lane !== 'parallel')
        ) {
          blocked = true;
          if (
            !excluded.some(
              ({ id, other }) =>
                (id === a && other === b) || (id === b && other === a)
            )
          ) {
            excluded.push({
              id: a,
              other: b,
              reason: '필수 선행 관계를 지킬 수 없습니다'
            });
          }
        }
        continue;
      }
      if (!reversed && (same_serial || !CONSTRAINTS.has(line.relation))) {
        continue;
      }
      for (const [id, other, other_lane] of [
        /** @type {const} */ ([a, b, second.lane]),
        /** @type {const} */ ([b, a, first.lane])
      ]) {
        const item = placed.get(id);
        const warnings =
          item?.warnings ||
          (Object.hasOwn(user_pins, id) ? (pinned_warnings[id] ||= []) : null);
        if (!warnings || warnings.some((warning) => warning.other === other)) {
          continue;
        }
        /** @type {PlacementWarningCode} */
        const code = reversed
          ? 'recommended_order'
          : predecessors.has(id)
            ? 'predecessor_parallel'
            : 'concurrent';
        warnings.push({ code, other, other_lane });
      }
    }
  }

  // A risk needs a real counterpart in this layout. Unchecked candidates,
  // two incumbents and pairs assigned to a common serial lane do not count.
  const placed_ids = new Set(order.map(({ id }) => id));
  /** @type {MergeRisk[]} */
  const merge_risks = [];
  for (const { a, b, relation, overlap, source } of Object.values(relations)) {
    if (
      source !== 'jev' ||
      (!placed_ids.has(a) && !placed_ids.has(b)) ||
      (relation !== 'merge_only' &&
        (!overlap?.length ||
          (relation !== 'independent' && relation !== 'unknown')))
    ) {
      continue;
    }
    const first = locate(a);
    const second = locate(b);
    if (
      first &&
      second &&
      (first.lane === 'parallel' || first.lane !== second.lane)
    ) {
      merge_risks.push({ a, b, paths: overlap || [], reason: relation });
    }
  }

  const highest_lane = Math.max(
    serial.length,
    ...[...lanes]
      .filter(([, entries]) => entries.length > 0)
      .map(([lane]) => serialLaneNumber(lane))
  );
  for (const lane of lanes.keys()) {
    if (serialLaneNumber(lane) > highest_lane) {
      lanes.delete(lane);
    }
  }
  for (let n = serial.length + 1; n <= highest_lane; n++) {
    const lane = SERIAL_IDS[n - 1];
    if (!lanes.has(lane)) {
      lanes.set(lane, []);
    }
  }
  return {
    placement_strategy: input.placement_strategy,
    saved_strategy: placementStrategy(queue.placement_strategy),
    merge_risks,
    user_pins,
    selected: [...input.chosen].filter((id) => !waiting.includes(id)),
    added: order.map((row) => row.id).filter((id) => !waiting.includes(id)),
    display_order: input.display_order,
    mode,
    pins,
    excluded,
    retained,
    pinned_warnings,
    blocked,
    revision: typeof queue.revision === 'number' ? queue.revision : 0,
    order,
    bundles: planned_bundles,
    by_id: Object.fromEntries(order.map((item) => [item.id, item])),
    layout: Object.fromEntries(lanes),
    configured_lane_count: serial.length,
    lane_count: highest_lane
  };
}

/**
 * Whether two computed places are the same final place: the lane and the
 * waiting entry right before the candidate (§4.7 — the CAS resend rule).
 *
 * @param {Pick<PlannedPlacement, 'lane'|'before'>|null|undefined} a
 * @param {Pick<PlannedPlacement, 'lane'|'before'>|null|undefined} b
 * @returns {boolean}
 */
export function samePlace(a, b) {
  return !!a && !!b && a.lane === b.lane && a.before === b.before;
}

/**
 * Whether two computed bundles are the same send (UI-blx2 §3.7): the same
 * lane and every step the same kind, id and entry right before. For a lone
 * candidate it is {@link samePlace}.
 *
 * @param {Pick<PlannedPlacement, 'lane'|'bundle_steps'>|null|undefined} a
 * @param {Pick<PlannedPlacement, 'lane'|'bundle_steps'>|null|undefined} b
 * @returns {boolean}
 */
export function sameBundle(a, b) {
  if (
    !a ||
    !b ||
    a.lane !== b.lane ||
    !Array.isArray(a.bundle_steps) ||
    !Array.isArray(b.bundle_steps) ||
    a.bundle_steps.length !== b.bundle_steps.length
  ) {
    return false;
  }
  const other = b.bundle_steps;
  return a.bundle_steps.every(
    (step, at) =>
      step.kind === other[at].kind &&
      step.id === other[at].id &&
      step.before === other[at].before
  );
}

/**
 * Whether a computed bundle is one candidate and nothing else — the bundle
 * `worker-queue-place` carries; every other goes as one `place-bundle`.
 *
 * @param {Pick<PlannedPlacement, 'bundle_steps'>} placement
 * @returns {boolean}
 */
export function isLonePlace(placement) {
  const steps = placement.bundle_steps;
  return steps.length === 1 && steps[0].kind === 'place';
}
