/**
 * Account login sessions for the usage card (UI-xm29 §4.1-§4.3).
 *
 * A login session logs one account in WITHOUT moving the active login. Codex
 * runs `codex login --device-auth` in a throwaway `CODEX_HOME` and imports the
 * result with `codex-auth import`; Claude runs `cswap login` in a window of the
 * server-only tmux session `bdui-login-<server pid>`, and cswap owns
 * isolation, identity and storage there. agy runs its launcher under
 * `agy-auth exec-locked` in such a window, signs in the live agy login, and
 * an add keeps it as an `agy-auth save` slot (agy-runtime §3.5). At most one session per provider is
 * in progress. Sessions live in memory only; the server entry's one startup
 * sweep (`cleanupStaleLogins`) removes what a server process that is no
 * longer alive left behind.
 *
 * Nothing a login prints reaches a log: codes, device codes, tokens and tool
 * output stay inside the session, and the only tool text a client sees is the
 * last output line, ANSI stripped and cut to 200 characters.
 *
 * The session core takes every process, tmux, file and clock boundary as a
 * dependency and has no Express in it, so another caller (UI-s4g1) can drive
 * it; the route handlers sit on top.
 *
 * @import { Request, RequestHandler, Response } from 'express'
 * @import { AgyAuthListWithCheckpoint, AgyAuthSlots, AgyCapabilities, RunAgyAuth } from './agy-usage.js'
 */
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { debug } from '../logging.js';
import { agyEmail } from '../worker/agy-model-list.js';
import { probeProviderAfterLogin } from '../worker/attach.js';
import { stateRootDir } from '../worker/state-paths.js';
import { acquireSwitchLock, releaseSwitchLock } from './account-switch.js';
import {
  DEFAULT_AGY_CHANGE_DEPS,
  agyAccountIsolation,
  invalidateCache as invalidateAgyUsageCache,
  listAgyAccounts,
  rereadAgyUsage
} from './agy-usage.js';
import {
  invalidateCache as invalidateClaudeUsageCache,
  listAccountsFresh as listClaudeAccountsFresh,
  resolveCswapPath
} from './claude-usage.js';
import {
  invalidateCache as invalidateCodexUsageCache,
  listAccountsFresh as listCodexAccountsFresh
} from './codex-usage.js';

/**
 * @typedef {'claude'|'codex'|'agy'} LoginProvider
 * @typedef {'claude'|'codex'} CswapProvider
 * @typedef {'relogin'|'add'} LoginMode
 * @typedef {'account'|'session'|'both'} ClaudeLoginSteps
 * @typedef {'starting'|'awaiting_user'|'verifying'|'done'|'failed'|'cancelled'|'expired'} LoginState
 * @typedef {{ outcome: 'updated'|'added', key: string, email: string, number: number|null }} LoginResult
 * @typedef {{ code: number, stdout: string, stderr: string, not_found: boolean, timed_out: boolean }} CommandResult
 * @typedef {(bin: string, args: string[], options?: { timeout_ms?: number }) => Promise<CommandResult>} RunCommand
 * @typedef {{ setEncoding?: (encoding: BufferEncoding) => unknown, on: (event: string, listener: (...args: any[]) => void) => unknown }} LoginStream
 * @typedef {{ pid?: number, stdout: LoginStream | null, stderr: LoginStream | null, on: (event: string, listener: (...args: any[]) => void) => unknown }} LoginChild
 * @typedef {(command: string, args: string[], options: { shell: false, windowsHide: true, detached: true, stdio: ['ignore', 'pipe', 'pipe'], env: NodeJS.ProcessEnv }) => LoginChild} SpawnLogin
 * @typedef {{ key: string, number: number, email: string, active: boolean, sessionLoginOwn?: boolean }} ListedAccount
 * @typedef {{ ok: true, accounts: ListedAccount[], active_key: string|null } | { ok: false, error: string }} AccountListRead
 * @typedef {{ state: 'done'|'failed'|'cancelled'|'expired', result?: LoginResult|null, error?: string|null, message?: string|null, logged_in_email?: string|null }} LoginEnd
 */

/**
 * The file side of a login: the throwaway Codex homes, the pid records the
 * startup sweep reads, and the atomic replacement of the global Codex login.
 *
 * @typedef {Object} LoginFiles
 * @property {(owner: number) => Promise<string>} createTempHome - A new 0700
 * `CODEX_HOME` named `home-<owner pid>-…`.
 * @property {(home: string) => Promise<void>} removeTempHome
 * @property {(home: string) => string} tempAuthPath
 * @property {(home: string) => Promise<Buffer>} readTempAuth
 * @property {(bytes: Buffer) => Promise<void>} replaceActiveAuth - Atomically
 * replace `$CODEX_HOME/auth.json` (0600 temp file in the same folder, then
 * rename).
 * @property {(login_id: string, owner: number, pid: number) => Promise<void>} writePidRecord -
 * Record the child pid with the server process that owns it.
 * @property {(login_id: string) => Promise<void>} removePidRecord
 * @property {() => Promise<Array<{ login_id: string, owner: number|null, pid: number|null }>>} readPidRecords
 * @property {() => Promise<Array<{ home: string, owner: number|null }>>} listTempHomes -
 * Every temp home with the owner pid its name carries (null when the name
 * does not parse).
 */

/**
 * @typedef {Object} LoginSession
 * @property {string} id
 * @property {LoginProvider} provider
 * @property {LoginMode} mode
 * @property {ClaudeLoginSteps} steps
 * @property {'account'|'session'} phase
 * @property {number|null} number
 * @property {string|null} pinned_key
 * @property {LoginState} state
 * @property {string|null} url
 * @property {string|null} user_code
 * @property {boolean} code_sent
 * @property {LoginResult|null} result
 * @property {string|null} error
 * @property {string|null} message
 * @property {string|null} logged_in_email
 * @property {Promise<void>|null} stopping - Set once a stop procedure began.
 * @property {boolean} finishing - The child is gone and the server-side
 * finish (capture, import, list re-read) runs; cancel and expiry wait it out.
 * @property {Set<ReturnType<typeof setTimeout>>} timers
 * @property {ReturnType<typeof setTimeout>|null} deadline_timer
 * @property {LoginChild|null} child
 * @property {number|null} pid
 * @property {Promise<void>|null} pid_record
 * @property {string|null} home
 * @property {string} output
 * @property {string|null} window_id
 * @property {string|null} pane_id
 * @property {boolean} agy_held - This agy login holds the credential-change
 * flag; the end that releases it clears this first, so it is released once.
 * @property {{ owner: string, slot: string, email: string } | null} agy_relogin
 * @property {{ slot: string, email: string } | null} agy_isolated
 * @property {boolean} agy_exit_sent
 * @property {number} trust_enters - Enter presses sent to the agy workspace
 * trust screen.
 * @property {number} method_ups - Up presses sent to the agy login method menu.
 * @property {boolean} method_entered - Google OAuth was chosen on the agy login
 * method menu; it is chosen at most once, so a slow redraw cannot send a
 * second Enter into the code prompt.
 * @property {boolean} logout_sent - The agy `/logout` command went to a pane
 * that opened signed in; it is sent at most once.
 */

/**
 * @typedef {{ name: string, account: string|null }} AgySlotRef
 */

/**
 * The agy side of a login (agy-runtime §3.5): the process-wide credential
 * change flag, the live-activity read, and the cache drops after a login.
 *
 * @typedef {Object} AgyLoginDeps
 * @property {() => boolean} begin - Take the credential-change flag; false
 * while another change holds it.
 * @property {() => void} end
 * @property {() => Promise<boolean>} busy - An agy run or agy conversation
 * window is live.
 * @property {() => Promise<void>} settle - Let agy reads in flight finish.
 * @property {() => Promise<AgyCapabilities>} capabilities
 * @property {() => Promise<boolean>} [isolation]
 * @property {() => Promise<AgySlotRef[]|null>} slots - The saved `agy-auth`
 * slots, or null when the list cannot be read.
 * @property {() => Promise<AgyAuthListWithCheckpoint>} list - Read the startup checkpoint.
 * @property {(owner: string) => ReturnType<RunAgyAuth>} restore - Restore the
 * checkpoint belonging to `owner`.
 * @property {() => void} invalidate - Drop the agy model list and usage cache.
 * @property {() => Promise<void>} reread - Read agy usage again.
 */

/**
 * @typedef {Object} AccountLoginDeps
 * @property {(name: string) => string|null} [resolveBin]
 * @property {() => string|null} [resolveCswap]
 * @property {SpawnLogin} [spawnLogin]
 * @property {RunCommand} [runCommand]
 * @property {(args: string[]) => Promise<CommandResult>} [runTmux]
 * @property {(pid: number, signal: NodeJS.Signals) => void} [killGroup]
 * @property {(pgid: number) => boolean} [groupAlive] - Whether any process of
 * the group is left; a stop is judged by the group, not its leader.
 * @property {(pid: number) => boolean} [processAlive]
 * @property {LoginFiles} [files]
 * @property {Record<CswapProvider, () => Promise<AccountListRead>>} [listAccounts]
 * @property {Record<CswapProvider, () => void>} [invalidateUsageCache]
 * @property {(provider: CswapProvider) => boolean} [acquireLock]
 * @property {(provider: CswapProvider) => void} [releaseLock]
 * @property {AgyLoginDeps} [agy]
 * @property {(provider: LoginProvider, account?: string) => void} [onLoginDone]
 * @property {(ms: number) => Promise<void>} [sleep]
 * @property {() => string} [randomId]
 * @property {number} [owner_pid] - The pid of the server process that owns
 * this manager's logins (default `process.pid`).
 * @property {NodeJS.ProcessEnv} [env]
 * @property {(...args: any[]) => void} [log]
 */

export const LOGIN_TIMEOUT_MS = 15 * 60_000;
export const LOGIN_RETAIN_MS = 5 * 60_000;
export const CODE_DEADLINE_MS = 10_000;
export const STOP_GRACE_MS = 5_000;
export const KILL_CONFIRM_MS = 1_000;
export const POLL_MS = 1_000;
export const GONE_POLL_MS = 250;
export const LOCK_RETRY_MS = 500;
export const LOCK_RETRY_LIMIT = 60;
// The legacy fixed session name; each server now opens its own
// `bdui-login-<owner pid>` (see loginTmuxSessionName).
export const LOGIN_TMUX_SESSION = 'bdui-login';
// Wide enough that the ~450-character Claude OAuth URL never wraps, so a
// TUI that hard-wraps at the pane width cannot cut it.
export const LOGIN_WINDOW_COLUMNS = '1000';
export const LOGIN_WINDOW_ROWS = '50';
const MESSAGE_MAX = 200;
const OUTPUT_MAX = 64 * 1024;
const TOOL_TIMEOUT_MS = 30_000;
const TMUX_TIMEOUT_MS = 10_000;
const PS_TIMEOUT_MS = 5_000;
const CODEX_AUTH_CLAIM = 'https://api.openai.com/auth';
const TERMINAL_STATES = ['done', 'failed', 'cancelled', 'expired'];
/** Server env values the Claude login window mirrors, or unsets when absent. */
const MIRRORED_CLAUDE_ENV = [
  'CLAUDE_CONFIG_DIR',
  'CLAUDE_SECURESTORAGE_CONFIG_DIR'
];

// agy (agy-runtime §3.5): the launcher shows its sign-in link within this
// long, and the signed-in header line follows the pasted code within this
// long; without the header the login is not taken and nothing is saved.
export const AGY_URL_DEADLINE_MS = 30_000;
export const AGY_HEADER_DEADLINE_MS = 60_000;
const AGY_TRUST_ENTER_LIMIT = 3;
// Cursor moves the login method menu may take to reach Google OAuth.
const AGY_METHOD_UP_LIMIT = 2;
// `agy-auth exec-locked` exits 75 when it cannot take the agy lock.
const AGY_BUSY_STATUS = 75;
const AGY_SLOT_NAME_MAX = 64;
// `agy-auth save` reads the slot's usage itself (up to 120 seconds).
const AGY_SAVE_TIMEOUT_MS = 150_000;
const AGY_HEADER_RE =
  /(?:^|\s)([^\s@()]+@[^\s@()]+\.[^\s@()]+)\s+\(([^()\n]+)\)\s*$/;
const AGY_TRUST_RE = /Do you trust the contents of this project\?/;
const AGY_SIGNED_OUT_RE = /You are currently not signed in/;
const AGY_METHOD_MENU_RE = /Select login method/;
const AGY_METHOD_OAUTH_RE = /Google OAuth/;
const AGY_METHOD_CURSOR_RE = /^\s*>\s*\d+\.\s*(.*)$/m;
const AGY_CODE_PROMPT_RE = /Enter the authorization code/;
const AGY_BUSY_RE = /agy-auth: busy:/;

const default_log = debug('account-login');

