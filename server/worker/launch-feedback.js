import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { liveRetry } from './queue-hold.js';

/**
 * @typedef {import('../../app/protocol.js').LaunchFeedback} LaunchFeedback
 * @typedef {{ workspace:string, bead_id:string, value:LaunchFeedback }} Observation
 */

const WAIT_REASONS = new Set([
  'slots_full',
  'serial_lane_not_head',
  'serial_lane_occupied',
  'provider_gate',
  'cpu_wait',
  'prerequisite_unmet',
  'prior_window_active',
  'awaiting_user',
  'bead_paused',
  'bead_running',
  'stop_cleanup_pending',
  'interactive_session_active',
  'process_unconfirmed',
  'not_ready:blocked',
  'not_ready:open',
  'not_ready:in_progress',
  'base_unresolved:fetch'
]);
/**
 * The waits [지금 시작] goes on past with a forced start (worker-force-api §4):
 * the ordinary start says it cannot start this Bead. Every other wait, a new
 * one included, is the accepted request waiting for a slot, its lane or
 * something about to be ready. Going past those is left to the 강제 조작 창,
 * which says what it skips.
 */
export const FORCED_START_REASONS = new Set([
  'prerequisite_unmet',
  'not_ready:blocked',
  'provider_gate',
  'usage_limit',
  'outage',
  'process_unconfirmed'
]);
const FAILURE_REASONS = new Set([
  'worktree_add_failed',
  'worktree_identity_changed',
  'guard_hook_install_failed',
  'attempt_prerecord_failed',
  'bd_snapshot_failed',
  'git_error',
  'spawn_failed'
]);

/**
 * Keep just the current observation per bead, scoped to this scheduler's life.
 * Notification and reads are independent of queue revision and admission.
 *
 * @param {(workspace:string)=>void} notify
 */
export function createLaunchFeedback(notify) {
  /** @type {Map<string,Map<string,Observation>>} */
  const rows = new Map();

  /**
   * @param {string} workspace
   * @param {string} bead_id
   */
  function current(workspace, bead_id) {
    return rows.get(workspace)?.get(bead_id);
  }

  /**
   * @param {Observation|undefined} row
   * @param {Partial<LaunchFeedback>} change
   */
  function update(row, change) {
    if (
      !row ||
      current(row.workspace, row.bead_id) !== row ||
      ['waiting', 'failed', 'launched'].includes(row.value.stage)
    ) {
      return;
    }
    row.value = { ...row.value, ...change };
    // The installation is described in its own stage only.
    if (row.value.stage !== 'install' || !row.value.install) {
      delete row.value.install;
    }
    notify(row.workspace);
  }

  /**
   * Say what the installation of this launch is doing. One seen after the
   * launch moved on or was replaced describes nothing that is shown.
   *
   * @param {Observation|undefined} row
   * @param {LaunchFeedback['install']|null} seen
   */
  function install(row, seen) {
    const next = seen ?? undefined;
    if (
      row?.value.stage === 'install' &&
      !isDeepStrictEqual(row.value.install, next)
    ) {
      update(row, { install: next });
    }
  }

  /**
   * @param {string} workspace
   * @param {string} bead_id
   * @param {LaunchFeedback['operation']} operation
   * @param {string} [feedback_id]
   * @param {string} [source_attempt_id]
   */
  function begin(
    workspace,
    bead_id,
    operation,
    feedback_id,
    source_attempt_id
  ) {
    const existing = current(workspace, bead_id);
    if (
      existing &&
      ['worktree', 'install', 'rechecking', 'session'].includes(
        existing.value.stage
      )
    ) {
      return undefined;
    }
    /** @type {Observation} */
    const row = {
      workspace,
      bead_id,
      value: {
        operation,
        feedback_id: feedback_id || randomUUID().replaceAll('-', ''),
        stage: 'checking',
        ...(source_attempt_id ? { source_attempt_id } : {})
      }
    };
    if (!rows.has(workspace)) {
      rows.set(workspace, new Map());
    }
    rows.get(workspace)?.set(bead_id, row);
    notify(workspace);
    return row;
  }

  /**
   * Automatic launches enter here only after the existing claim succeeds.
   * A manual request may already have opened the observation during admission.
   *
   * @param {string} workspace
   * @param {string} id
   * @param {LaunchFeedback['operation']} operation
   * @param {string} [source]
   */
  function claim(workspace, id, operation, source) {
    const row = current(workspace, id);
    if (row?.value.stage === 'checking' && row.value.operation === operation) {
      return row;
    }
    return begin(workspace, id, operation, undefined, source);
  }

  /**
   * Never forward a raw reason, provider account, path or error.
   *
   * @param {string} workspace
   * @param {string} bead_id
   * @param {string} reason
   * @param {{kind:'usage_limit'|'outage',runner:string}} [gate]
   */
  function wait(workspace, bead_id, reason, gate) {
    const row = current(workspace, bead_id);
    if (!row) {
      return;
    }
    const denied = FAILURE_REASONS.has(reason);
    update(row, {
      stage: denied ? 'failed' : 'waiting',
      reason:
        gate?.kind ||
        (denied || WAIT_REASONS.has(reason) ? reason : 'admission'),
      ...(gate && ['codex', 'claude', 'agy'].includes(gate.runner)
        ? { runner: gate.runner }
        : {})
    });
  }

  /**
   * A replacement attempt, a removed row or a cancelled retry retires stale
   * progress. A launch may move off the waiting row before the process starts.
   *
   * @param {string} workspace
   * @param {import('./queue-store.js').Queue} queue
   */
  function snapshot(workspace, queue) {
    const entries = rows.get(workspace);
    if (!entries?.size) {
      return {};
    }
    const waiting = new Set(
      [
        ...(queue.queue || []),
        ...(queue.serial_lanes || []).flatMap((lane) => lane.entries)
      ].map((entry) => entry.bead_id)
    );
    const running = new Map(
      Object.values(queue.attempts || {})
        .filter((a) => a.status === 'running')
        .map((a) => [a.bead_id, a.attempt_id])
    );
    for (const [id, row] of entries) {
      const { value } = row;
      const active = running.get(id);
      const retry =
        value.source_attempt_id && queue.attempts?.[value.source_attempt_id];
      if (
        active
          ? active !== value.attempt_id
          : value.stage === 'launched' ||
            (value.operation === 'retry'
              ? !retry || retry.status !== 'retry_wait' || !!retry.late_delivery
              : !waiting.has(id))
      ) {
        entries.delete(id);
      } else if (
        value.operation === 'retry' &&
        value.stage === 'waiting' &&
        value.reason
      ) {
        const rung = liveRetry(queue, retry);
        if (!rung || rung.next_at === null) {
          entries.delete(id);
        } else {
          row.value = {
            ...value,
            next_check_at: rung.next_at,
            reason: rung.deferred_reason ?? value.reason
          };
        }
      }
    }
    return Object.fromEntries(
      [...entries].map(([key, row]) => [key, row.value])
    );
  }

  return { begin, claim, current, wait, update, install, snapshot };
}
