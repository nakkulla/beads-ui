/**
 * The ONE ordering rule every lane correction uses.
 *
 * Lives apart from `queue-store.js` so every serial-lane caller uses the same
 * stable correction rule, and under `app/utils/` so the browser's placement
 * preview (UI-izba §4.6) applies the very function the store's `place` applies:
 * a preview computed with a second copy could disagree with where `[적용]`
 * actually lands.
 */

/**
 * Stable topological correction of one serial lane's order under `blocks`
 * edges (UI-04vo §3). Pure and deterministic: recomputable from any snapshot,
 * never stored. The user order is preserved as far as the edges allow — the
 * next emitted bead is always the earliest user-ordered bead whose in-lane
 * blockers have all been emitted. Edges naming ids outside `order` carry no
 * ordering signal. A cycle disables correction entirely (fail-visible at the
 * caller): the input order returns unchanged with `cycle: true`.
 *
 * @param {string[]} order - User-ordered bead ids of one lane.
 * @param {{ blocker: string, blockee: string }[]} edges - Direct blocks edges.
 * @returns {{ order: string[], corrections: { bead_id: string, after: string }[], cycle: boolean }}
 */
export function orderLaneByBlocks(order, edges) {
  const index_of = new Map(order.map((id, index) => [id, index]));
  /** @type {Map<string, Set<string>>} */
  const blockers_of = new Map(order.map((id) => [id, new Set()]));
  for (const edge of edges) {
    if (
      edge.blocker !== edge.blockee &&
      index_of.has(edge.blocker) &&
      index_of.has(edge.blockee)
    ) {
      /** @type {Set<string>} */ (blockers_of.get(edge.blockee)).add(
        edge.blocker
      );
    }
  }
  const emitted = new Set();
  /** @type {string[]} */
  const sorted = [];
  while (sorted.length < order.length) {
    const next = order.find((id) => {
      if (emitted.has(id)) {
        return false;
      }
      for (const blocker of /** @type {Set<string>} */ (blockers_of.get(id))) {
        if (!emitted.has(blocker)) {
          return false;
        }
      }
      return true;
    });
    if (next === undefined) {
      return { order: [...order], corrections: [], cycle: true };
    }
    emitted.add(next);
    sorted.push(next);
  }
  /** @type {{ bead_id: string, after: string }[]} */
  const corrections = [];
  const sorted_index = new Map(sorted.map((id, index) => [id, index]));
  for (const id of sorted) {
    let moved_after = null;
    for (const blocker of /** @type {Set<string>} */ (blockers_of.get(id))) {
      const was_before =
        Number(index_of.get(id)) < Number(index_of.get(blocker));
      const now_after =
        Number(sorted_index.get(id)) > Number(sorted_index.get(blocker));
      if (was_before && now_after) {
        if (
          moved_after === null ||
          Number(sorted_index.get(blocker)) >
            Number(sorted_index.get(moved_after))
        ) {
          moved_after = blocker;
        }
      }
    }
    if (moved_after !== null) {
      corrections.push({ bead_id: id, after: moved_after });
    }
  }
  return { order: sorted, corrections, cycle: false };
}

/**
 * `blockee` cannot finish before `blocker` does.
 *
 * @typedef {{ blocker: string, blockee: string }} Wait
 */

/**
 * Serial lanes by id: `holders` occupy the lane now, `rows` wait behind them in
 * order.
 *
 * @typedef {Record<string, { holders: string[], rows: string[] }>} SerialSeats
 */

/**
 * The waits serial seats create: a row waits for the lane's holders and for
 * every row ahead of it. A holder that kept its waiting row waits for nobody.
 *
 * @param {SerialSeats} seats
 * @param {string} [except] - A lane to leave out.
 * @returns {Wait[]}
 */
function seatWaits(seats, except) {
  /** @type {Wait[]} */
  const waits = [];
  for (const [lane, { holders, rows }] of Object.entries(seats)) {
    if (lane === except) {
      continue;
    }
    rows.forEach((blockee, at) => {
      if (holders.includes(blockee)) {
        return;
      }
      for (const blocker of [...holders, ...rows.slice(0, at)]) {
        waits.push({ blocker, blockee });
      }
    });
  }
  return waits;
}

