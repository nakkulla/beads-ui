/**
 * Reader for the `session_ref` bead metadata key (UI-4xzk §3).
 *
 * The key is owned by the dotfiles workflow contract: an interactive session
 * appends `<provider>:<session-id>@<host>` to it when it claims an issue, and
 * the LAST valid item is the current session. beads-ui is a CONSUMER — it never
 * writes the key, and every malformed piece is dropped rather than rejected, so
 * a partially broken value still shows the items it can explain.
 *
 * The module answers three questions: what does the value say, where is that
 * session's transcript on THIS machine, and what would resume it.
 */
import fs from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { debug } from '../logging.js';
import { findClaudeSessionFile } from './claude-effort-observer.js';
import {
  codexRolloutDateDirs,
  codexRolloutFilePath
} from './codex-effort-observer.js';
import { locateHermesSession } from './hermes-session.js';

const log = debug('worker:session-ref');

/**
 * One item of the contract value, as written by the session that claimed the
 * bead. `index` is the position in the ORIGINAL value, preserved across dropped
 * items because the history order is a fact.
 *
 * @typedef {Object} SessionRefEntry
 * @property {number} index
 * @property {'claude'|'codex'|'hermes'|'agy'} provider
 * @property {string} session_id
 * @property {string} host
 */

/**
 * One item projected for display, plus what this server could learn about it.
 *
 * @typedef {Object} SessionRefView
 * @property {number} index
 * @property {'claude'|'codex'|'hermes'|'agy'} provider
 * @property {string} session_id
 * @property {string} host
 * @property {boolean} current - Last valid item of the value.
 * @property {'local'|'remote'|'missing'} locality
 * @property {number|null} last_event_at - Transcript mtime in epoch ms; only
 * when the file was found on this machine.
 * @property {string|null} resume_command - Shell-safe resume command, or null
 * when the session id cannot be a safe single argument.
 */

/**
 * Result of locating one session's transcript on this machine.
 *
 * @typedef {Object} SessionRefLocation
 * @property {'local'|'remote'|'missing'} locality
 * @property {string|null} file
 * @property {number|null} last_event_at
 */

/**
 * Item grammar of the contract value (dotfiles-sdqo §7).
 *
 * @type {RegExp}
 */
const ITEM_RE = /^(claude|codex|hermes|agy):([^:@;\s]+)@(\S+)$/;

/**
 * Narrower id grammar for anything that leaves this process as a path segment
 * or a shell argument. The contract grammar admits path separators, `..`, and
 * shell metacharacters; this one does not.
 *
 * @type {RegExp}
 */
const SAFE_SESSION_ID_RE = /^[A-Za-z0-9._-]+$/;

/**
 * Whether a session id may be used as a path segment and as a shell argument.
 *
 * @param {unknown} session_id
 * @returns {boolean}
 */
export function isSafeSessionId(session_id) {
  return typeof session_id === 'string' && SAFE_SESSION_ID_RE.test(session_id);
}

/**
 * How many day directories back a NON-UUIDv7 codex session id is searched for.
 * A v7 id carries its own timestamp and never reaches this scan.
 *
 * @type {number}
 */
export const CODEX_SCAN_DAYS = 30;

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Parse the contract value into its valid items, preserving original indexes.
 *
 * @param {unknown} value
 * @returns {SessionRefEntry[]}
 */
export function parseSessionRef(value) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    return [];
  }
  /** @type {SessionRefEntry[]} */
  const entries = [];
  // EXACTLY the contract separator `'; '`. Splitting on a bare `;` would be
  // beads-ui redefining the grammar it only consumes: a value written without
  // the space is malformed, and admitting it would promote its tail to a valid
  // item — which then becomes `current` and gains transcript authorization
  // (§4.3) on the strength of a separator the contract never wrote.
  const items = value.split('; ');
  for (let index = 0; index < items.length; index += 1) {
    const match = ITEM_RE.exec(items[index].trim());
    if (match === null) {
      continue;
    }
    entries.push({
      index,
      provider: /** @type {SessionRefEntry['provider']} */ (match[1]),
      session_id: match[2],
      host: match[3]
    });
  }
  return entries;
}

/**
 * First DNS label of a host name, lower-cased. `os.hostname()` reports
 * `isy-macstudioui-MacStudio-2.local` where `hostname -s` (what a session
 * records) reports `isy-macstudioui-MacStudio-2`, so only the first label can
 * be compared.
 *
 * @param {string} host
 */
