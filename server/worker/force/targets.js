/**
 * What a force request's identifier points at in the current queue
 * (worker-force-api spec §1): whether it exists at all, and which Bead or
 * repository operation its history belongs to.
 *
 * @import { Attempt, Queue, RepoOperation } from '../queue-store.js'
 * @import { ForceTarget } from './records.js'
 */
import { FORCE_TARGET_IDS } from './exits.js';

/** Runners a provider hold can name. */
const RUNNERS = ['claude', 'codex', 'agy'];

/**
 * Identifiers a target may carry that make it another one: one Bead's link to
 * one operation, one account of a runner.
 *
 * @type {Readonly<Record<string, ReadonlyArray<string>>>}
 */
const NARROWING_IDS = Object.freeze({
  bead: ['operation_id'],
  provider_hold: ['target_id']
});

/**
 * One name for the thing a request is about. Requests about the same Bead take
 * turns, but only one with the same identity takes another's place.
 *
 * @param {ForceTarget} target
 * @returns {string}
 */
export function targetIdentity(target) {
  return JSON.stringify([
    target.kind,
    ...[
      ...FORCE_TARGET_IDS[target.kind],
      ...(NARROWING_IDS[target.kind] ?? [])
    ].map((field) => /** @type {any} */ (target)[field] ?? null)
  ]);
}

/**
 * The seat a Bead waits in, or null.
 *
 * @param {Queue} queue
 * @param {string} bead_id
 */
export function waitingSeat(queue, bead_id) {
  for (const lane of [
    { id: 'parallel', entries: queue.queue },
    ...queue.serial_lanes
  ]) {
    const index = lane.entries.findIndex((entry) => entry.bead_id === bead_id);
    if (index >= 0) {
      return { lane_id: lane.id, index };
    }
  }
  return null;
}

/**
 * Whether a Bead can be started by hand: it waits in a lane, or its last run
 * left a process nobody could confirm gone and gave the seat up. Then a start
 * is what allows the next run (worker-force-api §2).
 *
 * @param {Queue} queue
 * @param {string} bead_id
 */
export function startable(queue, bead_id) {
  return (
    waitingSeat(queue, bead_id) !== null ||
    Object.hasOwn(queue.process_unconfirmed, bead_id)
  );
}

/**
 * Every attempt of one Bead, in insertion order.
 *
 * @param {Queue} queue
 * @param {string} bead_id
 * @returns {Attempt[]}
 */
export function attemptsOf(queue, bead_id) {
  return Object.values(queue.attempts).filter(
    (attempt) => attempt.bead_id === bead_id
  );
}

/**
 * The one name for "this run of this operation". The attempt id survives a
 * consumed retry, so the process that runs now is part of it.
 *
 * @param {Pick<RepoOperation, 'attempt_id'|'process_identity'>} operation
 * @returns {string}
 */
export function executionGeneration(operation) {
  const identity = operation.process_identity;
  return identity
    ? `${operation.attempt_id}#${identity.pid}:${identity.started_at}`
    : operation.attempt_id;
}

/**
 * @typedef {Object} ForceTargetPorts
 * @property {(bead_id: string) => boolean} [externalPr] - Whether a PR a
 * session delivered stands on the PR 대기 lane without a durable row.
 * @property {(wait_id: string) => { bead_id: string }|null} [externalWait]
 */

/**
 * @param {Queue} queue
 * @param {ForceTarget} target
 * @param {ForceTargetPorts} [ports]
 * @returns {{ found: false }|{ found: true, bead_id: string|null, operation_id: string|null }}
 */
export function locateTarget(queue, target, ports = {}) {
  /**
   * @param {string|null|undefined} bead_id
   * @param {string|null} [operation_id]
   */
  const at = (bead_id, operation_id = null) => ({
    found: /** @type {const} */ (true),
    bead_id: bead_id ?? null,
    operation_id
  });
  const missing = { found: /** @type {const} */ (false) };
  const bead_id = target.bead_id ?? '';
  switch (target.kind) {
    case 'attempt': {
      const attempt = queue.attempts[target.attempt_id ?? ''];
      return attempt ? at(attempt.bead_id) : missing;
    }
    case 'bead':
      return target.operation_id &&
        !Object.hasOwn(queue.repo_operations, target.operation_id)
        ? missing
        : at(bead_id, target.operation_id ?? null);
    case 'queue_entry':
      return startable(queue, bead_id) ? at(bead_id) : missing;
    case 'prerequisite':
      return waitingSeat(queue, bead_id) || attemptsOf(queue, bead_id).length
        ? at(bead_id)
        : missing;
    case 'provider_hold':
      return RUNNERS.includes(target.runner ?? '') ? at(null) : missing;
    case 'review_hold':
    case 'pr_wait':
      return queue.pr_wait.some((row) => row.bead_id === bead_id) ||
        queue.merge_queue.some((row) => row.bead_id === bead_id) ||
        ports.externalPr?.(bead_id) === true
        ? at(bead_id)
        : missing;
    case 'cleanup':
      return queue.pr_wait.some((row) => row.bead_id === bead_id) ||
        Object.hasOwn(queue.cleanup_failed, bead_id)
        ? at(bead_id)
        : missing;
    case 'repo_operation': {
      const id = target.operation_id ?? '';
      return Object.hasOwn(queue.repo_operations, id) ||
        queue.manual_deploy_requests.some((row) => row.operation_id === id)
        ? at(target.bead_id, id)
        : missing;
    }
    case 'discard': {
      const operation = queue.discard_operations[target.operation_id ?? ''];
      return operation ? at(operation.bead_id) : missing;
    }
    case 'conversation': {
      const record = queue.interactive_sessions[target.conversation_key ?? ''];
      return record ? at(record.bead_id) : missing;
    }
    case 'external_wait': {
      const wait = ports.externalWait?.(target.wait_id ?? '');
      return wait ? at(wait.bead_id) : missing;
    }
    case 'queue':
      return at(null);
    default:
      return missing;
  }
}