/**
 * Whether one bead waits for another, directly or through others. Each bead is
 * visited once, so a cycle ends the walk.
 *
 * @param {Wait[]} waits
 * @returns {(from: string, to: string) => boolean}
 */
export function waitReader(waits) {
  /** @type {Map<string, string[]>} */
  const ahead = new Map();
  for (const { blocker, blockee } of waits) {
    const list = ahead.get(blockee);
    if (list) {
      list.push(blocker);
    } else {
      ahead.set(blockee, [blocker]);
    }
  }
  /** @type {Map<string, Set<string>>} */
  const known = new Map();
  return (from, to) => {
    let reached = known.get(from);
    if (!reached) {
      reached = new Set();
      const pending = [...(ahead.get(from) || [])];
      for (let at = 0; at < pending.length; at += 1) {
        if (!reached.has(pending[at])) {
          reached.add(pending[at]);
          pending.push(...(ahead.get(pending[at]) || []));
        }
      }
      known.set(from, reached);
    }
    return reached.has(to);
  };
}

/**
 * The first pair a new seating makes wait on each other, or null (UI-ua50).
 *
 * Only waits the change adds are judged, and one that merely repeats an order
 * the pair already had is no new wait. So a queue that is already stuck
 * refuses neither unrelated work nor the move that frees it.
 *
 * @param {SerialSeats} before
 * @param {SerialSeats} after
 * @param {Wait[]} waits - Waits outside these lanes.
 * @returns {Wait|null}
 */
export function mutualWait(before, after, waits) {
  const standing = seatWaits(before);
  const known = new Set(standing.map((w) => `${w.blocker}|${w.blockee}`));
  const seated = seatWaits(after);
  const added = seated.filter((w) => !known.has(`${w.blocker}|${w.blockee}`));
  if (added.length === 0 || waits.length === 0) {
    return null;
  }
  const waitsNow = waitReader([...waits, ...seated]);
  const waitedBefore = waitReader([...waits, ...standing]);
  return (
    added.find(
      ({ blocker, blockee }) =>
        waitsNow(blocker, blockee) && !waitedBefore(blockee, blocker)
    ) || null
  );
}

/**
 * Order the lanes under every known wait by moving the selected rows only, or
 * null when the seating would still make beads wait on each other. The rows
 * nobody selected keep their relative order.
 *
 * The first pass follows the prerequisites alone. Without it, a lane that is
 * about to be corrected would hand its wrong order to the lanes judged before
 * it. Only the finished seating is refused, so two lanes may be corrected
 * together.
 *
 * @param {SerialSeats} before
 * @param {SerialSeats} after
 * @param {Iterable<string>} selected
 * @param {Wait[]} waits - Waits outside these lanes.
 * @returns {SerialSeats|null}
 */
export function settleSeats(before, after, selected, waits) {
  if (waits.length === 0) {
    return after;
  }
  const chosen = new Set(selected);
  const seats = { ...after };
  for (const across_lanes of [false, true]) {
    for (const [lane, { holders, rows }] of Object.entries(seats)) {
      if (!rows.some((id) => chosen.has(id))) {
        continue;
      }
      const waitsFor = waitReader(
        across_lanes ? [...waits, ...seatWaits(seats, lane)] : waits
      );
      const kept = rows.filter((id) => !chosen.has(id));
      /** @type {Wait[]} */
      const edges = kept
        .slice(1)
        .map((blockee, at) => ({ blocker: kept[at], blockee }));
      for (const blockee of rows) {
        for (const blocker of rows) {
          if (
            blocker !== blockee &&
            (chosen.has(blocker) || chosen.has(blockee)) &&
            waitsFor(blockee, blocker)
          ) {
            edges.push({ blocker, blockee });
          }
        }
      }
      seats[lane] = { holders, rows: orderLaneByBlocks(rows, edges).order };
    }
  }
  return mutualWait(before, seats, waits) ? null : seats;
}
