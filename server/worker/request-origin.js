/**
 * Evidence for reporting only. The store timestamps it with the applied seat.
 *
 * @import {Queue} from './queue-store.js'
 * @typedef {{source:'ui_placement'|'entry_choice'} | {source:'hermes_directive', ref:string}} RequestEvidence
 * @typedef {{bead_id:string, request_origin:RequestEvidence}} RequestedStep
 * @typedef {RequestEvidence & {at:number}} RequestOrigin
 */

/**
 * @param {unknown} ref
 * @returns {ref is string}
 */
export function validRequestRef(ref) {
  return (
    typeof ref === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(ref)
  );
}

/**
 * Project the allowlist again on queue and history reads.
 *
 * @param {unknown} value
 * @returns {RequestOrigin|null}
 */
export function normalizeRequestOrigin(value) {
  if (
    !value ||
    typeof value !== 'object' ||
    !('source' in value) ||
    !('at' in value)
  ) {
    return null;
  }
  const { source, at } = value;
  if (typeof at !== 'number' || !Number.isSafeInteger(at) || at < 0) {
    return null;
  }
  if (source === 'ui_placement' || source === 'entry_choice') {
    return { source, at };
  }
  if (
    source === 'hermes_directive' &&
    'ref' in value &&
    validRequestRef(value.ref)
  ) {
    return { source, at, ref: value.ref };
  }
  return null;
}

/** @param {Queue} queue */
export function pendingRequestIds(queue) {
  const ids = new Set(queue.queue.map((row) => row.bead_id));
  for (const lane of queue.serial_lanes) {
    for (const row of lane.entries) {
      ids.add(row.bead_id);
    }
  }
  for (const row of queue.pr_wait) {
    ids.add(row.bead_id);
  }
  return ids;
}
