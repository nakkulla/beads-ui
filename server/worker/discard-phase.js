export const DISCARD_TERMINAL_PHASES = Object.freeze(['done', 'abandoned']);

/**
 * Every phase a discard operation can stand at. The coordinator's `advance`
 * is typed by this list, so a phase it writes and this list lacks fails the
 * type check instead of leaving a state the force exit table does not know.
 */
export const DISCARD_PHASES = Object.freeze(
  /** @type {const} */ ([
    'requested',
    'backup_verified',
    'runner_terminated',
    'pr_closed',
    'worktree_removed',
    'local_ref_removed',
    'remote_ref_removed',
    'phase_children_deleted',
    'parent_reset',
    'stale_worktree_removed',
    'stale_local_ref_removed',
    'merged_revert',
    'revert_source_observed',
    'revert_local_prepared',
    'revert_local_ready',
    'revert_remote_pushed',
    'revert_pr_created',
    'revert_worktree_removed',
    'revert_bead_resolved',
    'revert_pr_url_bound',
    'revert_pr_wait',
    'rollback_base_sync',
    'rollback_verified',
    'rollback_source_cleanup',
    'rollback_source_local_removed',
    'rollback_source_remote_removed',
    'rollback_revert_local_removed',
    'rollback_revert_remote_removed',
    'rollback_phase_children_deleting',
    'rollback_phase_children_deleted',
    'rollback_finalized',
    // Retired phases an older record can still stand at.
    'bead_opened',
    'bead_pr_url_cleared',
    'rollback_bead_opened',
    'rollback_pr_url_cleared',
    'done',
    'abandoned'
  ])
);

/** @typedef {typeof DISCARD_PHASES[number]} DiscardPhase */

/**
 * Report whether a normalized discard operation still owns active work.
 *
 * @param {{ phase?: unknown }|null|undefined} operation
 */
export function discardOperationActive(operation) {
  if (!operation || typeof operation !== 'object' || Array.isArray(operation)) {
    return false;
  }
  return (
    typeof operation.phase === 'string' &&
    !DISCARD_TERMINAL_PHASES.includes(operation.phase)
  );
}
