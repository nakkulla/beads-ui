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
  const tmp = path.join(dir, randomUUID());
  fs.writeFileSync(tmp, JSON.stringify(record), { mode: 0o600, flag: 'wx' });
  try {
    fs.linkSync(tmp, path.join(dir, 'stop.json'));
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
