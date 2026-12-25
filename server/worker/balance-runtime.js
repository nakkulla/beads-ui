/**
 * @import { ActiveRunner, ActiveSwitchSettings } from '../limit-policy-settings.js'
 * @import { BalanceAccount, BalanceCandidate, BalanceReason } from './balance-account.js'
 * @import { CreditLedger } from './codex-switch-candidate.js'
 * @typedef {{reason: BalanceReason, account: string|null, credit_mode: boolean, scope: 'login'|'launch'}} BalanceDecision
 * @typedef {{ok:true, accounts:BalanceAccount[], active_key:string|null}|{ok:false}} BalanceObservation
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { limitPolicySettingsStore } from '../limit-policy-settings.js';
import { getAvailableWorkspaces } from '../registry-watcher.js';
import { balanceEnabled, chooseBalanceAccounts } from './balance-account.js';
import { workspaceIdOf } from './codex-switch-candidate.js';
import { readAttemptDelegationStreams } from './delegation-monitor.js';
import { hubAttemptDirectory, readHubRecord } from './hub-attempt.js';
import { providerTargetScope } from './provider-holds.js';
import { discoverQueueStates } from './queue-state-discovery.js';
import { getWorkerRuntime } from './runtime.js';
import {
  delegationMonitorDir,
  stateHome,
  workspaceSlug
} from './state-paths.js';

/** @type {Map<ActiveRunner, Promise<void>>} */
const operations = new Map();
/** @type {Map<symbol, ActiveRunner|null>} */
const starts = new Map();
/** @type {Map<ActiveRunner, BalanceDecision>} */
const decisions = new Map();
/** @type {Set<() => void>} */
const listeners = new Set();

/**
 * @template T
 * @param {ActiveRunner} runner
 * @param {() => Promise<T>} action
 */
export function withBalanceRunner(runner, action) {
  const result = (operations.get(runner) ?? Promise.resolve()).then(action);
  const tail = result.then(
    () => {},
    () => {}
  );
  operations.set(runner, tail);
  void tail.then(() => {
    if (operations.get(runner) === tail) {
      operations.delete(runner);
    }
  });
  return result;
}

/** @param {ActiveRunner} runner */
export function balanceRunnerPending(runner) {
  return operations.has(runner);
}

/**
 * @param {ActiveRunner|null} runner
 */
export function reserveBalanceStart(runner) {
  const id = Symbol();
  starts.set(id, runner);
  return {
    id,
    /** @param {ActiveRunner} provider */
    setRunner(provider) {
      if (starts.has(id)) {
        starts.set(id, provider);
      }
    },
    release() {
      starts.delete(id);
    }
  };
}

/**
 * @param {ActiveRunner} runner
 * @param {symbol} [ignore]
 */
export function balanceStartPending(runner, ignore) {
  for (const [id, provider] of starts) {
    if (id !== ignore && (provider === null || provider === runner)) {
      return true;
    }
  }
  return false;
}

/**
 * @param {ActiveRunner} runner
 * @param {BalanceDecision} decision
 * @param {BalanceCandidate} [applied]
 * @param {number} [at]
 */
export function reportBalance(runner, decision, applied, at = Date.now()) {
  const selected = applied && !applied.reused;
  if (selected) {
    limitPolicySettingsStore().recordBalanceSelection(runner, {
      account: applied.key,
      at
    });
  }
  if (
    !selected &&
    JSON.stringify(decisions.get(runner)) === JSON.stringify(decision)
  ) {
    return;
  }
  decisions.set(runner, decision);
  for (const listener of listeners) {
    listener();
  }
}