function firstLabel(host) {
  return host.split('.')[0].toLowerCase();
}

/**
 * Epoch ms a UUIDv7 encodes in its first 48 bits, or null for any other id
 * shape. Version nibble is the 15th character of the canonical form. Exported
 * because a codex thread id IS a v7 uuid, so its own value is what dates the
 * rollout directory a native-child scan has to open (UI-mn5u §6.1).
 *
 * @param {string} session_id
 * @returns {number|null}
 */
export function uuidV7StartedAt(session_id) {
  if (session_id.length < 15 || session_id[14] !== '7') {
    return null;
  }
  const hex = session_id.slice(0, 8) + session_id.slice(9, 13);
  if (!/^[0-9a-fA-F]{12}$/.test(hex)) {
    return null;
  }
  const started_at = Number.parseInt(hex, 16);
  return Number.isFinite(started_at) ? started_at : null;
}

/**
 * Newest-first scan of the codex rollout day directories for a session id whose
 * own shape carries no timestamp.
 *
 * @param {string} session_id
 * @param {{ fs: Pick<typeof fs, 'readdirSync'>, home_dir: string, sessions_root?: string, now: () => number }} input
 * @returns {string|null}
 */
function scanCodexRollout(session_id, input) {
  const sessions_root =
    typeof input.sessions_root === 'string' && input.sessions_root.length > 0
      ? input.sessions_root
      : path.join(input.home_dir, '.codex', 'sessions');
  const suffix = `-${session_id}.jsonl`;
  const base = input.now();
  for (let back = 0; back < CODEX_SCAN_DAYS; back += 1) {
    const dir = path.join(
      sessions_root,
      codexRolloutDateDirs(base - back * DAY_MS)[0]
    );
    /** @type {string[]} */
    let names;
    try {
      names = input.fs.readdirSync(dir);
    } catch {
      continue;
    }
    const match = names.find(
      (name) => name.startsWith('rollout-') && name.endsWith(suffix)
    );
    if (match !== undefined) {
      return path.join(dir, match);
    }
  }
  return null;
}

/**
 * The Antigravity CLI (`agy`) transcript of one conversation, or null when it
 * is not on disk. The id is a path segment of a fixed layout under
 * `~/.gemini/antigravity-cli/brain/`, so `.` and `..` are refused before any
 * path is built.
 *
 * @param {string} session_id
 * @param {{ home_dir: string, fs: Pick<typeof fs, 'statSync'> }} options
 * @returns {string|null}
 */
function agyTranscriptFile(session_id, options) {
  if (session_id === '.' || session_id === '..') {
    return null;
  }
  const file = path.join(
    options.home_dir,
    '.gemini',
    'antigravity-cli',
    'brain',
    session_id,
    '.system_generated',
    'logs',
    'transcript_full.jsonl'
  );
  try {
    options.fs.statSync(file);
    return file;
  } catch {
    return null;
  }
}

/**
 * Locate one item's transcript file on this machine.
 *
 * @param {SessionRefEntry} entry
 * @param {{ home_dir?: string, hostname?: string, sessions_root?: string, hermes_home?: string, fs?: Pick<typeof fs, 'readdirSync' | 'statSync'>, now?: () => number }} [options]
 * @returns {SessionRefLocation}
 */
