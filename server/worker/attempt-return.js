import path from 'node:path';
import { ATTEMPT_PANE_MARKER, hubWindowPending } from './hub-attempt.js';
import { isImplementationSource } from './implementation-attempt.js';
import { isSafeSessionId } from './session-ref.js';
import {
  INQUIRY_PANE_MARKER,
  SESSION_LANE_PANE_MARKER
} from './tmux-launcher.js';

/** @typedef {ReturnType<typeof import('./tmux-launcher.js').createTmuxLauncher>} Launcher */

/**
 * Only the original conversation can be opened here. Existing recovery,
 * pause, hold and separate resolution paths keep their own launchers.
 *
 * @param {any} attempt
 */
export function stoppedAttemptSession(attempt) {
  return (
    !!attempt?.session_id &&
    (['failed', 'orphaned', 'stopped'].includes(attempt.status) ||
      (attempt.status === 'waiting' &&
        attempt.cause === 'base_moved' &&
        !attempt.cause_detail?.recovery))
  );
}

/**
 * A projection of the latest attempt only. Live process and pane evidence
 * must be read again at click time, never while drawing a snapshot.
 *
 * @param {string} workspace
 * @param {any} queue
 * @param {any} attempt
 * @returns {'focus'|'restore'|null}
 */
export function attemptReturnKind(workspace, queue, attempt) {
  if (
    !isImplementationSource(attempt) ||
    !attempt.attempt_id ||
    !attempt.repo ||
    path.resolve(attempt.repo) !== path.resolve(workspace) ||
    !['claude', 'codex', 'agy'].includes(attempt.runner) ||
    !isSafeSessionId(attempt.session_id) ||
    attempt.session_id.startsWith('-') ||
    ['.', '..'].includes(attempt.session_id) ||
    attempt.withdrawn ||
    attempt.dismissed_at != null ||
    (attempt.control && attempt.control.phase !== 'done') ||
    attempt.hub_close_intent ||
    attempt.session_unconfirmed ||
    attempt.continuity?.phase === 'conversation'
  ) {
    return null;
  }
  const { bead_id, attempt_id } = attempt;
  const windows = queue.interactive_sessions || {};
  if (
    ['inquiry', 'resolve', 'external_resume', 'spec_authoring'].some(
      (kind) => windows[bead_id + ':' + kind]?.settled_at === null
    )
  ) {
    return null;
  }
  const pane = attempt.interactive;
  if (
    pane?.pane_id &&
    pane.gone_at == null &&
    (attempt.transport === 'hub'
      ? attempt.hub_phase === 'live'
      : attempt.exec === 'session' && attempt.status === 'running') &&
    [
      'running',
      'paused',
      'waiting',
      'retry_wait',
      'parked',
      'failed',
      'orphaned'
    ].includes(attempt.status)
  ) {
    return 'focus';
  }
  if (
    !stoppedAttemptSession(attempt) ||
    hubWindowPending(attempt) ||
    attempt.resume_reserved ||
    attempt.continuity?.reserved ||
    attempt.attempt_failure_resume_pending ||
    queue.attempt_failure_resumes?.[bead_id]?.reservation ||
    attempt.cause_detail?.conversation?.ended_by === 'hold' ||
    attempt.cause_detail?.recovery ||
    ['held', 'reserved', 'consuming'].includes(
      attempt.cause_detail?.agy_review?.state
    ) ||
    attempt.conflict_resolution ||
    queue.session_handoffs?.[bead_id] ||
    queue.auto_resume_pending?.some(
      (/** @type {any} */ row) => row.attempt_id === attempt_id
    ) ||
    Object.values(queue.attempts || {}).some(
      (/** @type {any} */ other) =>
        other.resumed_from === attempt_id ||
        (other.attempt_id !== attempt_id &&
          other.session_id === attempt.session_id &&
          (other.status === 'running' || hubWindowPending(other)))
    )
  ) {
    return null;
  }
  return 'restore';
}

/**
 * @param {any} attempt
 */
function attemptMarker(attempt) {
  return attempt.transport === 'hub' && attempt.continuity
    ? { marker: ATTEMPT_PANE_MARKER, key: attempt.attempt_id }
    : { marker: SESSION_LANE_PANE_MARKER, key: attempt.bead_id };
}

/**
 * Check the original pane separately from the runner. An unreadable listing
 * or a live session anywhere else is never evidence of a closed window.
 *
 * @param {Launcher} launcher
 * @param {any} attempt
 */
export async function attemptWindowEnded(launcher, attempt) {
  const listed = await launcher.listPanesExtended(
    SESSION_LANE_PANE_MARKER,
    true
  );
  if (
    !listed.ok ||
    listed.rows.some(
      (row) =>
        row.dead === '0' &&
        (row.session_id === attempt.session_id ||
          row.attempt_id === attempt.attempt_id ||
          row.key === attempt.bead_id)
    )
  ) {
    return false;
  }
  const pane = attempt.interactive?.pane_id;
  return (
    !pane || (await launcher.paneAlive(pane, attemptMarker(attempt))) === 'dead'
  );
}

/**
 * @param {Launcher} launcher
 * @param {any} attempt
 * @param {(pane:string)=>Promise<unknown>} beforeFocus
 * @param {boolean} [inquiry]
 */
export async function focusAttemptWindow(
  launcher,
  attempt,
  beforeFocus,
  inquiry = false
) {
  const { bead_id, attempt_id, session_id, runner } = attempt;
  const marker = inquiry ? INQUIRY_PANE_MARKER : SESSION_LANE_PANE_MARKER;
  const listed = await launcher.listPanesExtended(marker, true);
  if (!listed.ok) {
    return null;
  }
  const live = listed.rows.filter(
    (row) =>
      row.dead === '0' &&
      (row.session_id === session_id ||
        row.attempt_id === attempt_id ||
        row.key === bead_id)
  );
  const pane = live[0];
  const cwd = path.join(attempt.repo, '.worktrees', bead_id);
  if (
    live.length !== 1 ||
    pane.session_id !== session_id ||
    pane.agent_runtime !== runner ||
    !pane.cwd ||
    path.resolve(pane.cwd) !== path.resolve(cwd) ||
    (pane.attempt_id && pane.attempt_id !== attempt_id) ||
    (pane.key && pane.key !== bead_id) ||
    (pane.attempt_id
      ? inquiry || attempt.transport !== 'hub'
      : pane.key !== bead_id ||
        (!inquiry &&
          attempt.transport === 'hub' &&
          pane.pane !== attempt.interactive?.pane_id))
  ) {
    return null;
  }
  const target = pane.attempt_id
    ? { marker: ATTEMPT_PANE_MARKER, key: attempt_id }
    : { marker, key: bead_id };
  const focused = await launcher.focusRunning(
    {
      ...target,
      tmux_session: pane.session,
      window_name: pane.window,
      placement: 'user'
    },
    async (found) => {
      if (
        found !== pane.pane ||
        !(await launcher.sessionInPane(session_id, runner, found))
      ) {
        throw new Error('window_changed');
      }
      await beforeFocus(found);
    },
    true
  );
  return focused.ok &&
    focused.outcome?.session === 'already_running' &&
    focused.outcome.pane_id === pane.pane
    ? focused.outcome
    : null;
}
