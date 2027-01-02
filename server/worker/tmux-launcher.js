/**
 * Interactive windows use the installed session-hub CLI for opening, marker lookup, liveness, screen
 * reads, focus and closing. The hub starts a missing server and writes each
 * caller's marker before executing its runner; its configuration picks the
 * multiplexer, so nothing here names one. beads-ui retains conversation
 * arguments, placement policy, bridge observation and reconciliation controls.
 * Automatic hub cleanup also uses Herdr's conditional pane action directly.
 */
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseToml } from 'smol-toml';
import { runShell } from '../bd.js';
import { conversationSettingsStore } from '../conversation-settings.js';
import { debug } from '../logging.js';
import {
  AGY_DEFAULT_MODEL,
  agyCredentialChangeActive,
  agyModelList
} from './agy-model-list.js';
import { authoringId } from './authoring-evidence.js';
import {
  ATTEMPT_PANE_MARKER,
  reserveHubCommand,
  writeHubRecord
} from './hub-attempt.js';
import { SELECTABLE_RUNNERS } from './runner-catalog.js';
import { agyLauncherPath } from './runner/agy.js';
import { runtimeCatalog } from './runner/index.js';
import { requestedModelFromArgv } from './runner/model-observation.js';
import { workspaceStateDir } from './state-paths.js';

const default_log = debug('worker:tmux-launcher');

/**
 * The pane option a DIRECTION INQUIRY window carries (UI-7uid §3.3).
 *
 * @type {string}
 */
export const INQUIRY_PANE_MARKER = '@bdui_inquiry_bead';

/** Fresh prerequisite spec-authoring windows, keyed by the blocker Bead. */
export const SPEC_AUTHORING_PANE_MARKER = '@bdui_spec_authoring_bead';

/**
 * The pane option a `[세션에서 해결]` window carries (UI-jw27 §4). Distinct
 * from {@link INQUIRY_PANE_MARKER} on purpose — see the module header.
 *
 * @type {string}
 */
export const RESOLVE_PANE_MARKER = '@bdui_resolve_bead';

/**
 * The pane option an external-wait `[세션에서 이어가기]` window carries
 * (UI-r6xq §4.3). Distinct from the other two markers — see the module header.
 *
 * @type {string}
 */
export const EXTERNAL_RESUME_PANE_MARKER = '@bdui_external_resume_bead';

/**
 * The pane option a Worker queue SESSION-LANE window carries (UI-lbm5 §4.3):
 * the queued Bead runs as this interactive window instead of a headless spawn,
 * and the reconcile pass judges the attempt's liveness by this pane.
 *
 * @type {string}
 */
export const SESSION_LANE_PANE_MARKER = '@bdui_session_lane_bead';

/**
 * How fresh the bridge heartbeat must be to read as active. Read-only
 * observation: a stale beat is reported, never a reason to skip a launch — the
 * session then waits for the user in its window.
 *
 * @type {number}
 */
export const BRIDGE_MAX_AGE_MS = 15_000;

/**
 * One marked window as the hub's `windows` lists it. `pane` is the hub's
 * window handle, any non-empty string; `window` is the name the launcher gave
 * the window when it opened it.
 *
 * @typedef {Object} PaneRow
 * @property {string} session
 * @property {string} window
 * @property {string} pane
 * @property {string} dead - '1' for an ended pane, else '0'.
 * @property {string} agent_running - '1' while a turn runs, else ''.
 * @property {boolean} [running_known] - False when the hub omitted its turn observation.
 * @property {string} agent_attention
 * @property {string} cwd
 * @property {string} agent_runtime
 * @property {string} key - Value of the marker this listing asked for.
 * @property {string|null} session_id - The agent session the window reports.
 * @property {string} mux - The hub's multiplexer name for this window.
 * @property {string|null} [attempt_id]
 */

/**
 * The multiplexer a record or window names; one that names none reads as
 * `tmux`, which is what every record written before the field existed means.
 *
 * @param {unknown} value
 * @returns {string}
 */
export function muxOf(value) {
  return typeof value === 'string' && value.length > 0 ? value : 'tmux';
}

/**
 * The first non-empty string among one hub answer's field names, newest name
 * first. The hub renamed its answer fields (`pane` → `pane_id`, `tmux_session`
 * → `workspace`, `window` → `tab`); the old names stay readable so either hub
 * keeps working.
 *
 * @param {Record<string, any>|null|undefined} value
 * @param {string[]} names
 * @returns {string|null}
 */
function hubField(value, names) {
  for (const name of names) {
    const field = value?.[name];
    if (typeof field === 'string' && field.length > 0) {
      return field;
    }
  }
  return null;
}

/**
 * The pane handle of one hub answer or row: `pane_id`, else `pane`.
 *
 * @param {Record<string, any>|null|undefined} value
 * @returns {string|null}
 */
export function hubPane(value) {
  return hubField(value, ['pane_id', 'pane']);
}

/**
 * The workspace of one hub answer or row: `workspace`, else `tmux_session`.
 *
 * @param {Record<string, any>|null|undefined} value
 * @returns {string|null}
 */
function hubWorkspace(value) {
  return hubField(value, ['workspace', 'tmux_session']);
}

/**
 * The reason one hub refusal code becomes. `mux_unavailable` and the older
 * `tmux_unavailable` are one fact — no multiplexer answered — and read as
 * `mux_unavailable`; every other code passes on as `launch_failed:<code>`.
 *
 * @param {string} code
 * @returns {string}
 */
function hubRefusalReason(code) {
  if (code === 'mux_unavailable' || code === 'tmux_unavailable') {
    return 'mux_unavailable';
  }
  return code === 'start_failed'
    ? 'launch_failed:exited'
    : `launch_failed:${code}`;
}

/**
 * Seconds the hub may wait for a Claude window's `/exit` before it closes the
 * window anyway.
 *
 * @type {number}
 */
const EXIT_WAIT_S = 10;

/**
 * Who asked for a window (UI-1fss §4.4, superseding UI-a119 §3.1's user
 * session first). Every NEW window opens in the configured inquiry session;
 * `user` is a person's click, which also selects that window as the session's
 * current window, while `inquiry` (every automatic launch) leaves it in the
 * background. A window already alive in a user's own session is found and
 * focused where it is, never moved. As an OUTCOME, the value names where the
 * window is: `inquiry` for the configured session, `user` for any other.
 *
 * @typedef {'user'|'inquiry'} LaunchPlacement
 */

/**
 * `codex_project_untrusted` is on every codex launch and on no claude launch:
 * `true` when the folder had an existing non-trusted project entry, `false`
 * when it had none (UI-e5cq §3.2).
 *
 * @typedef {{ session: 'launched', placement: LaunchPlacement, tmux_session: string, tmux_window: string, pane_id: string, mux: string, codex_project_untrusted?: boolean, requested_model_id?: string|null }
 *   | { session: 'already_running', placement?: LaunchPlacement, tmux_session?: string, tmux_window?: string, pane_id?: string, mux?: string }
 *   | { session: 'not_launched', reason: string, opening_uncertain?: boolean }} LaunchOutcome
 */

/**
 * The startup screen a marked Worker window shows before its first turn, as
 * the hub's read-only `startup-screen` answered it (UI-e5cq §3.1). `screen`
 * is null when the pane is not alive, has started, or shows no selection
 * screen; `auto` names the row the hub policy would pick. The hub owns the
 * classification and the policy table (ADR UI-jlov).
 *
 * @typedef {Object} StartupScreen
 * @property {'startup'|'trust'|'unknown_screen'} dialog
 * @property {string|null} startup_kind - Only for `dialog=startup`.
 * @property {string} fingerprint
 * @property {string} heading - The masked heading, at most 80 characters.
 * @property {{ choice: string }|null} auto
 */

/**
 * @typedef {{ ok: true, alive: 'alive'|'dead'|'unknown', started: boolean, screen: StartupScreen|null }
 *   | { ok: false, error: string }} StartupScreenResult
 */