/**
 * @param {unknown} value
 * @returns {value is Record<string, any>}
 */
function isRecord(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/**
 * @param {unknown} value
 * @returns {string|null}
 */
function nonEmptyString(value) {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/**
 * A usable process id, or null.
 *
 * @param {unknown} value
 * @returns {number|null}
 */
function pidOf(value) {
  return Number.isInteger(value) && /** @type {number} */ (value) > 1
    ? /** @type {number} */ (value)
    : null;
}

/**
 * @param {LoginState} state
 */
function isTerminal(state) {
  return TERMINAL_STATES.includes(state);
}

/**
 * Remove terminal escape sequences (CSI, OSC, two-byte escapes) and carriage
 * returns, so a colored tool output reads as plain lines.
 *
 * @param {string} text
 * @returns {string}
 */
export function stripAnsi(text) {
  /* eslint-disable no-control-regex -- matching terminal escapes is the point */
  return String(text)
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, '')
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\u001b[@-Z\\-_]/g, '')
    .replace(/\r/g, '');
  /* eslint-enable no-control-regex */
}

/**
 * The one tool-output line a client may see: the last non-empty line, ANSI
 * stripped, cut to 200 characters; null when there is none.
 *
 * @param {string} text
 * @returns {string|null}
 */
export function lastOutputLine(text) {
  const lines = stripAnsi(text).split('\n');
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index].trim();
    if (line.length > 0) {
      return line.slice(0, MESSAGE_MAX);
    }
  }
  return null;
}

/**
 * Cut a message for the client; null for an empty one.
 *
 * @param {unknown} value
 * @returns {string|null}
 */
function cutMessage(value) {
  if (typeof value !== 'string') {
    return null;
  }
  return lastOutputLine(value);
}

/**
 * Find the device-code link and the one-time code in `codex login
 * --device-auth` output. Only complete lines are read, so a chunk that ends
 * inside the code cannot yield a truncated one.
 *
 * @param {string} output - Raw accumulated output.
 * @returns {{ url: string, user_code: string } | null}
 */
export function deviceCodeOf(output) {
  const text = stripAnsi(output);
  const complete = text.slice(0, text.lastIndexOf('\n') + 1);
  const url_match = complete.match(/https:\/\/[^\s"'<>]+/);
  if (!url_match) {
    return null;
  }
  const without_urls = complete.replace(/https?:\/\/[^\s"'<>]+/g, ' ');
  const code_match = without_urls.match(
    /(?<![A-Za-z0-9-])[A-Z0-9]{4,}(?:-[A-Z0-9]{4,})+(?![A-Za-z0-9-])/
  );
  if (!code_match) {
    return null;
  }
  return { url: url_match[0], user_code: code_match[0] };
}

/** Characters a URL may carry, for rejoining a hard-wrapped one. */
const URL_CONTINUATION = /^[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%]+$/;

/**
 * The first `https://` URL in a captured pane. `capture-pane -J` already
 * rejoins soft wraps; a line that a TUI hard-wrapped continues on the next
 * lines that hold only URL characters, which are joined back up to the first
 * blank or worded line.
 *
 * @param {string} captured
 * @returns {string|null}
 */
export function loginUrlOf(captured) {
  const lines = stripAnsi(captured).split('\n');
  for (let index = 0; index < lines.length; index += 1) {
    const match = lines[index].match(/https:\/\/[^\s"'<>]+/);
    if (!match || match.index === undefined) {
      continue;
    }
    let url = match[0];
    const rest = lines[index].slice(match.index + url.length);
    if (rest.trim().length === 0) {
      for (let next = index + 1; next < lines.length; next += 1) {
        const piece = lines[next].trim();
        if (piece.length === 0 || !URL_CONTINUATION.test(piece)) {
          break;
        }
        url += piece;
      }
    }
    return url.replace(/[.,)\]}>'"]+$/, '');
  }
  return null;
}

/**
 * The last line of captured output that parses as a JSON object — the
 * scripted result line `cswap login --json` ends with.
 *
 * @param {string} captured
 * @returns {Record<string, any>|null}
 */
export function lastJsonObjectOf(captured) {
  const lines = stripAnsi(captured).split('\n');
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index].trim();
    if (!line.startsWith('{') || !line.endsWith('}')) {
      continue;
    }
    try {
      const parsed = JSON.parse(line);
      if (isRecord(parsed)) {
        return parsed;
      }
    } catch {
      // Not the result line; keep looking upward.
    }
  }
  return null;
}

/**
 * The Codex account identity of a login's `auth.json`: the `id_token`
 * payload, decoded without a signature check because it is only compared
 * against the account list. The key is `user::workspace` exactly as
 * `codex-auth list --json` prints `account_key`.
 *
 * @param {Buffer|string} bytes
 * @returns {{ key: string, email: string|null } | null}
 */
export function codexIdentityOf(bytes) {
  /** @type {unknown} */
  let doc;
  try {
    doc = JSON.parse(String(bytes));
  } catch {
    return null;
  }
  if (!isRecord(doc) || !isRecord(doc.tokens)) {
    return null;
  }
  const id_token = nonEmptyString(doc.tokens.id_token);
  const parts = id_token ? id_token.split('.') : [];
  if (parts.length < 2) {
    return null;
  }
  /** @type {unknown} */
  let payload;
  try {
    payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (!isRecord(payload)) {
    return null;
  }
  const claim = isRecord(payload[CODEX_AUTH_CLAIM])
    ? payload[CODEX_AUTH_CLAIM]
    : {};
  const user =
    nonEmptyString(claim.chatgpt_user_id) ?? nonEmptyString(claim.user_id);
  const workspace =
    nonEmptyString(claim.chatgpt_account_id) ??
    nonEmptyString(doc.tokens.account_id);
  if (!user || !workspace) {
    return null;
  }
  return { key: `${user}::${workspace}`, email: nonEmptyString(payload.email) };
}

/**
 * Whether a pasted Claude code may be typed into the pane: printable ASCII
 * with no whitespace (a newline under `send-keys -l` would submit early) and
 * no `;` (tmux reads a trailing one as a command separator).
 *
 * @param {unknown} code
 * @returns {code is string}
 */
function isLoginCode(code) {
  return (
    typeof code === 'string' &&
    code.length > 0 &&
    code.length <= 4096 &&
    /^[\x21-\x3a\x3c-\x7e]+$/.test(code)
  );
}

/**
 * The signed-in header line agy draws once a sign-in is complete:
 * `<email> (<plan>)` at the end of a line. The last such line wins.
 *
 * @param {string} captured
 * @returns {{ email: string, plan: string }|null}
 */
export function agyHeaderOf(captured) {
  /** @type {{ email: string, plan: string }|null} */
  let found = null;
  for (const line of stripAnsi(captured).split('\n')) {
    const match = line.match(AGY_HEADER_RE);
    if (match) {
      found = { email: match[1], plan: match[2].trim() };
    }
  }
  return found;
}

/**
 * The `agy-auth save` slot name for a signed-in email: its local part with
 * every character outside `[A-Za-z0-9._-]` replaced, starting with a letter
 * or digit (the `agy-auth` NAME rule), at most 64 characters.
 *
 * @param {string} email
 * @returns {string}
 */
export function agySlotNameOf(email) {
  const local = email.split('@')[0] || '';
  const name = local
    .replace(/[^A-Za-z0-9._-]/g, '-')
    .replace(/^[^A-Za-z0-9]+/, '')
    .slice(0, AGY_SLOT_NAME_MAX);
  return name.length > 0 ? name : 'agy';
}

/**
 * The slot an add saves into. `agy-auth save` overwrites a slot of the same
 * name, so the account's own slot is reused and a name another account holds
 * gets a `-<n>` suffix instead of being written over.
 *
 * @param {string} email
 * @param {AgySlotRef[]} slots
 * @returns {string}
 */
export function agySlotNameFor(email, slots) {
  const wanted = email.toLowerCase();
  const own = slots.find(
    (slot) =>
      typeof slot.account === 'string' && slot.account.toLowerCase() === wanted
  );
  if (own) {
    return own.name;
  }
  const taken = new Set(slots.map((slot) => slot.name));
  const base = agySlotNameOf(email);
  let name = base;
  for (let n = 2; taken.has(name); n += 1) {
    const suffix = `-${n}`;
    name = `${base.slice(0, AGY_SLOT_NAME_MAX - suffix.length)}${suffix}`;
  }
  return name;
}

/**
 * Resolve an executable from PATH, then the launchd-safe user-local and
 * Homebrew folders. An empty PATH element is skipped, never read as the
 * current directory.
 *
 * @param {string} name
 * @param {{ path_env?: string, home_dir?: string }} [options]
 * @returns {string|null}
 */
export function resolveExecutable(name, options = {}) {
  const path_env = options.path_env ?? process.env.PATH ?? '';
  const home_dir = options.home_dir ?? os.homedir();
  const candidates = [
    ...path_env
      .split(path.delimiter)
      .filter((entry) => entry.length > 0)
      .map((entry) => path.resolve(entry, name)),
    path.join(home_dir, '.local', 'bin', name),
    path.join('/opt/homebrew/bin', name),
    path.join('/usr/local/bin', name)
  ];
  for (const candidate of candidates) {
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      if (fs.statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      // Not here; keep looking.
    }
  }
  return null;
}

/**
 * Run one binary without a shell and capture its output. Nothing about the
 * run is logged: arguments can carry a login code.
 *
 * @type {RunCommand}
 */
export function runCommand(bin, args, options = {}) {
  const timeout_ms = options.timeout_ms ?? TOOL_TIMEOUT_MS;
  return new Promise((resolve) => {
    /** @type {import('node:child_process').ChildProcess} */
    let child;
    try {
      child = spawn(bin, args, {
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe']
      });
    } catch (error) {
      const spawn_error = /** @type {NodeJS.ErrnoException} */ (error);
      resolve({
        code: 127,
        stdout: '',
        stderr: '',
        not_found: spawn_error.code === 'ENOENT',
        timed_out: false
      });
      return;
    }
    /** @type {string[]} */
    const stdout_chunks = [];
    /** @type {string[]} */
    const stderr_chunks = [];
    let settled = false;
    let timed_out = false;
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk) => stdout_chunks.push(String(chunk)));
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk) => stderr_chunks.push(String(chunk)));
    const timer = setTimeout(() => {
      timed_out = true;
      child.kill('SIGKILL');
      finish(124, false);
    }, timeout_ms);
    timer.unref?.();

    /**
     * @param {number | null} code
     * @param {boolean} not_found
     */
    function finish(code, not_found) {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolve({
        code: timed_out ? 124 : typeof code === 'number' ? code : 1,
        stdout: stdout_chunks.join(''),
        stderr: stderr_chunks.join(''),
        not_found,
        timed_out
      });
    }

    child.on('error', (error) => {
      const spawn_error = /** @type {NodeJS.ErrnoException} */ (error);
      finish(127, spawn_error.code === 'ENOENT');
    });
    child.on('close', (code) => finish(code, false));
  });
}

/**
 * The file side of logins under `<state root>/account-login`: `codex-tmp/`
 * holds the throwaway homes (and nothing else), `pids/` the pid records.
 * Both carry the pid of the server process that owns them, so a startup
 * sweep can leave a live server's logins alone.
 *
 * @param {{ state_dir?: string, codex_home?: string, fs?: typeof fs.promises }} [options]
 * @returns {LoginFiles}
 */
