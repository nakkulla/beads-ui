/** @import { QueueCheck } from '../../types/worker-resources.js' */

/** @type {Map<string,Map<string,QueueCheck>>} */
const samples = new Map();

/** @typedef {{attempt_id:string, run_id?:string, source_attempt?:string, source_bead?:string}} Binding */
/** @type {WeakMap<QueueCheck,Binding>} */
const bindings = new WeakMap();

/** @param {QueueCheck} sample */
export function checkBinding(sample) {
  return bindings.get(sample);
}

/**
 * Only these fields are displayable. No scheduler or merge gate reads them.
 *
 * @param {string} root
 * @param {string} bead
 * @param {QueueCheck|null} sample
 * @param {Binding} [handoff]
 */
export function publishCheck(root, bead, sample, handoff) {
  const rows = samples.get(root) || new Map();
  if (!sample) {
    rows.delete(bead);
    return;
  }
  const { kind, phase, since_ms, at_ms, ahead, granted, reused, base_changed } =
    sample;
  if (
    !Number.isSafeInteger(at_ms) ||
    !Number.isSafeInteger(since_ms) ||
    since_ms < 0 ||
    since_ms > at_ms ||
    !['test', 'build', 'install', 'typecheck'].includes(kind) ||
    !['turn', 'waiting', 'running', 'return', 'push', 'checking'].includes(
      phase
    )
  ) {
    return;
  }
  /** @type {QueueCheck} */
  const display = {
    kind,
    phase,
    since_ms,
    at_ms,
    ...(typeof ahead === 'number' && Number.isSafeInteger(ahead) && ahead >= 0
      ? { ahead }
      : {}),
    ...(typeof granted === 'number' &&
    Number.isSafeInteger(granted) &&
    granted > 0
      ? { granted }
      : {}),
    ...(typeof reused === 'boolean' ? { reused } : {}),
    ...(typeof base_changed === 'boolean' ? { base_changed } : {})
  };
  if (handoff) {
    display.handed_off = true;
    bindings.set(display, handoff);
  }
  rows.set(bead, display);
  samples.set(root, rows);
}

/**
 * @param {string} root
 * @param {number} now
 */
export function checksForDisplay(root, now) {
  const rows = samples.get(root);
  if (rows) {
    for (const [id, sample] of rows) {
      if (sample.at_ms > now || now - sample.at_ms >= 15000) {
        rows.delete(id);
      }
    }
    if (!rows.size) {
      samples.delete(root);
    }
  }
  return rows;
}