/**
 * The hub's `startup-advance` answer (UI-e5cq §3.1). `key_sent` is true when
 * Enter went in, confirmed (`advanced`) or not (`not_confirmed`).
 *
 * @typedef {{ ok: true, advanced: true, key_sent: true, dialog: 'startup'|'trust', startup_kind: string|null, choice: string, heading: string }
 *   | { ok: true, advanced: false, key_sent: boolean, reason: 'screen_changed'|'not_auto'|'already_answered'|'busy'|'not_alive'|'started'|'not_confirmed' }
 *   | { ok: false, error: string }} StartupAdvanceResult
 */

/**
 * @typedef {Object} LaunchInput
 * @property {string} marker
 * @property {string} key
 * @property {string} tmux_session - The configured inquiry session, where
 * every new window opens.
 * @property {string} window_name
 * @property {string} cwd
 * @property {string[]} commandArgs - The arguments AFTER the resolved
 * executable.
 * @property {string} [attempt_id]
 * @property {string} [attempt_dir]
 * @property {Record<string,any>} [worker_control]
 * @property {string} [conversation_root]
 * @property {boolean} [automatic]
 * @property {boolean} [restore_only] - Open an existing conversation without a prompt, trust changes or new permission flags.
 * @property {boolean} [stream_job]
 * @property {Record<string, any>} [runner_settings]
 * @property {string} [log_path]
 * @property {string} [stderr_path]
 * @property {string} [runner] - Which executable (default `claude`).
 * @property {LaunchPlacement} [placement] - Default `inquiry`.
 * @property {boolean} [conversation_flags] - Default true; `false` launches
 * without the conversation settings' model/effort flags, for a resume whose
 * session keeps its own.
 * @property {() => ((outcome?: LaunchOutcome) => void)|undefined} [beforeOpen]
 * @property {Record<string, string>} [env] - Extra variables the window
 * starts with, passed as `session-hub open --env K=V` (UI-lbm5 §4.3). A
 * `CODEX_HOME` here is also the home the codex project trust is written to.
 * @property {{ executable: string, args: string[] }} [wrapper] - Run the
 * runner THROUGH this executable (the claude account's `cswap run <account>
 * --share-history --`): the wrapper starts the runner, so its args are
 * followed directly by the runner's own arguments without its executable.
 */

const active_conversation_openings = new Set();

/**
 * @param {string} workspace
 * @param {string} key
 */
function conversationOpeningFile(workspace, key) {
  const id = createHash('sha256').update(key).digest('hex');
  return path.join(
    workspaceStateDir(workspace),
    'conversation-openings',
    id + '.json'
  );
}

/**
 * @param {string} workspace
 * @param {Record<string, unknown>} record
 * @param {number|null} version
 * @returns {((outcome?: LaunchOutcome) => void)|undefined}
 */
export function reserveConversationOpening(workspace, record, version) {
  const key = `${record.bead_id}:${record.kind}`;
  if (version !== 1 && !authoringId(record.opening_id)) {
    clearConversationOpening(workspace, key);
    return undefined;
  }
  const file = conversationOpeningFile(workspace, key);
  const temporary = file + '.' + randomUUID();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  try {
    fs.writeFileSync(temporary, JSON.stringify(record), {
      mode: 0o600,
      flag: 'wx'
    });
    fs.renameSync(temporary, file);
  } catch (error) {
    fs.rmSync(temporary, { force: true });
    throw error;
  }
  active_conversation_openings.add(file);
  return (outcome) => {
    try {
      if (
        outcome?.session === 'already_running' ||
        (outcome?.session === 'not_launched' &&
          !uncertainConversationOpening(outcome))
      ) {
        clearConversationOpening(workspace, key);
      }
    } finally {
      active_conversation_openings.delete(file);
    }
  };
}

/** @param {string} reason */
function uncertainOpenRefusal(reason) {
  return /timeout|timed_out|session_hub_(unavailable|invalid_response)/.test(
    reason
  );
}

/** @param {LaunchOutcome} outcome */
export function uncertainConversationOpening(outcome) {
  return (
    outcome.session === 'not_launched' &&
    (outcome.opening_uncertain ??
      (outcome.reason === 'open_unconfirmed' ||
        uncertainOpenRefusal(outcome.reason)))
  );
}

/**
 * @param {string} workspace
 * @param {string} key
 * @returns {Record<string, any>|'pending'|null}
 */
export function recoverConversationOpening(workspace, key) {
  const file = conversationOpeningFile(workspace, key);
  if (active_conversation_openings.has(file)) {
    return 'pending';
  }
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code === 'ENOENT') {
      return null;
    }
    return 'pending';
  }
}

/**
 * @param {string} workspace
 * @param {string} key
 */
export function clearConversationOpening(workspace, key) {
  fs.rmSync(conversationOpeningFile(workspace, key), { force: true });
}

/**
 * Quote one value for the shell line a window command is shown as. Everything
 * inside `'…'` is literal to the shell, and an embedded quote is closed,
 * escaped and reopened — the only sequence a single-quoted string cannot carry
 * directly.
 *
 * @param {string} value
 * @returns {string}
 */
export function shellQuote(value) {
  return `'${String(value).split("'").join("'\\''")}'`;
}

/**
 * One runner's executable, as an absolute path off the Worker's own PATH.
 * Absolute on purpose: the window's shell gets the multiplexer server's PATH,
 * not this process's.
 *
 * The COMMAND NAME comes from the runner catalog (codex-orchestration-parity
 * §4.2), the same resolution the headless dispatch argv is built from, so a
 * `[runner.codex] command` override reaches the interactive window too. An
 * unknown runner resolves nothing — it is never substituted with claude. agy
 * always runs its launcher `~/.local/bin/agy`, the same one the headless agy
 * runner uses, and is never looked up on PATH (agy-runtime §3.6).
 *
 * @param {string} runner
 * @returns {string|null}
 */
export function defaultResolveRunner(runner) {
  if (!SELECTABLE_RUNNERS.includes(runner)) {
    return null;
  }
  if (runner === 'agy') {
    const launcher = agyLauncherPath();
    try {
      fs.accessSync(launcher, fs.constants.X_OK);
      return launcher;
    } catch {
      return null;
    }
  }
  /** @type {string} */
  let command;
  try {
    const entry = runtimeCatalog().runners[runner];
    command = typeof entry?.command === 'string' ? entry.command : runner;
  } catch {
    command = runner;
  }
  // A catalog command that already names a path is not a PATH lookup: joining
  // it onto every PATH dir turned a perfectly good absolute `command` into
  // `codex_not_found` (codex-orchestration-parity §4.2).
  if (command.includes(path.sep)) {
    const absolute = path.resolve(command);
    try {
      fs.accessSync(absolute, fs.constants.X_OK);
      return absolute;
    } catch {
      return null;
    }
  }
  const raw = process.env.PATH;
  if (typeof raw !== 'string' || raw.length === 0) {
    return null;
  }
  for (const dir of raw.split(path.delimiter)) {
    if (dir.length === 0) {
      continue;
    }
    const candidate = path.join(dir, command);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // Not here; keep walking the PATH.
    }
  }
  return null;
}

/**
 * `claude`'s absolute path, kept as the zero-argument shape the existing
 * `resolveClaude` dependency injection speaks.
 *
 * @returns {string|null}
 */
export function defaultResolveClaude() {
  return defaultResolveRunner('claude');
}

/**
 * Register a missing Codex project without rewriting existing config bytes or
 * overriding an explicit trust choice. Worktrees share the common Git root.
 *
 * @param {string} cwd
 * @param {string|null} [home] - The account `CODEX_HOME` the window will run
 * under, when the launch names one; the trust must land in THAT config.
 * @returns {Promise<{ codex_home: string, untrusted: boolean }>} Absolute
 * config home for the new window's environment, and whether an existing
 * entry for the folder is not `trusted`.
 */