export function createLoginFiles(options = {}) {
  const fsp = options.fs || fs.promises;
  const stateDir = () =>
    options.state_dir || path.join(stateRootDir(), 'account-login');
  const homesDir = () => path.join(stateDir(), 'codex-tmp');
  const pidsDir = () => path.join(stateDir(), 'pids');
  const activeHome = () =>
    options.codex_home ||
    nonEmptyString(process.env.CODEX_HOME) ||
    path.join(os.homedir(), '.codex');

  /**
   * Create a private folder; `mkdir`'s mode is masked and skips an existing
   * folder, so the mode is set again.
   *
   * @param {string} dir
   */
  async function ensurePrivateDir(dir) {
    await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
    await fsp.chmod(dir, 0o700);
  }

  /**
   * @param {string} home
   */
  function assertTempHome(home) {
    const relative = path.relative(homesDir(), home);
    if (
      relative.length === 0 ||
      relative.startsWith('..') ||
      path.isAbsolute(relative) ||
      relative.includes(path.sep)
    ) {
      throw new Error('not a login temp home');
    }
  }

  /**
   * @param {string} dir
   * @returns {Promise<string[]>}
   */
  async function readDirOrEmpty(dir) {
    try {
      return await fsp.readdir(dir);
    } catch (error) {
      if (/** @type {NodeJS.ErrnoException} */ (error).code === 'ENOENT') {
        return [];
      }
      throw error;
    }
  }

  return {
    async createTempHome(owner) {
      await ensurePrivateDir(stateDir());
      await ensurePrivateDir(homesDir());
      const home = await fsp.mkdtemp(path.join(homesDir(), `home-${owner}-`));
      await fsp.chmod(home, 0o700);
      // File storage keeps the login in `<home>/auth.json`, where the import
      // reads it, instead of a keychain item the sweep could not find.
      await fsp.writeFile(
        path.join(home, 'config.toml'),
        'cli_auth_credentials_store = "file"\n',
        { mode: 0o600 }
      );
      return home;
    },
    async removeTempHome(home) {
      assertTempHome(home);
      await fsp.rm(home, { recursive: true, force: true });
    },
    tempAuthPath(home) {
      return path.join(home, 'auth.json');
    },
    async readTempAuth(home) {
      return fsp.readFile(path.join(home, 'auth.json'));
    },
    async replaceActiveAuth(bytes) {
      const dir = activeHome();
      await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
      const temp = path.join(
        dir,
        `.auth.json.bdui-${crypto.randomBytes(6).toString('hex')}.tmp`
      );
      try {
        await fsp.writeFile(temp, bytes, { mode: 0o600, flag: 'wx' });
        await fsp.chmod(temp, 0o600);
        await fsp.rename(temp, path.join(dir, 'auth.json'));
      } catch (error) {
        await fsp.rm(temp, { force: true }).catch(() => {});
        throw error;
      }
    },
    async writePidRecord(login_id, owner, pid) {
      await ensurePrivateDir(stateDir());
      await ensurePrivateDir(pidsDir());
      await fsp.writeFile(
        path.join(pidsDir(), `${login_id}.pid`),
        `${JSON.stringify({ owner, pid })}\n`,
        { mode: 0o600 }
      );
    },
    async removePidRecord(login_id) {
      await fsp.rm(path.join(pidsDir(), `${login_id}.pid`), { force: true });
    },
    async readPidRecords() {
      /** @type {Array<{ login_id: string, owner: number|null, pid: number|null }>} */
      const records = [];
      for (const name of await readDirOrEmpty(pidsDir())) {
        if (!name.endsWith('.pid')) {
          continue;
        }
        /** @type {unknown} */
        let parsed = null;
        try {
          parsed = JSON.parse(
            await fsp.readFile(path.join(pidsDir(), name), 'utf8')
          );
        } catch {
          parsed = null;
        }
        const record = isRecord(parsed) ? parsed : {};
        records.push({
          login_id: name.slice(0, -'.pid'.length),
          owner: pidOf(record.owner),
          pid: pidOf(record.pid)
        });
      }
      return records;
    },
    async listTempHomes() {
      return (await readDirOrEmpty(homesDir())).map((name) => {
        const match = name.match(/^home-(\d+)-/);
        return {
          home: path.join(homesDir(), name),
          owner: match ? pidOf(Number(match[1])) : null
        };
      });
    }
  };
}

/**
 * The server-only tmux session one server process opens its login windows
 * in. The owner pid in the name lets another server's startup sweep tell a
 * live server's logins from a dead one's leftovers.
 *
 * @param {number} owner_pid
 * @returns {string}
 */
export function loginTmuxSessionName(owner_pid) {
  return `${LOGIN_TMUX_SESSION}-${owner_pid}`;
}

/**
 * The owner pid a login tmux session name carries; the legacy fixed name
 * reads as `legacy`, any other name as null.
 *
 * @param {string} name
 * @returns {number|'legacy'|null}
 */
function loginSessionOwnerOf(name) {
  if (name === LOGIN_TMUX_SESSION) {
    return 'legacy';
  }
  const match = name.match(/^bdui-login-(\d+)$/);
  return match ? pidOf(Number(match[1])) : null;
}

/**
 * Signal a whole process group; an already-gone group is not an error.
 *
 * @param {number} pid
 * @param {NodeJS.Signals} signal
 */
function defaultKillGroup(pid, signal) {
  try {
    process.kill(-pid, signal);
  } catch {
    // ESRCH: the group is gone already.
  }
}

/**
 * Whether a process group still has a member: only ESRCH means gone, so an
 * EPERM (a member someone else owns) or any other error counts as alive.
 *
 * @param {number} pgid
 * @returns {boolean}
 */
function defaultGroupAlive(pgid) {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    return /** @type {NodeJS.ErrnoException} */ (error).code !== 'ESRCH';
  }
}

/**
 * @param {number} pid
 * @returns {boolean}
 */
function defaultProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return /** @type {NodeJS.ErrnoException} */ (error).code === 'EPERM';
  }
}

/**
 * @param {number} ms
 * @returns {Promise<void>}
 */
function defaultSleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * The argv an agy login pane runs: the agy launcher through
 * `agy-auth exec-locked`, with the server's PATH and a UTF-8 LANG (the
 * launchd server has none).
 *
 * @param {string} agy_auth_path
 * @param {NodeJS.ProcessEnv} env
 * @param {{ slot: string, email: string }|null} [isolated]
 * @returns {string[]}
 */
export function agyLoginArgv(agy_auth_path, env, isolated = null) {
  const path_env = nonEmptyString(env.PATH);
  return [
    '/usr/bin/env',
    'LANG=en_US.UTF-8',
    ...(path_env ? [`PATH=${path_env}`] : []),
    agy_auth_path,
    ...(isolated
      ? ['login', isolated.slot, '--account', isolated.email, '--json']
      : ['exec-locked', '--'])
  ];
}

/**
 * The argv a Claude login pane runs. It goes through `/usr/bin/env` so the
 * pane sees the server's own cswap environment rather than whatever the tmux
 * server's global environment holds: the server's PATH, a UTF-8 LANG (the
 * launchd server has none, and the Claude TUI needs it), and the cswap
 * profile variables exactly as the server has them — unset when it has none,
 * because `cswap login` refuses a session-profile `CLAUDE_CONFIG_DIR`.
 *
 * @param {string} cswap_path
 * @param {{ mode: LoginMode, number: number|null, phase?: 'account'|'session' }} session
 * @param {NodeJS.ProcessEnv} env
 * @returns {string[]}
 */
export function claudeLoginArgv(cswap_path, session, env) {
  /** @type {string[]} */
  const unset = [];
  /** @type {string[]} */
  const assign = ['LANG=en_US.UTF-8'];
  const path_env = nonEmptyString(env.PATH);
  if (path_env) {
    assign.push(`PATH=${path_env}`);
  }
  for (const name of MIRRORED_CLAUDE_ENV) {
    const value = nonEmptyString(env[name]);
    if (value) {
      assign.push(`${name}=${value}`);
    } else {
      unset.push('-u', name);
    }
  }
  const target =
    session.mode === 'relogin' ? [String(session.number)] : ['--new'];
  return [
    '/usr/bin/env',
    ...unset,
    ...assign,
    cswap_path,
    ...(session.phase === 'session'
      ? ['session', 'login', String(session.number)]
      : ['login', ...target, '--json'])
  ];
}

/**
 * Build the login session manager. Every boundary is a dependency; the
 * defaults are the real tools.
 *
 * @param {AccountLoginDeps} [options]
 */
