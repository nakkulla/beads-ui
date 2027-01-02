import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { workspaceStateDir } from './state-paths.js';

export const ATTEMPT_PANE_MARKER = '@bdui_worker_attempt';

/**
 * @param {string} workspace
 * @param {string} attempt_id
 */
export function hubAttemptDirectory(workspace, attempt_id) {
  const digest = createHash('sha256').update(attempt_id).digest('hex');
  return path.join(workspaceStateDir(workspace), 'hub-attempts', digest);
}

/**
 * @param {string} dir
 * @param {string} file
 * @param {any} record
 */
export function writeHubRecord(dir, file, record) {
  const tmp = path.join(dir, randomUUID());
  fs.writeFileSync(tmp, JSON.stringify(record), { mode: 0o600, flag: 'wx' });
  fs.renameSync(tmp, path.join(dir, file));
}

/**
 * Publish a complete stop receipt without replacing an existing request.
 *
 * @param {string} dir
 * @param {any} record
 */
export function reserveHubStop(dir, record) {
  return reserveHubRecord(dir, 'stop.json', record);
}

/**
 * The pane and Worker can discover the same conversation concurrently.
 *
 * @param {string} dir
 * @param {'stop.json'|'conversation.json'|'control.json'} file
 * @param {any} record
 */
export function reserveHubRecord(dir, file, record) {
  const tmp = path.join(dir, randomUUID());
  fs.writeFileSync(tmp, JSON.stringify(record), { mode: 0o600, flag: 'wx' });
  try {
    fs.linkSync(tmp, path.join(dir, file));
    return true;
  } catch (err) {
    if (/** @type {NodeJS.ErrnoException} */ (err).code !== 'EEXIST') {
      throw err;
    }
    return false;
  } finally {
    fs.unlinkSync(tmp);
  }
}

/**
 * @param {string} dir
 * @param {string} file
 * @param {string} attempt_id
 */
export function readHubRecord(dir, file, attempt_id) {
  try {
    const record = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
    return record?.attempt_id === attempt_id ? record : null;
  } catch {
    return null;
  }
}

/**
 * @param {string} dir
 * @param {string} file
 */
export function hubRecordAbsent(dir, file) {
  try {
    fs.lstatSync(path.join(dir, file));
    return false;
  } catch (error) {
    return /** @type {NodeJS.ErrnoException} */ (error).code === 'ENOENT';
  }
}

/**
 * @typedef {{ account: string, session_id: string, start: 'new'|'resume' }} ClaudeStartupDiagnostic
 */

/**
 * Only consume the diagnostic of the bootstrap and session that exited.
 *
 * @param {string} dir
 * @param {any} attempt
 * @returns {ClaudeStartupDiagnostic|null}
 */
export function claudeStartupDiagnostic(dir, attempt) {
  const { attempt_id } = attempt;
  const owner = readHubRecord(dir, 'owner.json', attempt_id);
  const exit = readHubRecord(dir, 'exit.json', attempt_id);
  const diagnostic = exit?.startup_diagnostic;
  return attempt.runner === 'claude' &&
    attempt.transport === 'hub' &&
    owner?.bead_id === attempt.bead_id &&
    owner.mux === 'herdr' &&
    Number.isFinite(owner.bootstrap_started_at) &&
    (!attempt.interactive?.pane_id ||
      attempt.interactive.pane_id === owner.pane_id) &&
    matchesHubBootstrap(exit, owner) &&
    exit.code === 1 &&
    !exit.verdict?.blocked &&
    !attempt.withdrawn &&
    !attempt.hub_close_intent &&
    hubRecordAbsent(dir, 'stop.json') &&
    hubRecordAbsent(dir, 'initialized.json') &&
    typeof diagnostic?.account === 'string' &&
    diagnostic.account.length > 0 &&
    diagnostic.account === attempt.claude_account &&
    typeof diagnostic.session_id === 'string' &&
    diagnostic.session_id.length > 0 &&
    diagnostic.session_id === attempt.session_id &&
    (diagnostic.start === 'new' || diagnostic.start === 'resume')
    ? diagnostic
    : null;
}

/**
 * A second open can observe the original reservation but cannot replace its
 * command or its account environment.
 *
 * @param {string} dir
 * @param {any} record
 */
export function reserveHubCommand(dir, record) {
  fs.mkdirSync(path.dirname(dir), { recursive: true, mode: 0o700 });
  fs.mkdirSync(dir, { mode: 0o700 });
  writeHubRecord(dir, 'command.json', record);
}

/**
 * Bind a result-driven stop to the bootstrap that actually launched this window.
 *
 * @param {any} record
 * @param {any} owner
 */
export function matchesHubBootstrap(record, owner) {
  return (
    !!record &&
    !!owner &&
    !!owner.pane_id &&
    Number.isInteger(owner.bootstrap_pid) &&
    owner.bootstrap_pid > 0 &&
    [
      'attempt_id',
      'bead_id',
      'pane_id',
      'mux',
      'bootstrap_pid',
      'bootstrap_started_at',
      'pane_group'
    ].every((key) => record[key] === owner[key])
  );
}

/** @param {any} attempt */
export function hubWindowPending(attempt) {
  return (
    attempt?.transport === 'hub' &&
    attempt.hub_phase !== 'refused' &&
    (attempt.hub_phase !== 'closed' ||
      (attempt.status === 'running' &&
        (attempt.control?.kind === 'pause' || attempt.hub_close_intent)))
  );
}

/**
 * @param {import('./queue-store.js').Queue} queue
 * @param {string} bead_id
 */
export function hubOwner(queue, bead_id) {
  return Object.values(queue.attempts).find(
    (attempt) => attempt.bead_id === bead_id && hubWindowPending(attempt)
  );
}