export function resolveSessionFile(entry, options = {}) {
  /** @type {SessionRefLocation} */
  const absent = { locality: 'missing', file: null, last_event_at: null };
  if (!SAFE_SESSION_ID_RE.test(entry.session_id)) {
    return absent;
  }
  // A differing host label is NOT proof the session lives elsewhere: macOS
  // rewrites `kern.hostname` (what `os.hostname()` and a session's
  // `socket.gethostname()` both report) on network changes — this machine went
  // `isy-macstudioui-MacStudio-2` → `Mac` between one session's write and the
  // next dispatch (UI-82jx), and the label mismatch alone refused a fork whose
  // transcript sat right here. So a mismatch only downgrades the label from an
  // answer to a hint: the transcript's presence in THIS home decides, and
  // `remote` is what a mismatched label means when nothing is found.
  const hostname = options.hostname || os.hostname();
  const host_matches = firstLabel(entry.host) === firstLabel(hostname);
  const file_system = options.fs || fs;
  const home_dir = options.home_dir || os.homedir();
  if (entry.provider === 'hermes') {
    if (!host_matches) {
      return { locality: 'remote', file: null, last_event_at: null };
    }
    const located = locateHermesSession(entry.session_id, options);
    return located === null ? absent : { locality: 'local', ...located };
  }
  /** @type {string|null} */
  let file;
  if (entry.provider === 'agy') {
    file = agyTranscriptFile(entry.session_id, {
      home_dir,
      fs: file_system
    });
  } else if (entry.provider === 'claude') {
    file = findClaudeSessionFile(entry.session_id, {
      home_dir,
      fs: file_system
    });
  } else {
    const started_at = uuidV7StartedAt(entry.session_id);
    const now = options.now || (() => Date.now());
    // The account-specific `CODEX_HOME` mirror the launch used, when the caller
    // knows it: probing the default home for an account attempt reads another
    // account's transcripts (codex-orchestration-parity §6.1).
    const sessions_root =
      typeof options.sessions_root === 'string' &&
      options.sessions_root.length > 0
        ? options.sessions_root
        : undefined;
    file =
      started_at === null
        ? scanCodexRollout(entry.session_id, {
            fs: file_system,
            home_dir,
            ...(sessions_root ? { sessions_root } : {}),
            now
          })
        : codexRolloutFilePath({
            session_id: entry.session_id,
            started_at,
            fs: file_system,
            home_dir,
            ...(sessions_root ? { sessions_root } : {}),
            now
          });
  }
  if (file === null) {
    return host_matches
      ? absent
      : { locality: 'remote', file: null, last_event_at: null };
  }
  /** @type {number|null} */
  let last_event_at = null;
  try {
    const stat = file_system.statSync(file);
    last_event_at =
      typeof stat.mtimeMs === 'number' && Number.isFinite(stat.mtimeMs)
        ? stat.mtimeMs
        : null;
  } catch (err) {
    log('session transcript stat failed for %s: %o', entry.session_id, err);
  }
  return { locality: 'local', file, last_event_at };
}

/**
 * Locate comparison sources without blocking concurrent requests on disk reads.
 *
 * @param {SessionRefEntry} entry
 * @param {{ home_dir?: string, sessions_root?: string, now?: () => number, listDirectory?: (dir: string) => Promise<string[]>, hasEntry?: (dir: string, name: string) => boolean|Promise<boolean>, unique?: boolean }} [options]
 * @returns {Promise<string|null>}
 */
export async function locateCompareSessionFile(entry, options = {}) {
  const listDirectory = options.listDirectory ?? readdir;
  const id = entry.session_id;
  if (!isSafeSessionId(id) || id === '.' || id === '..') {
    return null;
  }
  const home_dir = options.home_dir || os.homedir();
  if (entry.provider === 'agy') {
    return path.join(
      home_dir,
      '.gemini',
      'antigravity-cli',
      'brain',
      id,
      '.system_generated',
      'logs',
      'transcript_full.jsonl'
    );
  }
  if (entry.provider === 'claude') {
    const projects = path.join(home_dir, '.claude', 'projects');
    for (const name of await listDirectory(projects).catch(() => [])) {
      const project = path.join(projects, name);
      const filename = `${id}.jsonl`;
      if (options.hasEntry) {
        const has_entry = options.hasEntry(project, filename);
        if (!(typeof has_entry === 'boolean' ? has_entry : await has_entry)) {
          continue;
        }
      }
      const file = path.join(project, filename);
      if ((await stat(file).catch(() => null))?.isFile()) {
        return file;
      }
    }
    return null;
  }
  if (entry.provider !== 'codex') {
    return null;
  }
  const sessions_root =
    options.sessions_root || path.join(home_dir, '.codex', 'sessions');
  const date = uuidV7StartedAt(id);
  const now = options.now?.() ?? Date.now();
  const days =
    date === null
      ? Array.from(
          { length: CODEX_SCAN_DAYS },
          (_, back) => codexRolloutDateDirs(now - back * DAY_MS)[0]
        )
      : codexRolloutDateDirs(date);
  /** @type {string|null} */
  let match = null;
  for (const day of new Set(days)) {
    const dir = path.join(sessions_root, day);
    const names = await listDirectory(dir).catch(() => []);
    for (const name of names) {
      if (!name.startsWith('rollout-') || !name.endsWith(`-${id}.jsonl`)) {
        continue;
      }
      if (!options.unique) {
        return path.join(dir, name);
      }
      if (match !== null) {
        return null;
      }
      match = path.join(dir, name);
    }
  }
  return match;
}

