/**
 * Whether a person shelved this PR (UI-sd12 §3.4), which is what the `보관 N`
 * bundle and count hold. The shelf the Worker writes while a PR waits for the
 * user's merge decision keeps its row in the PR 대기 lane (UI-yvny §6).
 *
 * @param {Record<string, any>} queue
 * @param {string} bead_id
 * @returns {boolean}
 */
export function shelvedByPerson(queue, bead_id) {
  const shelves = queue.merge_shelved || {};
  return (
    Object.hasOwn(shelves, bead_id) &&
    shelves[bead_id]?.source !== 'merge_decision'
  );
}

/**
 * Count the actual PR lane, including external rows and a PR whose conflict
 * resolution is also visible in the running lane.
 *
 * @param {Record<string, any>} queue
 */
export function prCounts(queue) {
  const rows = Array.isArray(queue.pr_wait) ? queue.pr_wait : [];
  const shelved = rows.filter((row) =>
    shelvedByPerson(queue, row.bead_id)
  ).length;
  return { total: rows.length, waiting: rows.length - shelved, shelved };
}
