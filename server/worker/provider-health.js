/**
 * Durable provider-hold probes and recovery sequencing.
 *
 * ONE controller serves the whole process (UI-3v1h §5.4): provider holds are
 * server-global, so each global target has one timer and one probe however
 * many workspaces wait on it. Workspaces register their own collaborators
 * (auto-resume consumer, switch reevaluation, tick, timeline, notifier); a
 * release deletes the global target once, settles every attached workspace's
 * memberships, and reports at most one recovery.
 *
 * @import { ChildProcess } from 'node:child_process'
 * @import { Account } from './account-catalog.js'
 * @import { AgyQuota } from './agy-model-list.js'
 * @import { GlobalProviderTarget } from './provider-holds.js'
 * @import { CreditLedger } from './codex-switch-candidate.js'
 * @import { CrossCandidateGroup, PassedCrossCandidate, ProviderTargetLocation } from './queue-store.js'
 */
import debug from 'debug';
import { spawn } from 'node:child_process';
import nodeFs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { accountDisplayName } from '../../app/utils/account-display-name.js';
import { codexCreditStore } from '../codex-credit-store.js';
import { normalizeProviderLimitPolicyEntry } from '../limit-policy-settings.js';
import { getAvailableWorkspaces } from '../registry-watcher.js';
import { agyAccountIsolation, listAgyAccounts } from '../routes/agy-usage.js';
import { resolveCswapPath as defaultResolveCswapPath } from '../routes/claude-usage.js';
import { listAccountsFresh } from '../routes/codex-usage.js';
import { timingLadder, timingSeconds } from '../timing-settings.js';
import {
  agyActiveAccount,
  agySlotDigest,
  chooseIsolatedAgy,
  matchingAgySlots,
  observeIsolatedAgy
} from './agy-active-account.js';
import { agyEmail, agyModelList } from './agy-model-list.js';
import { registeredBalanceOccupancy } from './balance-runtime.js';
import {
  codexAccountAuthFile,
  prepareCodexAccountHome as defaultPrepareCodexAccountHome
} from './codex-account-home.js';
import { selectCodexSwitchCandidate } from './codex-switch-candidate.js';
import { isAgyReviewTarget, providerTargetScope } from './provider-holds.js';
import { acquireClaudeLaunch } from './runner/claude.js';
import { adapterSpec, runtimeCatalog } from './runner/index.js';
import {
  codexAccountHomeDir as defaultCodexAccountHomeDir,
  stateRootDir
} from './state-paths.js';

const PROBE_TIMEOUT_MS = 120_000;
// Defaults of the server-global timing settings `provider_outage_backoff_seconds`,
// `provider_usage_unknown_reset_seconds`, `provider_usage_reset_grace_seconds`
// (UI-ny0h); the values in effect come from the accessors below.
const OUTAGE_BACKOFF_MS = Object.freeze([
  60_000, 120_000, 240_000, 480_000, 900_000, 3_600_000
]);
const log = debug('beads-ui:provider-health');
// The periodic catalog read while a wait-follow member exists (UI-np4t
// §4.4-3); with the 30 s Claude cache an external switch shows within ~90 s.
const FOLLOW_READ_MS = 60_000;
// The release history of an attempt the no-progress cap disarmed (UI-87gn §3.4).
export const NO_PROGRESS_RELEASE_SUFFIX =
  ' · 자동 재개 안 함 — 진척 없는 자동 재개 2회 연속';

/**
 * @typedef {import('./queue-store.js').ProviderTarget} ProviderTarget
 */

/**
 * The outage backoff ladder in effect right now, in ms. Read when a probe is
 * scheduled, so a settings change reaches the next scheduling only.
 *
 * @returns {number[]}
 */
export function outageBackoffMs() {
  return timingLadder('provider_outage_backoff_seconds').map(
    (seconds) => seconds * 1000
  );
}

/**
 * Wait before re-probing a usage limit whose reset time is unknown, in ms.
 *
 * @returns {number}
 */
export function usageUnknownResetMs() {
  return timingSeconds('provider_usage_unknown_reset_seconds') * 1000;
}

/**
 * Wait after a usage limit's reset time before the probe, in ms.
 *
 * @returns {number}
 */
export function usageResetGraceMs() {
  return timingSeconds('provider_usage_reset_grace_seconds') * 1000;
}

/**
 * Compose an in-memory timer key from one global target identity. No
 * workspace: a target has one probe for the whole process (UI-3v1h §5.4).
 *
 * @param {string} runner
 * @param {number} generation
 * @param {string} target_id
 */
function targetKey(runner, generation, target_id) {
  return JSON.stringify([runner, generation, target_id]);
}

/**
 * @typedef {Object} WorkspaceHooks
 * @property {string} [repo]
 * @property {any} [timeline]
 * @property {any} [notify]
 * @property {(workspace: string) => Promise<any>} [onPending]
 * @property {(workspace: string, accounts?: Account[]) => Promise<void>} [onSwitchReady]
 * @property {ReturnType<typeof import('./scheduler.js').createScheduler>['canResumeClaudeReview']} [canResumeClaudeReview]
 * @property {(workspace: string) => Promise<any>|any} [tick]
 */

/**
 * Parse the probe's stream-json lines without accepting noise. `events` keeps
 * the whole stream so the classifier sees the CLI's `rate_limit_event`
 * beside the final `result`.
 *
 * @param {string} output
 * @returns {{ result: Record<string, any>, events: Record<string, any>[] }|null}
 */
function parseProbeOutput(output) {
  /** @type {Record<string, any>[]} */
  const events = [];
  for (const line of output.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.length === 0) {
      continue;
    }
    /** @type {unknown} */
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return null;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return null;
    }
    events.push(/** @type {Record<string, any>} */ (parsed));
  }
  const result = events.filter((event) => event.type === 'result').at(-1);
  return result ? { result, events } : null;
}

/**
 * Run one lightweight process with a hard timeout.
 *
 * @param {(command: string, args: string[], options: any) => any} spawn_impl
 * @param {string} command
 * @param {string[]} args
 * @param {string} cwd
 * @param {Record<string, string>} env
 * @param {(fn: () => void, delay: number) => any} set_timeout
 * @param {(handle: any) => void} clear_timeout
 * @returns {Promise<{ code: number|null, stdout: string, stderr: string }>}
 */
function runProbeProcess(
  spawn_impl,
  command,
  args,
  cwd,
  env,
  set_timeout,
  clear_timeout
) {
  return new Promise((resolve) => {
    /** @type {any} */
    let child;
    try {
      child = spawn_impl(command, args, {
        cwd,
        env: { ...process.env, ...env },
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true
      });
    } catch (err) {
      resolve({ code: null, stdout: '', stderr: String(err) });
      return;
    }
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = set_timeout(() => {
      if (settled) {
        return;
      }
      settled = true;
      try {
        child.kill('SIGKILL');
      } catch {
        // A process that already exited needs no further action.
      }
      resolve({ code: null, stdout, stderr: `${stderr}\nprobe_timeout` });
    }, PROBE_TIMEOUT_MS);
    child.stdout?.on('data', (/** @type {unknown} */ chunk) => {
      stdout += String(chunk);
    });
    child.stderr?.on('data', (/** @type {unknown} */ chunk) => {
      stderr += String(chunk);
    });
    child.on('error', (/** @type {unknown} */ err) => {
      if (settled) {
        return;
      }
      settled = true;
      clear_timeout(timer);
      resolve({ code: null, stdout, stderr: `${stderr}\n${String(err)}` });
    });
    child.on('close', (/** @type {unknown} */ code) => {
      if (settled) {
        return;
      }
      settled = true;
      clear_timeout(timer);
      resolve({ code: typeof code === 'number' ? code : null, stdout, stderr });
    });
  });
}

/**
 * Read one `codex exec --json` probe stdout as JSONL (codex-orchestration-parity
 * §5.2). Claude's single-JSON `is_error` reading would call every healthy codex
 * stream a failure, so the two decoders stay separate.
 *
 * `malformed` is true for any non-empty line that is not one JSON object: that
 * is a probe that did not report, never evidence about the provider.
 *
 * @param {string} stdout
 * @returns {{ completed: boolean, failed: boolean, malformed: boolean, events: any[] }}
 */
function decodeCodexProbe(stdout) {
  /** @type {any[]} */
  const events = [];
  let completed = false;
  let failed = false;
  let malformed = false;
  for (const line of String(stdout).split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.length === 0) {
      continue;
    }
    /** @type {any} */
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      malformed = true;
      continue;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      malformed = true;
      continue;
    }
    events.push(parsed);
    if (parsed.type === 'turn.completed') {
      completed = true;
    }
    if (parsed.type === 'turn.failed' || parsed.type === 'error') {
      failed = true;
    }
  }
  return { completed, failed, malformed, events };
}

/**
 * Create the process-wide provider health controller.
 *
 * `store` is the queue store; the global holds are its `providerHolds` unless
 * `holds` is given. `notify`, `timeline`, `repo`, `onPending`, `onSwitchReady`
 * and `tick` are the collaborators of a workspace that never called
 * {@link register} — the single-workspace shorthand. `registeredWorkspaces`
 * names every workspace this server may start, and throws when it cannot tell.
 *
 * @param {{
 *   store: any,
 *   holds?: ReturnType<typeof import('./provider-holds.js').createProviderHoldStore>,
 *   accountCatalog: any,
 *   listCodexFresh?: () => Promise<import('./account-catalog.js').AccountList>,
 *   codexCredit?: CreditLedger,
 *   notify?: any,
 *   timeline?: any,
 *   onPending?: (workspace: string) => Promise<any>,
 *   onSwitchReady?: (workspace: string, accounts?: Account[]) => Promise<void>,
 *   tick?: (workspace: string) => Promise<any>|any,
 *   repo?: string,
 *   stateDir?: () => string,
 *   spawnImpl?: (command: string, args: string[], options: any) => any,
 *   acquireClaudeLaunch?: typeof acquireClaudeLaunch,
 *   resolveCswapPath?: () => string|null,
 *   prepareCodexAccountHome?: typeof defaultPrepareCodexAccountHome,
 *   codexAccountHomeDir?: (key: string) => string,
 *   codexRoot?: string,
 *   homeDir?: string,
 *   catalog?: ReturnType<typeof runtimeCatalog>,
 *   confirmAgyModel?: (model:string)=>Promise<boolean>,
 *   probeAgyReview?: typeof agyActiveAccount.probeReview,
 *   runAgyAuth?: import('../routes/agy-usage.js').RunAgyAuth,
 *   registeredWorkspaces?: () => string[],
 *   agyQuota?: () => Promise<AgyQuota>,
 *   now?: () => number,
 *   setTimeoutImpl?: (fn: () => void, delay: number) => any,
 *   clearTimeoutImpl?: (handle: any) => void
 * }} deps
 */
