/**
 * Count the actual PR lane, including external rows and a PR whose conflict
 * resolution is also visible in the running lane.
 *
 * @param {Record<string, any>} queue
 */
export function prCounts(queue) {
  const rows = Array.isArray(queue.pr_wait) ? queue.pr_wait : [];
  const shelved = rows.filter((row) =>
    Object.hasOwn(queue.merge_shelved || {}, row.bead_id)
  ).length;
  return { total: rows.length, waiting: rows.length - shelved, shelved };
}