/**
 * Read only the Codex metadata header; an unavailable directory uses the caller's checkout.
 *
 * @param {string} session_id
 * @param {{ home_dir?: string, hostname?: string, sessions_root?: string, fs?: any, now?: () => number }} [options]
 * @returns {string|null}
 */
export function codexSessionDirectory(session_id, options = {}) {
  const located = resolveSessionFile(
    {
      index: 0,
      provider: 'codex',
      session_id,
      host: options.hostname || os.hostname()
    },
    options
  );
  if (located.file === null) {
    return null;
  }
  const file_system = options.fs || fs;
  try {
    const fd = file_system.openSync(located.file, 'r');
    const buffer = Buffer.alloc(64 * 1024);
    let bytes;
    try {
      bytes = file_system.readSync(fd, buffer, 0, buffer.length, 0);
    } finally {
      file_system.closeSync(fd);
    }
    const first = buffer.subarray(0, bytes).toString('utf8').split('\n')[0];
    const meta = JSON.parse(first);
    const cwd = meta.type === 'session_meta' ? meta.payload?.cwd : null;
    return typeof cwd === 'string' &&
      path.isAbsolute(cwd) &&
      file_system.statSync(cwd).isDirectory()
      ? cwd
      : null;
  } catch {
    return null;
  }
}

/**
 * The command that reattaches a terminal to one session, or null when the id
 * cannot be a safe single argument.
 *
 * The contract grammar admits `$()`, backticks and spaces; those ids get no
 * command rather than a quoted-but-surprising one. A LEADING `-` passes the
 * narrow grammar but both CLIs would read it as an option, so it is refused
 * too. The narrow grammar excludes the single quote, so the quoting below
 * always closes.
 *
 * @param {SessionRefEntry} entry
 * @returns {string|null}
 */
export function sessionResumeCommand(entry) {
  if (
    entry.provider === 'hermes' ||
    !SAFE_SESSION_ID_RE.test(entry.session_id) ||
    entry.session_id.startsWith('-')
  ) {
    return null;
  }
  if (entry.provider === 'agy') {
    return `agy --conversation '${entry.session_id}'`;
  }
  return entry.provider === 'claude'
    ? `claude --resume '${entry.session_id}'`
    : `codex resume '${entry.session_id}'`;
}

/**
 * Verdict of the fork qualification (UI-p206 §3): the session to fork, or the
 * reason this bead gets today's fresh dispatch instead.
 *
 * @typedef {{ ok: true, provider: 'claude'|'codex', session_id: string }
 *   | { ok: false, reason: 'no_session_ref'|'unsafe_session_id'|'provider_mismatch'|'not_local' }} SessionForkQualification
 */

/**
 * The provider of the bead's CURRENT recorded session, whatever its transcript
 * turns out to be (codex-orchestration-parity §4.1).
 *
 * A source that cannot be forked is still a source: the same-provider fresh
 * fallback runs on THIS provider, so a missing transcript or a broken id never
 * moves the work to the other CLI. `null` means no source at all, which is the
 * only case that follows current execution settings.
 *
 * @param {Record<string, unknown>|null|undefined} metadata
 * @returns {'claude'|'codex'|null}
 */
export function recordedSessionProvider(metadata) {
  const entries = parseSessionRef(
    metadata && typeof metadata === 'object' ? metadata.session_ref : null
  );
  const current = entries[entries.length - 1];
  return current === undefined ||
    current.provider === 'hermes' ||
    current.provider === 'agy'
    ? null
    : current.provider;
}

/**
 * Whether an attempt's OWN recorded runner session can be reopened on this
 * machine: a known runner, a recorded session id, and its transcript found
 * locally. The refusal names which of the three failed; a transcript found
 * nowhere under a mismatched host label reads `other_host`.
 *
 * An agy session qualifies for a same-session reopen (`--conversation`); it is
 * never a fork source, which `qualifyInteractiveForkSource` enforces.
 *
 * @param {{ attempt?: { runner?: string, session_id?: string|null }|null, hostname?: string, options?: Parameters<typeof resolveSessionFile>[1] }} input
 * @returns {{ ok: true, session_id: string, provider: 'claude'|'codex'|'agy' }|{ ok: false, provider: 'claude'|'codex'|'agy'|null, reason: 'runner_unknown'|'attempt_session_missing'|'attempt_transcript_missing'|'other_host' }}
 */
