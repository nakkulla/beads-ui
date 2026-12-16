/**
 * @import { Request, RequestHandler, Response } from 'express'
 */
import { spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { getAvailableWorkspaces } from '../registry-watcher.js';
import { getWorkerRuntime } from '../worker/runtime.js';
import {
  invalidateCache as invalidateClaudeUsageCache,
  listAccounts as listClaudeAccounts
} from './claude-usage.js';
import {
  invalidateCache as invalidateCodexUsageCache,
  listAccounts as listCodexAccounts
} from './codex-usage.js';

/**
 * @typedef {'claude' | 'codex'} SwitchProvider
 * @typedef {{ code: number, stdout: string, stderr: string, not_found: boolean, timed_out: boolean }} SwitchResult
 * @typedef {{ number: number, email: string | null }} AccountRef
 * @typedef {{ from: AccountRef | null, to: AccountRef, at: number }} ClaudeSwitchRecord
 * @typedef {{ stdout: import('node:stream').Readable | null, stderr: import('node:stream').Readable | null, kill: (signal: NodeJS.Signals) => unknown, on: (event: string, listener: (...args: any[]) => void) => unknown }} SwitchChild
 * @typedef {(command: string, args: string[], options: { shell: false, windowsHide: true }) => SwitchChild} SpawnProcess
 */

const SWITCH_TIMEOUT_MS = 30_000;

/** @type {Record<SwitchProvider, { bin: string, args: (account_number: number) => string[] }>} */
const PROVIDERS = {
  claude: {
    bin: 'cswap',
    args: (account_number) => ['switch', String(account_number), '--json']
  },
  codex: {
    bin: 'codex-auth',
    args: (account_number) => ['switch', String(account_number), '--json']
  }
};

/**
 * One switch at a time per provider: the tools rewrite shared credential
 * state, so overlapping runs would race each other.
 *
 * @type {Set<SwitchProvider>}
 */
const in_flight_providers = new Set();
/** @type {Map<string,()=>void>} */
const codex_waiters = new Map();

/**
 * Schedule one ownership recheck per failed turn when the current writer exits.
 *
 * @param {string} digest
 * @param {()=>void} wake
 */
export function afterCodexSwitch(digest, wake) {
  codex_waiters.set(digest, wake);
}

/**
 * The last Claude switch that actually moved the active login (UI-btp3
 * §4.1), manual or automatic. The scheduler reads it to settle an
 * accountless attempt's error that lands right after the switch on the
 * account it ran on. Memory only: a restart forgets it, and settlement then
 * falls back to the active account.
 *
 * @type {ClaudeSwitchRecord | null}
 */
let recent_claude_switch = null;

/**
 * The last Claude switch with `switched: true`, or null.
 *
 * @returns {ClaudeSwitchRecord | null}
 */
export function recentClaudeSwitch() {
  return recent_claude_switch;
}

/**
 * Who hears that a switch landed (UI-np4t §4.4-1). The worker attachment
 * subscribes here rather than this route importing the whole worker graph.
 *
 * @type {Set<(provider: SwitchProvider) => void|Promise<void>>}
 */
const switch_listeners = new Set();

/**
 * Hear every successful account switch, after its usage cache was dropped.
 *
 * @param {(provider: SwitchProvider) => void|Promise<void>} listener
 * @returns {() => void}
 */
export function subscribeAccountSwitched(listener) {
  switch_listeners.add(listener);
  return () => {
    switch_listeners.delete(listener);
  };
}

/**
 * Tell every listener that `provider` switched, without waiting for any of
 * them: the response must not wait on a worker pass.
 *
 * @param {SwitchProvider} provider
 */
export function notifyAccountSwitched(provider) {
  for (const listener of [...switch_listeners]) {
    void Promise.resolve()
      .then(() => listener(provider))
      .catch(() => {});
  }
}

/**
 * Create the launchd-safe switch process runner for one provider.
 *
 * @param {{ provider: SwitchProvider, spawn_process?: SpawnProcess, home_dir?: string }} options
 */
export function createAccountSwitchRunner(options) {
  const provider = PROVIDERS[options.provider];
  const spawnProcess = /** @type {SpawnProcess} */ (
    options.spawn_process || spawn
  );
  const home_dir = options.home_dir || os.homedir();

  /**
   * Run one binary candidate without a shell.
   *
   * @param {string} bin
   * @param {number} account_number
   * @returns {Promise<SwitchResult>}
   */
  function runCandidate(bin, account_number) {
    return new Promise((resolve) => {
      const child = spawnProcess(bin, provider.args(account_number), {
        shell: false,
        windowsHide: true
      });
      /** @type {string[]} */
      const stdout_chunks = [];
      /** @type {string[]} */
      const stderr_chunks = [];
      let settled = false;
      let timed_out = false;

      if (child.stdout) {
        child.stdout.setEncoding('utf8');
        child.stdout.on('data', (chunk) => stdout_chunks.push(String(chunk)));
      }
      if (child.stderr) {
        child.stderr.setEncoding('utf8');
        child.stderr.on('data', (chunk) => stderr_chunks.push(String(chunk)));
      }

      const timer = setTimeout(() => {
        timed_out = true;
        child.kill('SIGKILL');
        finish(124, false);
      }, SWITCH_TIMEOUT_MS);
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
   * @param {number} account_number
   * @returns {Promise<SwitchResult>}
   */
  return async function runSwitch(account_number) {
    const from_path = await runCandidate(provider.bin, account_number);
    if (!from_path.not_found) {
      return from_path;
    }
    return runCandidate(
      path.join(home_dir, '.local', 'bin', provider.bin),
      account_number
    );
  };
}

/**
 * Normalize a `from`/`to` endpoint reported by the switch tool.
 *
 * @param {unknown} input
 * @returns {AccountRef | null}
 */
function normalizeAccountRef(input) {
  if (Number.isInteger(input) && /** @type {number} */ (input) > 0) {
    return { number: /** @type {number} */ (input), email: null };
  }
  if (!input || typeof input !== 'object') {
    return null;
  }
  const ref = /** @type {any} */ (input);
  if (!Number.isInteger(ref.number) || ref.number <= 0) {
    return null;
  }
  return {
    number: ref.number,
    email:
      typeof ref.email === 'string' && ref.email.length > 0 ? ref.email : null
  };
}

/**
 * Keep only the non-empty warning strings the tool reported.
 *
 * @param {unknown} input
 * @returns {string[]}
 */
function normalizeWarnings(input) {
  if (!Array.isArray(input)) {
    return [];
  }
  return input.filter(
    (/** @type {unknown} */ warning) =>
      typeof warning === 'string' && warning.length > 0
  );
}

/**
 * Shape one successful switch run into the shared response body.
 *
 * @param {unknown} input
 * @returns {{ ok: true, switched: boolean, from: AccountRef | null, to: AccountRef | null, warnings: string[] }}
 */
function normalizeSwitchOutput(input) {
  const output = /** @type {any} */ (input);
  return {
    ok: true,
    switched: output.switched === true,
    from: normalizeAccountRef(output.from),
    to: normalizeAccountRef(output.to),
    warnings: normalizeWarnings(output.warnings)
  };
}

/**
 * Read a positive integer account number out of a JSON request body.
 *
 * @param {unknown} body
 * @returns {number | null}
 */
function readAccountNumber(body) {
  if (!body || typeof body !== 'object') {
    return null;
  }
  const account_number = /** @type {any} */ (body).number;
  if (!Number.isInteger(account_number) || account_number <= 0) {
    return null;
  }
  return account_number;
}

/**
 * Find running workers using the target account across registered workspaces.
 * This advisory check must not prevent switching when its inputs are unavailable.
 *
 * @param {SwitchProvider} provider
 * @param {number} account_number
 * @returns {Promise<string[]>}
 */
async function inUseBeads(provider, account_number) {
  try {
    const listed = await (provider === 'claude'
      ? listClaudeAccounts()
      : listCodexAccounts());
    if (!listed.ok) {
      return [];
    }
    const account = listed.accounts.find(
      (candidate) => candidate.number === account_number
    );
    if (!account) {
      return [];
    }
    if (
      provider === 'claude' &&
      'sessionLoginOwn' in account &&
      account.sessionLoginOwn === true
    ) {
      return [];
    }
    const account_key = provider === 'claude' ? account.email : account.key;
    if (!account_key) {
      return [];
    }
    return scanRunningBeads(provider, account_key, false);
  } catch {
    return [];
  }
}

/**
 * The Beads whose running attempt uses `account_key` (Claude: email, Codex:
 * account key) across registered workspaces. Unlike the switch path's
 * advisory check this throws when the registry or a queue cannot be read, so
 * a caller that must not proceed on an unknown answer (UI-xm29 §4.4 remove)
 * can refuse instead.
 *
 * @param {SwitchProvider} provider
 * @param {string} account_key
 * @returns {string[]}
 */
export function runningBeadsUsingAccount(provider, account_key) {
  return scanRunningBeads(provider, account_key, true);
}

/**
 * The scan behind both in-use checks. `strict` reads the registry and each
 * queue so that a read failure throws; without it an unreadable registry or
 * queue reads as empty, which keeps the switch path's advisory check
 * fail-open per workspace.
 *
 * @param {SwitchProvider} provider
 * @param {string} account_key
 * @param {boolean} strict
 * @returns {string[]}
 */
function scanRunningBeads(provider, account_key, strict) {
  const account_field =
    provider === 'claude' ? 'claude_account' : 'codex_account';
  const { queueStore } = getWorkerRuntime();
  /** @type {Set<string>} */
  const bead_ids = new Set();
  for (const workspace of getAvailableWorkspaces({ strict })) {
    const queue = queueStore.snapshot(path.resolve(workspace.path), {
      strict
    });
    for (const attempt of Object.values(queue.attempts)) {
      if (
        attempt.status === 'running' &&
        attempt[account_field] === account_key
      ) {
        bead_ids.add(attempt.bead_id);
      }
    }
  }
  return [...bead_ids];
}

/**
 * Take the per-provider switch lock. The manual handler and the server's own
 * active-account return passes (Codex UI-tyc2 §4.2-4, Claude UI-btp3 §4.2)
 * share it, so neither can run over the other; false means another switch
 * already holds it.
 *
 * @param {SwitchProvider} provider
 * @returns {boolean}
 */
export function acquireSwitchLock(provider) {
  if (in_flight_providers.has(provider)) {
    return false;
  }
  in_flight_providers.add(provider);
  return true;
}

/**
 * Release the per-provider switch lock taken by `acquireSwitchLock`.
 *
 * @param {SwitchProvider} provider
 */
export function releaseSwitchLock(provider) {
  in_flight_providers.delete(provider);
  if (provider === 'codex') {
    for (const wake of codex_waiters.values()) {
      queueMicrotask(wake);
    }
    codex_waiters.clear();
  }
}

/**
 * Whether a switch of `provider` currently holds the lock.
 *
 * @param {SwitchProvider} provider
 * @returns {boolean}
 */
export function isSwitchInFlight(provider) {
  return in_flight_providers.has(provider);
}

/**
 * @typedef {{ ok: true, output: ReturnType<typeof normalizeSwitchOutput> }
 *   | { ok: false, error: 'switch_failed'|'timeout'|'not_found'|'invalid_output' }} SwitchOutcome
 */

/**
 * Run one switch and settle it the way every caller must: classify the tool's
 * result, and on success drop the usage cache and then tell the switch
 * listeners. The caller holds the provider lock.
 *
 * @param {{ provider: SwitchProvider, account_number: number, runSwitch: (account_number: number) => Promise<SwitchResult>, invalidateUsageCache: (expected_number?: number) => void }} options
 * @returns {Promise<SwitchOutcome>}
 */
export async function performAccountSwitch(options) {
  const { provider, account_number } = options;
  try {
    const result = await options.runSwitch(account_number);
    if (!result) {
      return { ok: false, error: 'switch_failed' };
    }
    if (result.timed_out) {
      return { ok: false, error: 'timeout' };
    }
    if (result.not_found) {
      return { ok: false, error: 'not_found' };
    }
    if (result.code !== 0) {
      return { ok: false, error: 'switch_failed' };
    }

    /** @type {unknown} */
    let parsed;
    try {
      parsed = JSON.parse(result.stdout);
    } catch {
      return { ok: false, error: 'invalid_output' };
    }
    if (!parsed || typeof parsed !== 'object') {
      return { ok: false, error: 'invalid_output' };
    }

    const output = normalizeSwitchOutput(parsed);
    if (provider === 'claude') {
      // Recorded before the listeners run: their hold re-evaluation may
      // already settle an attempt against it.
      if (output.switched) {
        recent_claude_switch = {
          from: output.from,
          to: output.to ?? { number: account_number, email: null },
          at: Date.now()
        };
      }
      options.invalidateUsageCache(account_number);
    } else {
      options.invalidateUsageCache();
    }
    notifyAccountSwitched(provider);
    return { ok: true, output };
  } catch {
    return { ok: false, error: 'switch_failed' };
  }
}

/**
 * Create the account switch handler for one provider. The usage cache is
 * invalidated on every successful run, including `already-active`, so the
 * follow-up refresh cannot be served from a pre-switch snapshot; then the
 * switch listeners hear of it (UI-np4t §4.4-1).
 *
 * @param {{ provider: SwitchProvider, runSwitch?: (account_number: number) => Promise<SwitchResult>, invalidateUsageCache: (expected_number?: number) => void }} options
 * @returns {RequestHandler}
 */
export function createAccountSwitchHandler(options) {
  const provider = options.provider;
  const runSwitch =
    options.runSwitch || createAccountSwitchRunner({ provider });
  const invalidateUsageCache = options.invalidateUsageCache;

  /**
   * @param {Request} req
   * @param {Response} res
   */
  async function handler(req, res) {
    const account_number = readAccountNumber(req.body);
    if (account_number === null) {
      res.status(400).json({ ok: false, error: 'invalid_number' });
      return;
    }
    if (!acquireSwitchLock(provider)) {
      res.status(409).json({ ok: false, error: 'switch_in_flight' });
      return;
    }

    try {
      if (req.body.confirm !== true) {
        const in_use = await inUseBeads(provider, account_number);
        if (in_use.length > 0) {
          res.status(200).json({ ok: false, error: 'account_in_use', in_use });
          return;
        }
      }
      const outcome = await performAccountSwitch({
        provider,
        account_number,
        runSwitch,
        invalidateUsageCache
      });
      if (!outcome.ok) {
        res.status(200).json({ ok: false, error: outcome.error });
        return;
      }
      res.status(200).json(outcome.output);
    } catch {
      res.status(200).json({ ok: false, error: 'switch_failed' });
    } finally {
      releaseSwitchLock(provider);
    }
  }

  return handler;
}

export const claudeAccountSwitchHandler = createAccountSwitchHandler({
  provider: 'claude',
  invalidateUsageCache: invalidateClaudeUsageCache
});

export const codexAccountSwitchHandler = createAccountSwitchHandler({
  provider: 'codex',
  invalidateUsageCache: invalidateCodexUsageCache
});

/** Reset the per-provider in-flight guard between tests. */
export function __resetSwitchStateForTest() {
  codex_waiters.clear();
  in_flight_providers.clear();
  recent_claude_switch = null;
}