export function createAccountLoginManager(options = {}) {
  const env = options.env || process.env;
  const resolveBin =
    options.resolveBin ||
    ((/** @type {string} */ name) => resolveExecutable(name));
  const resolveCswap = options.resolveCswap || (() => resolveCswapPath());
  const spawnLogin = /** @type {SpawnLogin} */ (options.spawnLogin || spawn);
  const run = options.runCommand || runCommand;
  const sleep = options.sleep || defaultSleep;
  const runTmux =
    options.runTmux ||
    ((/** @type {string[]} */ args) => {
      const tmux = resolveBin('tmux');
      if (!tmux) {
        return Promise.resolve({
          code: 127,
          stdout: '',
          stderr: '',
          not_found: true,
          timed_out: false
        });
      }
      return run(tmux, args, { timeout_ms: TMUX_TIMEOUT_MS });
    });
  const killGroup = options.killGroup || defaultKillGroup;
  const groupAlive = options.groupAlive || defaultGroupAlive;
  const processAlive = options.processAlive || defaultProcessAlive;
  const files = options.files || createLoginFiles();
  /** @type {Record<CswapProvider, () => Promise<AccountListRead>>} */
  const listAccounts = options.listAccounts || {
    claude: () => listClaudeAccountsFresh(),
    codex: () => listCodexAccountsFresh()
  };
  /** @type {Record<CswapProvider, () => void>} */
  const invalidateUsageCache = options.invalidateUsageCache || {
    claude: () => invalidateClaudeUsageCache(),
    codex: () => invalidateCodexUsageCache()
  };
  /** @type {AgyLoginDeps} */
  const agy = options.agy || {
    begin: DEFAULT_AGY_CHANGE_DEPS.begin,
    end: DEFAULT_AGY_CHANGE_DEPS.end,
    busy: DEFAULT_AGY_CHANGE_DEPS.busy,
    settle: DEFAULT_AGY_CHANGE_DEPS.settle,
    isolation: () => agyAccountIsolation(runLoginAgyAuth),
    capabilities: async () => {
      const list = await listAgyAccounts();
      return list.ok
        ? list.capabilities
        : { save: false, switch: false, remove: false, restore: false };
    },
    slots: async () => {
      const list = await listAgyAccounts();
      return list.ok
        ? list.slots.map((slot) => ({ name: slot.name, account: slot.account }))
        : null;
    },
    list: () => listAgyAccounts({ run: runLoginAgyAuth }),
    restore: (owner) =>
      runLoginAgyAuth(['restore', '--owner', owner, '--json']),
    invalidate: () => {
      DEFAULT_AGY_CHANGE_DEPS.invalidateModels();
      DEFAULT_AGY_CHANGE_DEPS.invalidateUsage();
    },
    reread: async () => {
      await rereadAgyUsage();
    }
  };
  const acquireLock = options.acquireLock || acquireSwitchLock;
  const releaseLock = options.releaseLock || releaseSwitchLock;
  const randomId = options.randomId || (() => crypto.randomUUID());
  const owner_pid = options.owner_pid ?? process.pid;
  const tmux_session = loginTmuxSessionName(owner_pid);
  const log = options.log || default_log;
  const onLoginDone = options.onLoginDone || probeProviderAfterLogin;

  /** @type {Map<string, LoginSession>} */
  const sessions = new Map();
  /** @type {Map<LoginProvider, LoginSession>} */
  const in_progress = new Map();
  /** @type {Promise<unknown>|null} */
  let startup_cleanup = null;

  /** @type {RunAgyAuth} */
  async function runLoginAgyAuth(args, options) {
    const agy_auth = resolveBin('agy-auth');
    if (agy_auth === null) {
      return { code: 127, stdout: '', stderr: '' };
    }
    return run(agy_auth, args, options);
  }

  /**
   * Run `fn` after `ms` unless the session's timers are cleared first.
   *
   * @param {LoginSession} session
   * @param {number} ms
   * @param {() => void} fn
   */
  function later(session, ms, fn) {
    const timer = setTimeout(() => {
      session.timers.delete(timer);
      fn();
    }, ms);
    timer.unref?.();
    session.timers.add(timer);
    return timer;
  }

  /**
   * @param {LoginSession} session
   */
  function clearTimers(session) {
    for (const timer of session.timers) {
      clearTimeout(timer);
    }
    session.timers.clear();
    session.deadline_timer = null;
  }

  /**
   * @param {LoginSession} session
   */
  function clearDeadline(session) {
    if (session.deadline_timer) {
      clearTimeout(session.deadline_timer);
      session.timers.delete(session.deadline_timer);
      session.deadline_timer = null;
    }
  }

  /**
   * Release the agy credential-change flag this login holds, once.
   *
   * @param {LoginSession} session
   */
  function releaseAgy(session) {
    if (session.agy_held) {
      session.agy_held = false;
      agy.end();
    }
  }

  /**
   * The ONE terminal transition, write-once: a later close, poll or stop
   * cannot overwrite an end that already landed. It releases the provider
   * slot and drops the session from memory five minutes later.
   *
   * @param {LoginSession} session
   * @param {LoginEnd} end
   * @returns {boolean} Whether this call ended the session.
   */
  function finish(session, end) {
    if (isTerminal(session.state)) {
      return false;
    }
    session.state = end.state;
    session.result =
      end.result ?? (session.phase === 'session' ? session.result : null);
    session.error = end.error ?? null;
    session.message = cutMessage(end.message);
    if (session.phase === 'session' && session.result && end.state !== 'done') {
      session.message = `세션 로그인 미완료 — cswap session login ${session.result.number}`;
    }
    session.logged_in_email = end.logged_in_email ?? null;
    // The link, the code and the tool output are of no use once the login
    // ended; they are not kept for the five minutes the end stays readable.
    session.url = null;
    session.user_code = null;
    session.output = '';
    clearTimers(session);
    if (in_progress.get(session.provider) === session) {
      in_progress.delete(session.provider);
    }
    releaseAgy(session);
    log(
      'login %s %s ended %s%s',
      session.id,
      session.provider,
      session.state,
      session.error ? ` (${session.error})` : ''
    );
    const drop = setTimeout(() => {
      if (sessions.get(session.id) === session) {
        sessions.delete(session.id);
      }
    }, LOGIN_RETAIN_MS);
    drop.unref?.();
    if (end.state === 'done') {
      try {
        if (session.provider === 'agy') {
          onLoginDone(session.provider);
        } else if (session.result) {
          onLoginDone(session.provider, session.result.key);
        }
      } catch {
        log('could not start provider probe after %s login', session.provider);
      }
    }
    return true;
  }

  /**
   * Whether a step that awaited may still move this session.
   *
   * @param {LoginSession} session
   */
  function stillRunning(session) {
    return !isTerminal(session.state) && !session.stopping;
  }

  /**
   * Take the per-provider switch lock, retrying briefly: the lock covers
   * only the list-writing steps, never the wait for the user.
   *
   * @param {CswapProvider} provider
   * @returns {Promise<boolean>}
   */
  async function takeSwitchLock(provider) {
    for (let attempt = 0; attempt <= LOCK_RETRY_LIMIT; attempt += 1) {
      if (acquireLock(provider)) {
        return true;
      }
      if (attempt < LOCK_RETRY_LIMIT) {
        await sleep(LOCK_RETRY_MS);
      }
    }
    return false;
  }

  /**
   * Run a named tool through the launchd-safe lookup.
   *
   * @param {string} name
   * @param {string[]} args
   * @returns {Promise<CommandResult>}
   */
  async function runTool(name, args) {
    const bin = resolveBin(name);
    if (!bin) {
      return {
        code: 127,
        stdout: '',
        stderr: '',
        not_found: true,
        timed_out: false
      };
    }
    return run(bin, args, { timeout_ms: TOOL_TIMEOUT_MS });
  }

  // ---- Codex ---------------------------------------------------------------

  /**
   * Wait up to `ms` for a process group to be gone, checking before each
   * sleep so a group that is gone already answers at once.
   *
   * @param {number} pgid
   * @param {number} ms
   * @returns {Promise<boolean>} Whether the group was gone within `ms`.
   */
  async function waitGroupGone(pgid, ms) {
    for (let waited = 0; ; waited += GONE_POLL_MS) {
      if (!groupAlive(pgid)) {
        return true;
      }
      if (waited >= ms) {
        return false;
      }
      await sleep(GONE_POLL_MS);
    }
  }

  /**
   * End a process group: SIGTERM, then SIGKILL once it outlives the grace,
   * and a check that it is gone. Every step is judged by the GROUP, because a
   * leader that exits on SIGTERM leaves a descendant that ignores it running.
   *
   * @param {number} pgid
   * @returns {Promise<boolean>} Whether the group is gone.
   */
  async function endGroup(pgid) {
    if (!groupAlive(pgid)) {
      return true;
    }
    killGroup(pgid, 'SIGTERM');
    if (await waitGroupGone(pgid, STOP_GRACE_MS)) {
      return true;
    }
    killGroup(pgid, 'SIGKILL');
    return waitGroupGone(pgid, KILL_CONFIRM_MS);
  }

  /**
   * Leave nothing of a Codex login behind, on every end path: the child's
   * process group ends first (at once when it is gone already), then — only
   * once it is gone, so a survivor stays findable by the startup sweep — the
   * pid record, and the temp home.
   *
   * @param {LoginSession} session
   * @returns {Promise<boolean>} Whether the group and the temp home are gone.
   */
  async function codexCleanup(session) {
    const gone =
      typeof session.pid === 'number' ? await endGroup(session.pid) : true;
    if (gone && session.pid_record) {
      const pending = session.pid_record;
      session.pid_record = null;
      await pending.catch(() => {});
      await files.removePidRecord(session.id).catch(() => {});
    }
    if (session.home) {
      try {
        await files.removeTempHome(session.home);
        session.home = null;
      } catch {
        return false;
      }
    }
    return gone;
  }

  /**
   * Clean a Codex login up, then end it with `end` — or with
   * `cleanup_incomplete` when something was left behind (a leftover temp home
   * is removed later by the startup sweep).
   *
   * @param {LoginSession} session
   * @param {LoginEnd} end
   */
  async function finishCodex(session, end) {
    const clean = await codexCleanup(session);
    finish(
      session,
      clean ? end : { state: 'failed', error: 'cleanup_incomplete' }
    );
  }

  /**
   * @param {LoginSession} session
   */
  function onCodexOutput(session) {
    if (session.state !== 'starting' || session.stopping) {
      return;
    }
    const found = deviceCodeOf(session.output);
    if (!found) {
      return;
    }
    session.state = 'awaiting_user';
    session.url = found.url;
    session.user_code = found.user_code;
    clearDeadline(session);
    log('login %s codex awaiting_user', session.id);
  }

  /**
   * @param {LoginSession} session
   */
  async function runCodexLogin(session) {
    const codex_bin = resolveBin('codex');
    if (!codex_bin) {
      finish(session, { state: 'failed', error: 'not_found' });
      return;
    }
    try {
      session.home = await files.createTempHome(owner_pid);
    } catch {
      finish(session, { state: 'failed', error: 'login_failed' });
      return;
    }
    if (!stillRunning(session)) {
      // A stop already ended the session while the home was being made, and
      // an end is write-once; a home left here holds no login (codex never
      // ran) and the startup sweep removes it.
      await codexCleanup(session);
      return;
    }

    /** @type {LoginChild} */
    let child;
    try {
      child = spawnLogin(codex_bin, ['login', '--device-auth'], {
        shell: false,
        windowsHide: true,
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...env, CODEX_HOME: session.home }
      });
    } catch (error) {
      const spawn_error = /** @type {NodeJS.ErrnoException} */ (error);
      await finishCodex(session, {
        state: 'failed',
        error: spawn_error.code === 'ENOENT' ? 'not_found' : 'login_failed'
      });
      return;
    }
    session.child = child;
    child.on('error', (error) => {
      if (typeof child.pid === 'number') {
        return;
      }
      const spawn_error = /** @type {NodeJS.ErrnoException} */ (error);
      void onCodexSpawnFailed(
        session,
        spawn_error.code === 'ENOENT' ? 'not_found' : 'login_failed'
      );
    });
    child.on('close', (code) => {
      void onCodexClose(session, code);
    });
    if (typeof child.pid === 'number') {
      session.pid = child.pid;
      session.pid_record = files
        .writePidRecord(session.id, owner_pid, child.pid)
        .catch(() => {});
    }
    /**
     * @param {unknown} chunk
     */
    const onData = (chunk) => {
      const next = session.output + String(chunk);
      session.output =
        next.length > OUTPUT_MAX ? next.slice(next.length - OUTPUT_MAX) : next;
      onCodexOutput(session);
    };
    child.stdout?.setEncoding?.('utf8');
    child.stdout?.on('data', onData);
    child.stderr?.setEncoding?.('utf8');
    child.stderr?.on('data', onData);
    session.deadline_timer = later(session, CODE_DEADLINE_MS, () => {
      if (session.state === 'starting' && !session.finishing) {
        void stop(session, {
          state: 'failed',
          error: 'device_auth_unavailable'
        });
      }
    });
  }

  /**
   * @param {LoginSession} session
   * @param {string} error
   */
  async function onCodexSpawnFailed(session, error) {
    if (!stillRunning(session) || session.finishing) {
      return;
    }
    session.finishing = true;
    await finishCodex(session, { state: 'failed', error });
  }

  /**
   * The child ended on its own. A stop procedure already in progress owns
   * the end; otherwise exit 0 moves on to verification.
   *
   * @param {LoginSession} session
   * @param {number|null} code
   */
  async function onCodexClose(session, code) {
    if (!stillRunning(session) || session.finishing) {
      return;
    }
    session.finishing = true;
    if (code === 0) {
      session.state = 'verifying';
      clearDeadline(session);
      log('login %s codex verifying', session.id);
      /** @type {LoginEnd} */
      let end;
      try {
        end = await importCodexLogin(session);
      } catch {
        end = { state: 'failed', error: 'login_failed' };
      }
      await finishCodex(session, end);
      return;
    }
    const message = lastOutputLine(session.output);
    await finishCodex(session, {
      state: 'failed',
      error: 'login_failed',
      message
    });
  }

  /**
   * Verify and store a finished Codex login (§4.2 3-7). Only the import, the
   * global `auth.json` replacement and the list reads around them hold the
   * switch lock.
   *
   * @param {LoginSession} session
   * @returns {Promise<LoginEnd>}
   */
  async function importCodexLogin(session) {
    if (!session.home) {
      return { state: 'failed', error: 'login_incomplete' };
    }
    /** @type {Buffer} */
    let bytes;
    try {
      bytes = await files.readTempAuth(session.home);
    } catch {
      return { state: 'failed', error: 'login_incomplete' };
    }
    const identity = codexIdentityOf(bytes);
    if (!identity) {
      return { state: 'failed', error: 'login_incomplete' };
    }
    if (session.mode === 'relogin' && identity.key !== session.pinned_key) {
      return {
        state: 'failed',
        error: 'identity_mismatch',
        logged_in_email: identity.email
      };
    }
    if (!(await takeSwitchLock('codex'))) {
      return { state: 'failed', error: 'switch_in_flight' };
    }
    try {
      const before = await listAccounts.codex();
      if (!before.ok) {
        return { state: 'failed', error: 'account_list_unavailable' };
      }
      const existed = before.accounts.some(
        (account) => account.key === identity.key
      );
      const is_active = before.active_key === identity.key;
      const imported = await runTool('codex-auth', [
        'import',
        files.tempAuthPath(session.home)
      ]);
      if (imported.not_found) {
        return { state: 'failed', error: 'not_found' };
      }
      if (imported.code !== 0) {
        return {
          state: 'failed',
          error: 'import_failed',
          message: lastOutputLine(`${imported.stdout}\n${imported.stderr}`)
        };
      }
      invalidateUsageCache.codex();
      if (is_active) {
        // `import` leaves the global login alone, and the next switch would
        // back the stale one up over this login (§2), so the same account's
        // new credential replaces it now.
        try {
          await files.replaceActiveAuth(bytes);
        } catch {
          return { state: 'failed', error: 'active_auth_update_failed' };
        }
      }
      const after = await listAccounts.codex();
      const row = after.ok
        ? after.accounts.find((account) => account.key === identity.key)
        : undefined;
      if (!row) {
        return { state: 'failed', error: 'import_unverified' };
      }
      return {
        state: 'done',
        result: {
          outcome: existed ? 'updated' : 'added',
          key: identity.key,
          email: nonEmptyString(row.email) ?? identity.email ?? '',
          number: Number.isInteger(row.number) ? row.number : null
        }
      };
    } finally {
      releaseLock('codex');
    }
  }

  // ---- Claude --------------------------------------------------------------

  /**
   * Whether a window is still there: true, false, or null when tmux cannot
   * tell. A tmux server that is not running holds no window.
   *
   * @param {string} window_id
   * @returns {Promise<boolean|null>}
   */
  async function windowPresent(window_id) {
    const listed = await runTmux(['list-windows', '-a', '-F', '#{window_id}']);
    if (listed.code === 0) {
      return listed.stdout
        .split('\n')
        .some((line) => line.trim() === window_id);
    }
    if (
      /no server running|no current session|error connecting/i.test(
        listed.stderr
      )
    ) {
      return false;
    }
    return null;
  }

  /**
   * Close the login window and confirm within five seconds that it is gone.
   *
   * @param {LoginSession} session
   * @returns {Promise<boolean>}
   */
  async function closeWindow(session) {
    const window_id = session.window_id;
    if (!window_id) {
      return true;
    }
    await runTmux(['kill-window', '-t', window_id]);
    for (let waited = 0; ; waited += GONE_POLL_MS) {
      if ((await windowPresent(window_id)) === false) {
        session.window_id = null;
        return true;
      }
      if (waited >= STOP_GRACE_MS) {
        return false;
      }
      await sleep(GONE_POLL_MS);
    }
  }

  /**
   * The pane's liveness from one `list-panes -a` read: `display-message` on
   * a killed target answers rc 0 with an empty line, so it cannot tell.
   *
   * @param {string} pane_id
   * @returns {Promise<'alive'|'dead'|'gone'|'unknown'>}
   */
  async function paneState(pane_id) {
    const listed = await runTmux([
      'list-panes',
      '-a',
      '-F',
      '#{pane_id} #{pane_dead}'
    ]);
    if (listed.code !== 0) {
      return /no server running|error connecting/i.test(listed.stderr)
        ? 'gone'
        : 'unknown';
    }
    for (const line of listed.stdout.split('\n')) {
      const [id, dead] = line.trim().split(/\s+/);
      if (id === pane_id) {
        return dead === '1' ? 'dead' : 'alive';
      }
    }
    return 'gone';
  }

  /**
   * Open the login window running a placeholder, so `remain-on-exit` is set
   * before `cswap login` starts: a login that fails at once must still leave
   * its result line to read.
   *
   * @param {string} name
   * @returns {Promise<{ ok: true, window_id: string, pane_id: string } | { ok: false, error: string }>}
   */
  async function openLoginWindow(name) {
    const placeholder = ['/bin/sleep', '60'];
    const format = '#{window_id} #{pane_id}';
    const has = await runTmux(['has-session', '-t', `=${tmux_session}`]);
    if (has.not_found) {
      return { ok: false, error: 'not_found' };
    }
    const newWindow = () =>
      runTmux([
        'new-window',
        '-d',
        '-t',
        `=${tmux_session}:`,
        '-n',
        name,
        '-P',
        '-F',
        format,
        ...placeholder
      ]);
    let created =
      has.code === 0
        ? await newWindow()
        : await runTmux([
            'new-session',
            '-d',
            '-s',
            tmux_session,
            '-n',
            name,
            '-x',
            LOGIN_WINDOW_COLUMNS,
            '-y',
            LOGIN_WINDOW_ROWS,
            '-P',
            '-F',
            format,
            ...placeholder
          ]);
    if (created.code !== 0 && has.code !== 0) {
      // Another caller created the session between the two reads.
      created = await newWindow();
    }
    const [window_id, pane_id] = created.stdout.trim().split(/\s+/);
    if (
      created.code !== 0 ||
      !/^@\d+$/.test(window_id || '') ||
      !/^%\d+$/.test(pane_id || '')
    ) {
      return { ok: false, error: 'tmux_failed' };
    }
    return { ok: true, window_id, pane_id };
  }

  /**
   * @param {LoginSession} session
   * @param {string} cswap_path
   * @returns {Promise<boolean>}
   */
  function startCswapInWindow(session, cswap_path) {
    return startInWindow(session, claudeLoginArgv(cswap_path, session, env));
  }

  /**
   * Size the login window, keep its pane after exit, and run `argv` in it.
   *
   * @param {LoginSession} session
   * @param {string[]} argv
   * @returns {Promise<boolean>}
   */
  async function startInWindow(session, argv) {
    const window_id = /** @type {string} */ (session.window_id);
    const pane_id = /** @type {string} */ (session.pane_id);
    await runTmux([
      'resize-window',
      '-t',
      window_id,
      '-x',
      LOGIN_WINDOW_COLUMNS,
      '-y',
      LOGIN_WINDOW_ROWS
    ]);
    const kept = await runTmux([
      'set-option',
      '-w',
      '-t',
      window_id,
      'remain-on-exit',
      'on'
    ]);
    if (kept.code !== 0 || !stillRunning(session)) {
      return false;
    }
    const started = await runTmux([
      'respawn-pane',
      '-k',
      '-t',
      pane_id,
      ...argv
    ]);
    return started.code === 0;
  }

  /**
   * @param {LoginSession} session
   */
  async function runClaudeLogin(session) {
    const cswap_path = resolveCswap();
    if (!cswap_path) {
      finish(session, { state: 'failed', error: 'not_found' });
      return;
    }
    const opened = await openLoginWindow(
      `login-claude-${session.id.replace(/[^A-Za-z0-9]/g, '').slice(0, 8)}`
    );
    if (!opened.ok) {
      finish(session, { state: 'failed', error: opened.error });
      return;
    }
    session.window_id = opened.window_id;
    session.pane_id = opened.pane_id;
    if (!stillRunning(session)) {
      await closeWindow(session);
      return;
    }
    if (!(await startCswapInWindow(session, cswap_path))) {
      await stop(session, { state: 'failed', error: 'tmux_failed' });
      return;
    }
    if (!stillRunning(session)) {
      return;
    }
    session.deadline_timer = later(session, CODE_DEADLINE_MS, () => {
      if (session.state === 'starting' && !session.finishing) {
        void stop(session, { state: 'failed', error: 'login_url_missing' });
      }
    });
    later(session, POLL_MS, () => void pollClaude(session));
  }

  /**
   * One poll of the login pane: a dead pane is collected, a live one in
   * `starting` is searched for the login URL.
   *
   * @param {LoginSession} session
   */
  async function pollClaude(session) {
    if (!stillRunning(session) || session.finishing) {
      return;
    }
    const pane = await paneState(/** @type {string} */ (session.pane_id));
    if (!stillRunning(session) || session.finishing) {
      return;
    }
    if (pane === 'dead') {
      await collectClaudeLogin(session);
      return;
    }
    if (pane === 'gone') {
      session.window_id = null;
      finish(session, { state: 'failed', error: 'login_incomplete' });
      return;
    }
    if (pane === 'alive' && session.state === 'starting') {
      const captured = await runTmux([
        'capture-pane',
        '-p',
        '-J',
        '-S',
        '-',
        '-t',
        /** @type {string} */ (session.pane_id)
      ]);
      const url = captured.code === 0 ? loginUrlOf(captured.stdout) : null;
      if (url && session.state === 'starting' && stillRunning(session)) {
        session.state = 'awaiting_user';
        session.url = url;
        clearDeadline(session);
        log('login %s claude awaiting_user', session.id);
      }
    }
    if (stillRunning(session) && !session.finishing) {
      later(session, POLL_MS, () => void pollClaude(session));
    }
  }

  /**
   * The pane died: read its whole scrollback for the result line, THEN close
   * the window (the scrollback holds the pasted code), then settle.
   *
   * @param {LoginSession} session
   */
  async function collectClaudeLogin(session) {
    session.finishing = true;
    clearTimers(session);
    /** @type {LoginEnd} */
    let end;
    try {
      if (session.phase === 'session') {
        end = await settleClaudeSessionLogin(session);
      } else {
        const captured = await runTmux([
          'capture-pane',
          '-p',
          '-J',
          '-S',
          '-',
          '-t',
          /** @type {string} */ (session.pane_id)
        ]);
        end = await settleClaudeLogin(
          captured.code === 0 ? lastJsonObjectOf(captured.stdout) : null
        );
      }
      const add_session =
        session.mode === 'add' && end.result?.outcome === 'added';
      const relogin_session =
        session.mode === 'relogin' && session.steps === 'both';
      if (
        session.phase === 'account' &&
        end.state === 'done' &&
        end.result &&
        (add_session || relogin_session)
      ) {
        if (
          relogin_session &&
          (end.result.number !== session.number ||
            end.result.key !== session.pinned_key)
        ) {
          await stop(session, {
            state: 'failed',
            error: 'identity_mismatch',
            logged_in_email: end.result.email
          });
          return;
        }
        session.result = end.result;
        session.number = end.result.number;
        session.phase = 'session';
        session.state = 'starting';
        session.url = null;
        session.code_sent = false;
        const cswap_path = resolveCswap();
        if (!cswap_path || !(await startCswapInWindow(session, cswap_path))) {
          await stop(session, { state: 'failed', error: 'tmux_failed' });
          return;
        }
        session.finishing = false;
        later(session, LOGIN_TIMEOUT_MS, () => expire(session));
        session.deadline_timer = later(session, CODE_DEADLINE_MS, () => {
          if (session.state === 'starting' && !session.finishing) {
            void stop(session, { state: 'failed', error: 'login_url_missing' });
          }
        });
        later(session, POLL_MS, () => void pollClaude(session));
        return;
      }
    } catch {
      end = { state: 'failed', error: 'login_failed' };
    }
    const cleaned = await closeWindow(session);
    finish(
      session,
      cleaned ? end : { state: 'failed', error: 'cleanup_incomplete' }
    );
  }

  /**
   * Session login emits no JSON; require its exit status and the same slot's
   * fresh sessionLoginOwn flag, without locking while authentication waits.
   *
   * @param {LoginSession} session
   * @returns {Promise<LoginEnd>}
   */
  async function settleClaudeSessionLogin(session) {
    const exited = await runTmux([
      'display-message',
      '-p',
      '-t',
      /** @type {string} */ (session.pane_id),
      '#{pane_dead_status}'
    ]);
    if (exited.code !== 0 || exited.stdout.trim() !== '0') {
      return { state: 'failed', error: 'login_incomplete' };
    }
    if (!(await takeSwitchLock('claude'))) {
      return { state: 'failed', error: 'switch_in_flight' };
    }
    try {
      invalidateUsageCache.claude();
      const listed = await listAccounts.claude();
      const row = listed.ok
        ? listed.accounts.find(
            (account) =>
              account.number === session.number &&
              account.key === (session.result?.key ?? session.pinned_key)
          )
        : undefined;
      return row?.sessionLoginOwn === true
        ? {
            state: 'done',
            result: session.result ?? {
              outcome: 'updated',
              key: row.key,
              email: row.email,
              number: row.number
            }
          }
        : { state: 'failed', error: 'login_incomplete' };
    } finally {
      releaseLock('claude');
    }
  }

  /**
   * Turn the `cswap login --json` result line into the session's end. cswap
   * already stored the login under its own file lock; the switch lock here
   * covers only the cache drop and the list re-read.
   *
   * @param {Record<string, any>|null} line
   * @returns {Promise<LoginEnd>}
   */
  async function settleClaudeLogin(line) {
    if (!line) {
      return { state: 'failed', error: 'login_incomplete' };
    }
    if (line.ok !== true) {
      const code = nonEmptyString(line.error);
      return {
        state: 'failed',
        error:
          code && /^[a-z][a-z0-9_]{0,63}$/.test(code) ? code : 'login_failed',
        message: typeof line.message === 'string' ? line.message : null
      };
    }
    const email = nonEmptyString(line.email);
    if (
      (line.outcome !== 'updated' && line.outcome !== 'added') ||
      !email ||
      !Number.isInteger(line.number) ||
      line.number <= 0
    ) {
      return { state: 'failed', error: 'invalid_output' };
    }
    if (!(await takeSwitchLock('claude'))) {
      return { state: 'failed', error: 'switch_in_flight' };
    }
    try {
      invalidateUsageCache.claude();
      await listAccounts.claude();
    } finally {
      releaseLock('claude');
    }
    return {
      state: 'done',
      result: { outcome: line.outcome, key: email, email, number: line.number }
    };
  }

  // ---- agy login (agy-runtime §3.5) ----------------------------------------

  /**
   * Run the agy launcher under `agy-auth exec-locked` in a login window. The
   * credential-change flag is already held; `exec-locked` adds the agy lock
   * and exits 75 when it cannot take it.
   *
   * @param {LoginSession} session
   */
  async function runAgyLogin(session) {
    const agy_auth = resolveBin('agy-auth');
    if (!agy_auth) {
      await stop(session, { state: 'failed', error: 'not_found' });
      return;
    }
    const opened = await openLoginWindow(
      `login-agy-${session.id.replace(/[^A-Za-z0-9]/g, '').slice(0, 8)}`
    );
    if (!opened.ok) {
      await stop(session, { state: 'failed', error: opened.error });
      return;
    }
    session.window_id = opened.window_id;
    session.pane_id = opened.pane_id;
    if (!stillRunning(session)) {
      await closeWindow(session);
      return;
    }
    if (
      !(await startInWindow(
        session,
        agyLoginArgv(agy_auth, env, session.agy_isolated)
      ))
    ) {
      await stop(session, { state: 'failed', error: 'tmux_failed' });
      return;
    }
    if (!stillRunning(session)) {
      return;
    }
    armAgyUrlDeadline(session);
    scheduleAgyPoll(session);
  }

  /** @param {LoginSession} session */
  function scheduleAgyPoll(session) {
    later(session, POLL_MS, () => {
      void pollAgy(session).catch(() =>
        stop(session, { state: 'failed', error: 'login_failed' })
      );
    });
  }

  /**
   * Give the agy launcher {@link AGY_URL_DEADLINE_MS} from now to show its
   * sign-in link, replacing any deadline already armed.
   *
   * @param {LoginSession} session
   */
  function armAgyUrlDeadline(session) {
    clearDeadline(session);
    session.deadline_timer = later(session, AGY_URL_DEADLINE_MS, () => {
      if (session.state === 'starting' && !session.finishing) {
        void stop(session, { state: 'failed', error: 'login_url_missing' });
      }
    });
  }

  /**
   * Whether a capture shows the agy login screen: the signed-out notice, the
   * sign-in link, or the code prompt. A header line next to any of these is
   * not a finished sign-in.
   *
   * @param {string} screen
   * @returns {boolean}
   */
  function isAgyLoginScreen(screen) {
    const text = stripAnsi(screen);
    return (
      AGY_SIGNED_OUT_RE.test(text) ||
      AGY_CODE_PROMPT_RE.test(text) ||
      loginUrlOf(screen) !== null
    );
  }

  /**
   * Whether ANSI-free text shows the agy login method menu, which agy shows
   * before its sign-in link.
   *
   * @param {string} text
   * @returns {boolean}
   */
  function isAgyMethodMenu(text) {
    return AGY_METHOD_MENU_RE.test(text) && AGY_METHOD_OAUTH_RE.test(text);
  }

  /**
   * Choose Google OAuth on the agy login method menu: Enter once the cursor is
   * on it, else Up to move the cursor there for the next poll. A menu whose
   * cursor line cannot be read gets no key and runs out the link deadline.
   *
   * @param {LoginSession} session
   * @param {string} text - ANSI-free capture showing the menu.
   */
  async function chooseAgyLoginMethod(session, text) {
    if (session.method_entered) {
      return;
    }
    const cursor = text.match(AGY_METHOD_CURSOR_RE);
    /** @type {string|null} */
    let key = null;
    if (!cursor) {
      return;
    }
    if (AGY_METHOD_OAUTH_RE.test(cursor[1])) {
      session.method_entered = true;
      key = 'Enter';
    } else if (session.method_ups < AGY_METHOD_UP_LIMIT) {
      session.method_ups += 1;
      key = 'Up';
    }
    if (key) {
      await runTmux([
        'send-keys',
        '-t',
        /** @type {string} */ (session.pane_id),
        key
      ]);
    }
  }

  /**
   * The signed-in account a capture shows once the login screen is gone, or
   * null while the screen still asks for a sign-in.
   *
   * @param {string} screen
   */
  function agySignedInOf(screen) {
    return isAgyLoginScreen(screen) ? null : agyHeaderOf(screen);
  }

  /**
   * @param {LoginSession} session
   * @returns {Promise<string|null>}
   */
  async function captureLoginPane(session) {
    const captured = await runTmux([
      'capture-pane',
      '-p',
      '-J',
      '-t',
      /** @type {string} */ (session.pane_id)
    ]);
    return captured.code === 0 ? captured.stdout : null;
  }

  /**
   * One poll of the agy login pane. A live pane answers the workspace trust
   * screen, logs a signed-in account out once, chooses Google OAuth on the
   * login method menu, shows the sign-in link, and —
   * once the code went in — waits for the signed-in header line with the
   * login screen gone; a dead pane is `busy` when `exec-locked` could not
   * take the lock, else an incomplete login.
   *
   * @param {LoginSession} session
   */
  async function pollAgy(session) {
    if (!stillRunning(session) || session.finishing) {
      return;
    }
    const pane = await paneState(/** @type {string} */ (session.pane_id));
    if (!stillRunning(session) || session.finishing) {
      return;
    }
    if (pane === 'gone') {
      session.window_id = null;
      await stop(session, { state: 'failed', error: 'login_incomplete' });
      return;
    }
    if (pane === 'dead') {
      await collectDeadAgyPane(session);
      return;
    }
    if (pane === 'alive') {
      const screen = await captureLoginPane(session);
      if (!stillRunning(session) || session.finishing) {
        return;
      }
      if (screen !== null && (await readAgyScreen(session, screen))) {
        return;
      }
    }
    if (stillRunning(session) && !session.finishing) {
      scheduleAgyPoll(session);
    }
  }

  /**
   * Act on one capture of a live agy pane.
   *
   * @param {LoginSession} session
   * @param {string} screen
   * @returns {Promise<boolean>} Whether the login reached its end.
   */
  async function readAgyScreen(session, screen) {
    const signed_in = agySignedInOf(screen);
    if (session.code_sent) {
      if (signed_in) {
        if (session.agy_isolated) {
          if (!session.agy_exit_sent) {
            session.agy_exit_sent = true;
            clearDeadline(session);
            const pane_id = /** @type {string} */ (session.pane_id);
            await runTmux(['send-keys', '-t', pane_id, '-l', '--', '/exit']);
            await runTmux(['send-keys', '-t', pane_id, 'Enter']);
          }
          return false;
        }
        await settleAgyLogin(session, signed_in.email);
        return true;
      }
      return false;
    }
    if (session.state !== 'starting') {
      return false;
    }
    const text = stripAnsi(screen);
    // A header left above the menu after `/logout` is not a sign-in.
    const method_menu = isAgyMethodMenu(text);
    if (signed_in && !method_menu) {
      if (!session.logout_sent) {
        if (
          session.mode === 'add' &&
          !session.agy_isolated &&
          !(await mayLogOutForAdd(session, signed_in.email))
        ) {
          return !stillRunning(session);
        }
        await logOutAgy(session);
      }
      return false;
    }
    const url = loginUrlOf(screen);
    if (url) {
      session.state = 'awaiting_user';
      session.url = url;
      clearDeadline(session);
      log('login %s agy awaiting_user', session.id);
      return false;
    }
    if (method_menu) {
      await chooseAgyLoginMethod(session, text);
      return false;
    }
    if (
      AGY_TRUST_RE.test(text) &&
      session.trust_enters < AGY_TRUST_ENTER_LIMIT
    ) {
      session.trust_enters += 1;
      await runTmux([
        'send-keys',
        '-t',
        /** @type {string} */ (session.pane_id),
        'Enter'
      ]);
    }
    return false;
  }

  /**
   * The login window owns the exclusive agy lock while this read runs.
   *
   * @param {LoginSession} session
   * @param {string} email
   */
  async function mayLogOutForAdd(session, email) {
    const pane_id = session.pane_id;
    const current = () =>
      stillRunning(session) &&
      !session.finishing &&
      session.state === 'starting' &&
      session.pane_id === pane_id;
    const list = await agy
      .list()
      .catch(() => /** @type {const} */ ({ ok: false }));
    if (!current()) {
      return false;
    }
    const active = list.ok
      ? list.slots.find((slot) => slot.active && slot.name === list.active)
      : undefined;
    let error = null;
    if (!list.ok) {
      error = 'account_list_unavailable';
    } else if (list.checkpoint) {
      error = 'restore_pending';
    } else if (!active) {
      error = 'active_unsaved';
    } else if (active.account?.toLowerCase() !== email.toLowerCase()) {
      error = 'active_account_mismatch';
    }
    if (error) {
      await stop(session, { state: 'failed', error });
      return false;
    }
    if (!pane_id || (await paneState(pane_id)) !== 'alive' || !current()) {
      return false;
    }
    const screen = await captureLoginPane(session);
    return (
      current() &&
      screen !== null &&
      agySignedInOf(screen)?.email.toLowerCase() === email.toLowerCase()
    );
  }

  /**
   * The pane opened on a signed-in account: type `/logout` once so agy shows
   * its sign-in screen, and count the link deadline again from here.
   *
   * @param {LoginSession} session
   */
  async function logOutAgy(session) {
    session.logout_sent = true;
    log('login %s agy logout', session.id);
    const pane_id = /** @type {string} */ (session.pane_id);
    const typed = await runTmux([
      'send-keys',
      '-t',
      pane_id,
      '-l',
      '--',
      '/logout'
    ]);
    if (typed.code === 0) {
      await runTmux(['send-keys', '-t', pane_id, 'Enter']);
    }
    if (
      session.state === 'starting' &&
      stillRunning(session) &&
      !session.finishing
    ) {
      armAgyUrlDeadline(session);
    }
  }

  /**
   * The agy pane died: `busy` when `exec-locked` could not take the agy lock,
   * a finished sign-in when the header showed after the code with the login
   * screen gone, else an incomplete login.
   *
   * @param {LoginSession} session
   */
  async function collectDeadAgyPane(session) {
    const screen = (await captureLoginPane(session)) ?? '';
    if (!stillRunning(session)) {
      return;
    }
    const header = session.code_sent ? agySignedInOf(screen) : null;
    if (header && !session.agy_isolated) {
      await settleAgyLogin(session, header.email);
      return;
    }
    const exit = await runTmux([
      'display-message',
      '-p',
      '-t',
      /** @type {string} */ (session.pane_id),
      '#{pane_dead_status}'
    ]);
    const busy =
      AGY_BUSY_RE.test(stripAnsi(screen)) ||
      (exit.code === 0 && Number(exit.stdout.trim()) === AGY_BUSY_STATUS);
    if (session.agy_isolated) {
      const target = session.agy_isolated;
      const list = await agy
        .list()
        .catch(() => /** @type {const} */ ({ ok: false }));
      const ready =
        exit.code === 0 &&
        exit.stdout.trim() === '0' &&
        list.ok &&
        list.slots.some(
          (slot) =>
            slot.name === target.slot &&
            slot.account?.toLowerCase() === target.email &&
            slot.isolated === true
        );
      const error = stripAnsi(screen).match(/"error"\s*:\s*"([a-z_]+)"/)?.[1];
      invalidateAgyUsageCache();
      await stop(
        session,
        ready
          ? {
              state: 'done',
              result: {
                outcome: session.mode === 'add' ? 'added' : 'updated',
                key: target.slot,
                email: target.email,
                number: session.number
              },
              logged_in_email: target.email
            }
          : {
              state: 'failed',
              error:
                busy || error === 'busy'
                  ? 'busy'
                  : (error ?? 'login_incomplete')
            }
      );
      return;
    }
    await stop(session, {
      state: 'failed',
      error: busy ? 'busy' : 'login_incomplete'
    });
  }

  /**
   * The header showed after the code. In this order: end the window's agy
   * (it holds the agy lock), save the slot for an add, release the
   * credential-change flag, drop the agy caches, and read usage again.
   *
   * @param {LoginSession} session
   * @param {string} email
   */
  async function settleAgyLogin(session, email) {
    session.finishing = true;
    clearTimers(session);
    if (!(await closeWindow(session))) {
      await finishAgy(session, {
        state: 'failed',
        error: 'cleanup_incomplete'
      });
      return;
    }
    const relogin = session.agy_relogin;
    /** @type {string|null} */
    let error = null;
    try {
      if (relogin && relogin.email.toLowerCase() !== email.toLowerCase()) {
        error = 'identity_mismatch';
      } else if (relogin || session.mode === 'add') {
        error = await saveAgySlot(email, relogin?.slot);
      }
    } catch {
      error = 'save_failed';
    }
    if (error) {
      await finishAgy(
        session,
        { state: 'failed', error, logged_in_email: email },
        true
      );
      return;
    }
    await finishAgy(
      session,
      {
        state: 'done',
        result: {
          outcome: session.mode === 'add' ? 'added' : 'updated',
          key: relogin?.slot ?? email,
          email,
          number: session.number
        },
        logged_in_email: email
      },
      true
    );
  }

  /**
   * @param {LoginSession} session
   * @param {LoginEnd} end
   * @param {boolean} [refresh]
   */
  async function finishAgy(session, end, refresh = false) {
    if (session.agy_relogin) {
      const { owner } = session.agy_relogin;
      const restored = await restoreAgyCheckpoint(owner);
      if (!restored.ok) {
        finish(session, agyRestoreFailure(owner, restored.detail));
        return;
      }
      refresh = true;
    }
    releaseAgy(session);
    if (refresh) {
      try {
        agy.invalidate();
        await agy.reread();
      } catch {
        // The next usage read retries; the login itself is complete.
      }
    }
    finish(session, end);
  }

  /** @returns {Promise<AgyAuthListWithCheckpoint>} */
  async function readAgyReloginList() {
    try {
      return await agy.list();
    } catch {
      return { ok: false };
    }
  }

  /**
   * @param {AgyAuthSlots} list
   * @param {number} number
   */
  function isSyntheticAgyRow(list, number) {
    return (
      number === list.slots.length + 1 &&
      !list.slots.some((slot) => slot.active || slot.name === list.active)
    );
  }

  /**
   * @param {LoginSession} session
   * @param {string|null} expected_key
   * @param {boolean} active_row
   * @param {boolean} isolated
   * @param {AgyAuthListWithCheckpoint} [initial_list]
   * @returns {Promise<LoginEnd|null>}
   */
  async function prepareAgyRelogin(
    session,
    expected_key,
    active_row,
    isolated,
    initial_list
  ) {
    const list = initial_list ?? (await readAgyReloginList());
    if (!list.ok) {
      // A saved slot may also be named `active`; only the active row can fall back.
      return active_row && !isolated
        ? null
        : { state: 'failed', error: 'account_list_unavailable' };
    }
    const number = /** @type {number} */ (session.number);
    if (isolated && session.agy_held) {
      return isSyntheticAgyRow(list, number)
        ? null
        : { state: 'failed', error: 'account_not_found' };
    }
    const target = list.slots[number - 1];
    if (!target) {
      // Usage appends a synthetic active row when there is no saved active slot.
      if (
        !isolated &&
        isSyntheticAgyRow(list, number) &&
        (expected_key === null || expected_key === 'active')
      ) {
        return null;
      }
      return { state: 'failed', error: 'account_not_found' };
    }
    if (expected_key !== null && expected_key !== target.name) {
      return { state: 'failed', error: 'account_not_found' };
    }
    if (isolated) {
      const email = agyEmail(target.account);
      if (email === null) {
        return { state: 'failed', error: 'account_not_found' };
      }
      session.agy_isolated = { slot: target.name, email };
      return null;
    }
    if (target.active || target.name === list.active) {
      return null;
    }
    if (!list.capabilities.restore || target.account === null) {
      return { state: 'failed', error: 'not_supported' };
    }
    const owner = `bdui:${owner_pid}:${session.id}`;
    try {
      const result = await runLoginAgyAuth([
        'checkpoint',
        '--owner',
        owner,
        '--json'
      ]);
      const answer = lastJsonObjectOf(result.stdout);
      if (
        result.code === 0 &&
        answer?.ok === true &&
        answer.checkpoint?.owner === owner
      ) {
        session.agy_relogin = {
          owner,
          slot: target.name,
          email: target.account
        };
        return null;
      }
      if (
        result.code === 127 ||
        (answer?.ok === false && typeof answer.error === 'string')
      ) {
        return {
          state: 'failed',
          error: result.code === 127 ? 'not_found' : answer?.error
        };
      }
    } catch {
      // A command that stopped without a result can have written its checkpoint.
    }
    const restored = await restoreAgyCheckpoint(owner);
    return restored.ok
      ? { state: 'failed', error: 'checkpoint_failed' }
      : agyRestoreFailure(owner, restored.detail);
  }

  /**
   * @param {string} owner
   * @param {string} detail
   * @returns {LoginEnd}
   */
  function agyRestoreFailure(owner, detail) {
    return {
      state: 'failed',
      error: 'restore_failed',
      message: `agy-auth restore --owner ${owner} · ${detail}`
    };
  }

  /**
   * `agy-auth save` the signed-in credentials under {@link agySlotNameFor}.
   * An unreadable slot list saves nothing, since the name could overwrite
   * another account. The window's agy just ended, so a `busy` answer (its
   * lock not yet released) is retried briefly.
   *
   * @param {string} email
   * @param {string} [slot]
   * @returns {Promise<string|null>} The error, or null once saved.
   */
  async function saveAgySlot(email, slot) {
    const agy_auth = resolveBin('agy-auth');
    if (!agy_auth) {
      return 'not_found';
    }
    if (slot === undefined) {
      const slots = await agy.slots();
      if (slots === null) {
        return 'save_failed';
      }
      slot = agySlotNameFor(email, slots);
    }
    const args = ['save', slot, '--account', email, '--json'];
    for (let attempt = 0; ; attempt += 1) {
      const saved = await run(agy_auth, args, {
        timeout_ms: AGY_SAVE_TIMEOUT_MS
      });
      if (saved.code === 0 && lastJsonObjectOf(saved.stdout)?.ok === true) {
        return null;
      }
      if (saved.code !== AGY_BUSY_STATUS || attempt >= LOCK_RETRY_LIMIT) {
        return 'save_failed';
      }
      await sleep(LOCK_RETRY_MS);
    }
  }

  /**
   * Take the agy credential-change flag for a new login: refused while
   * another change holds it or an agy run or conversation window is live,
   * and the agy reads in flight settle before the window opens.
   *
   * @param {LoginMode} mode
   * @returns {Promise<string|null>} The refusal, or null once the flag is held.
   */
  async function enterAgyChange(mode) {
    if (mode === 'add') {
      /** @type {{ save: boolean }} */
      let capabilities;
      try {
        capabilities = await agy.capabilities();
      } catch {
        capabilities = { save: false };
      }
      if (capabilities.save !== true) {
        return 'not_supported';
      }
    }
    if (!agy.begin()) {
      return 'busy';
    }
    let busy = true;
    try {
      busy = await agy.busy();
      if (!busy) {
        await agy.settle();
      }
    } catch {
      busy = true;
    }
    if (busy) {
      agy.end();
      return 'busy';
    }
    return null;
  }

  // ---- Lifecycle -----------------------------------------------------------

  /**
   * The stop procedure (§4.1), shared by cancel, expiry and a failed start.
   * The provider slot stays held until it resolves, because only then is it
   * known whether anything was left behind.
   *
   * @param {LoginSession} session
   * @param {LoginEnd} end
   * @returns {Promise<void>}
   */
  function stop(session, end) {
    if (session.stopping) {
      return session.stopping;
    }
    if (isTerminal(session.state)) {
      return Promise.resolve();
    }
    clearTimers(session);
    /** @type {() => void} */
    let stopped = () => {};
    // Marked BEFORE the procedure runs: a child close the first signal
    // causes must already see the stop and leave the end to it.
    session.stopping = new Promise((resolve) => {
      stopped = () => resolve(undefined);
    });
    void (async () => {
      let clean = false;
      try {
        clean =
          session.provider === 'codex'
            ? await codexCleanup(session)
            : await closeWindow(session);
      } catch {
        clean = false;
      }
      const outcome = clean
        ? end
        : /** @type {const} */ ({
            state: 'failed',
            error: 'cleanup_incomplete'
          });
      if (session.provider === 'agy') {
        await finishAgy(session, outcome);
      } else {
        finish(session, outcome);
      }
      stopped();
    })();
    return session.stopping;
  }

  /**
   * @param {LoginSession} session
   */
  function expire(session) {
    if (!stillRunning(session) || session.finishing) {
      return;
    }
    void stop(session, { state: 'expired' });
  }

  /**
   * @param {{ provider: LoginProvider, mode: LoginMode, number: number|null, steps: ClaudeLoginSteps }} input
   * @returns {LoginSession}
   */
  function newSession(input) {
    /** @type {LoginSession} */
    const session = {
      id: randomId(),
      provider: input.provider,
      mode: input.mode,
      steps: input.steps,
      phase: input.steps === 'session' ? 'session' : 'account',
      number: input.number,
      pinned_key: null,
      state: 'starting',
      url: null,
      user_code: null,
      code_sent: false,
      result: null,
      error: null,
      message: null,
      logged_in_email: null,
      stopping: null,
      finishing: false,
      timers: new Set(),
      deadline_timer: null,
      child: null,
      pid: null,
      pid_record: null,
      home: null,
      output: '',
      window_id: null,
      pane_id: null,
      agy_held: false,
      agy_relogin: null,
      agy_isolated: null,
      agy_exit_sent: false,
      trust_enters: 0,
      method_ups: 0,
      method_entered: false,
      logout_sent: false
    };
    return session;
  }

  /**
   * @param {LoginSession} session
   */
  function discard(session) {
    clearTimers(session);
    sessions.delete(session.id);
    if (in_progress.get(session.provider) === session) {
      in_progress.delete(session.provider);
    }
    releaseAgy(session);
  }

  /**
   * Start a login. A cswap/Codex `relogin` re-reads the account list and
   * pins the target row's key before anything runs; an agy login first takes
   * the agy credential-change flag (`busy` otherwise) and an agy add needs
   * the `save` capability.
   *
   * @param {unknown} input - `{ provider, mode, number?, steps?, key? }`.
   * @returns {Promise<{ ok: true, login_id: string } | { ok: false, error: string, login_id?: string, message?: string }>}
   */
  async function start(input) {
    const body = isRecord(input) ? input : {};
    if (
      body.provider !== 'claude' &&
      body.provider !== 'codex' &&
      body.provider !== 'agy'
    ) {
      return { ok: false, error: 'invalid_provider' };
    }
    /** @type {LoginProvider} */
    const provider = body.provider;
    if (body.mode !== 'relogin' && body.mode !== 'add') {
      return { ok: false, error: 'invalid_mode' };
    }
    /** @type {LoginMode} */
    const mode = body.mode;
    /** @type {ClaudeLoginSteps} */
    let steps = 'account';
    if (
      provider === 'claude' &&
      mode === 'relogin' &&
      body.steps !== undefined
    ) {
      if (
        body.steps !== 'account' &&
        body.steps !== 'session' &&
        body.steps !== 'both'
      ) {
        return { ok: false, error: 'invalid_steps' };
      }
      steps = body.steps;
    }
    /** @type {number|null} */
    let number = null;
    if (mode === 'relogin') {
      if (!Number.isInteger(body.number) || body.number <= 0) {
        return { ok: false, error: 'invalid_number' };
      }
      number = body.number;
    }
    if (startup_cleanup) {
      await startup_cleanup.catch(() => {});
    }
    const running = in_progress.get(provider);
    if (running) {
      return { ok: false, error: 'login_in_flight', login_id: running.id };
    }
    const isolated = provider === 'agy' && (await agy.isolation?.()) === true;
    const email = agyEmail(body.email);
    if (isolated && mode === 'add' && email === null) {
      return { ok: false, error: 'invalid_email' };
    }
    let machine_login = provider === 'agy' && !isolated;
    /** @type {AgyAuthListWithCheckpoint|undefined} */
    let initial_list;
    if (isolated && number !== null) {
      initial_list = await readAgyReloginList();
      if (!initial_list.ok) {
        return { ok: false, error: 'account_list_unavailable' };
      }
      machine_login =
        body.key === 'active' &&
        body.active === true &&
        isSyntheticAgyRow(initial_list, number);
    }
    if (machine_login) {
      // The credential-change flag is the agy reservation: a second start
      // answers busy, and nothing opens before it is held.
      const refused = await enterAgyChange(mode);
      if (refused) {
        return { ok: false, error: refused };
      }
    }
    const concurrent = in_progress.get(provider);
    if (concurrent) {
      if (machine_login) {
        agy.end();
      }
      return { ok: false, error: 'login_in_flight', login_id: concurrent.id };
    }
    const session = newSession({ provider, mode, number, steps });
    session.agy_held = machine_login;
    sessions.set(session.id, session);
    in_progress.set(provider, session);

    if (mode === 'relogin' && provider === 'agy') {
      session.finishing = true;
      const failure = await prepareAgyRelogin(
        session,
        nonEmptyString(body.key),
        body.active === true,
        isolated,
        machine_login ? undefined : initial_list
      );
      session.finishing = false;
      if (failure) {
        discard(session);
        return {
          ok: false,
          error: failure.error ?? 'checkpoint_failed',
          ...(failure.message ? { message: failure.message } : {})
        };
      }
    }
    if (isolated && mode === 'add' && email !== null) {
      const slots = await agy.slots().catch(() => null);
      if (slots === null) {
        discard(session);
        return { ok: false, error: 'account_list_unavailable' };
      }
      session.agy_isolated = { slot: agySlotNameFor(email, slots), email };
    }
    if (mode === 'relogin' && provider !== 'agy') {
      /** @type {AccountListRead} */
      let listed;
      try {
        listed = await listAccounts[provider]();
      } catch {
        listed = { ok: false, error: 'account_list_unavailable' };
      }
      if (!listed.ok) {
        discard(session);
        return { ok: false, error: 'account_list_unavailable' };
      }
      const row = listed.accounts.find((account) => account.number === number);
      if (!row) {
        discard(session);
        return { ok: false, error: 'account_not_found' };
      }
      session.pinned_key = row.key;
    }
    if (!stillRunning(session)) {
      return { ok: true, login_id: session.id };
    }
    later(session, LOGIN_TIMEOUT_MS, () => expire(session));
    log('login %s %s started (%s)', session.id, provider, mode);
    const flow =
      provider === 'codex'
        ? runCodexLogin
        : provider === 'agy'
          ? runAgyLogin
          : runClaudeLogin;
    void flow(session).catch(() => {
      void stop(session, { state: 'failed', error: 'login_failed' });
    });
    return { ok: true, login_id: session.id };
  }

  /**
   * The client view of one session, or null when it is unknown or dropped.
   *
   * @param {string} login_id
   */
  function status(login_id) {
    const session = sessions.get(login_id);
    if (!session) {
      return null;
    }
    return {
      ok: /** @type {const} */ (true),
      login_id: session.id,
      provider: session.provider,
      mode: session.mode,
      phase: session.phase,
      number: session.number,
      state: session.state,
      url: session.url,
      user_code: session.user_code,
      needs_code:
        session.provider !== 'codex' &&
        session.state === 'awaiting_user' &&
        !session.code_sent,
      result: session.result,
      error: session.error,
      message: session.message,
      logged_in_email: session.logged_in_email
    };
  }

  /**
   * Type the pasted Claude or agy code into the login pane, once, and only while
   * the login waits for it. The once flag is set before tmux is called. agy
   * types it only while the visible pane still shows its code prompt or link.
   *
   * @param {string} login_id
   * @param {unknown} raw_code
   * @returns {Promise<{ ok: true, state: LoginState } | { ok: false, error: string }>}
   */
  async function submitCode(login_id, raw_code) {
    const session = sessions.get(login_id);
    if (!session) {
      return { ok: false, error: 'login_not_found' };
    }
    if (session.provider === 'codex') {
      return { ok: false, error: 'code_not_supported' };
    }
    if (session.code_sent) {
      return { ok: false, error: 'code_already_sent' };
    }
    if (
      session.state !== 'awaiting_user' ||
      session.stopping ||
      session.finishing
    ) {
      return { ok: false, error: 'not_awaiting_code' };
    }
    const code = typeof raw_code === 'string' ? raw_code.trim() : raw_code;
    if (!isLoginCode(code)) {
      return { ok: false, error: 'invalid_code' };
    }
    if (session.provider === 'agy') {
      // Read the visible pane again; the session checks repeat after the
      // capture, with no await between them and the once flag below.
      const screen = await captureLoginPane(session);
      if (session.code_sent) {
        return { ok: false, error: 'code_already_sent' };
      }
      if (
        screen === null ||
        !agyAsksForCode(screen) ||
        session.state !== 'awaiting_user' ||
        session.stopping ||
        session.finishing
      ) {
        return { ok: false, error: 'not_awaiting_code' };
      }
    }
    session.code_sent = true;
    const pane_id = /** @type {string} */ (session.pane_id);
    const typed = await runTmux(['send-keys', '-t', pane_id, '-l', '--', code]);
    if (typed.code !== 0) {
      return { ok: false, error: 'code_send_failed' };
    }
    const entered = await runTmux(['send-keys', '-t', pane_id, 'Enter']);
    if (entered.code !== 0) {
      return { ok: false, error: 'code_send_failed' };
    }
    if (session.state === 'awaiting_user' && stillRunning(session)) {
      session.state = 'verifying';
      log('login %s %s verifying', session.id, session.provider);
      if (session.provider === 'agy') {
        // No signed-in header within this long: the login is not taken.
        session.deadline_timer = later(session, AGY_HEADER_DEADLINE_MS, () => {
          if (stillRunning(session) && !session.finishing) {
            void stop(session, { state: 'failed', error: 'login_incomplete' });
          }
        });
      }
    }
    return { ok: true, state: session.state };
  }

  /**
   * Whether a capture of the agy login pane still asks for the code: its
   * code prompt or sign-in link shows.
   *
   * @param {string} screen
   * @returns {boolean}
   */
  function agyAsksForCode(screen) {
    return (
      AGY_CODE_PROMPT_RE.test(stripAnsi(screen)) || loginUrlOf(screen) !== null
    );
  }

  /**
   * Cancel a login through the stop procedure. An ended session answers with
   * its end; one whose server-side finish already runs is refused.
   *
   * @param {string} login_id
   * @returns {Promise<{ ok: true, state: LoginState, error: string|null, phase?: 'session', result?: LoginResult|null, message?: string|null } | { ok: false, error: string, state?: LoginState }>}
   */
  async function cancel(login_id) {
    const session = sessions.get(login_id);
    if (!session) {
      return { ok: false, error: 'login_not_found' };
    }
    if (!isTerminal(session.state)) {
      if (session.finishing && !session.stopping) {
        return { ok: false, error: 'login_finishing', state: session.state };
      }
      await stop(session, { state: 'cancelled' });
    }
    return {
      ok: true,
      state: session.state,
      error: session.error,
      ...(session.phase === 'session'
        ? {
            phase: /** @type {const} */ ('session'),
            result: session.result,
            message: session.message
          }
        : session.error === 'restore_failed'
          ? { message: session.message }
          : {})
    };
  }

  /**
   * The startup sweep (§4.1), owner-scoped: it touches only what a server
   * process that is no longer alive left behind — its `bdui-login-<pid>`
   * tmux session (and the legacy `bdui-login`), its recorded process groups
   * whose command line is still `codex login`, its temp homes, and its agy
   * checkpoint. A live server's logins, this process's own, and anything
   * whose owner cannot be read stay. A pid record goes only once its group
   * is gone. Runs once; a start waits for it.
   *
   * @returns {Promise<{ closed_sessions: number, stopped_groups: number, removed_records: number, removed_homes: number, restored_agy: number }>}
   */
  function cleanupStale() {
    if (!startup_cleanup) {
      startup_cleanup = sweep();
    }
    return /** @type {Promise<any>} */ (startup_cleanup);
  }

  /**
   * Whether `owner` names a server process that is gone: never this
   * process, and EPERM (someone else's live process) counts as alive.
   *
   * @param {number|null} owner
   */
  function ownerGone(owner) {
    return owner !== null && owner !== owner_pid && !processAlive(owner);
  }

  /** @returns {Promise<0|1>} */
  async function restoreStaleAgyCheckpoint() {
    await agy.settle();
    /** @type {AgyAuthListWithCheckpoint} */
    let list;
    try {
      list = await agy.list();
    } catch {
      return 0;
    }
    if (!list.ok || list.checkpoint === null) {
      return 0;
    }
    const { owner } = list.checkpoint;
    const match = /^bdui:([0-9]+):/.exec(owner);
    const pid = match ? pidOf(Number(match[1])) : null;
    if (pid === null || pid > 0x7fffffff || !ownerGone(pid)) {
      return 0;
    }

    const result = await restoreAgyCheckpoint(owner);
    if (!result.ok && result.detail !== 'not_found') {
      log('startup agy restore failed (%s)', result.detail);
    }
    return result.ok && result.restored ? 1 : 0;
  }

  /**
   * @param {string} owner
   * @returns {Promise<{ ok: true, restored: boolean } | { ok: false, detail: string }>}
   */
  async function restoreAgyCheckpoint(owner) {
    for (let attempt = 0; ; attempt += 1) {
      try {
        const response = await agy.restore(owner);
        const result = lastJsonObjectOf(response.stdout);
        if (response.code === 0 && result?.ok === true) {
          const { restored } = result;
          if (
            restored === null ||
            (isRecord(restored) &&
              typeof restored.slot === 'string' &&
              typeof restored.account === 'string')
          ) {
            return { ok: true, restored: restored !== null };
          }
        }
        if (response.code !== AGY_BUSY_STATUS || attempt >= LOCK_RETRY_LIMIT) {
          const error = nonEmptyString(result?.error);
          const stage = nonEmptyString(result?.stage);
          const detail =
            error ??
            (response.code === 127 ? 'not_found' : `exit ${response.code}`);
          return { ok: false, detail: stage ? `${detail} (${stage})` : detail };
        }
        await sleep(LOCK_RETRY_MS);
      } catch {
        return { ok: false, detail: 'restore_unavailable' };
      }
    }
  }

  async function sweep() {
    const summary = {
      closed_sessions: 0,
      stopped_groups: 0,
      removed_records: 0,
      removed_homes: 0,
      restored_agy: 0
    };
    // Worker startup can continue as soon as this sweep reaches its first await.
    let holds_agy_change = false;
    try {
      holds_agy_change = agy.begin();
    } catch {
      log('startup agy credential change could not begin');
    }
    try {
      const listed = await runTmux(['list-sessions', '-F', '#{session_name}']);
      // A failed listing (no tmux, no server) leaves nothing to close.
      const names = listed.code === 0 ? listed.stdout.split('\n') : [];
      for (const name of names.map((line) => line.trim())) {
        const owner = loginSessionOwnerOf(name);
        if (owner === 'legacy' || (owner !== null && ownerGone(owner))) {
          const closed = await runTmux(['kill-session', '-t', `=${name}`]);
          if (closed.code === 0) {
            summary.closed_sessions += 1;
          }
        }
      }
    } catch {
      // No tmux: nothing to close.
    }
    if (holds_agy_change) {
      try {
        try {
          summary.restored_agy = await restoreStaleAgyCheckpoint();
        } finally {
          agy.end();
        }
        if (summary.restored_agy === 1) {
          agy.invalidate();
        }
      } catch {
        log('startup agy recovery could not finish');
      }
    }
    /** @type {Array<{ login_id: string, owner: number|null, pid: number|null }>} */
    let records = [];
    try {
      records = await files.readPidRecords();
    } catch {
      records = [];
    }
    for (const record of records) {
      if (!ownerGone(record.owner)) {
        continue;
      }
      if (record.pid !== null) {
        if (await isCodexLogin(record.pid)) {
          if (!(await endGroup(record.pid))) {
            // The group outlived SIGKILL: its record stays for the next start.
            continue;
          }
          summary.stopped_groups += 1;
        } else if (!processAlive(record.pid) && groupAlive(record.pid)) {
          // The leader is gone but its group lives on, so no command line
          // says it is still a codex login: it is not signalled, and the
          // record stays while the group does.
          continue;
        }
      }
      try {
        await files.removePidRecord(record.login_id);
        summary.removed_records += 1;
      } catch {
        // A record that stays is retried next start.
      }
    }
    /** @type {Array<{ home: string, owner: number|null }>} */
    let homes = [];
    try {
      homes = await files.listTempHomes();
    } catch {
      homes = [];
    }
    for (const entry of homes) {
      if (!ownerGone(entry.owner)) {
        continue;
      }
      try {
        await files.removeTempHome(entry.home);
        summary.removed_homes += 1;
      } catch {
        // A home that stays is retried next start.
      }
    }
    return summary;
  }

  /**
   * Whether `pid` is still a `codex login` — a recycled pid is never
   * signalled.
   *
   * @param {number} pid
   */
  async function isCodexLogin(pid) {
    try {
      const listed = await run(
        '/bin/ps',
        ['-o', 'command=', '-p', String(pid)],
        {
          timeout_ms: PS_TIMEOUT_MS
        }
      );
      return listed.code === 0 && listed.stdout.includes('codex login');
    } catch {
      return false;
    }
  }

  return { start, status, submitCode, cancel, cleanupStale };
}

