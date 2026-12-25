/**
 * Who may act on a halted issue at the same time (UI-n22x).
 *
 * An action chosen in an issue thread is judged once more right before it
 * starts, and nothing may come between that look and the start. The lines of the
 * forced requests cannot promise it: a cleanup stands in the line of its issue
 * and the operation it stopped at in one of its own. So the action takes the
 * issue for itself here, and whoever else changes the issue waits until it
 * started. Everybody else goes on side by side as before.
 */

/**
 * The issues some work is about. Null means any of them.
 *
 * @typedef {ReadonlySet<string>|null} HaltSubjects
 */

/**
 * @param {HaltSubjects} a
 * @param {HaltSubjects} b
 */
function overlap(a, b) {
  return a === null || b === null || [...a].some((bead_id) => b.has(bead_id));
}

/**
 * One gate of a workspace. Everyone waits only for work that came before, so
 * two can never wait for each other.
 */
export function createHaltGate() {
  /** @type {Set<{ beads: HaltSubjects, alone: boolean, done: Promise<void> }>} */
  const inside = new Set();

  /**
   * @template T
   * @param {HaltSubjects} beads
   * @param {boolean} alone
   * @param {() => Promise<T>} work
   * @returns {Promise<T>}
   */
  async function enter(beads, alone, work) {
    const before = [...inside]
      .filter((other) => (alone || other.alone) && overlap(beads, other.beads))
      .map((other) => other.done);
    let leave = () => {};
    const place = {
      beads,
      alone,
      done: new Promise((/** @type {(value?: any) => void} */ resolve) => {
        leave = resolve;
      })
    };
    inside.add(place);
    try {
      if (before.length > 0) {
        await Promise.all(before);
      }
      return await work();
    } finally {
      inside.delete(place);
      leave();
    }
  }

  return {
    /**
     * Do work that others may do beside it.
     *
     * @template T
     * @param {HaltSubjects} beads
     * @param {() => Promise<T>} work
     */
    beside: (beads, work) => enter(beads, false, work),
    /**
     * Do work that nobody else may do anything about these issues beside.
     *
     * @template T
     * @param {HaltSubjects} beads
     * @param {() => Promise<T>} work
     */
    alone: (beads, work) => enter(beads, true, work)
  };
}

/** @typedef {ReturnType<typeof createHaltGate>} HaltGate */
