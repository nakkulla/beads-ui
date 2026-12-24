/**
 * How one Bead reads a repository operation a person forced the result of
 * (worker-force-api spec §3 `pass`·`fail`·`skip`).
 *
 * A forced result is a mark on the Bead's own link, never a state: the
 * operation keeps saying what its script really did. A reader that looks for a
 * success — another Bead's containment check, a coverage sweep, the shared
 * acceptance — therefore finds none here, and only the code that finishes this
 * very Bead asks for the mark.
 *
 * @import { RepoOperation } from '../queue-store.js'
 * @import { ForcedResult } from './records.js'
 */

/**
 * The mark a person's forced result left on `bead_id` here, as far as it speaks
 * for a row merged as `merged_sha`, or null.
 *
 * A mark that names a merge speaks for that merge alone. A later PR of the same
 * Bead may use the very same operation, and nobody looked at its merge. A mark
 * without one speaks for the Bead, within the reader's own conditions.
 *
 * @param {RepoOperation|null|undefined} operation
 * @param {string|null|undefined} bead_id
 * @param {string|null|undefined} merged_sha - Null where nothing is merged yet.
 * @returns {ForcedResult|null}
 */
export function forcedLink(operation, bead_id, merged_sha) {
  const link = bead_id ? operation?.forced_subjects?.[bead_id] : undefined;
  return link &&
    (!link.merged_sha || link.merged_sha === merged_sha?.toLowerCase())
    ? link
    : null;
}

/**
 * The forced result that still speaks for `bead_id`, or null. A record a
 * person's later retry replaced keeps its mark, but the newer run answers.
 *
 * @param {Record<string, RepoOperation>} operations
 * @param {string[]} operation_ids - The records of one request, the newest
 * last: the one asked about and the end of its retry chain.
 * @param {string|null|undefined} bead_id
 * @param {string|null|undefined} merged_sha - As in {@link forcedLink}.
 * @returns {ForcedResult|null}
 */
export function forcedLinkOf(operations, operation_ids, bead_id, merged_sha) {
  const newest = operations[operation_ids.at(-1) ?? ''];
  for (const operation_id of [...operation_ids].reverse()) {
    const operation = operations[operation_id];
    const link = forcedLink(operation, bead_id, merged_sha);
    if (link && (operation === newest || link.at >= newest.requested_at)) {
      return link;
    }
  }
  return null;
}

/**
 * Whether a script of this operation really succeeded, so that other work may
 * count on it. A success a `patch` wrote says nothing about what ran.
 *
 * @param {Pick<RepoOperation, 'state'|'patched'>|null|undefined} operation
 */
export function provenSuccess(operation) {
  return operation?.state === 'succeeded' && !operation.patched;
}

/**
 * Whether `bead_id` would stand on another Bead's patched success here, and so
 * needs a run of its own.
 *
 * @param {RepoOperation|null|undefined} operation
 * @param {string} bead_id
 */
export function borrowsPatchedSuccess(operation, bead_id) {
  return (
    operation?.state === 'succeeded' &&
    !!operation.patched &&
    !operation.subjects.some((subject) => subject.bead_id === bead_id)
  );
}

/**
 * Whether a person let `bead_id` go on past this operation.
 *
 * @param {RepoOperation|null|undefined} operation
 * @param {string} bead_id
 * @param {string|null|undefined} merged_sha - As in {@link forcedLink}.
 */
export function forcedPast(operation, bead_id, merged_sha) {
  const link = forcedLink(operation, bead_id, merged_sha);
  return !!link && link.action !== 'fail';
}

/**
 * Whether what a person forced on `bead_id` here was for another merge of the
 * Bead than `merged_sha`. A mark that names no merge was for none in particular.
 *
 * @param {RepoOperation|null|undefined} operation
 * @param {string} bead_id
 * @param {string|null|undefined} merged_sha
 */
export function forcedForAnotherMerge(operation, bead_id, merged_sha) {
  return (
    !!operation?.forced_subjects?.[bead_id]?.merged_sha &&
    forcedLink(operation, bead_id, merged_sha) === null
  );
}

/**
 * Whether a person let the row of `bead_id` go on past its verification or
 * deployment for this very merge. Then the step is over whatever commit that
 * operation ran on and wherever the base stands now: the person decided about
 * the Bead's step, not about one run. A verification before the merge is
 * another step.
 *
 * @param {Record<string, RepoOperation>} operations
 * @param {'verify'|'deploy'} kind
 * @param {string} bead_id
 * @param {string|null|undefined} merged_sha
 */
export function forcedPastStep(operations, kind, bead_id, merged_sha) {
  return Object.values(operations).some(
    (operation) =>
      operation.kind === kind &&
      operation.verify_stage !== 'pre_merge' &&
      forcedPast(operation, bead_id, merged_sha) &&
      !!operation.forced_subjects?.[bead_id].merged_sha
  );
}