export function qualifyAttemptSession({ attempt, hostname, options = {} }) {
  const provider =
    attempt?.runner === 'claude' ||
    attempt?.runner === 'codex' ||
    attempt?.runner === 'agy'
      ? attempt.runner
      : null;
  if (provider === null) {
    return { ok: false, provider: null, reason: 'runner_unknown' };
  }
  const session_id = attempt?.session_id;
  if (typeof session_id !== 'string' || session_id.length === 0) {
    return { ok: false, provider, reason: 'attempt_session_missing' };
  }
  const located = resolveSessionFile(
    {
      index: 0,
      provider,
      session_id,
      host: hostname || options.hostname || os.hostname()
    },
    options
  );
  if (located.locality === 'local') {
    return { ok: true, session_id, provider };
  }
  return {
    ok: false,
    provider,
    reason:
      located.locality === 'remote'
        ? 'other_host'
        : 'attempt_transcript_missing'
  };
}

/**
 * Select the attempt transcript, then the recorded ref, then a fresh session.
 * An attempt without a recorded session is not a fork source. agy cannot fork:
 * an agy attempt is never a fork source, but its runner still names the fresh
 * session's provider.
 *
 * @param {{ attempt?: { runner?: string, session_id?: string|null }|null, metadata?: Record<string, unknown>|null, hostname?: string, options?: Parameters<typeof qualifySessionFork>[2] }} input
 * @returns {{ session_id: string, provider: 'claude'|'codex', source: 'attempt'|'session_ref', fallback_reason: null }|{ session_id: null, provider: 'claude'|'codex'|'agy'|null, source: 'fresh', fallback_reason: string|null }}
 */
export function qualifyInteractiveForkSource({
  attempt,
  metadata,
  hostname,
  options = {}
}) {
  const own = qualifyAttemptSession({ attempt, hostname, options });
  const attempt_runner = own.provider;
  const has_attempt_source =
    own.ok ||
    own.reason === 'attempt_transcript_missing' ||
    own.reason === 'other_host';
  if (own.ok && own.provider !== 'agy') {
    return {
      session_id: own.session_id,
      provider: own.provider,
      source: 'attempt',
      fallback_reason: null
    };
  }
  const qualified = qualifySessionFork(metadata, null, options);
  if (qualified.ok) {
    return {
      session_id: qualified.session_id,
      provider: qualified.provider,
      source: 'session_ref',
      fallback_reason: null
    };
  }
  return {
    session_id: null,
    provider:
      (has_attempt_source ? attempt_runner : null) ??
      recordedSessionProvider(metadata),
    source: 'fresh',
    // Only a reopenable agy session reaches here with `own.ok`.
    fallback_reason: own.ok
      ? 'attempt_unforkable'
      : has_attempt_source
        ? 'attempt_transcript_missing'
        : qualified.reason
  };
}

/**
 * Whether the bead's CURRENT `session_ref` item may be forked to open the first
 * EXTERNAL conflict-resolution session (UI-p206 §3).
 *
 * Only the LAST valid item is a candidate: an earlier one is a session this
 * bead has already moved on from, so inheriting its context would be inheriting
 * a superseded understanding of the work.
 *
 * The four rejection reasons are judged IN THIS ORDER, and `unsafe_session_id`
 * comes before `not_local` on purpose: `resolveSessionFile` folds a narrow-
 * grammar failure into `locality: 'missing'`, so leaving it to that call would
 * merge two different facts — "the id is not usable as an argument" and "no
 * transcript is here" — into one reason. The unsafe check is also WIDER than
 * `isSafeSessionId` alone: that grammar admits a leading `-`, which both CLIs
 * would read as an option rather than a session id. `sessionResumeCommand`
 * refuses it for exactly the same reason, and this argv path has the same
 * exposure.
 *
 * The original session's liveness is deliberately NOT judged. A fork writes
 * nothing to the original transcript (§1.2), so there is nothing to be safe
 * from, and a transcript mtime cannot tell an idle open session from a closed
 * one anyway.
 *
 * @param {Record<string, unknown>|null|undefined} metadata
 * @param {string|null} runner_name - The runner this dispatch resolved to
 * (`resolved.exec.runner`); a different CLI cannot fork this session at all.
 * `null` means the CALLER follows the recorded provider instead of pinning one
 * (codex-orchestration-parity §4.1) — the qualification then reports which
 * provider it qualified, and the caller launches with that. Display-only Hermes
 * entries take the no-source fallback before any runner is selected.
 * @param {{ home_dir?: string, hostname?: string, fs?: Pick<typeof fs, 'readdirSync' | 'statSync'>, now?: () => number }} [options]
 * @returns {SessionForkQualification}
 */