/** @typedef {ReturnType<typeof createAccountLoginManager>} AccountLoginManager */

/** @type {AccountLoginManager|null} */
let MANAGER = null;

/**
 * The process-wide login manager the routes and the startup sweep share.
 * Building it touches nothing: no file, process or timer.
 *
 * @returns {AccountLoginManager}
 */
export function accountLoginManager() {
  if (!MANAGER) {
    MANAGER = createAccountLoginManager();
  }
  return MANAGER;
}

/**
 * The startup sweep of the shared manager. Only the server entry calls it,
 * once after `listen`, so a test or a module import never closes a real tmux
 * session or signals a real process; and it only touches what a dead server
 * process left, so a dev server started beside the shared one leaves the
 * shared one's logins alone.
 */
export function cleanupStaleLogins() {
  return accountLoginManager().cleanupStale();
}

/** @type {Record<string, number>} */
const ERROR_STATUS = {
  invalid_provider: 400,
  invalid_mode: 400,
  invalid_number: 400,
  invalid_steps: 400,
  invalid_code: 400,
  code_not_supported: 400,
  login_not_found: 404,
  account_not_found: 404,
  login_in_flight: 409,
  busy: 409,
  not_supported: 409,
  active_unsaved: 409,
  not_signed_in: 409,
  restore_pending: 409,
  code_already_sent: 409,
  not_awaiting_code: 409,
  login_finishing: 409,
  code_send_failed: 502,
  account_list_unavailable: 503
};