async function ensureCodexProjectTrust(cwd, home = null) {
  const common = await runShell(
    'git',
    ['rev-parse', '--path-format=absolute', '--git-common-dir'],
    { cwd }
  );
  const root =
    common.code === 0 && common.stdout.trim().length > 0
      ? path.dirname(common.stdout.trim())
      : path.resolve(cwd);
  const codex_home = path.resolve(
    home || process.env.CODEX_HOME || path.join(os.homedir(), '.codex')
  );
  const config_path = path.join(codex_home, 'config.toml');
  let contents = '';
  try {
    contents = fs.readFileSync(config_path, 'utf8');
  } catch (err) {
    if (/** @type {NodeJS.ErrnoException} */ (err).code !== 'ENOENT') {
      throw err;
    }
  }
  const config = parseToml(contents);
  if (
    config.projects &&
    typeof config.projects === 'object' &&
    Object.hasOwn(config.projects, root)
  ) {
    const entry = /** @type {Record<string, unknown>} */ (config.projects)[
      root
    ];
    const trusted =
      Boolean(entry) &&
      typeof entry === 'object' &&
      /** @type {Record<string, unknown>} */ (entry).trust_level === 'trusted';
    return { codex_home, untrusted: !trusted };
  }
  const addition = `\n[projects.${JSON.stringify(root)}]\ntrust_level = "trusted"\n`;
  // Inline or malformed project tables cannot be extended by appending a table.
  parseToml(contents + addition);
  fs.mkdirSync(codex_home, { recursive: true, mode: 0o700 });
  fs.appendFileSync(config_path, addition, { mode: 0o600 });
  return { codex_home, untrusted: false };
}

/**
 * Put the conversation model/effort flags (UI-jbl1 §3.4) into one launch's
 * argument list. A claude launch takes them up front; a codex launch takes
 * them right after its `fork`/`resume` subcommand, before the session id and
 * the prompt — the order the headless codex runner uses.
 *
 * @param {string} runner
 * @param {string[]} args - The arguments AFTER the resolved executable.
 * @param {string[]} flags
 * @returns {string[]}
 */
export function withLaunchFlags(runner, args, flags) {
  if (flags.length === 0) {
    return [...args];
  }
  if (runner === 'codex' && (args[0] === 'fork' || args[0] === 'resume')) {
    return [args[0], ...flags, ...args.slice(1)];
  }
  return [...flags, ...args];
}

/**
 * Put `--dangerously-skip-permissions` into an agy argv right after its
 * leading `--model <id>`, the order `session-hub open … -- <launcher> --model
 * <id> --dangerously-skip-permissions [--conversation <id>]` names.
 *
 * @param {string[]} args - The arguments AFTER the agy launcher.
 * @returns {string[]}
 */
function withAgyPermissionFlag(args) {
  const head = args[0] === '--model' && args.length >= 2 ? 2 : 0;
  return [
    ...args.slice(0, head),
    '--dangerously-skip-permissions',
    ...args.slice(head)
  ];
}

/**
 * The stored model/effort flags for one runner; a store that cannot be read
 * adds none (the launch then keeps the CLI's own default).
 *
 * @param {string} runner
 * @returns {string[]}
 */
function defaultLaunchFlags(runner) {
  try {
    return conversationSettingsStore().launchFlags(runner);
  } catch {
    return [];
  }
}

/**
 * @typedef {{ ok: true, result: Record<string, any> } | { ok: false, error: 'no_server'|'timeout'|'closed'|'invalid_response', lost: boolean }} HerdrWindowReply
 */

function herdrSocket() {
  return (
    process.env.HERDR_SOCKET_PATH ||
    path.join(
      process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'),
      'herdr',
      'herdr.sock'
    )
  );
}

/**
 * @param {string} method
 * @param {Record<string, unknown>} params
 * @param {{ timeout_ms?: number, max_bytes?: number }} [limits]
 * @returns {Promise<HerdrWindowReply>}
 */
export function requestHerdrWindow(method, params, limits = {}) {
  const socket_path = herdrSocket();
  const id = randomUUID();
  return new Promise((resolve) => {
    const socket = net.createConnection(socket_path);
    let sent = false;
    let line = '';
    let finished = false;
    /** @param {HerdrWindowReply} result */
    const finish = (result) => {
      if (finished) {
        return;
      }
      finished = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(result);
    };
    const timer = setTimeout(() => {
      finish({ ok: false, error: sent ? 'timeout' : 'no_server', lost: sent });
    }, limits.timeout_ms ?? 5000);
    const max_bytes = limits.max_bytes ?? 1024 * 1024;
    socket.setEncoding('utf8');
    socket.once('connect', () => {
      sent = true;
      socket.write(JSON.stringify({ id, method, params }) + '\n');
    });
    const disconnect = () => {
      finish({ ok: false, error: sent ? 'closed' : 'no_server', lost: sent });
    };
    socket.once('error', disconnect);
    socket.once('close', disconnect);
    socket.on('data', (chunk) => {
      line += chunk;
      const end = line.indexOf('\n');
      if (end === -1 && Buffer.byteLength(line) <= max_bytes) {
        return;
      }
      if (end >= 0 && Buffer.byteLength(line.slice(0, end)) <= max_bytes) {
        try {
          const reply = JSON.parse(line.slice(0, end));
          if (
            reply?.id === id &&
            !Object.hasOwn(reply, 'error') &&
            reply.result &&
            typeof reply.result === 'object' &&
            !Array.isArray(reply.result)
          ) {
            finish({ ok: true, result: reply.result });
            return;
          }
        } catch {
          // A complete reply line must have a valid envelope.
        }
      }
      finish({ ok: false, error: 'invalid_response', lost: false });
    });
  });
}

/** @param {string[]} args */
function runTerminalPs(args) {
  return execFileSync('ps', args, { encoding: 'utf8' });
}

/**
 * @typedef {Object} TmuxLauncherDeps
 * @property {(args: string[]) => Promise<{ code: number, stdout: string, stderr: string }>} [runSessionHub]
 * @property {() => string|null} [resolveClaude] - Legacy claude-only seam; it
 * still answers for a claude launch when `resolveRunner` is absent.
 * @property {(runner: string) => string|null} [resolveRunner]
 * @property {(file_path: string) => { mtimeMs: number }} [statFile]
 * @property {typeof requestHerdrWindow} [herdrRequest]
 * @property {typeof runTerminalPs} [runPs]
 * @property {() => number} [now]
 * @property {(...args: any[]) => void} [log]
 * @property {string} [heartbeatPath]
 * @property {string} [bridgeStateDir]
 * @property {(runner: string) => string[]} [launchFlags] - The conversation
 * settings' model/effort flags for a runner, read per launch.
 * @property {{ checkCredentials: () => boolean, ready: () => boolean, names: () => string[] }} [agyModels] -
 * The current account's agy model list an agy conversation is checked
 * against; defaults to the process-wide list.
 */

/**
 * Build the shared launcher.
 *
 * @param {TmuxLauncherDeps} [deps]
 */