/** @param {() => void} listener */
export function onBalanceStatusChanged(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** @param {ActiveRunner} runner */
export function balanceStatusOf(runner) {
  const last_selection = limitPolicySettingsStore().balanceSelection(runner);
  const decision = decisions.get(runner) ?? null;
  return decision || last_selection ? { decision, last_selection } : null;
}

/** The last boot in epoch ms, or `null` when the host does not tell. */
function lastBootAt() {
  try {
    return Date.now() - os.uptime() * 1000;
  } catch {
    return null;
  }
}

/**
 * No process survives a reboot, so a start before the last boot proves the run
 * has ended. An unknown start or boot time proves nothing.
 *
 * @param {unknown} started_at
 * @param {number|null} boot_at
 */
function endedByReboot(started_at, boot_at) {
  return (
    typeof started_at === 'number' &&
    Number.isFinite(started_at) &&
    boot_at !== null &&
    Number.isFinite(boot_at) &&
    started_at < boot_at
  );
}

/**
 * A missing queue or a missing runner on a starting/running record gives no
 * proof of idleness. An explicit hub exit can leave a recovery card behind.
 *
 * @param {ActiveRunner} runner
 * @param {Array<{key:string, queue:any}>} queues
 * @param {(workspace:string, attempt_id:string) => boolean} exitConfirmed
 * @param {(workspace:string, attempt_id:string, known:unknown) => boolean} [delegationBusy]
 * @param {number|null} [boot_at] - Set only for unregistered state folders;
 * registered workspaces settle their own records.
 */
export function inspectBalanceQueues(
  runner,
  queues,
  exitConfirmed,
  delegationBusy,
  boot_at = null
) {
  let busy = false;
  /** @type {Set<string>} */
  const held = new Set();
  /** @type {Set<string>} */
  const held_credit_workspaces = new Set();
  let runner_held = false;
  let unresolved_hold = false;
  for (const { key, queue } of queues) {
    if (!queue) {
      busy = true;
      continue;
    }
    for (const entry of /** @type {any[]} */ (
      Object.values(queue.interactive_sessions || {})
    )) {
      if (
        (entry.provider === runner || !entry.provider) &&
        !endedByReboot(entry.launched_at, boot_at)
      ) {
        busy = true;
      }
    }
    for (const entry of /** @type {any[]} */ (
      Object.values(queue.attempts || {})
    )) {
      const holds_runtime =
        entry.status === 'running' ||
        ['opening', 'live', 'closing', 'recovery_wait'].includes(
          entry.hub_phase
        );
      if (
        holds_runtime &&
        (entry.runner === runner || !entry.runner) &&
        !endedByReboot(entry.started_at, boot_at) &&
        !exitConfirmed(key, entry.attempt_id)
      ) {
        busy = true;
      }
      if (
        entry.delegation_sessions?.some(
          (/** @type {any} */ session) =>
            session.status === 'running' &&
            session.provider === runner &&
            !endedByReboot(session.started_at, boot_at)
        ) ||
        (holds_runtime &&
          !busy &&
          delegationBusy?.(key, entry.attempt_id, entry.delegation_sessions))
      ) {
        busy = true;
      }
    }
    for (const target of queue.provider_hold?.[runner]?.targets || []) {
      const scope = providerTargetScope(target);
      runner_held ||= scope === 'runner';
      unresolved_hold ||= scope === 'unresolved';
      if (scope === 'account') {
        held.add(target.account);
        const credit_workspace =
          target.limit_kind === 'workspace_credits'
            ? workspaceIdOf(target.account)
            : null;
        if (credit_workspace !== null) {
          held_credit_workspaces.add(credit_workspace);
        }
      }
    }
  }
  return { busy, held, held_credit_workspaces, runner_held, unresolved_hold };
}

/**
 * @param {ActiveRunner} runner
 * @param {string} key
 * @param {string} attempt_id
 * @param {unknown} known
 * @param {string} directory
 * @param {number|null} [boot_at]
 */
function delegatedRunnerBusy(
  runner,
  key,
  attempt_id,
  known,
  directory,
  boot_at = null
) {
  try {
    fs.lstatSync(directory);
  } catch (err) {
    return /** @type {NodeJS.ErrnoException} */ (err).code !== 'ENOENT';
  }
  const scan = readAttemptDelegationStreams(key, attempt_id, {
    directory,
    known_sessions: known
  });
  return (
    scan.warnings.length > 0 ||
    scan.sessions.some(
      (session) =>
        session.provider === runner &&
        session.status === 'running' &&
        !endedByReboot(session.started_at, boot_at)
    )
  );
}

/**
 * @param {ActiveRunner} runner
 * @param {{ boot_at?: number|null }} [options]
 */
export function registeredBalanceOccupancy(runner, options = {}) {
  try {
    const { boot_at = lastBootAt() } = options;
    const runtime = getWorkerRuntime();
    const workspaces = getAvailableWorkspaces({ strict: true }).map((entry) =>
      path.resolve(entry.path)
    );
    const slugs = new Set(workspaces.map(workspaceSlug));
    const durable = discoverQueueStates();
    const from_registry = inspectBalanceQueues(
      runner,
      workspaces.map((key) => ({
        key,
        queue: runtime.queueStore.snapshot(key)
      })),
      (key, attempt_id) =>
        Boolean(
          readHubRecord(
            hubAttemptDirectory(key, attempt_id),
            'exit.json',
            attempt_id
          )
        ),
      (key, attempt_id, known) =>
        runtime.delegationStore
          .get(key, attempt_id)
          .sessions.some(
            (session) =>
              session.provider === runner && session.status === 'running'
          ) ||
        delegatedRunnerBusy(
          runner,
          key,
          attempt_id,
          known,
          delegationMonitorDir(key, attempt_id)
        )
    );
    const from_disk = inspectBalanceQueues(
      runner,
      durable.states
        .filter(
          (entry) => entry.status === 'ok' && !slugs.has(entry.workspace_key)
        )
        .map((entry) => ({ key: entry.workspace_key, queue: entry.raw })),
      (key, attempt_id) => {
        const digest = createHash('sha256').update(attempt_id).digest('hex');
        return Boolean(
          readHubRecord(
            path.join(stateHome(), 'bdui', key, 'hub-attempts', digest),
            'exit.json',
            attempt_id
          )
        );
      },
      (key, attempt_id, known) =>
        delegatedRunnerBusy(
          runner,
          key,
          attempt_id,
          known,
          path.join(
            stateHome(),
            'bdui',
            key,
            'delegation-monitors',
            attempt_id.replace(/[^A-Za-z0-9._-]/g, '_')
          ),
          boot_at
        ),
      boot_at
    );
    return {
      busy: !durable.complete || from_registry.busy || from_disk.busy,
      held: new Set([...from_registry.held, ...from_disk.held]),
      held_credit_workspaces: new Set([
        ...from_registry.held_credit_workspaces,
        ...from_disk.held_credit_workspaces
      ]),
      runner_held: from_registry.runner_held || from_disk.runner_held,
      unresolved_hold:
        from_registry.unresolved_hold || from_disk.unresolved_hold
    };
  } catch {
    return { ...inspectBalanceQueues(runner, [], () => false), busy: true };
  }
}

/**
 * @param {{runner: 'claude'|'codex', settings:()=>ActiveSwitchSettings,
 * observe:()=>BalanceObservation, inspect:()=>ReturnType<typeof inspectBalanceQueues>,
 * acquire:()=>boolean, release:()=>void, apply:(candidate:BalanceCandidate)=>Promise<{ok:boolean}>,
 * credit?:CreditLedger, now?:()=>number}} input
 */
export async function evaluateActiveBalance(input) {
  const { runner } = input;
  if (!balanceEnabled(input.settings())) {
    return;
  }
  await withBalanceRunner(runner, async () => {
    if (!balanceEnabled(input.settings()) || !input.acquire()) {
      return;
    }
    /**
     * @param {BalanceReason} reason
     * @param {BalanceCandidate} [applied]
     */
    function publish(reason, applied) {
      reportBalance(
        runner,
        {
          reason,
          account: applied?.key ?? null,
          credit_mode: applied?.credit_mode ?? false,
          scope: 'login'
        },
        applied,
        input.now?.()
      );
    }
    try {
      const settings = input.settings();
      const observed = input.observe();
      const occupancy = input.inspect();
      if (occupancy.busy || balanceStartPending(runner)) {
        publish('occupied');
        return;
      }
      if (occupancy.runner_held || occupancy.unresolved_hold) {
        publish('held');
        return;
      }
      if (!observed.ok) {
        publish('active_usage_unknown');
        return;
      }
      const outcome = chooseBalanceAccounts({
        runner,
        settings,
        current: observed.active_key,
        accounts: observed.accounts,
        now: input.now?.() ?? Date.now(),
        last: limitPolicySettingsStore().balanceSelection(runner),
        launch: false,
        held: occupancy.held,
        held_credit_workspaces: occupancy.held_credit_workspaces,
        credit: input.credit
      });
      const target = outcome.candidates.find(({ number }) =>
        Number.isInteger(number)
      );
      if (!target) {
        publish(outcome.candidates.length ? 'no_candidate' : outcome.reason);
        return;
      }
      const result = await input.apply(target);
      if (result.ok) {
        publish('lower_weekly_usage', target);
      } else {
        publish('switch_failed');
      }
    } finally {
      input.release();
    }
  });
}