export function qualifySessionFork(metadata, runner_name, options = {}) {
  const entries = parseSessionRef(
    metadata && typeof metadata === 'object' ? metadata.session_ref : null
  );
  const current = entries[entries.length - 1];
  if (current === undefined) {
    return { ok: false, reason: 'no_session_ref' };
  }
  return qualifySessionEntry(current, runner_name, options);
}

/**
 * Qualify one named session as a fork source by the same three checks, in
 * the same order, that {@link qualifySessionFork} applies to the current
 * `session_ref` item. A caller that already knows WHICH session it must fork
 * (an 외부 작업 완료 conversation's own session, UI-18a5 §3.4) passes it here
 * instead of re-picking the newest item.
 *
 * @param {SessionRefEntry} current
 * @param {string|null} runner_name
 * @param {{ home_dir?: string, hostname?: string, fs?: Pick<typeof fs, 'readdirSync' | 'statSync'>, now?: () => number }} [options]
 * @returns {SessionForkQualification}
 */
export function qualifySessionEntry(current, runner_name, options = {}) {
  if (current.provider === 'hermes' || current.provider === 'agy') {
    return { ok: false, reason: 'no_session_ref' };
  }
  if (
    !isSafeSessionId(current.session_id) ||
    current.session_id.startsWith('-')
  ) {
    return { ok: false, reason: 'unsafe_session_id' };
  }
  if (runner_name !== null && current.provider !== runner_name) {
    return { ok: false, reason: 'provider_mismatch' };
  }
  // `local` already means the transcript file was found in this home (the
  // host label is only a hint there — UI-82jx), so no separate probe follows.
  if (resolveSessionFile(current, options).locality !== 'local') {
    return { ok: false, reason: 'not_local' };
  }
  return {
    ok: true,
    provider: current.provider,
    session_id: current.session_id
  };
}

/**
 * Project one bead's metadata bag onto the display items (§3.3).
 *
 * The transcript PATH is deliberately not carried: it is a fact about this
 * server's HOME, and no client needs it to open the drawer.
 *
 * @param {Record<string, unknown>|null|undefined} metadata
 * @param {{ home_dir?: string, hostname?: string, fs?: Pick<typeof fs, 'readdirSync' | 'statSync'>, now?: () => number }} [options]
 * @returns {SessionRefView[]}
 */
export function sessionRefViews(metadata, options = {}) {
  const entries = parseSessionRef(
    metadata && typeof metadata === 'object' ? metadata.session_ref : null
  );
  const last_index = entries.length - 1;
  return entries.map((entry, position) => {
    const located = resolveSessionFile(entry, options);
    return {
      index: entry.index,
      provider: entry.provider,
      session_id: entry.session_id,
      host: entry.host,
      current: position === last_index,
      locality: located.locality,
      last_event_at: located.last_event_at,
      resume_command: sessionResumeCommand(entry)
    };
  });
}

/**
 * Read a transcript snapshot up to its last COMPLETE record.
 *
 * Bytes after the final newline may be a record still being written, so they
 * are excluded from the snapshot and their offset becomes the tail reader's
 * start — which is what makes the half-written record arrive exactly once, as
 * an append, when its writer finishes it.
 *
 * @param {string} file
 * @param {{ fs?: Pick<typeof fs, 'readFileSync'> }} [options]
 * @returns {{ text: string, boundary: number }|null}
 */
export function readSessionSnapshot(file, options = {}) {
  const file_system = options.fs || fs;
  /** @type {Buffer} */
  let contents;
  try {
    contents = /** @type {Buffer} */ (file_system.readFileSync(file));
  } catch (err) {
    log('session transcript unreadable at %s: %o', file, err);
    return null;
  }
  const newline = contents.lastIndexOf(0x0a);
  const boundary = newline >= 0 ? newline + 1 : 0;
  return { text: contents.subarray(0, boundary).toString('utf8'), boundary };
}