export function createTmuxLauncher(deps = {}) {
  const log = deps.log || default_log;
  const herdrRequest = deps.herdrRequest ?? requestHerdrWindow;
  const runPs = deps.runPs ?? runTerminalPs;
  /**
   * Launches this process has started but not yet finished, keyed by marker and
   * key. The pane marker is written by the wrapper and is therefore not
   * readable until the window is already open, so two concurrent launches for
   * one key would BOTH read "no live pane" and both open a window. This
   * reservation closes exactly that window; it does not replace the marker,
   * which remains the cross-process truth.
   *
   * @type {Set<string>}
   */
  const in_flight = new Set();
  const now = deps.now || (() => Date.now());
  const injected_claude = deps.resolveClaude;
  /** @type {(runner: string) => string|null} */
  const resolveRunner =
    deps.resolveRunner ||
    ((/** @type {string} */ runner) =>
      runner === 'claude' && injected_claude
        ? injected_claude()
        : defaultResolveRunner(runner));
  const statFile =
    deps.statFile || ((/** @type {string} */ p) => fs.statSync(p));
  const runSessionHub =
    deps.runSessionHub ||
    ((/** @type {string[]} */ args) =>
      runShell(path.join(os.homedir(), 'bin', 'session-hub'), args));
  const launchFlags = deps.launchFlags || defaultLaunchFlags;
  const bridge_state_dir =
    deps.bridgeStateDir ||
    path.join(os.homedir(), 'tmp', 'claude-discord-bridge', 'state');
  const heartbeat_path =
    deps.heartbeatPath || path.join(bridge_state_dir, 'heartbeat');
  /** @type {number|null} */
  let threads_mtime = null;
  /** @type {Map<string, { thread_id: string|number, url: string|null, guild_id: string|number|null }>} */
  let threads_cache = new Map();
  /** @type {WeakSet<Map<string,unknown>>} */
  const unreadable_threads = new WeakSet();

  /** Read bridge-owned thread records, reusing the last mtime's projection. */
  function readBridgeThreads() {
    try {
      const file = path.join(bridge_state_dir, 'threads.json');
      const mtime = statFile(file).mtimeMs;
      if (threads_mtime === mtime) {
        return threads_cache;
      }
      threads_cache = new Map();
      threads_mtime = mtime;
      const records = JSON.parse(
        fs.readFileSync(file, 'utf8'),
        (
          key,
          value,
          /** @type {{source?:string}|undefined} */ context = undefined
        ) =>
          (key === 'guild_id' || key === 'thread_id') &&
          typeof value === 'number' &&
          !Number.isSafeInteger(value) &&
          context?.source
            ? context.source
            : value
      );
      if (records && typeof records === 'object' && !Array.isArray(records)) {
        for (const [session_id, record] of Object.entries(records)) {
          if (
            !record ||
            (typeof record.thread_id !== 'string' &&
              typeof record.thread_id !== 'number')
          ) {
            continue;
          }
          threads_cache.set(session_id, {
            thread_id: record.thread_id,
            url:
              typeof record.url === 'string' && record.url.length > 0
                ? record.url
                : null,
            guild_id:
              typeof record.guild_id === 'string' ||
              typeof record.guild_id === 'number'
                ? record.guild_id
                : null
          });
        }
      } else {
        unreadable_threads.add(threads_cache);
      }
    } catch (error) {
      threads_mtime = null;
      threads_cache = new Map();
      // The bridge creates threads.json only when it records its first thread.
      if (/** @type {NodeJS.ErrnoException} */ (error)?.code !== 'ENOENT') {
        unreadable_threads.add(threads_cache);
      }
    }
    return threads_cache;
  }

  /**
   * One hub `windows` read for every marker that asked in the same tick. The
   * reconcile pass asks for five markers at once; one call answers all of
   * them, and a failure fails every asker the same way.
   *
   * @param {string[]} markers - Empty only for the reachability probe.
   * @returns {Promise<{ ok: true, windows: Record<string, any>[] }|{ ok: false, error: string }>}
   */
  async function hubWindows(markers) {
    const listed = await hubChecked([
      'windows',
      ...markers.flatMap((marker) => ['--marker', marker])
    ]);
    if (!listed.ok) {
      return listed;
    }
    if (!Array.isArray(listed.value.windows)) {
      return { ok: false, error: 'launch_failed:session_hub_invalid_response' };
    }
    return { ok: true, windows: listed.value.windows };
  }

  /** @type {{ markers: Set<string>, waiters: Array<(result: Awaited<ReturnType<typeof hubWindows>>) => void> }|null} */
  let window_batch = null;

  /**
   * Ask the shared `windows` batch for one marker's windows.
   *
   * @param {string} marker
   * @returns {Promise<Awaited<ReturnType<typeof hubWindows>>>}
   */
  function batchedWindows(marker) {
    return new Promise((resolve) => {
      if (window_batch === null) {
        const batch = {
          markers: new Set(),
          waiters: /** @type {Array<(result: any) => void>} */ ([])
        };
        window_batch = batch;
        queueMicrotask(() => {
          window_batch = null;
          hubWindows([...batch.markers]).then((result) => {
            for (const waiter of batch.waiters) {
              waiter(result);
            }
          });
        });
      }
      window_batch.markers.add(marker);
      window_batch.waiters.push(resolve);
    });
  }

  /**
   * The windows of one marker, with the facts the reconcile pass reads. A row
   * the hub could not fully place is no proof of absence, so it fails the
   * whole listing.
   *
   * @param {string} marker
   * @param {boolean} [include_owner]
   * @returns {Promise<{ ok: true, rows: PaneRow[] }|{ ok: false, error: string }>}
   */
  async function listPanesExtended(marker, include_owner = false) {
    const pending = batchedWindows(marker);
    if (include_owner) {
      void batchedWindows(ATTEMPT_PANE_MARKER);
      void batchedWindows('@agent_session');
    }
    const listed = await pending;
    if (!listed.ok) {
      return listed;
    }
    /** @type {PaneRow[]} */
    const rows = [];
    for (const row of listed.windows) {
      const key = row?.markers?.[marker];
      const attempt_id = row?.markers?.[ATTEMPT_PANE_MARKER];
      if (!key && !(include_owner && (attempt_id || row?.session_id))) {
        continue;
      }
      const pane = hubPane(row);
      const session = hubWorkspace(row);
      if (pane === null || session === null) {
        return { ok: false, error: `unparsed window row: ${pane}` };
      }
      rows.push({
        session,
        window:
          typeof row.window_name === 'string' && row.window_name.length > 0
            ? row.window_name
            : key,
        pane,
        dead: row.dead === true ? '1' : '0',
        agent_running: row.running === true ? '1' : '',
        ...(include_owner && typeof row.running !== 'boolean'
          ? { running_known: false }
          : {}),
        agent_attention: typeof row.attention === 'string' ? row.attention : '',
        cwd: typeof row.cwd === 'string' ? row.cwd : '',
        agent_runtime: typeof row.runtime === 'string' ? row.runtime : '',
        key: key || '',
        ...(include_owner ? { attempt_id: attempt_id || null } : {}),
        session_id:
          typeof row.session_id === 'string' && row.session_id.length > 0
            ? row.session_id
            : null,
        mux: muxOf(row.mux)
      });
    }
    return { ok: true, rows };
  }

  /**
   * The windows of one marker without the recovery facts.
   * `ok: false` covers an unreachable hub, a refusal and an unreadable
   * answer — one fact: liveness could not be judged. A reachable hub with no
   * marked window is `ok: true` and an empty list.
   *
   * @param {string} marker
   * @returns {Promise<{ ok: true, rows: Array<{ session: string, pane: string, key: string, dead: string, mux: string }> }|{ ok: false, error: string }>}
   */
  async function listPanes(marker) {
    const listed = await listPanesExtended(marker);
    if (!listed.ok) {
      return listed;
    }
    return {
      ok: true,
      rows: listed.rows.map((row) => ({
        session: row.session,
        pane: row.pane,
        key: row.key,
        dead: row.dead,
        mux: row.mux
      }))
    };
  }

  /**
   * Whether one marked pane is still alive, asked of the backend that owns the
   * pane. A missing row in a `windows` listing is no proof of death: the hub
   * reads an unreadable secondary backend as no rows, so a caller confirms
   * here before it ends anything. Any hub error, missing input or other answer
   * is `unknown`.
   *
   * @param {string|null|undefined} pane_id
   * @param {{ marker: string, key: string }|null|undefined} target
   * @param {boolean} [unmarked]
   * @returns {Promise<'alive'|'dead'|'unknown'>}
   */
  async function paneAlive(pane_id, target, unmarked = false) {
    if (
      typeof pane_id !== 'string' ||
      pane_id.length === 0 ||
      (!target && !unmarked) ||
      (target && (!target.marker || !target.key))
    ) {
      return 'unknown';
    }
    const read = await hubChecked([
      'alive',
      '--pane',
      pane_id,
      ...(target
        ? ['--marker-option', target.marker, '--marker-value', target.key]
        : [])
    ]);
    if (!read.ok) {
      return 'unknown';
    }
    const alive = read.value.alive;
    return alive === 'alive' || alive === 'dead' ? alive : 'unknown';
  }

  /**
   * Whether a hub answers at all (a `windows` call that names no marker).
   *
   * @returns {Promise<{ ok: true }|{ ok: false, error: string }>}
   */
  async function probe() {
    const listed = await hubWindows([]);
    return listed.ok ? { ok: true } : listed;
  }

  /**
   * Close the window a marker names. A Claude window with `wait` > 0 gets
   * `/exit` first (the hub types it only where it is safe) and closes after
   * the wait; `wait` 0 closes it at once.
   *
   * @param {{ marker: string, key: string }|undefined} target
   * @param {number} wait - Seconds the hub may wait for `/exit`.
   * @returns {Promise<{ ok: true }|{ ok: false, error: string }>}
   */
  async function closeMarked(target, wait) {
    if (!target?.marker || !target.key) {
      return { ok: false, error: 'window_target_missing' };
    }
    const closed = await hubChecked([
      'close',
      '--marker-option',
      target.marker,
      '--marker-value',
      target.key,
      '--wait',
      String(wait)
    ]);
    if (!closed.ok) {
      return closed;
    }
    if (closed.value.found !== true) {
      return { ok: false, error: 'window_not_found' };
    }
    return { ok: true };
  }

  /**
   * Ask the Claude window to exit: the hub types `/exit` where that is safe,
   * waits for the window to end, and closes it.
   *
   * @param {string} pane_id
   * @param {{ marker: string, key: string }} [target]
   */
  async function sendExit(pane_id, target) {
    void pane_id;
    return closeMarked(target, EXIT_WAIT_S);
  }

  /**
   * Close the window selected by the reconciliation owner.
   *
   * @param {string} tmux_session
   * @param {string} tmux_window
   * @param {{ marker: string, key: string }} [target]
   */
  async function killWindow(tmux_session, tmux_window, target) {
    void tmux_session;
    void tmux_window;
    return closeMarked(target, 0);
  }

  /**
   * The whole visible screen of the window a marker names.
   *
   * @param {{ marker: string, key: string }|undefined} target
   * @returns {Promise<{ ok: true, screen: string }|{ ok: false, error: string }>}
   */
  async function windowScreen(target) {
    if (!target?.marker || !target.key) {
      return { ok: false, error: 'window_target_missing' };
    }
    const read = await hubChecked([
      'window-screen',
      '--marker-option',
      target.marker,
      '--marker-value',
      target.key
    ]);
    if (!read.ok) {
      return read;
    }
    if (read.value.found !== true || typeof read.value.screen !== 'string') {
      return { ok: false, error: 'window_not_found' };
    }
    return { ok: true, screen: read.value.screen };
  }

  /**
   * Capture the last Claude prompt, ignoring the status lines below it.
   *
   * @param {string} pane_id
   * @param {{ marker: string, key: string }} [target]
   */
  async function capturePaneTail(pane_id, target) {
    void pane_id;
    const result = await windowScreen(target);
    if (!result.ok) {
      return result;
    }
    return {
      ok: /** @type {const} */ (true),
      line:
        result.screen
          .split('\n')
          .map((line) => line.trim())
          .filter((line) => line.startsWith('❯'))
          .at(-1) ?? null
    };
  }

  /**
   * The visible screen of a marked window, as `stdout` text.
   *
   * @param {string} pane_id
   * @param {{ marker: string, key: string }} [target]
   * @returns {Promise<{ ok: true, stdout: string }|{ ok: false, error: string }>}
   */
  async function capturePaneText(pane_id, target) {
    void pane_id;
    const result = await windowScreen(target);
    return result.ok ? { ok: true, stdout: result.screen } : result;
  }

  /**
   * Decode the hub's single JSON result, including refusals on nonzero exits.
   *
   * @param {string[]} args
   * @returns {Promise<{ ok: true, value: Record<string, any> }|{ ok: false, error: string }>}
   */
  async function hubChecked(args) {
    try {
      const result = await runSessionHub(args);
      /** @type {any} */
      let value;
      try {
        value = JSON.parse(result.stdout);
      } catch {
        return {
          ok: false,
          error: 'launch_failed:session_hub_invalid_response'
        };
      }
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        return {
          ok: false,
          error: 'launch_failed:session_hub_invalid_response'
        };
      }
      if (value.ok === false && typeof value.code === 'string') {
        return { ok: false, error: hubRefusalReason(value.code) };
      }
      if (result.code !== 0 || value.ok !== true) {
        return {
          ok: false,
          error: 'launch_failed:session_hub_invalid_response'
        };
      }
      return { ok: true, value };
    } catch (err) {
      log('session-hub %s failed: %o', args[0], err);
      return { ok: false, error: 'launch_failed:session_hub_unavailable' };
    }
  }

  /**
   * @param {string} session_id
   * @param {string} runner
   * @param {string} pane
   */
  async function sessionInPane(session_id, runner, pane) {
    const seen = await hubChecked(['inspect', session_id]);
    return (
      seen.ok &&
      seen.value.session_id === session_id &&
      seen.value.agent === runner &&
      seen.value.pane_id === pane &&
      seen.value.alive === 'alive'
    );
  }

  /**
   * Headless sessions can predate hub registration. Only an explicit missing
   * session permits a second, process-based liveness lookup.
   *
   * @param {string} session_id
   */
  async function sessionEnded(session_id) {
    const observed = await hubChecked(['inspect', session_id]);
    if (observed.ok) {
      return (
        observed.value.session_id === session_id &&
        observed.value.alive === 'dead'
      );
    }
    if (observed.error !== 'launch_failed:unknown_session') {
      return false;
    }
    const live = await hubChecked(['alive', '--session-id', session_id]);
    return live.ok && live.value.alive === 'dead';
  }

  /**
   * The location shared by the hub's open, found and locate results: its pane
   * and workspace, or null when either is missing. The tab is not required;
   * callers keep the window name they gave.
   *
   * @param {Record<string, any>} value
   * @returns {{ pane: string, workspace: string }|null}
   */
  function hubLocation(value) {
    const pane = hubPane(value);
    const workspace = hubWorkspace(value);
    return pane !== null && workspace !== null ? { pane, workspace } : null;
  }

  /**
   * A failed focus does not change the hub's evidence that a window is alive.
   *
   * @param {string} pane
   * @param {string} key
   */
  async function focusPane(pane, key) {
    const selected = await hubChecked(['focus', '--pane', pane]);
    if (!selected.ok) {
      log('session-hub focus failed for %s: %s', key, selected.error);
    }
    return selected.ok;
  }

  /**
   * Where a session this server may not have launched runs, as the hub's
   * `locate` answers it.
   *
   * @param {string} session_id
   * @returns {Promise<{ ok: true, found: true, tmux_session: string, pane: string, mux: string }|{ ok: true, found: false }|{ ok: false, error: string }>}
   */
  async function locateSession(session_id) {
    const located = await hubChecked(['locate', '--session-id', session_id]);
    if (!located.ok) {
      return located;
    }
    const value = located.value;
    if (value.found === false) {
      return { ok: true, found: false };
    }
    const location = value.found === true ? hubLocation(value) : null;
    if (location === null) {
      return { ok: false, error: 'launch_failed:session_hub_invalid_response' };
    }
    return {
      ok: true,
      found: true,
      tmux_session: location.workspace,
      pane: location.pane,
      mux: muxOf(value.mux)
    };
  }

  /**
   * Bring forward the window a confirmed session id runs in, for a session
   * this server did not launch and so holds no marker for (UI-gske §3.3). The
   * hub finds the window; no location string is read or parsed here.
   *
   * @param {string} session_id
   * @returns {Promise<{ ok: true, tmux_session: string, tmux_window: string|null }|{ ok: false, error: string }>}
   */
  async function focusSession(session_id) {
    const located = await locateSession(session_id);
    if (!located.ok) {
      return located;
    }
    if (!located.found) {
      return { ok: false, error: 'unknown_location' };
    }
    const focused = await hubChecked(['focus', '--session-id', session_id]);
    if (!focused.ok) {
      return focused;
    }
    return { ok: true, tmux_session: located.tmux_session, tmux_window: null };
  }

  /**
   * The live window of one marker/key pair, focused the way {@link launch}
   * focuses it, for a caller that must answer a click before building one.
   *
   * @param {Pick<LaunchInput, 'marker'|'key'|'tmux_session'|'window_name'|'placement'>} input
   * @param {(pane_id:string) => Promise<unknown>} [beforeFocus] - Validate a manual confirmation after locating the window.
   * @param {boolean} [require_selection] - A return click cannot report success after a failed selection.
   * @returns {Promise<{ ok: true, outcome: LaunchOutcome|null }|{ ok: false, error: string }>}
   */
  async function focusRunning(input, beforeFocus, require_selection = false) {
    const found = await hubChecked([
      'find',
      '--marker-option',
      input.marker,
      '--marker-value',
      input.key
    ]);
    if (!found.ok) {
      return found;
    }
    const value = found.value;
    if (value.found === false) {
      return { ok: true, outcome: null };
    }
    const location = value.found === true ? hubLocation(value) : null;
    if (location === null) {
      return { ok: false, error: 'launch_failed:session_hub_invalid_response' };
    }
    if (input.placement === 'user') {
      if (beforeFocus) {
        await beforeFocus(location.pane);
      }
      const selected = await focusPane(location.pane, input.key);
      if (require_selection && !selected) {
        return { ok: false, error: 'select_failed' };
      }
    }
    return {
      ok: true,
      outcome: {
        session: 'already_running',
        placement:
          location.workspace === input.tmux_session ? 'inquiry' : 'user',
        tmux_session: location.workspace,
        // The hub returns an @N window id; callers retain the displayed name.
        tmux_window: input.window_name,
        pane_id: location.pane,
        mux: muxOf(value.mux)
      }
    };
  }

  /**
   * Start one marked interactive window, unless one is already alive for this
   * marker/key pair.
   *
   * The hub owns the cross-process marker lock and starts a missing server.
   * Its alive result keeps an unobservable pane distinct from an exited runner.
   *
   * @param {LaunchInput} input
   * @returns {Promise<LaunchOutcome>}
   */
  async function launch(input) {
    const reservation = `${input.marker}\u0000${input.key}`;
    if (in_flight.has(reservation)) {
      // A launch for this key is already underway in this process. Its window
      // is coming up, so the answer is the same one a live pane gives.
      return { session: 'already_running' };
    }
    in_flight.add(reservation);
    try {
      /** @type {((outcome?: LaunchOutcome) => void)|undefined} */
      let release_opening;
      /** @type {LaunchOutcome|undefined} */
      let outcome;
      try {
        outcome = await launchLocked(input, () => {
          release_opening = input.beforeOpen?.();
        });
        return outcome;
      } finally {
        try {
          release_opening?.(outcome);
        } catch (error) {
          log(
            'conversation opening cleanup failed for %s: %o',
            input.key,
            error
          );
        }
      }
    } finally {
      in_flight.delete(reservation);
    }
  }

  /**
   * The launch itself, run under the reservation above.
   *
   * @param {LaunchInput} input
   * @param {() => void} beforeOpen
   * @returns {Promise<LaunchOutcome>}
   */
  async function launchLocked(input, beforeOpen) {
    const found = await focusRunning(input);
    if (!found.ok) {
      return {
        session: 'not_launched',
        reason: input.attempt_id ? 'open_unconfirmed' : found.error
      };
    }
    if (found.outcome !== null) {
      return found.outcome;
    }
    // An unknown runner is refused by its OWN name rather than run as claude
    // (§4.2): substituting a provider would start a session on a transcript and
    // an account the click never asked for.
    const runner =
      typeof input.runner === 'string' && input.runner.length > 0
        ? input.runner
        : 'claude';
    const executable = resolveRunner(runner);
    if (typeof executable !== 'string' || executable.length === 0) {
      return {
        session: 'not_launched',
        reason: `launch_failed:${runner}_not_found`
      };
    }
    const runner_args = runnerArgs(runner, input);
    const requested_model_id = requestedModelFromArgv(runner, runner_args);
    // A session-lane window (`conversation_flags: false`) carries the model
    // its dispatch gate already checked against the list.
    if (runner === 'agy' && input.conversation_flags !== false) {
      const refused = agyConversationRefusal(runner_args);
      if (refused !== null) {
        log('agy conversation refused for %s: %s', input.key, refused);
        return { session: 'not_launched', reason: `launch_failed:${refused}` };
      }
    }
    const extra_env = input.env || {};
    /** @type {string|null} */
    let codex_home = null;
    let codex_project_untrusted = false;
    if (runner === 'codex' && !input.restore_only) {
      try {
        ({ codex_home, untrusted: codex_project_untrusted } =
          await ensureCodexProjectTrust(
            input.cwd,
            typeof extra_env.CODEX_HOME === 'string' &&
              extra_env.CODEX_HOME.length > 0
              ? extra_env.CODEX_HOME
              : null
          ));
      } catch {
        log('codex project trust setup failed for %s', input.key);
        return {
          session: 'not_launched',
          reason: 'launch_failed:codex_trust_setup'
        };
      }
    }
    const command = input.wrapper?.executable || executable;
    const args = [
      ...(input.wrapper?.args || []),
      ...(runner === 'claude' && !input.automatic && !input.restore_only
        ? [
            '--allow-dangerously-skip-permissions',
            '--permission-mode',
            'bypassPermissions',
            '--no-chrome'
          ]
        : []),
      ...runner_args
    ];
    let argv = [command, ...args];
    if (input.attempt_id && input.attempt_dir) {
      try {
        reserveHubCommand(input.attempt_dir, {
          attempt_id: input.attempt_id,
          bead_id: input.worker_control?.bead_id ?? input.key,
          cwd: input.cwd,
          command,
          args,
          env: extra_env,
          automatic: input.automatic,
          runner,
          requested_model_id,
          stream_job: input.stream_job,
          log_path: input.log_path,
          stderr_path: input.stderr_path,
          settings: input.runner_settings
        });
        if (input.worker_control) {
          writeHubRecord(
            input.attempt_dir,
            'control.json',
            input.worker_control
          );
        }
      } catch (err) {
        return /** @type {LaunchOutcome} */ ({
          session: 'not_launched',
          reason:
            /** @type {NodeJS.ErrnoException} */ (err).code === 'EEXIST'
              ? 'open_unconfirmed'
              : 'reservation_failed'
        });
      }
      argv = [
        process.execPath,
        fileURLToPath(new URL('./hub-attempt-start.js', import.meta.url)),
        input.attempt_dir,
        input.attempt_id
      ];
    }
    try {
      beforeOpen();
    } catch (err) {
      log('conversation opening reservation failed for %s: %o', input.key, err);
      return { session: 'not_launched', reason: 'reservation_failed' };
    }
    const opened = await hubChecked([
      'open',
      '--cwd',
      input.cwd,
      '--window-name',
      input.window_name,
      '--marker-option',
      input.marker,
      '--marker-value',
      input.key,
      '--session',
      input.tmux_session,
      ...Object.entries(
        input.attempt_id
          ? input.worker_control
            ? Object.fromEntries(
                [
                  'BDUI_WORKER_RUNTIME',
                  'WORKFLOW_REPO_ROOT',
                  'WORKFLOW_BEAD_ID',
                  'BDUI_SESSION_CONTROL'
                ].map((name) => [name, extra_env[name]])
              )
            : input.conversation_root
              ? {
                  WORKFLOW_REPO_ROOT: input.conversation_root,
                  WORKFLOW_BEAD_ID: input.key,
                  BDUI_ATTEMPT_ID: input.attempt_id
                }
              : {}
          : extra_env
      )
        .filter(([name]) => name !== 'CODEX_HOME' || codex_home === null)
        .flatMap(([name, value]) => ['--env', `${name}=${value}`]),
      ...(codex_home === null ? [] : ['--env', `CODEX_HOME=${codex_home}`]),
      '--',
      ...argv
    ]);
    if (!opened.ok) {
      const uncertain = input.attempt_id && uncertainOpenRefusal(opened.error);
      if (input.attempt_dir && input.attempt_id && !uncertain) {
        fs.rmSync(path.join(input.attempt_dir, 'command.json'), {
          force: true
        });
      }
      return {
        session: 'not_launched',
        reason: uncertain ? 'open_unconfirmed' : opened.error
      };
    }
    const value = opened.value;
    const location = hubLocation(value);
    if (
      location === null ||
      (value.status !== 'launched' && value.status !== 'exists')
    ) {
      return {
        session: 'not_launched',
        reason: input.attempt_id
          ? 'open_unconfirmed'
          : 'launch_failed:session_hub_invalid_response'
      };
    }
    const confirmed = await hubChecked([
      'alive',
      '--pane',
      location.pane,
      '--marker-option',
      input.marker,
      '--marker-value',
      input.key
    ]);
    if (!confirmed.ok) {
      return {
        session: 'not_launched',
        reason: input.attempt_id ? 'open_unconfirmed' : confirmed.error,
        ...(!input.attempt_id
          ? { opening_uncertain: value.status === 'launched' }
          : {})
      };
    }
    if (confirmed.value.alive === 'dead') {
      return {
        session: 'not_launched',
        reason: input.attempt_id ? 'open_unconfirmed' : 'launch_failed:exited'
      };
    }
    if (confirmed.value.alive !== 'alive') {
      return {
        session: 'not_launched',
        reason: input.attempt_id ? 'open_unconfirmed' : 'mux_unavailable',
        ...(!input.attempt_id
          ? { opening_uncertain: value.status === 'launched' }
          : {})
      };
    }
    // Continuous launches use the attempt as their main marker. The
    // startup policy reads the separate issue marker, just like the hub
    // opening's front_end. An older server may lack this optional surface.
    if (
      value.status === 'launched' &&
      input.worker_control &&
      input.marker === ATTEMPT_PANE_MARKER &&
      input.attempt_id === input.key &&
      muxOf(value.mux) === 'herdr'
    ) {
      const marked = await herdrRequest('pane.report_metadata', {
        pane_id: location.pane,
        source: 'beads-ui',
        tokens: {
          [SESSION_LANE_PANE_MARKER.slice(1)]: input.worker_control.bead_id
        }
      }).catch(() => null);
      if (!marked?.ok) {
        log('startup marker unavailable for %s', input.key);
      }
    }
    /** @type {LaunchPlacement} */
    const placement =
      location.workspace === input.tmux_session ? 'inquiry' : 'user';
    // Where the window opens and whether it is selected are independent
    // (§4.4): only a click selects, and only after the hub confirmed the pane.
    if (input.placement === 'user') {
      await focusPane(location.pane, input.key);
    }
    return {
      session: value.status === 'exists' ? 'already_running' : 'launched',
      placement,
      tmux_session: location.workspace,
      tmux_window: input.window_name,
      pane_id: location.pane,
      mux: muxOf(value.mux),
      ...(input.conversation_flags === false ? { requested_model_id } : {}),
      ...(runner === 'codex' && !input.restore_only
        ? { codex_project_untrusted }
        : {})
    };
  }

  /**
   * The runner's own arguments after its executable (or wrapper).
   *
   * @param {string} runner
   * @param {LaunchInput} input
   * @returns {string[]}
   */
  function runnerArgs(runner, input) {
    if (input.restore_only) {
      return input.commandArgs;
    }
    const args = withLaunchFlags(
      runner,
      input.commandArgs,
      input.conversation_flags === false ? [] : launchFlags(runner)
    );
    if (runner !== 'agy') {
      return args;
    }
    // A conversation with no agy model set opens on the default one
    // (agy-runtime §3.3).
    return withAgyPermissionFlag(
      input.conversation_flags === false || args.includes('--model')
        ? args
        : ['--model', AGY_DEFAULT_MODEL, ...args]
    );
  }

  /**
   * Why an agy conversation may not open now, the same reasons the Worker
   * dispatch refuses with (agy-runtime §3.3): a credential change runs, no
   * list stands for the current account, or the model is not on it.
   *
   * @param {string[]} args - The agy argv after its launcher.
   * @returns {'agy_credential_change'|'agy_model_list_unavailable'|'agy_model_unlisted'|null}
   */
  function agyConversationRefusal(args) {
    if (agyCredentialChangeActive()) {
      return 'agy_credential_change';
    }
    const models = deps.agyModels || agyModelList();
    models.checkCredentials();
    if (!models.ready()) {
      return 'agy_model_list_unavailable';
    }
    const at = args.indexOf('--model');
    const id = at >= 0 ? args[at + 1] : undefined;
    if (typeof id !== 'string' || !models.names().includes(id)) {
      return 'agy_model_unlisted';
    }
    return null;
  }

  /**
   * The agy conversation id of one pane. agy never sets `@agent_session`, so
   * the id is read later from the hub's `list`, which names each agy session
   * with its pane (agy-runtime §3.6). `--all` is required: a window opened
   * with no `--conversation` has no hub record, and the hub lists its live
   * manifest only with `--all`. `session_id` is null until the hub lists an
   * agy session on that pane.
   *
   * @param {string} pane
   * @returns {Promise<{ ok: true, session_id: string|null }|{ ok: false, error: string }>}
   */
  async function agySessionId(pane) {
    const listed = await hubChecked(['list', '--all']);
    if (!listed.ok) {
      return listed;
    }
    const sessions = listed.value.sessions;
    if (!Array.isArray(sessions)) {
      return { ok: false, error: 'launch_failed:session_hub_invalid_response' };
    }
    const found = sessions.find(
      (row) =>
        row &&
        row.agent === 'agy' &&
        hubPane(row) === pane &&
        typeof row.session_id === 'string' &&
        row.session_id.length > 0
    );
    return { ok: true, session_id: found ? found.session_id : null };
  }

  /**
   * The hub arguments that name one marked pane of a runner.
   *
   * @param {string} command
   * @param {{ runner: 'claude'|'codex'|'agy', pane: string, marker: string, key: string }} input
   */
  function startupArgs(command, input) {
    return [
      command,
      '--runner',
      input.runner,
      '--pane',
      input.pane,
      '--marker-option',
      input.marker,
      '--marker-value',
      input.key
    ];
  }

  /**
   * The startup screen of one marked Worker window (UI-e5cq §3.1), read
   * through the hub's read-only `startup-screen`. Nothing is sent to the
   * pane. A refusal, an unreachable hub, or a reply outside the documented
   * shape is a failure the caller only logs.
   *
   * @param {{ runner: 'claude'|'codex'|'agy', pane: string, marker: string, key: string }} input
   * @returns {Promise<StartupScreenResult>}
   */
  async function startupScreen(input) {
    const read = await hubChecked(startupArgs('startup-screen', input));
    if (!read.ok) {
      return read;
    }
    const value = read.value;
    const invalid = {
      ok: /** @type {const} */ (false),
      error: 'launch_failed:session_hub_invalid_response'
    };
    if (
      (value.alive !== 'alive' &&
        value.alive !== 'dead' &&
        value.alive !== 'unknown') ||
      typeof value.started !== 'boolean'
    ) {
      return invalid;
    }
    if (value.screen === null) {
      return {
        ok: true,
        alive: value.alive,
        started: value.alive === 'alive' && value.started,
        screen: null
      };
    }
    const screen = value.screen;
    const auto = screen?.auto;
    if (
      value.alive !== 'alive' ||
      value.started ||
      !screen ||
      typeof screen !== 'object' ||
      (screen.dialog !== 'startup' &&
        screen.dialog !== 'trust' &&
        screen.dialog !== 'unknown_screen') ||
      typeof screen.fingerprint !== 'string' ||
      !/^[0-9a-f]{24}$/.test(screen.fingerprint) ||
      typeof screen.heading !== 'string' ||
      (screen.dialog === 'startup'
        ? typeof screen.startup_kind !== 'string' ||
          screen.startup_kind.length === 0
        : screen.startup_kind !== null) ||
      (auto !== null &&
        (screen.dialog === 'unknown_screen' ||
          !auto ||
          typeof auto !== 'object' ||
          typeof auto.choice !== 'string' ||
          auto.choice.length === 0))
    ) {
      return invalid;
    }
    // Only a `startup` dialog names its kind.
    const startup_kind =
      screen.dialog === 'startup' ? String(screen.startup_kind) : null;
    return {
      ok: true,
      alive: 'alive',
      started: false,
      screen: {
        dialog: screen.dialog,
        startup_kind,
        fingerprint: screen.fingerprint,
        heading: screen.heading,
        auto: auto === null ? null : { choice: auto.choice }
      }
    };
  }

  /**
   * Ask the hub to answer one startup screen of a marked Worker window with
   * its policy row (UI-e5cq §3.1). The hub re-reads the screen, compares the
   * fingerprint and sends the keys; this side never types into the pane.
   *
   * @param {{ runner: 'claude'|'codex'|'agy', pane: string, marker: string, key: string, fingerprint: string }} input
   * @returns {Promise<StartupAdvanceResult>}
   */
  async function startupAdvance(input) {
    const sent = await hubChecked([
      ...startupArgs('startup-advance', input),
      '--fingerprint',
      input.fingerprint
    ]);
    if (!sent.ok) {
      return sent;
    }
    const value = sent.value;
    const invalid = {
      ok: /** @type {const} */ (false),
      error: 'launch_failed:session_hub_invalid_response'
    };
    if (value.advanced === true) {
      if (
        (value.key_sent !== undefined && value.key_sent !== true) ||
        (value.dialog !== 'startup' && value.dialog !== 'trust') ||
        typeof value.choice !== 'string' ||
        value.choice.length === 0 ||
        typeof value.heading !== 'string' ||
        (value.dialog === 'startup'
          ? typeof value.startup_kind !== 'string' ||
            value.startup_kind.length === 0
          : value.startup_kind !== null)
      ) {
        return invalid;
      }
      return {
        ok: true,
        advanced: true,
        key_sent: true,
        dialog: value.dialog,
        startup_kind:
          value.dialog === 'startup' ? String(value.startup_kind) : null,
        choice: value.choice,
        heading: value.heading
      };
    }
    const reasons = [
      'screen_changed',
      'not_auto',
      'already_answered',
      'busy',
      'not_alive',
      'started'
    ];
    if (
      value.advanced !== false ||
      !(value.key_sent === true
        ? value.reason === 'not_confirmed'
        : value.key_sent === false && reasons.includes(value.reason))
    ) {
      return invalid;
    }
    return {
      ok: true,
      advanced: false,
      key_sent: value.key_sent,
      reason: value.reason
    };
  }

  /**
   * Whether the Discord bridge beat recently enough to relay this session's
   * questions. A stat that fails reads as inactive — the caller then tells the
   * user to answer in the window directly.
   *
   * @returns {boolean}
   */
  function bridgeActive() {
    try {
      const stat = statFile(heartbeat_path);
      const mtime =
        stat && typeof stat.mtimeMs === 'number' ? stat.mtimeMs : null;
      return mtime !== null && now() - mtime <= BRIDGE_MAX_AGE_MS;
    } catch {
      return false;
    }
  }

  function herdrWindowCapabilities() {
    return herdrRequest('fork.window.capabilities', {});
  }

  /**
   * @param {string} pane_id
   * @param {string} attempt_id
   */
  async function markAttempt(pane_id, attempt_id) {
    const reply = await herdrRequest('pane.report_metadata', {
      pane_id,
      source: 'beads-ui',
      tokens: { [ATTEMPT_PANE_MARKER.slice(1)]: attempt_id }
    });
    return reply.ok;
  }

  /** @param {string} pane */
  async function dialogTarget(pane) {
    const reply = await herdrRequest('fork.window.read', {
      pane_id: pane,
      action: 'inspect'
    });
    if (!reply.ok) {
      return null;
    }
    const { code, action, target, foreground } = reply.result;
    if (
      code !== 'applied' ||
      action !== 'inspect' ||
      target?.pane_id !== pane ||
      typeof target.terminal_id !== 'string' ||
      !target.terminal_id ||
      !Number.isSafeInteger(foreground?.pgid) ||
      foreground.pgid <= 0 ||
      !Number.isSafeInteger(foreground.start) ||
      foreground.start <= 0
    ) {
      return null;
    }
    return {
      pane,
      socket: herdrSocket(),
      terminal: target.terminal_id,
      owner: [foreground.pgid, foreground.start]
    };
  }

  /** @param {string} pane_id */
  function herdrWindowRead(pane_id) {
    return herdrRequest('fork.window.read', { pane_id, action: 'close_pane' });
  }

  /**
   * @param {string} pane_id
   * @param {string} ticket
   */
  function herdrWindowClosePane(pane_id, ticket) {
    return herdrRequest('fork.window.close_pane', { pane_id, ticket });
  }

  /**
   * @param {number} pid
   * @returns {{ ok: true, processes: { pid: number, pgid: number, stat: string }[] } | { ok: false, reason: string }}
   */
  function terminalProcesses(pid) {
    try {
      const tty = runPs(['-o', 'tty=', '-p', String(pid)]).trim();
      if (!tty || tty === '?' || tty === '??' || !/^[\w/]+$/.test(tty)) {
        return { ok: false, reason: 'tty_unavailable' };
      }
      const output = runPs(['-t', tty, '-o', 'pid=,pgid=,stat=']).trim();
      /** @type {{ pid: number, pgid: number, stat: string }[]} */
      const processes = [];
      for (const row of output.split('\n')) {
        const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s*$/.exec(row);
        if (!match) {
          return { ok: false, reason: 'ps_parse_failed' };
        }
        if (!match[3].startsWith('Z')) {
          processes.push({
            pid: Number(match[1]),
            pgid: Number(match[2]),
            stat: match[3]
          });
        }
      }
      return { ok: true, processes };
    } catch {
      return { ok: false, reason: 'ps_failed' };
    }
  }

  return {
    listPanes,
    listPanesExtended,
    paneAlive,
    herdrWindowCapabilities,
    markAttempt,
    dialogTarget,
    herdrWindowRead,
    herdrWindowClosePane,
    terminalProcesses,
    probe,
    sendExit,
    killWindow,
    capturePaneTail,
    capturePaneText,
    readBridgeThreads,
    bridgeThreadsReadable: (/** @type {Map<string,unknown>} */ threads) =>
      !unreadable_threads.has(threads),
    launch,
    focusRunning,
    sessionInPane,
    sessionEnded,
    locateSession,
    focusSession,
    startupScreen,
    startupAdvance,
    agySessionId,
    bridgeActive
  };
}
