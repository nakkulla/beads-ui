/**
 * Which run of a check a person asked for (UI-n22x). It stands apart from
 * `halt-actions.js` because the completion driver reads it too, and that module
 * already reads the driver's.
 *
 * A rerun is a record of its own that names the one it repeats (`retry_of`).
 * The forced request it answers is written on it (`force_request`), so what
 * asked for a run survives a restart and the end of the request.
 *
 * @import { RepoOperation } from './queue-store.js'
 */

/**
 * Whether `operation_id` repeats `earlier` because a person asked for it, over
 * however many runs lie between them.
 *
 * @param {Record<string, RepoOperation>} operations
 * @param {string|null|undefined} earlier
 * @param {string|null|undefined} operation_id
 */
export function personRanAgain(operations, earlier, operation_id) {
  const seen = new Set();
  let asked = false;
  for (let id = operation_id; id && earlier; id = operations[id]?.retry_of) {
    if (id === earlier) {
      return asked;
    }
    if (seen.has(id)) {
      return false;
    }
    seen.add(id);
    asked ||= !!operations[id]?.force_request;
  }
  return false;
}

/**
 * The run a person asked for after `earlier` that failed and that nothing has
 * repeated since, or null.
 *
 * @param {Record<string, RepoOperation>} operations
 * @param {string|null|undefined} earlier
 * @returns {string|null}
 */
export function failedPersonRerun(operations, earlier) {
  const repeated = new Set(
    Object.values(operations).map((operation) => operation.retry_of)
  );
  return (
    Object.keys(operations).find(
      (id) =>
        operations[id].state === 'failed' &&
        !repeated.has(id) &&
        personRanAgain(operations, earlier, id)
    ) ?? null
  );
}