export function createProviderHealth(deps) {
  const now = deps.now || (() => Date.now());
  const spawnImpl =
    deps.spawnImpl ||
    ((command, args, options) => spawn(command, args, options));
  const resolveCswapPath = deps.resolveCswapPath || defaultResolveCswapPath;
  // Read per use: the runtime catalog is swapped when the Codex model list
  // changes (UI-gpac §3.3), so a captured copy would probe stale model ids.
  const catalogNow = () => deps.catalog || runtimeCatalog();
  const agyQuota = deps.agyQuota || (() => agyModelList().quota());
  const setTimeoutImpl = deps.setTimeoutImpl || setTimeout;
  const clearTimeoutImpl = deps.clearTimeoutImpl || clearTimeout;
  const holds = deps.holds || deps.store.providerHolds;
  const stateDir = deps.stateDir || stateRootDir;
  const registeredWorkspaces =
    deps.registeredWorkspaces ||
    (() =>
      getAvailableWorkspaces({ strict: true }).map((entry) =>
        path.resolve(entry.path)
      ));
  /** @type {Map<string, { timer: any, failures: number, next_probe_at: number, explicit_deadline: boolean }> } */
  const timers = new Map();
  // Switch timers stay per workspace: the switch state is that workspace's
  // policy verdict on its own memberships (UI-3v1h §5.1).
  /** @type {Map<string, { timer: any, ready_at: number }>} */
  const switch_timers = new Map();
  /** @type {Map<string, string>} */
  const catalog_hints = new Map();
  /** @type {(() => void)|null} */
  let unsubscribe_catalog = null;
  /** @type {(() => void)|null} */
  let unsubscribe_codex_catalog = null;
  // The active login each runner's catalog read last reported (UI-np4t
  // §4.4-2). A runner's first observation only records it: attachment start
  // already ran the follow pass against the login it read itself.
  /** @type {Map<string, string|null>} */
  const observed_logins = new Map();
  // The periodic catalog read (UI-np4t §4.4-3); armed only while an attached
  // workspace has a wait-follow member.
  /** @type {any} */
  let follow_timer = null;
  // The one predicate the timer path, `sync()` and the manual `↻ 지금 프로브`
  // share: a target whose probe is running now is neither re-armed nor fired a
  // second time. The timer callback drops its key BEFORE the probe starts, so
  // `timers` alone cannot answer this (release spec §3.3).
  /** @type {Set<string>} */
  const in_flight = new Set();
  // A candidate check leaves the original probe timer and its backoff intact.
  /** @type {Map<string, Promise<void>>} */
  const review_checks = new Map();
  // A new attachment must not inherit work selected before its detach.
  /** @type {Map<string, symbol>} */
  const active_workspaces = new Map();
  /** @type {Map<string, WorkspaceHooks>} */
  const registered = new Map();
  // A release whose settlement failed in one workspace retries it there: the
  // target is already gone, so no later probe would ever settle those
  // memberships (UI-3v1h §5.4).
  /** @type {Map<string, { timer: any, runners: Set<string> }>} */
  const settle_retries = new Map();

  /**
   * One workspace's collaborators, falling back to the controller's own.
   *
   * @param {string} workspace
   * @returns {WorkspaceHooks}
   */
  function hooksFor(workspace) {
    return (
      registered.get(workspace) || {
        repo: deps.repo,
        timeline: deps.timeline,
        notify: deps.notify,
        onPending: deps.onPending,
        onSwitchReady: deps.onSwitchReady,
        tick: deps.tick
      }
    );
  }

  /**
   * Patch one global target; a failed write is logged and the probe keeps
   * its schedule, exactly as a missed persist always did.
   *
   * @param {string} target_id
   * @param {Parameters<typeof holds.update>[1]} patch
   */
  function updateTarget(target_id, patch) {
    try {
      holds.update(target_id, patch);
    } catch (err) {
      log('provider target %s update failed: %o', target_id, err);
    }
  }

  /**
   * Reevaluate without releasing the source target or launching a probe.
   *
   * @param {string} workspace
   * @param {Account[]} [accounts]
   */
  async function reevaluateSwitches(workspace, accounts) {
    const onSwitchReady = hooksFor(workspace).onSwitchReady;
    if (!active_workspaces.has(workspace) || !onSwitchReady) {
      return;
    }
    try {
      if (accounts) {
        await onSwitchReady(workspace, accounts);
      } else {
        await onSwitchReady(workspace);
      }
      sync(workspace);
    } catch (err) {
      log('account switch reevaluation failed for %s: %o', workspace, err);
    }
  }

  /**
   * Record one observed active login and say whether it moved since the
   * runner's previous observation. A read that reports no login state
   * (`undefined`) records nothing.
   *
   * @param {string} runner
   * @param {string|null|undefined} active_key
   * @returns {boolean}
   */
  function loginChanged(runner, active_key) {
    if (active_key === undefined) {
      return false;
    }
    const seen = observed_logins.has(runner);
    const previous = observed_logins.get(runner);
    // Recorded before any pass starts: the pass's own catalog reads come
    // back through this observer and must read as unchanged.
    observed_logins.set(runner, active_key);
    return seen && previous !== active_key;
  }

  /**
   * Advance usage probes from catalog evidence; only the probe releases a hold.
   * A changed active login asks every attached workspace for a full pass,
   * which runs the wait-mode follow pass (UI-np4t §4.4-2); an unchanged one
   * keeps the catalog-only switch reevaluation.
   *
   * @param {Account[]} accounts
   * @param {string|null} [active_key]
   */
  function refreshUsageTargets(accounts, active_key) {
    const changed = loginChanged('claude', active_key);
    if (changed && active_key) {
      void probeClaudeReviews();
    }
    for (const workspace of active_workspaces.keys()) {
      void (changed
        ? reevaluateSwitches(workspace)
        : reevaluateSwitches(workspace, accounts));
    }
    if (active_workspaces.size === 0) {
      return;
    }
    const hold = holds.holds().claude;
    if (!hold) {
      return;
    }
    for (const target of hold.targets) {
      if (target.kind !== 'usage_limit' || target.account === null) {
        continue;
      }
      const matches = accounts.filter((row) => row.email === target.account);
      if (matches.length !== 1) {
        continue;
      }
      const account = matches[0];
      if (account.status !== 'ok' || !Array.isArray(account.windows)) {
        continue;
      }
      const scoped = account.windows.filter(
        (window) => window.key?.toLowerCase() === target.model.toLowerCase()
      );
      const windows = scoped.length
        ? scoped
        : account.windows.filter(
            (window) => window.key === '5h' || window.key === '7d'
          );
      if (windows.length === 0) {
        continue;
      }
      const available = windows.every(
        (window) =>
          Number.isFinite(window.pct) && window.pct >= 0 && window.pct < 100
      );
      const resets = windows
        .map((window) =>
          window.resetsAt === null ? NaN : Date.parse(window.resetsAt)
        )
        .filter(Number.isFinite);
      if (!available && resets.length === 0) {
        continue;
      }
      const reset_at = resets.length ? Math.min(...resets) : null;
      const hint = JSON.stringify([available, reset_at]);
      const key = targetKey('claude', hold.generation, target.target_id);
      if (catalog_hints.get(key) === hint || review_checks.has(key)) {
        continue;
      }
      const entry = timers.get(key);
      if (!entry && !in_flight.has(key)) {
        continue;
      }
      // Consume an observation even during a probe: a rejected probe must keep
      // its CLI deadline until the catalog supplies a different recovery hint.
      catalog_hints.set(key, hint);
      if (!entry || in_flight.has(key) || entry.failures > 0) {
        continue;
      }
      const deadline = available
        ? now()
        : Math.max(
            now(),
            /** @type {number} */ (reset_at) + usageResetGraceMs()
          );
      if (deadline >= entry.next_probe_at) {
        continue;
      }
      clearTimeoutImpl(entry.timer);
      timers.delete(key);
      scheduleTarget(
        'claude',
        hold.generation,
        hold.since,
        target,
        0,
        deadline
      );
    }
  }

  /**
   * Follow a changed Codex active login (UI-np4t §4.4-2): Codex has no usage
   * probe hint to advance, so only the login matters.
   *
   * @param {Account[]} _accounts
   * @param {string|null} [active_key]
   */
  function refreshCodexLogin(_accounts, active_key) {
    if (!loginChanged('codex', active_key)) {
      return;
    }
    for (const workspace of active_workspaces.keys()) {
      void reevaluateSwitches(workspace);
    }
  }

  /** Subscribe only while a workspace is attached. */
  function observeCatalog() {
    if (
      !unsubscribe_catalog &&
      typeof deps.accountCatalog.subscribeClaude === 'function'
    ) {
      unsubscribe_catalog =
        deps.accountCatalog.subscribeClaude(refreshUsageTargets);
    }
    if (
      !unsubscribe_codex_catalog &&
      typeof deps.accountCatalog.subscribeCodex === 'function'
    ) {
      unsubscribe_codex_catalog =
        deps.accountCatalog.subscribeCodex(refreshCodexLogin);
    }
  }

  /**
   * The runners one workspace has a wait-follow member of; empty when its
   * memberships cannot be read.
   *
   * @param {string} workspace
   * @returns {Set<string>}
   */
  function followRunnersOf(workspace) {
    /** @type {Set<string>} */
    const runners = new Set();
    if (typeof deps.store.waitFollowMembers !== 'function') {
      return runners;
    }
    try {
      for (const member of deps.store.waitFollowMembers(workspace)) {
        runners.add(member.runner);
      }
    } catch (err) {
      log('wait-follow members unreadable for %s: %o', workspace, err);
    }
    return runners;
  }

  /**
   * The runners some attached workspace has a wait-follow member of.
   *
   * @returns {Set<string>}
   */
  function followRunners() {
    /** @type {Set<string>} */
    const runners = new Set();
    for (const workspace of active_workspaces.keys()) {
      for (const runner of followRunnersOf(workspace)) {
        runners.add(runner);
      }
    }
    return runners;
  }

  /**
   * Arm the periodic catalog read while any attached workspace has a
   * wait-follow member, and drop it once none has (UI-np4t §4.4-3).
   */
  function syncFollowRead() {
    if (active_workspaces.size === 0 || followRunners().size === 0) {
      if (follow_timer) {
        clearTimeoutImpl(follow_timer);
        follow_timer = null;
      }
      return;
    }
    if (follow_timer) {
      return;
    }
    follow_timer = setTimeoutImpl(() => {
      follow_timer = null;
      void readFollowCatalogs();
    }, FOLLOW_READ_MS);
    follow_timer?.unref?.();
  }

  /**
   * One periodic read of each followed runner's account list, through the
   * catalog's own cache, then a full pass — the follow pass included — for
   * every attached workspace with a wait-follow member. The observers above
   * still follow a changed active login at once; the pass here does not
   * depend on seeing a change, since a login switched before the first
   * observation, or a pass whose reads failed, leaves no further change to
   * observe. The Codex list keeps its long cache — this read never
   * invalidates it.
   */
  async function readFollowCatalogs() {
    for (const runner of followRunners()) {
      try {
        if (
          runner === 'claude' &&
          typeof deps.accountCatalog.listClaude === 'function'
        ) {
          await deps.accountCatalog.listClaude();
        } else if (
          runner === 'codex' &&
          typeof deps.accountCatalog.listCodex === 'function'
        ) {
          await deps.accountCatalog.listCodex();
        }
      } catch (err) {
        log('periodic %s catalog read failed: %o', runner, err);
      }
    }
    for (const workspace of [...active_workspaces.keys()]) {
      if (followRunnersOf(workspace).size > 0) {
        void reevaluateSwitches(workspace);
      }
    }
    syncFollowRead();
  }

  /**
   * Resolve the probe command, argv and env from the same catalog and account
   * route as launch. Codex probes non-interactively in a read-only sandbox and
   * carries the SAME per-account `CODEX_HOME` mirror a real launch prepares —
   * probing the default home would report on a pool nothing is held on
   * (codex-orchestration-parity §5.2). `--skip-git-repo-check` is required
   * because a held workspace need not be a trusted git repo.
   *
   * @param {string} runner
   * @param {{ model: string, account: string|null, [key: string]: unknown }} target
   * @returns {Promise<{ command: string, args: string[], env: Record<string, string> }|null>}
   */
  async function probeArgv(runner, target) {
    const entry = catalogNow().runners[runner];
    const model = entry?.models?.[target.model];
    if (!entry || !model || typeof model.id !== 'string') {
      return null;
    }
    if (runner === 'codex') {
      const args = [
        'exec',
        '--json',
        '--sandbox',
        'read-only',
        '--skip-git-repo-check',
        '-m',
        model.id,
        'ok'
      ];
      /** @type {Record<string, string>} */
      const env = { CODEX_SILENT: '1' };
      if (target.account !== null) {
        const home_dir = deps.homeDir || os.homedir();
        const process_codex_root = process.env.CODEX_HOME;
        const codex_root =
          deps.codexRoot ||
          (typeof process_codex_root === 'string' &&
          process_codex_root.length > 0
            ? process_codex_root
            : path.join(home_dir, '.codex'));
        const account_home_dir = (
          deps.codexAccountHomeDir || defaultCodexAccountHomeDir
        )(target.account);
        const prepared = await (
          deps.prepareCodexAccountHome || defaultPrepareCodexAccountHome
        )({
          key: target.account,
          auth_file: codexAccountAuthFile(codex_root, target.account),
          codex_root,
          home_dir: account_home_dir
        });
        if (!prepared.ok) {
          return null;
        }
        env.CODEX_HOME = prepared.home_dir;
      }
      return { command: entry.command, args, env };
    }
    const args = [
      '-p',
      'ok',
      '--model',
      model.id,
      '--output-format',
      'stream-json',
      '--verbose'
    ];
    if (runner === 'claude' && target.account !== null) {
      const cswap_path = resolveCswapPath();
      if (!cswap_path) {
        return null;
      }
      return {
        command: cswap_path,
        args: [
          'run',
          target.account,
          '--share-history',
          '--',
          entry.command,
          ...args
        ],
        env: {}
      };
    }
    return { command: entry.command, args, env: {} };
  }

  /**
   * Probe one target and classify a failed response with its runner adapter.
   *
   * @param {string} cwd - Where the probe process runs.
   * @param {string} runner
   * @param {{ model: string, account: string|null, [key: string]: unknown }} target
   * @returns {Promise<{ ok: boolean, outage: { detail: string, message: string, scope: 'provider'|'account', resets_at: number|null }|null, error: string }>}
   */
  async function probeTarget(cwd, runner, target) {
    if (runner === 'agy') {
      if (
        target.detail === 'credential' &&
        target.limit_kind === 'agy-isolated'
      ) {
        if (target.account && (await agyAccountIsolation(deps.runAgyAuth))) {
          const listed = await listAgyAccounts({ run: deps.runAgyAuth });
          const matches = matchingAgySlots(listed, target.account);
          if (matches?.length === 1) {
            const observation = await observeIsolatedAgy(
              matches[0],
              target.model === 'agy' ? null : target.model,
              normalizeProviderLimitPolicyEntry(null),
              deps.runAgyAuth
            );
            if (
              observation.state === 'ready' ||
              observation.state === 'limited'
            ) {
              return { ok: true, outage: null, error: '' };
            }
          }
        }
        return { ok: false, outage: null, error: 'agy_account_unready' };
      }
      if (target.kind === 'usage_limit' && target.model !== 'agy') {
        const ok = (await deps.confirmAgyModel?.(target.model)) === true;
        if (ok) {
          return { ok: true, outage: null, error: '' };
        }
        return probeAgyQuota(true);
      }
      return probeAgyQuota(false);
    }
    const argv = await probeArgv(runner, target);
    if (!argv) {
      return { ok: false, outage: null, error: 'probe_route_unavailable' };
    }
    const release =
      runner === 'claude' && target.account !== null
        ? await (deps.acquireClaudeLaunch || acquireClaudeLaunch)(
            target.account
          )
        : () => {};
    const result = await runProbeProcess(
      spawnImpl,
      argv.command,
      argv.args,
      cwd,
      argv.env,
      setTimeoutImpl,
      clearTimeoutImpl
    ).finally(release);
    const classifier = adapterSpec(runner, {
      catalog: catalogNow()
    }).classifyProviderOutage;
    if (runner === 'codex') {
      const decoded = decodeCodexProbe(result.stdout);
      if (decoded.completed && !decoded.failed && !decoded.malformed) {
        return { ok: true, outage: null, error: '' };
      }
      if (!decoded.failed) {
        // No terminal event, or output this decoder could not read: the probe
        // itself failed. The hold stays and is retried, but nothing here is
        // evidence of a provider outage.
        return {
          ok: false,
          outage: null,
          error: result.stderr.trim() || 'probe_decode_failed'
        };
      }
      const outage = classifier
        ? classifier({
            raw: decoded.events,
            stderr_tail: result.stderr,
            finished_at: now(),
            account_row: null
          })
        : null;
      return {
        ok: false,
        outage,
        error: outage?.message || result.stderr || 'probe_failed'
      };
    }
    const parsed = parseProbeOutput(result.stdout);
    if (result.code === 0 && parsed && parsed.result.is_error === false) {
      if (
        runner === 'claude' &&
        target.review &&
        parsed.events.some(
          (event) =>
            event.type === 'system' &&
            event.subtype === 'init' &&
            event.model !== argv.args[argv.args.indexOf('--model') + 1]
        )
      ) {
        return { ok: false, outage: null, error: 'probe_model_mismatch' };
      }
      return { ok: true, outage: null, error: '' };
    }
    let account_row = null;
    if (runner === 'claude') {
      const account_result = target.account
        ? await deps.accountCatalog.readClaude(target.account)
        : await deps.accountCatalog.activeClaude();
      account_row = account_result.ok ? account_result.account : null;
    }
    const outage = classifier
      ? classifier({
          raw: parsed ? parsed.events : [],
          stderr_tail: result.stderr,
          finished_at: now(),
          account_row
        })
      : null;
    return {
      ok: false,
      outage,
      error: outage?.message || result.stderr || 'probe_failed'
    };
  }

  /**
   * A legacy agy target follows the quota verdict alone. A concrete target
   * that failed model or usage confirmation stays held. An exhausted quota
   * carries its next reset into the next probe.
   *
   * @returns {Promise<{ ok: boolean, outage: { detail: string, message: string, scope: 'provider'|'account', resets_at: number|null }|null, error: string }>}
   * @param {boolean} strict
   */
  async function probeAgyQuota(strict) {
    /** @type {AgyQuota} */
    let quota;
    try {
      quota = await agyQuota();
    } catch (err) {
      quota = { state: 'unknown', reason: String(err) };
    }
    if (quota.state !== 'exhausted') {
      return {
        ok: !strict,
        outage: null,
        error: strict ? 'agy_model_or_usage_unconfirmed' : ''
      };
    }
    const message = `agy Gemini quota exhausted (${quota.buckets.join(', ')})`;
    return {
      ok: false,
      outage: {
        detail: 'usage_limit',
        message,
        scope: 'account',
        resets_at:
          quota.resets_at !== null && quota.resets_at > now()
            ? quota.resets_at
            : null
      },
      error: message
    };
  }

  /**
   * Where a target's probe runs: its origin workspace while that workspace is
   * attached, else the server state directory (UI-3v1h §5.4).
   *
   * @param {GlobalProviderTarget} target
   * @returns {string}
   */
  function probeCwd(target) {
    if (active_workspaces.has(target.origin)) {
      return target.origin;
    }
    const dir = stateDir();
    try {
      nodeFs.mkdirSync(dir, { recursive: true });
    } catch (err) {
      log('probe cwd %s unavailable: %o', dir, err);
    }
    return dir;
  }

  /**
   * Schedule a target only when its exact durable generation still exists.
   *
   * @param {string} runner
   * @param {number} generation
   * @param {number} since
   * @param {GlobalProviderTarget} target
   * @param {number} failures
   * @param {number} [deadline]
   */
  function scheduleTarget(
    runner,
    generation,
    since,
    target,
    failures,
    deadline
  ) {
    if (providerTargetScope(target) === 'unresolved') {
      return;
    }
    const key = targetKey(runner, generation, target.target_id);
    if (in_flight.has(key)) {
      return;
    }
    const existing = timers.get(key);
    const can_cap =
      deadline === undefined &&
      (runner === 'codex' ||
        runner === 'claude' ||
        isAgyReviewTarget(runner, target)) &&
      target.kind === 'usage_limit' &&
      failures === 0;
    if (
      existing &&
      (!can_cap || existing.failures !== 0 || existing.explicit_deadline)
    ) {
      return;
    }
    const scheduled_at = now();
    let next_probe_at = deadline ?? existing?.next_probe_at;
    if (next_probe_at === undefined) {
      const backoff = outageBackoffMs();
      const default_delay =
        target.kind === 'usage_limit' && failures === 0
          ? target.resets_at === null
            ? usageUnknownResetMs()
            : Math.max(0, target.resets_at + usageResetGraceMs() - scheduled_at)
          : backoff[Math.min(failures, backoff.length - 1)];
      next_probe_at = scheduled_at + default_delay;
    }
    // A repo can become eligible after another repo armed the shared timer.
    // Shorten that timer only when the cap would advance its deadline.
    if (can_cap) {
      const cap_at = scheduled_at + usageUnknownResetMs();
      if (
        next_probe_at > cap_at &&
        (isAgyReviewTarget(runner, target) ||
          crossCandidateWorkspaces(target).size > 0)
      ) {
        next_probe_at = cap_at;
      }
    }
    if (existing) {
      if (next_probe_at >= existing.next_probe_at) {
        return;
      }
      clearTimeoutImpl(existing.timer);
      timers.delete(key);
    }
    const delay = Math.max(0, next_probe_at - now());
    // The held tile names the next probe clock, so the deadline is written
    // before the timer is armed: a timer alone dies with the process and the
    // badge would read `리셋 미상` after every restart.
    updateTarget(target.target_id, { next_probe_at });
    const timer = setTimeoutImpl(() => {
      timers.delete(key);
      void runTarget(runner, generation, since, target, failures);
    }, delay);
    timer?.unref?.();
    timers.set(key, {
      timer,
      failures,
      next_probe_at,
      explicit_deadline: deadline !== undefined
    });
  }

  /**
   * Require a successful catalog read before declaring an account absent.
   *
   * @param {string} runner
   * @param {string|null} account
   */
  async function accountAbsent(runner, account) {
    if (account === null || (runner !== 'claude' && runner !== 'codex')) {
      return false;
    }
    try {
      const listed =
        runner === 'claude'
          ? await deps.accountCatalog.listClaude()
          : await deps.accountCatalog.listCodex();
      return (
        listed.ok &&
        !listed.accounts.some(
          (/** @type {{ key: string }} */ row) => row.key === account
        )
      );
    } catch {
      return false;
    }
  }

  /**
   * The account catalog's keys for one runner, or null when it cannot be read
   * — settlement then keeps each membership's own account (UI-3v1h §6).
   *
   * @param {string} runner
   * @returns {Promise<string[]|null>}
   */
  async function listedKeys(runner) {
    if (runner !== 'claude' && runner !== 'codex') {
      return null;
    }
    try {
      const listed =
        runner === 'claude'
          ? await deps.accountCatalog.listClaude()
          : await deps.accountCatalog.listCodex();
      return listed?.ok && Array.isArray(listed.accounts)
        ? listed.accounts.map((/** @type {{ key: string }} */ row) => row.key)
        : null;
    } catch {
      return null;
    }
  }

  /**
   * Membership settlement for one workspace (UI-3v1h §5.4). The catalog is
   * read only for the runners whose released memberships name an account.
   *
   * @param {string} workspace
   * @param {string[]} [released_runners] - Runners a release just emptied.
   */
  async function settleWorkspace(workspace, released_runners = []) {
    const members = deps.store.snapshot(workspace).provider_hold_members || {};
    /** @type {Set<string>} */
    const runners = new Set();
    for (const member of Object.values(members)) {
      const bound =
        /** @type {{ runner: string, target_id: string, account: string|null }} */ (
          member
        );
      if (bound.account !== null && !holds.has(bound.target_id)) {
        runners.add(bound.runner);
      }
    }
    /** @type {Record<string, string[]|null>} */
    const listed = {};
    for (const runner of runners) {
      listed[runner] = await listedKeys(runner);
    }
    return deps.store.settleProviderMembers(workspace, {
      listed,
      runners: released_runners
    });
  }

  /**
   * Retry a workspace's failed settlement on the outage backoff ladder,
   * capped at its last rung. A retry that lands runs the workspace's own
   * follow-up — auto-resume, switch reevaluation, tick — and sends no
   * recovery notification, as a settlement after a restart does (§5.4).
   *
   * @param {string} workspace
   * @param {string[]} runners - Runners the failed release emptied.
   * @param {number} failures - Settlement attempts that failed so far.
   */
  function scheduleSettleRetry(workspace, runners, failures) {
    if (!active_workspaces.has(workspace)) {
      return;
    }
    const pending = settle_retries.get(workspace);
    if (pending) {
      for (const runner of runners) {
        pending.runners.add(runner);
      }
      return;
    }
    const ladder = outageBackoffMs();
    /** @type {{ timer: any, runners: Set<string> }} */
    const entry = { timer: null, runners: new Set(runners) };
    entry.timer = setTimeoutImpl(
      () => {
        settle_retries.delete(workspace);
        void retrySettlement(workspace, [...entry.runners], failures);
      },
      ladder[Math.min(Math.max(0, failures - 1), ladder.length - 1)]
    );
    entry.timer?.unref?.();
    settle_retries.set(workspace, entry);
  }

  /**
   * @param {string} workspace
   * @param {string[]} runners
   * @param {number} failures
   */
  async function retrySettlement(workspace, runners, failures) {
    if (!active_workspaces.has(workspace)) {
      return;
    }
    try {
      await settleWorkspace(workspace, runners);
    } catch (err) {
      log('membership settlement retry failed for %s: %o', workspace, err);
      scheduleSettleRetry(workspace, runners, failures + 1);
      return;
    }
    const hooks = hooksFor(workspace);
    await hooks.onPending?.(workspace);
    await reevaluateSwitches(workspace);
    await hooks.tick?.(workspace);
  }

  /**
   * Release one global target (UI-3v1h §5.4): delete it once, settle every
   * attached workspace's memberships, run each workspace's own auto-resume and
   * switch reevaluation, report ONE recovery when any attempt became eligible
   * anywhere, and tick every workspace. A failed delete leaves the target
   * standing for the next probe; a workspace whose settlement fails retries
   * it by itself ({@link scheduleSettleRetry}).
   *
   * Only a receipted attempt is a recovery (UI-87gn §3.4): one the no-progress
   * cap disarmed gets `provider_hold_released` history and its disarm
   * notification instead, and a release that receipted nothing sends no
   * recovery notification.
   *
   * A release because the account left the catalog is not a recovery: as
   * before, it writes `provider_hold_released` history for each attempt and
   * sends no recovery or disarm notification.
   *
   * A wait receipt's outcome is known only after its consumption (UI-np4t
   * §4.3): a rebind is no recovery, a consume-time cap is a disarmed release,
   * a changed-account resume already recorded its switch recovery, and a
   * deferred judgment is recorded by the consumption that later settles it.
   *
   * @param {string} runner
   * @param {number} generation
   * @param {number} since
   * @param {GlobalProviderTarget} live_target
   * @param {'recovered'|'account_absent'|'forced'} reason - `forced` is a
   * person's release (worker-force-api §3): like an absent account it is
   * history, never a recovery anybody observed.
   */
  async function releaseTarget(runner, generation, since, live_target, reason) {
    /** @type {ReturnType<typeof holds.remove>} */
    let removed = null;
    try {
      removed = holds.remove(live_target.target_id);
    } catch (err) {
      log('provider target %s release failed: %o', live_target.target_id, err);
    }
    if (!removed) {
      sync();
      return;
    }
    const workspaces = [...active_workspaces.keys()];
    /** @type {Array<{ workspace: string, settled: any }>} */
    const settlements = [];
    for (const workspace of workspaces) {
      try {
        settlements.push({
          workspace,
          settled: await settleWorkspace(workspace, [runner])
        });
      } catch (err) {
        log('membership settlement failed for %s: %o', workspace, err);
        scheduleSettleRetry(workspace, [runner], 1);
      }
    }
    /** @type {string[]} */
    const resumed_beads = [];
    /** @type {string[]} */
    const refusals = [];
    /** @type {{ workspace: string, bead_id: string }|null} */
    let first = null;
    for (const { workspace, settled } of settlements) {
      const hooks = hooksFor(workspace);
      // Receipted and disarmed are disjoint (UI-87gn §3.4): a disarmed attempt
      // is not resumed, so its release is history, never a recovery.
      const recovered_ids = settled.recovered_attempt_ids || [];
      const disarmed_ids = settled.disarmed_attempt_ids || [];
      if (reason === 'recovered') {
        for (const attempt_id of disarmed_ids) {
          const attempt = settled.queue.attempts[attempt_id];
          if (attempt) {
            hooks.timeline?.append({
              bead_id: attempt.bead_id,
              attempt_id,
              kind: 'provider_hold_released',
              seq: generation,
              summary: `${runner} 보류 해제${NO_PROGRESS_RELEASE_SUFFIX}`
            });
            void hooks.notify?.providerAutoResumeDisarmed?.({
              bead_id: attempt.bead_id,
              runner,
              reason: 'auto_resume_cap',
              repo: hooks.repo
            });
          }
        }
      } else {
        for (const attempt_id of [...recovered_ids, ...disarmed_ids]) {
          const attempt = settled.queue.attempts[attempt_id];
          if (attempt) {
            hooks.timeline?.append({
              bead_id: attempt.bead_id,
              attempt_id,
              kind: 'provider_hold_released',
              seq: generation,
              summary: `${runner} 보류 해제 · ${
                reason === 'forced' ? '사람이 풂' : reason
              }${
                disarmed_ids.includes(attempt_id)
                  ? NO_PROGRESS_RELEASE_SUFFIX
                  : ''
              }`
            });
          }
        }
      }
      const outcome = await hooks.onPending?.(workspace);
      // A wait receipt whose consumption rebound to another held account is
      // no recovery, one disarmed at consumption is a capped release, one
      // that resumed on a changed account recorded its own switch recovery,
      // and one whose judgment was deferred records its outcome when a later
      // consumption settles it (UI-np4t §4.3): none of them enters this
      // release's recovery record.
      const consume_disarmed = new Set(outcome?.disarmed_attempt_ids || []);
      const not_recovered = new Set([
        ...(outcome?.rebound_attempt_ids || []),
        ...(outcome?.switched_attempt_ids || []),
        ...(outcome?.deferred_attempt_ids || []),
        ...consume_disarmed
      ]);
      const not_recovered_beads = new Set(
        [...not_recovered]
          .map((attempt_id) => settled.queue.attempts[attempt_id]?.bead_id)
          .filter((bead_id) => typeof bead_id === 'string')
      );
      resumed_beads.push(
        ...(outcome?.resumed_beads || []).filter(
          (/** @type {string} */ bead_id) => !not_recovered_beads.has(bead_id)
        )
      );
      refusals.push(...(outcome?.refusals || []));
      await reevaluateSwitches(workspace);
      if (reason !== 'recovered') {
        continue;
      }
      for (const attempt_id of recovered_ids) {
        const attempt = settled.queue.attempts[attempt_id];
        if (!attempt || !consume_disarmed.has(attempt_id)) {
          continue;
        }
        hooks.timeline?.append({
          bead_id: attempt.bead_id,
          attempt_id,
          kind: 'provider_hold_released',
          seq: generation,
          summary: `${runner} 보류 해제${NO_PROGRESS_RELEASE_SUFFIX}`
        });
        void hooks.notify?.providerAutoResumeDisarmed?.({
          bead_id: attempt.bead_id,
          runner,
          reason: 'auto_resume_cap',
          repo: hooks.repo
        });
      }
      // Every receipted attempt records its recovery (UI-87gn §3.4); the
      // notification below stays one per release.
      for (const attempt_id of recovered_ids) {
        const recovered_attempt = settled.queue.attempts[attempt_id];
        if (!recovered_attempt || not_recovered.has(attempt_id)) {
          continue;
        }
        // The receipt's account is what the resume actually launches on.
        const receipt_account = (settled.pending || []).find(
          (
            /** @type {{ attempt_id: string, account: string|null }} */ receipt
          ) => receipt.attempt_id === attempt_id
        )?.account;
        // A session held by its delegated leaf's limit (UI-gggh §3.3) has an
        // account-less receipt and resolves its own runner's account again,
        // so the leaf runner's account is not the one it resumes on.
        const leaf_member =
          (receipt_account ?? null) === null &&
          typeof recovered_attempt.runner === 'string' &&
          recovered_attempt.runner !== runner;
        const recovered_account = leaf_member
          ? null
          : (receipt_account ?? live_target.account);
        hooks.timeline?.append({
          bead_id: recovered_attempt.bead_id,
          attempt_id,
          kind: 'provider_recovered',
          seq: generation,
          summary: `${runner} 공급자 회복${leaf_member ? ' (리프)' : ''}`,
          ...(recovered_account ? { account: recovered_account } : {})
        });
        if (!first) {
          first = { workspace, bead_id: recovered_attempt.bead_id };
        }
      }
    }
    if (first) {
      void hooksFor(first.workspace).notify?.providerRecovered?.({
        bead_id: first.bead_id,
        runner,
        duration_ms: Math.max(0, now() - since),
        resumed_beads,
        refusal: refusals.join(', ') || null,
        repo: live_target.origin
      });
    }
    for (const workspace of workspaces) {
      await hooksFor(workspace).tick?.(workspace);
    }
    sync();
  }

  /**
   * Tick every attached workspace after a gate narrowed.
   */
  async function tickAll() {
    for (const workspace of [...active_workspaces.keys()]) {
      await hooksFor(workspace).tick?.(workspace);
    }
  }

  /**
   * Capture the eligible attachments at the failed-account rejection.
   *
   * @param {GlobalProviderTarget} target
   * @param {boolean} [reviews_only]
   * @returns {Map<string, symbol>}
   */
  function crossCandidateWorkspaces(target, reviews_only = false) {
    /** @type {Map<string, symbol>} */
    const workspaces = new Map();
    for (const [workspace, attachment] of active_workspaces) {
      try {
        const inputs = deps.store.crossCandidateInputs(workspace, target);
        if (
          inputs &&
          (!reviews_only ||
            inputs.groups.some(
              (/** @type {CrossCandidateGroup} */ group) => group.review
            ))
        ) {
          workspaces.set(workspace, attachment);
        }
      } catch (err) {
        log('cross candidate policy unavailable for %s: %o', workspace, err);
      }
    }
    return workspaces;
  }

  /**
   * Probe each selected account once in this turn, across repos and limit
   * kinds. Each repo's passing groups are settled in one queue write.
   *
   * @param {ProviderTargetLocation} source
   * @param {Map<string, symbol>} workspaces
   * @param {boolean} [reviews_only]
   */
  async function probeCrossCandidates(
    source,
    workspaces,
    reviews_only = false
  ) {
    const runner = source.runner;
    /** @type {Account[]} */
    let accounts;
    try {
      const listed =
        runner === 'claude'
          ? await deps.accountCatalog.listClaude({ fresh: true })
          : await (deps.listCodexFresh ?? listAccountsFresh)();
      if (!listed.ok || !Array.isArray(listed.accounts)) {
        return;
      }
      accounts = listed.accounts;
    } catch (err) {
      log('cross candidate account list unavailable: %o', err);
      return;
    }
    const { target, generation, since } = source;
    const credit =
      runner === 'codex' ? (deps.codexCredit ?? codexCreditStore()) : null;
    /** @type {Map<string, 'pass'|'usage_limit'|'failure'>} */
    const probed = new Map();
    /** @type {Set<string>} */
    const rejected = new Set();
    /** @type {Array<{ workspace: string, attachment: symbol, hooks: WorkspaceHooks, settled: ReturnType<ReturnType<typeof import('./queue-store.js').createQueueStore>['settleProviderMembers']>, passed: PassedCrossCandidate[] }>} */
    const settlements = [];
    for (const [workspace, attachment] of workspaces) {
      if (active_workspaces.get(workspace) !== attachment) {
        continue;
      }
      try {
        /** @type {{ allowed: string[], candidate_order: import('../limit-policy-settings.js').CandidateOrder, held_accounts: Set<string>, groups: CrossCandidateGroup[] }|null} */
        const inputs = deps.store.crossCandidateInputs(workspace, target);
        if (!inputs) {
          continue;
        }
        /** @type {PassedCrossCandidate[]} */
        const passed = [];
        groups: for (const group of inputs.groups) {
          const review = group.review;
          if (reviews_only && !review) {
            continue;
          }
          const eligible = review
            ? accounts.filter(
                (row) =>
                  typeof row.number === 'number' &&
                  Number.isSafeInteger(row.number) &&
                  row.number > 0 &&
                  accounts.filter(
                    (other) =>
                      other.key === row.key || other.number === row.number
                  ).length === 1
              )
            : accounts;
          if (
            review &&
            !eligible.some(
              (row) =>
                row.key === target.account && row.number === review.failed
            )
          ) {
            continue;
          }
          const candidates = review
            ? eligible.filter(
                (row) =>
                  typeof row.number === 'number' &&
                  !review.tried.includes(row.number)
              )
            : accounts;
          while (active_workspaces.get(workspace) === attachment) {
            const candidate = selectCodexSwitchCandidate({
              accounts: candidates,
              allowed: inputs.allowed,
              policy: { candidate_order: inputs.candidate_order },
              held_accounts: inputs.held_accounts,
              current_account: target.account,
              excluded_accounts: rejected,
              exclude_same_workspace: group.limit_kind === 'workspace_credits',
              kind: 'reactive',
              credit
            });
            if (candidate.decision === 'none') {
              break;
            }
            const account = candidate.key;
            const validate = hooksFor(workspace).canResumeClaudeReview;
            const eligibleReview = async () =>
              !review ||
              Boolean(
                candidate.number &&
                (await validate?.(
                  workspace,
                  group.attempt_ids[0],
                  review,
                  account,
                  candidate.number
                ))
              );
            const probe_key = review
              ? JSON.stringify(['review', account])
              : account;
            let outcome = probed.get(probe_key);
            if (outcome === undefined) {
              if (
                review &&
                (!(await eligibleReview()) ||
                  active_workspaces.get(workspace) !== attachment)
              ) {
                break;
              }
              try {
                const result = await probeTarget(probeCwd(target), runner, {
                  model: target.model,
                  review: Boolean(review),
                  account
                });
                outcome = result.ok
                  ? 'pass'
                  : result.outage?.detail === 'usage_limit'
                    ? 'usage_limit'
                    : 'failure';
              } catch (err) {
                log('cross candidate probe failed for %s: %o', account, err);
                outcome = 'failure';
              }
              probed.set(probe_key, outcome);
            }
            if (outcome === 'pass') {
              if (!review || (await eligibleReview())) {
                passed.push({
                  account,
                  group,
                  ...(review && candidate.number
                    ? { number: candidate.number }
                    : {})
                });
              }
              break;
            }
            if (outcome === 'failure') {
              break groups;
            }
            rejected.add(account);
          }
        }
        if (
          passed.length > 0 &&
          active_workspaces.get(workspace) === attachment
        ) {
          const settled = deps.store.settleProviderMembers(workspace, {
            cross_candidate: { source, passed }
          });
          if (settled.ok) {
            settlements.push({
              workspace,
              attachment,
              hooks: hooksFor(workspace),
              settled,
              passed
            });
          }
        }
      } catch (err) {
        log('cross candidate settlement failed for %s: %o', workspace, err);
      }
    }

    /** @type {{ hooks: WorkspaceHooks, bead_id: string }|null} */
    let first = null;
    /** @type {Set<string>} */
    const passing_accounts = new Set();
    /** @type {string[]} */
    const resumed_beads = [];
    /** @type {string[]} */
    const refusals = [];
    const summary = runner + ' 보류 해제 · 전환 후보 프로브 통과';
    for (const {
      workspace,
      attachment,
      hooks,
      settled,
      passed
    } of settlements) {
      const { recovered_attempt_ids, disarmed_attempt_ids, queue } = settled;
      for (const attempt_id of recovered_attempt_ids) {
        const { bead_id } = queue.attempts[attempt_id];
        hooks.timeline?.append({
          bead_id,
          attempt_id,
          kind: 'provider_recovered',
          seq: generation,
          summary
        });
        first ??= { hooks, bead_id };
      }
      for (const { account, group } of passed) {
        if (
          group.attempt_ids.some((id) => recovered_attempt_ids.includes(id))
        ) {
          passing_accounts.add(account);
        }
      }
      for (const attempt_id of disarmed_attempt_ids) {
        const { bead_id } = queue.attempts[attempt_id];
        hooks.timeline?.append({
          bead_id,
          attempt_id,
          kind: 'provider_hold_released',
          seq: generation,
          summary: summary + NO_PROGRESS_RELEASE_SUFFIX
        });
        void hooks.notify?.providerAutoResumeDisarmed?.({
          bead_id,
          runner,
          reason: 'auto_resume_cap',
          repo: hooks.repo
        });
      }
      if (active_workspaces.get(workspace) === attachment) {
        try {
          const outcome = await hooks.onPending?.(workspace);
          resumed_beads.push(...(outcome?.resumed_beads || []));
          refusals.push(...(outcome?.refusals || []));
          await hooks.tick?.(workspace);
        } catch (err) {
          log(
            'cross candidate recovery follow-up failed for %s: %o',
            workspace,
            err
          );
        }
      }
    }
    if (first) {
      void first.hooks.notify?.providerRecovered?.({
        bead_id: first.bead_id,
        runner,
        duration_ms: Math.max(0, now() - since),
        resumed_beads,
        refusal: refusals.join(', ') || null,
        repo: first.hooks.repo,
        candidate_accounts: [...passing_accounts].map((key) =>
          accountDisplayName(accounts, key)
        )
      });
    }
  }

  /**
   * @param {string} [target_id] - Only the newly held target on entry.
   */
  async function probeClaudeReviews(target_id) {
    for (const target of holds.holds().claude?.targets || []) {
      if (target_id && target.target_id !== target_id) {
        continue;
      }
      const source = holds.find(target.target_id);
      if (
        !source ||
        target.kind !== 'usage_limit' ||
        target.detail !== 'usage_limit' ||
        !target.account
      ) {
        continue;
      }
      const key = targetKey('claude', source.generation, target.target_id);
      const workspaces = crossCandidateWorkspaces(target, true);
      if (!workspaces.size || in_flight.has(key)) {
        continue;
      }
      let check = review_checks.get(key);
      if (!check) {
        check = Promise.resolve()
          .then(() => probeCrossCandidates(source, workspaces, true))
          .catch((err) => {
            log('Claude review candidate check failed: %o', err);
          })
          .finally(() => {
            review_checks.delete(key);
          });
        review_checks.set(key, check);
      }
      await check;
    }
  }

  /**
   * Execute one scheduled target transition and then resynchronize timers.
   *
   * @param {string} runner
   * @param {number} generation
   * @param {number} since
   * @param {GlobalProviderTarget} target
   * @param {number} failures
   */
  async function runTarget(runner, generation, since, target, failures) {
    const located = holds.find(target.target_id);
    if (
      !located ||
      located.runner !== runner ||
      located.generation !== generation
    ) {
      sync();
      return;
    }
    const live_target = located.target;
    const probe_key = targetKey(runner, generation, live_target.target_id);
    in_flight.add(probe_key);
    /** @type {number|null} */
    let candidate_deadline = null;
    /** @type {Awaited<ReturnType<typeof probeTarget>>} */
    let result;
    try {
      const checking = review_checks.get(probe_key);
      if (checking) {
        await checking;
      }
      if (isAgyReviewTarget(runner, live_target)) {
        await runAgyReviewProbe(located);
        return;
      }
      if (await accountAbsent(runner, live_target.account)) {
        await releaseTarget(
          runner,
          generation,
          since,
          live_target,
          'account_absent'
        );
        return;
      }
      result = await probeTarget(probeCwd(live_target), runner, live_target);
      if (
        (runner === 'codex' || runner === 'claude') &&
        live_target.kind === 'usage_limit' &&
        result.outage?.detail === 'usage_limit'
      ) {
        const rejected_at = now();
        const workspaces = crossCandidateWorkspaces(live_target);
        if (workspaces.size > 0) {
          // Keep the rejection's deadline even while the candidate probes
          // hold the in-flight key and prevent the timer from being armed.
          const { resets_at } = result.outage;
          const unknown_deadline = rejected_at + usageUnknownResetMs();
          candidate_deadline =
            resets_at === null
              ? unknown_deadline
              : Math.min(
                  unknown_deadline,
                  Math.max(rejected_at, resets_at + usageResetGraceMs())
                );
          updateTarget(live_target.target_id, {
            detail: 'usage_limit',
            resets_at,
            rearm_count: live_target.rearm_count + 1,
            last_error: result.error,
            next_probe_at: candidate_deadline
          });
          const source = holds.find(live_target.target_id);
          if (source?.target.kind === 'usage_limit') {
            try {
              await probeCrossCandidates(source, workspaces);
            } catch (err) {
              log('cross candidate stage failed: %o', err);
            }
          }
          return;
        }
      }
    } finally {
      in_flight.delete(probe_key);
      if (
        isAgyReviewTarget(runner, live_target) &&
        active_workspaces.size > 0
      ) {
        const standing = holds.find(live_target.target_id);
        if (standing) {
          scheduleTarget(
            runner,
            generation,
            since,
            standing.target,
            0,
            now() + usageUnknownResetMs()
          );
        }
        sync();
      }
      if (candidate_deadline !== null && active_workspaces.size > 0) {
        const current = holds.find(live_target.target_id);
        if (current?.target.kind === 'usage_limit') {
          scheduleTarget(
            runner,
            generation,
            since,
            current.target,
            0,
            candidate_deadline
          );
        }
        sync();
      }
    }
    if (result.ok) {
      await releaseTarget(runner, generation, since, live_target, 'recovered');
      return;
    }
    // A provider-wide failure widens the gate to the whole runner whatever the
    // target was. `detail` moves with `kind`: the gate scope reads both
    // (UI-3v1h §5.1), so a `credential` outage that kept its detail would
    // stay account-scoped and let other accounts dispatch into the outage.
    if (result.outage?.scope === 'provider') {
      updateTarget(live_target.target_id, {
        kind: 'outage',
        detail: result.outage.detail,
        last_error: result.error
      });
      if (live_target.kind === 'usage_limit') {
        // A fresh outage: its backoff starts at the first rung.
        sync();
        return;
      }
      scheduleTarget(runner, generation, since, live_target, failures + 1);
      return;
    }
    // The mirror of the provider-wide widening above: when the classifier
    // now reads a standing outage as an account failure, the target follows
    // it down to an account-scoped gate, its detail with it. `rearm_count`
    // and the hold's `since` are untouched and remain display observations.
    // An `account === null` target is NOT demoted: it would become a target
    // that neither probes nor auto-resumes (outage spec §6 F3).
    if (
      live_target.kind === 'outage' &&
      live_target.account !== null &&
      result.outage?.scope === 'account'
    ) {
      updateTarget(live_target.target_id, {
        kind: 'usage_limit',
        detail: result.outage.detail,
        resets_at: result.outage.resets_at,
        last_error: result.error
      });
      // The gate just narrowed from the whole runner to one account, so the
      // waiting rows another account can serve are dispatchable NOW — in every
      // workspace. Nothing else re-selects them in an unattended Worker — the
      // same reason the recovery path above ticks before it re-syncs (impl
      // review r1).
      await tickAll();
      sync();
      return;
    }
    if (live_target.kind === 'usage_limit') {
      if (result.outage?.detail === 'usage_limit') {
        updateTarget(live_target.target_id, {
          detail: 'usage_limit',
          resets_at: result.outage.resets_at,
          rearm_count: live_target.rearm_count + 1,
          last_error: result.error
        });
      } else {
        updateTarget(live_target.target_id, {
          ...(result.outage?.detail === 'credential'
            ? { detail: 'credential' }
            : {}),
          last_error: result.error,
          rearm_count: live_target.rearm_count + 1
        });
        // An expired usage reset is not a retry deadline for an unclassified
        // or account failure; carry the probe backoff without widening its gate.
        scheduleTarget(runner, generation, since, live_target, failures + 1);
        return;
      }
      sync();
      return;
    }
    scheduleTarget(runner, generation, since, live_target, failures + 1);
  }

  /** @param {ProviderTargetLocation} source */
  async function runAgyReviewProbe(source) {
    const { target } = source;
    if (target.account === null) {
      return;
    }
    const workspaces = [...active_workspaces];
    /** @param {string} key */
    const held = (key) =>
      Boolean(
        holds.findBy({
          runner: 'agy',
          account: key,
          kind: 'usage_limit',
          model: target.model
        })
      );
    const isolated =
      target.limit_kind === 'agy-isolated' ||
      workspaces.some(([workspace]) => {
        const queue = deps.store.snapshot(workspace);
        return deps.store
          .agyReviewMembers(workspace, source)
          .some(
            (/** @type {string} */ id) =>
              queue.attempts[id]?.agy_isolated === true
          );
      });
    if (isolated) {
      await runIsolatedAgyReviewProbe(source, workspaces, held);
      // A machine-login member can share the isolated slot's target; it
      // recovers only through the machine login probe below.
      const machine = workspaces.some(([workspace, attachment]) => {
        const queue = deps.store.snapshot(workspace);
        return (
          active_workspaces.get(workspace) === attachment &&
          deps.store
            .agyReviewMembers(workspace, source)
            .some(
              (/** @type {string} */ id) =>
                queue.attempts[id]?.agy_isolated !== true
            )
        );
      });
      if (!machine) {
        return;
      }
    } else if (await probeUnattachedAgyHold(source)) {
      return;
    }
    const busy = () => {
      for (const [workspace] of workspaces) {
        const queue = deps.store.snapshot(workspace);
        if (
          Object.values(queue.attempts).some(
            (attempt) =>
              attempt.cause_detail?.agy_review?.state === 'reserved' ||
              (attempt.status === 'running' &&
                (attempt.runner === 'agy' ||
                  queue.attempts[attempt.resumed_from]?.cause_detail?.agy_review
                    ?.state === 'consuming' ||
                  attempt.delegation_sessions.some(
                    (
                      /** @type {import('./queue-store.js').DelegationSession} */ session
                    ) =>
                      session.status === 'running' &&
                      session.forwarded?.runtime === 'agy'
                  )))
          )
        ) {
          return true;
        }
      }
      return !deps.probeAgyReview && registeredBalanceOccupancy('agy').busy;
    };
    /**
     * @param {string} workspace
     * @param {string} attempt_id
     * @param {string} [email]
     */
    function machineAlternate(workspace, attempt_id, email) {
      const queue = deps.store.snapshot(workspace);
      const attempt = queue.attempts[attempt_id];
      const review = attempt?.cause_detail?.agy_review;
      const stored = queue.provider_limit_policy?.agy;
      if (!review?.codex_review) {
        return attempt?.agy_isolated === undefined && stored === undefined;
      }
      if (
        attempt.agy_isolated ||
        !review.input ||
        review.reason ||
        attempt.status !== 'paused'
      ) {
        return false;
      }
      const policy = normalizeProviderLimitPolicyEntry(stored, 'agy');
      return (
        stored === undefined ||
        (policy.mode === 'switch' &&
          (email === undefined
            ? policy.accounts.length > 0
            : policy.accounts.includes(email)))
      );
    }
    /** @type {Map<string, string>} */
    const candidate_emails = new Map();
    const alternate = workspaces.some(([workspace]) =>
      deps.store
        .agyReviewMembers(workspace, source)
        .some((/** @type {string} */ id) => machineAlternate(workspace, id))
    );
    try {
      const outcome = await (
        deps.probeAgyReview ?? agyActiveAccount.probeReview
      )(
        { ...target, account: target.account },
        {
          busy,
          held,
          alternate,
          eligible: (slot) => {
            const account = agySlotDigest(slot);
            const email = agyEmail(slot.account);
            if (!account || !email) {
              return false;
            }
            candidate_emails.set(account, email);
            return workspaces.some(
              ([workspace, attachment]) =>
                active_workspaces.get(workspace) === attachment &&
                deps.store
                  .agyReviewMembers(workspace, source)
                  .some((/** @type {string} */ id) =>
                    machineAlternate(workspace, id, email)
                  )
            );
          }
        }
      );
      if (
        outcome.state === 'waiting' ||
        (outcome.state === 'ready' && busy())
      ) {
        return;
      }
      const account = outcome.state === 'ready' ? outcome.account : null;
      const partial = account !== null && account !== target.account;
      const reason =
        outcome.state === 'absent'
          ? 'slot_removed_or_reregistered'
          : outcome.state === 'ambiguous'
            ? 'slot_ambiguous'
            : undefined;
      /** @type {string[]} */
      const settled = [];
      for (const [workspace, attachment] of workspaces) {
        if (active_workspaces.get(workspace) !== attachment) {
          continue;
        }
        for (const attempt_id of deps.store.agyReviewMembers(
          workspace,
          source
        )) {
          const queue = deps.store.snapshot(workspace);
          if (
            queue.attempts[attempt_id]?.agy_isolated === true ||
            (partial &&
              (!machineAlternate(
                workspace,
                attempt_id,
                candidate_emails.get(account)
              ) ||
                (queue.provider_limit_policy?.agy !== undefined &&
                  !candidate_emails.has(account))))
          ) {
            continue;
          }
          const result = deps.store.settleAgyReviewMember(workspace, {
            attempt_id,
            source,
            account,
            ...(partial && queue.provider_limit_policy?.agy !== undefined
              ? { candidate_email: candidate_emails.get(account) }
              : {}),
            reason
          });
          if (result.ok) {
            settled.push(workspace);
            if (partial) {
              break;
            }
          }
        }
        if (partial && settled.length > 0) {
          break;
        }
      }
      if (!partial && outcome.state !== 'ambiguous') {
        // Queue writes come first. A crash can leave a probeable target, but
        // it cannot erase the distinction between a recovery and slot removal.
        const unsettled = [...active_workspaces.keys()].some(
          (workspace) =>
            deps.store.agyReviewMembers(workspace, source).length > 0
        );
        if (!unsettled) {
          await releaseTarget(
            'agy',
            source.generation,
            source.since,
            target,
            account === null ? 'account_absent' : 'recovered'
          );
          return;
        }
      }
      for (const workspace of new Set(settled)) {
        await hooksFor(workspace).onPending?.(workspace);
      }
    } catch (err) {
      log('agy review probe failed: %o', err);
    }
  }

  /**
   * Whether an attempt waits on this agy hold in any workspace. A registered
   * workspace counts before its own start finishes: its members would find the
   * hold gone and skip the account choice they wait for. `agyReviewMembers`
   * reads an unreadable queue as empty, so each queue is read strictly first.
   *
   * @param {ProviderTargetLocation} source
   * @returns {'attached'|'none'|'unknown'} `unknown` when the registry cannot
   * be read, or when a queue cannot and no readable one has a member.
   */
  function agyHoldMembership(source) {
    /** @type {string[]} */
    let registered;
    try {
      registered = registeredWorkspaces();
    } catch (err) {
      log('agy hold membership needs the workspace registry: %o', err);
      return 'unknown';
    }
    let unread = false;
    for (const workspace of new Set([
      ...active_workspaces.keys(),
      ...registered
    ])) {
      try {
        deps.store.snapshot(workspace, { strict: true });
      } catch (err) {
        log('agy hold membership unread for %s: %o', workspace, err);
        unread = true;
        continue;
      }
      if (deps.store.agyReviewMembers(workspace, source).length > 0) {
        return 'attached';
      }
    }
    return unread ? 'unknown' : 'none';
  }

  /**
   * Judge a usage hold no attempt is attached to by its own account's isolated
   * queries, whatever the machine login is or runs (UI-3drb §4). An unknown
   * reset is queried here; a hold with attempts keeps its own rule.
   *
   * @param {ProviderTargetLocation} source
   * @returns {Promise<boolean>} False leaves the hold to the machine login
   * probe: an attempt is attached, or the account cannot be queried apart.
   * True ends this turn: the hold was released, or a failed read or a limit
   * still in force keeps it for the next check.
   */
  async function probeUnattachedAgyHold(source) {
    const { target } = source;
    if (
      !target.account ||
      [...active_workspaces.keys()].some(
        (workspace) => deps.store.agyReviewMembers(workspace, source).length > 0
      ) ||
      !(await agyAccountIsolation(deps.runAgyAuth))
    ) {
      return false;
    }
    const matches = matchingAgySlots(
      await listAgyAccounts({ run: deps.runAgyAuth }),
      target.account
    );
    if (matches === null) {
      return true;
    }
    if (matches.length !== 1 || matches[0].isolated !== true) {
      return false;
    }
    const membership = agyHoldMembership(source);
    if (membership !== 'none') {
      return membership === 'unknown';
    }
    if (
      target.limit_kind === 'gemini-individual' &&
      target.resets_at !== null &&
      target.resets_at > now()
    ) {
      return true;
    }
    const { state } = await observeIsolatedAgy(
      matches[0],
      target.model,
      normalizeProviderLimitPolicyEntry(null),
      deps.runAgyAuth
    );
    // An attempt that joined during the queries may have met this limit after
    // they were answered, so the next probe judges it as an attached hold.
    if (state === 'ready' && agyHoldMembership(source) === 'none') {
      await releaseTarget(
        'agy',
        source.generation,
        source.since,
        target,
        'recovered'
      );
    }
    return true;
  }

  /**
   * @param {ProviderTargetLocation} source
   * @param {Array<[string, symbol]>} workspaces
   * @param {(key: string) => boolean} held
   */
  async function runIsolatedAgyReviewProbe(source, workspaces, held) {
    const { target } = source;
    if (!target.account || !(await agyAccountIsolation(deps.runAgyAuth))) {
      return;
    }
    const listed = await listAgyAccounts({ run: deps.runAgyAuth });
    if (!listed.ok) {
      return;
    }
    const matches = matchingAgySlots(listed, target.account);
    if (!matches || matches.length > 1) {
      return;
    }
    const failed = matches[0];
    const waiting_for_reset =
      target.limit_kind === 'gemini-individual' &&
      (target.resets_at === null || target.resets_at > now());
    const recovered =
      failed &&
      !waiting_for_reset &&
      (
        await observeIsolatedAgy(
          failed,
          target.model,
          normalizeProviderLimitPolicyEntry(null),
          deps.runAgyAuth
        )
      ).state === 'ready';
    /** @type {Set<string>} */
    const changed = new Set();
    for (const [workspace, attachment] of workspaces) {
      const queue = deps.store.snapshot(workspace);
      const members = deps.store
        .agyReviewMembers(workspace, source)
        .filter(
          (/** @type {string} */ id) =>
            queue.attempts[id]?.agy_isolated === true
        );
      if (
        members.length === 0 ||
        active_workspaces.get(workspace) !== attachment
      ) {
        continue;
      }
      const policy = normalizeProviderLimitPolicyEntry(
        deps.store.snapshot(workspace).provider_limit_policy?.agy,
        'agy'
      );
      const alternate =
        failed &&
        !recovered &&
        policy.mode === 'switch' &&
        members.some(
          (/** @type {string} */ id) =>
            !queue.attempts[id]?.cause_detail?.agy_review?.codex_review ||
            Boolean(queue.attempts[id]?.cause_detail?.agy_review?.input)
        )
          ? await chooseIsolatedAgy({
              accounts: policy.accounts,
              slots: listed.slots,
              model: target.model,
              policy,
              eligible: (slot) => {
                const key = agySlotDigest(slot);
                return key !== null && key !== target.account && !held(key);
              },
              run: deps.runAgyAuth
            })
          : null;
      if (
        active_workspaces.get(workspace) !== attachment ||
        (failed && !recovered && !alternate)
      ) {
        continue;
      }
      const account = alternate
        ? agySlotDigest(alternate)
        : recovered
          ? target.account
          : null;
      for (const attempt_id of members) {
        if (
          deps.store.settleAgyReviewMember(workspace, {
            attempt_id,
            source,
            account,
            ...(alternate
              ? { candidate_email: agyEmail(alternate.account) }
              : {}),
            ...(failed ? {} : { reason: 'slot_removed_or_reregistered' })
          }).ok
        ) {
          changed.add(workspace);
        }
      }
    }
    if (
      (!failed || recovered) &&
      ![...active_workspaces.keys()].some(
        (workspace) => deps.store.agyReviewMembers(workspace, source).length > 0
      )
    ) {
      await releaseTarget(
        'agy',
        source.generation,
        source.since,
        target,
        recovered ? 'recovered' : 'account_absent'
      );
      return;
    }
    for (const workspace of changed) {
      await hooksFor(workspace).onPending?.(workspace);
    }
  }

  /**
   * Pull one runner's recovery probes forward to now (`↻ 지금 프로브`, release
   * spec §3.3). Every eligible target of that runner is fired immediately, its
   * armed timer dropped first; a target whose probe is already running is
   * skipped. `failures` is carried over so
   * repeated clicks cannot reset the backoff into a probe storm.
   *
   * Nothing is awaited: a probe runs up to 120s and the caller only learns that
   * it was armed. The outcome flows through the existing recovery path. The
   * global hold is the one fired: no workspace argument, because one probe
   * serves every workspace waiting on the target (UI-3v1h §5.4).
   *
   * @param {string} runner
   * @param {string} [account] - A verified login only pulls forward its account's probes.
   * @returns {{ armed: number, eligible: number }}
   */
  function probeNow(runner, account) {
    const hold = holds.holds()[runner];
    if (!hold) {
      return { armed: 0, eligible: 0 };
    }
    let armed = 0;
    let eligible = 0;
    for (const target of hold.targets) {
      const scope = providerTargetScope(target);
      if (
        scope === 'unresolved' ||
        (account !== undefined &&
          (scope !== 'account' || target.account !== account))
      ) {
        continue;
      }
      eligible += 1;
      const key = targetKey(runner, hold.generation, target.target_id);
      if (in_flight.has(key)) {
        continue;
      }
      const entry = timers.get(key);
      const failures = entry?.failures || 0;
      if (entry) {
        clearTimeoutImpl(entry.timer);
        timers.delete(key);
      }
      armed += 1;
      void runTarget(runner, hold.generation, hold.since, target, failures);
    }
    return { armed, eligible };
  }

  /**
   * Release a runner's standing holds without a probe because a person asked
   * (worker-force-api §3). The hold is server-global, so every workspace that
   * waited on it goes on.
   *
   * @param {string} runner
   * @param {string} [target_id] - One target; every one of the runner's when
   * absent.
   * @returns {Promise<{ released: number }>}
   */
  async function forceRelease(runner, target_id) {
    const hold = holds.holds()[runner];
    /** @type {GlobalProviderTarget[]} */
    const standing = hold?.targets ?? [];
    const targets = standing.filter(
      (target) => target_id === undefined || target.target_id === target_id
    );
    for (const target of targets) {
      const key = targetKey(runner, hold.generation, target.target_id);
      const entry = timers.get(key);
      if (entry) {
        clearTimeoutImpl(entry.timer);
        timers.delete(key);
      }
      await releaseTarget(
        runner,
        hold.generation,
        hold.since,
        target,
        'forced'
      );
    }
    return { released: targets.length };
  }

  /**
   * Arm one workspace's switch-ready timers from its own projection: the
   * switch verdict is that workspace's, so the timer reevaluates it alone.
   *
   * @param {string} workspace
   */
  function syncSwitches(workspace) {
    /** @type {Set<string>} */
    const wanted_switches = new Set();
    const can_switch = Boolean(hooksFor(workspace).onSwitchReady);
    const queue = deps.store.snapshot(workspace);
    for (const [runner, hold] of Object.entries(queue.provider_hold)) {
      for (const target of /** @type {any} */ (hold).targets) {
        if (
          !can_switch ||
          target.kind !== 'usage_limit' ||
          target.auto_switch !== 'none' ||
          typeof target.switch_ready_at !== 'number' ||
          !Number.isFinite(target.switch_ready_at)
        ) {
          continue;
        }
        const key = JSON.stringify([
          workspace,
          runner,
          target.target_id ?? `${target.model}:${target.account}`
        ]);
        wanted_switches.add(key);
        const previous = switch_timers.get(key);
        if (previous?.ready_at === target.switch_ready_at) {
          continue;
        }
        if (previous) {
          clearTimeoutImpl(previous.timer);
        }
        const timer = setTimeoutImpl(
          () => {
            switch_timers.delete(key);
            void reevaluateSwitches(workspace);
          },
          Math.min(2_147_483_647, Math.max(0, target.switch_ready_at - now()))
        );
        timer?.unref?.();
        switch_timers.set(key, {
          timer,
          ready_at: target.switch_ready_at
        });
      }
    }
    for (const [key, entry] of switch_timers) {
      if (key.startsWith(`${JSON.stringify([workspace]).slice(0, -1)},`)) {
        if (!wanted_switches.has(key)) {
          clearTimeoutImpl(entry.timer);
          switch_timers.delete(key);
        }
      }
    }
  }

  /**
   * Reconcile probe timers against the global hold set, and the switch timers
   * of one workspace (every attached one when none is named). Nothing is
   * armed while no workspace is attached.
   *
   * @param {string} [workspace]
   */
  function sync(workspace) {
    if (active_workspaces.size === 0) {
      return;
    }
    /** @type {Set<string>} */
    const wanted = new Set();
    for (const [runner, hold] of Object.entries(holds.holds())) {
      for (const target of hold.targets) {
        const key = targetKey(runner, hold.generation, target.target_id);
        wanted.add(key);
        const failures = timers.get(key)?.failures || 0;
        scheduleTarget(runner, hold.generation, hold.since, target, failures);
      }
    }
    for (const [key, entry] of timers) {
      if (!wanted.has(key)) {
        clearTimeoutImpl(entry.timer);
        timers.delete(key);
      }
    }
    for (const key of catalog_hints.keys()) {
      if (!wanted.has(key)) {
        catalog_hints.delete(key);
      }
    }
    const targets =
      workspace === undefined
        ? [...active_workspaces.keys()]
        : active_workspaces.has(workspace)
          ? [workspace]
          : [];
    for (const target_workspace of targets) {
      syncSwitches(target_workspace);
    }
    syncFollowRead();
  }

  return {
    /**
     * Bind one workspace's own collaborators: its auto-resume consumer,
     * switch reevaluation, tick, timeline and notifier.
     *
     * @param {string} workspace
     * @param {WorkspaceHooks} hooks
     */
    register(workspace, hooks) {
      registered.set(workspace, hooks);
    },

    /**
     * Attach one workspace: settle the memberships a restart may have left
     * released (§5.4), drop receipts whose attempt is held again, restore
     * pending recovery work, then schedule the global holds.
     *
     * @param {string} workspace
     */
    async start(workspace) {
      active_workspaces.set(
        workspace,
        active_workspaces.get(workspace) ?? Symbol()
      );
      observeCatalog();
      await settleWorkspace(workspace);
      deps.store.discardStaleAutoResumePending(workspace);
      await hooksFor(workspace).onPending?.(workspace);
      await reevaluateSwitches(workspace);
      sync(workspace);
    },

    /**
     * Start or refresh one workspace after a hold mutation.
     *
     * @param {string} workspace
     */
    sync(workspace) {
      active_workspaces.set(
        workspace,
        active_workspaces.get(workspace) ?? Symbol()
      );
      observeCatalog();
      sync(workspace);
    },

    /**
     * Detach one workspace. Its switch timers go with it; the probe timers
     * stay while any workspace remains attached, since they serve all of them.
     *
     * @param {string} workspace
     */
    stop(workspace) {
      active_workspaces.delete(workspace);
      const retry = settle_retries.get(workspace);
      if (retry) {
        clearTimeoutImpl(retry.timer);
        settle_retries.delete(workspace);
      }
      const prefix = `${JSON.stringify([workspace]).slice(0, -1)},`;
      for (const [key, entry] of switch_timers) {
        if (key.startsWith(prefix)) {
          clearTimeoutImpl(entry.timer);
          switch_timers.delete(key);
        }
      }
      if (active_workspaces.size > 0) {
        return;
      }
      if (unsubscribe_catalog) {
        unsubscribe_catalog();
        unsubscribe_catalog = null;
      }
      if (unsubscribe_codex_catalog) {
        unsubscribe_codex_catalog();
        unsubscribe_codex_catalog = null;
      }
      observed_logins.clear();
      syncFollowRead();
      for (const entry of timers.values()) {
        clearTimeoutImpl(entry.timer);
      }
      timers.clear();
      catalog_hints.clear();
    },

    probeNow,
    forceRelease,
    probeClaudeReviews,
    probeArgv,
    probeTarget
  };
}

export { OUTAGE_BACKOFF_MS };
