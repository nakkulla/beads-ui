import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { inspectProcess } from './process-controller.js';

/** @import { ProcessIdentity } from './process-controller.js' */
/** @import { SessionRefEntry } from './session-ref.js' */

/**
 * Return only live, locally registered session processes with an exact start
 * match. A null result means the registry or the process evidence is unreadable.
 *
 * @param {SessionRefEntry} ref
 * @param {{directory?: string, hostname?: string, inspect?: typeof inspectProcess}} [deps]
 * @returns {{identity: ProcessIdentity, cwd: string, session_start: string}[]|null}
 */
export function registeredHumanWaitSessions(ref, deps = {}) {
  const hostname = deps.hostname || os.hostname();
  if (
    ref.provider !== 'claude' ||
    ref.host.split('.')[0].toLowerCase() !==
      hostname.split('.')[0].toLowerCase()
  ) {
    return null;
  }
  const directory =
    deps.directory || path.join(os.homedir(), '.claude', 'sessions');
  const inspect = deps.inspect || inspectProcess;
  /** @type {{identity: ProcessIdentity, cwd: string, session_start: string}[]} */
  const sessions = [];
  try {
    for (const name of fs.readdirSync(directory)) {
      if (!/^\d+\.json$/.test(name)) {
        continue;
      }
      let text;
      try {
        text = fs.readFileSync(path.join(directory, name), 'utf8');
      } catch (err) {
        if (/** @type {NodeJS.ErrnoException} */ (err).code === 'ENOENT') {
          continue;
        }
        return null;
      }
      const entry = JSON.parse(text);
      if (entry.sessionId !== ref.session_id) {
        continue;
      }
      if (
        entry.pid !== Number(name.slice(0, -5)) ||
        entry.pid < 2 ||
        typeof entry.procStart !== 'string' ||
        typeof entry.cwd !== 'string'
      ) {
        return null;
      }
      const session_start = entry.procStart.trim();
      const started_at = Date.parse(`${session_start} GMT`);
      const process = inspect(entry.pid);
      if (!process.ok || !Number.isFinite(started_at)) {
        return null;
      }
      if (!process.alive || process.started_at !== started_at) {
        continue;
      }
      if (typeof process.pgid !== 'number') {
        return null;
      }
      sessions.push({
        identity: { pid: entry.pid, pgid: process.pgid, started_at },
        cwd: entry.cwd,
        session_start
      });
    }
  } catch {
    return null;
  }
  return sessions;
}
