import path from 'node:path';
import { ATTEMPT_PANE_MARKER, hubWindowPending } from './hub-attempt.js';
import { isImplementationSource } from './implementation-attempt.js';
import { activeDirectWait } from './queue-store.js';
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
 * The window a return click reopened as a plain conversation: a person's own
 * window with no entry prompt and no result to read.
 *
 * @param {any} record
 */
export function isPlainRestore(record) {
  return (
    record?.kind === 'inquiry' &&
    record.mode === 'resume' &&
    !!record.opening_id &&
    !record.conversation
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
    activeDirectWait(queue, bead_id) ||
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
 * Whether the pane shows this conversation. A window that just opened names
 * neither its runner nor its session, Codex stays so until the first input and
 * agy never marks the pane. A pane that names no session therefore counts only
 * when it is the very window the Worker recorded.
 *
 * @param {Launcher} launcher
 * @param {any} attempt
 * @param {{pane:string,session_id:string|null}} row
 * @param {string|null|undefined} recorded
 */
async function showsSession(launcher, attempt, row, recorded) {
  const { session_id, runner } = attempt;
  if (runner === 'agy') {
    const listed = await launcher.agySessionId(row.pane);
    return (
      listed.ok &&
      (listed.session_id
        ? listed.session_id === session_id
        : row.pane === recorded)
    );
  }
  return row.session_id
    ? row.session_id === session_id &&
        launcher.sessionInPane(session_id, runner, row.pane)
    : row.pane === recorded;
}

/**
 * Give a reopened runner a bounded time to connect to its conversation. Codex
 * has nothing to show before the first input, so its window only has to live.
 *
 * @param {Launcher} launcher
 * @param {any} attempt
 * @param {string} pane
 * @param {(ms:number)=>Promise<unknown>} sleep
 * @returns {Promise<'connected'|'waiting'|'gone'>}
 */
export async function awaitRestored(launcher, attempt, pane, sleep) {
  const { bead_id, runner, session_id } = attempt;
  const target = { marker: INQUIRY_PANE_MARKER, key: bead_id };
  const tries = runner === 'codex' ? 3 : 16;
  for (let i = 0; i < tries; i += 1) {
    if ((await launcher.paneAlive(pane, target)) === 'dead') {
      return 'gone';
    }
    if (runner === 'agy') {
      const listed = await launcher.agySessionId(pane);
      if (listed.ok && listed.session_id === session_id) {
        return 'connected';
      }
    } else if (await launcher.sessionInPane(session_id, runner, pane)) {
      return 'connected';
    }
    await sleep(500);
  }
  return runner === 'codex' ? 'connected' : 'waiting';
}

/**
 * @param {Launcher} launcher
 * @param {any} attempt
 * @param {(pane:string)=>Promise<unknown>} beforeFocus
 * @param {string|null} [restored] - The recorded pane of a reopened conversation.
 */
export async function focusAttemptWindow(
  launcher,
  attempt,
  beforeFocus,
  restored = null
) {
  const inquiry = restored !== null;
  const recorded = restored ?? attempt.interactive?.pane_id;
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
    (pane.agent_runtime && pane.agent_runtime !== runner) ||
    !pane.cwd ||
    path.resolve(pane.cwd) !== path.resolve(cwd) ||
    (pane.attempt_id && pane.attempt_id !== attempt_id) ||
    (pane.key && pane.key !== bead_id) ||
    (pane.attempt_id
      ? inquiry || attempt.transport !== 'hub'
      : pane.key !== bead_id ||
        (!inquiry &&
          attempt.transport === 'hub' &&
          pane.pane !== attempt.interactive?.pane_id)) ||
    !(await showsSession(launcher, attempt, pane, recorded))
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
        !(await showsSession(launcher, attempt, pane, recorded))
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
