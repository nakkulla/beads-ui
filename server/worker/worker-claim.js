/**
 * Who still owes bd a claim. The scheduler and the queue store read this one
 * judgment: a record that owes its claim is neither forgotten nor deleted.
 */

const WORKER_ACTOR_PREFIX = 'bdui-';

/** The scheduler mints attempt ids as `<bead_id>-<ms>-<n>`. */
const ATTEMPT_ID_TAIL = /^-\d+-\d+$/;

/**
 * Whether a claim name is one the Worker made for an attempt of this bead. A
 * person may pick a name with the same prefix, so an unfamiliar shape is a
 * person's.
 *
 * @param {string} bead_id
 * @param {unknown} actor
 * @returns {boolean}
 */
export function isWorkerClaimActor(bead_id, actor) {
  const prefix = WORKER_ACTOR_PREFIX + bead_id;
  return (
    typeof actor === 'string' &&
    actor.startsWith(prefix) &&
    ATTEMPT_ID_TAIL.test(actor.slice(prefix.length))
  );
}

/**
 * Whether an attempt may still hold its bead in bd. `pending` is recorded right
 * before the claim write, so it counts only under a Worker name: a person whose
 * name was carried over may have taken the bead again since.
 *
 * @param {{ bead_id: string, worker_claim?: string|null, claim_actor?: string|null }|null|undefined} attempt
 * @returns {boolean}
 */
export function owesClaimRelease(attempt) {
  return (
    attempt?.worker_claim === 'written' ||
    (attempt?.worker_claim === 'pending' &&
      isWorkerClaimActor(attempt.bead_id, attempt.claim_actor))
  );
}