/**
 * @param {Response} res
 * @param {{ ok: boolean, error?: string|null }} body
 */
function respond(res, body) {
  res.set('Cache-Control', 'no-store');
  const status = body.ok ? 200 : (ERROR_STATUS[body.error || ''] ?? 500);
  res.status(status).json(body);
}

/**
 * The Express handlers over a login manager. The getter resolves the manager
 * per request, so the shared one is built on first use.
 *
 * @param {() => AccountLoginManager} getManager
 * @returns {{ start: RequestHandler, status: RequestHandler, code: RequestHandler, cancel: RequestHandler }}
 */
export function createAccountLoginHandlers(getManager) {
  return {
    /**
     * @param {Request} req
     * @param {Response} res
     */
    async start(req, res) {
      respond(res, await getManager().start(req.body));
    },
    /**
     * @param {Request} req
     * @param {Response} res
     */
    status(req, res) {
      const snapshot = getManager().status(String(req.params.id));
      respond(res, snapshot || { ok: false, error: 'login_not_found' });
    },
    /**
     * @param {Request} req
     * @param {Response} res
     */
    async code(req, res) {
      const body = isRecord(req.body) ? req.body : {};
      respond(
        res,
        await getManager().submitCode(String(req.params.id), body.code)
      );
    },
    /**
     * @param {Request} req
     * @param {Response} res
     */
    async cancel(req, res) {
      respond(res, await getManager().cancel(String(req.params.id)));
    }
  };
}

const default_handlers = createAccountLoginHandlers(accountLoginManager);

export const accountLoginStartHandler = default_handlers.start;
export const accountLoginStatusHandler = default_handlers.status;
export const accountLoginCodeHandler = default_handlers.code;
export const accountLoginCancelHandler = default_handlers.cancel;

/** Test-only: drop the shared manager. */
export function __resetAccountLoginForTest() {
  MANAGER = null;
}
