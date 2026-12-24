import { judgeWaitReasons } from '../../../server/worker/wait-judgment.js';
import { summarizeQueue } from '../../../server/ws/queue-summary.js';
import { buildLanes } from './lane-model.js';

const ROOT = '/repo';
export const STOP_NOW = 100_000;

/**
 * The attempt of a window that stopped and stays open, as the queue holds it.
 *
 * @param {string} wait
 * @param {Record<string, any>} [patch]
 * @returns {Record<string, any>}
 */
export function openStop(wait, patch = {}) {
  return {
    attempt_id: 'stopped',
    bead_id: 'UI-1',
    status: 'running',
    transport: 'hub',
    hub_phase: 'live',
    session_id: 'sid',
    started_at: 1000,
    ...patch,
    continuity: {
      phase: 'waiting',
      slot: false,
      reason: wait,
      wait,
      stop_id: 'stop-1',
      ...patch.continuity
    }
  };
}

/**
 * The attempt of the same stop after its window closed.
 *
 * @param {string} reason
 * @param {Record<string, any>} [patch]
 * @returns {Record<string, any>}
 */
export function closedStop(reason, patch = {}) {
  return {
    attempt_id: 'stopped',
    bead_id: 'UI-1',
    status: 'waiting',
    session_id: 'sid',
    started_at: 1000,
    finished_at: 2000,
    cause: 'session_recovery_wait',
    ...patch,
    cause_detail: {
      summary: '대기 · recovery:' + reason,
      recovery: {
        classification: 'session_recovery_wait',
        disposition: 'wait',
        reason
      },
      ...patch.cause_detail
    },
    continuity: {
      phase: 'waiting',
      slot: false,
      reason,
      wait: reason,
      stop_id: 'stop-1',
      ...patch.continuity
    }
  };
}

/**
 * The lane item of one attempt with everything the server decides about it:
 * its wait judgment and its summary run here, never by hand.
 *
 * @param {Record<string, any>} attempt
 * @param {Record<string, any>} [queue_patch]
 * @returns {any}
 */
export function stoppedItem(attempt, queue_patch = {}) {
  const queue = /** @type {any} */ ({
    revision: 1,
    queue: [],
    attempts: { [attempt.attempt_id]: attempt },
    ...queue_patch
  });
  const { wait_reasons } = judgeWaitReasons({
    root_dir: ROOT,
    queue,
    now: STOP_NOW
  });
  const [item] = buildLanes(
    [{ ...summarizeQueue(queue), root_dir: ROOT, name: 'repo', wait_reasons }],
    [{ root_dir: ROOT, runner_catalog: null }]
  ).running;
  return item;
}
