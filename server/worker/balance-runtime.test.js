import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { removeTempDir } from '../../test/remove-temp-dir.js';
import {
  __resetLimitPolicySettingsForTest,
  limitPolicySettingsStore
} from '../limit-policy-settings.js';
import { evaluateAgyBalance } from './agy-active-account.js';
import {
  balanceStatusOf,
  evaluateActiveBalance,
  inspectBalanceQueues,
  registeredBalanceOccupancy,
  reportBalance,
  reserveBalanceStart,
  withBalanceRunner
} from './balance-runtime.js';
import { ensureDelegationMonitorDir } from './delegation-monitor.js';
import { __resetWorkerRuntimeForTest } from './runtime.js';
import { queueFilePath } from './state-paths.js';

let directory = '';
beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'bdui-balance-'));
  vi.stubEnv('XDG_STATE_HOME', directory);
  __resetLimitPolicySettingsForTest();
});
afterEach(() => {
  __resetLimitPolicySettingsForTest();
  vi.unstubAllEnvs();
  removeTempDir(directory);
});

function harness() {
  const store = limitPolicySettingsStore();
  store.set({
    expected_revision: 0,
    runners: {
      codex: { auto_switch: true, default_account: 'a', accounts: ['b'] }
    }
  });
  const observe = vi.fn(() => ({
    ok: /** @type {const} */ (true),
    active_key: 'a',
    accounts: [
      {
        key: 'a',
        email: 'a',
        number: 1,
        status: 'ok',
        windows: [{ key: '7d', pct: 35, resetsAt: null }]
      },
      {
        key: 'b',
        email: 'b',
        number: 2,
        status: 'ok',
        windows: [{ key: '7d', pct: 10, resetsAt: null }]
      }
    ]
  }));
  const apply = vi.fn(async () => ({ ok: true }));
  const now = () => 10_000;
  /** @type {Parameters<typeof evaluateActiveBalance>[0]} */
  const input = {
    runner: 'codex',
    settings: () => store.runner('codex'),
    observe,
    inspect: () => inspectBalanceQueues('codex', [], () => false),
    acquire: () => true,
    release: () => {},
    apply,
    now
  };
  function enable() {
    store.set({
      expected_revision: 1,
      runners: { codex: { balance_enabled: true } }
    });
  }
  return { store, observe, apply, input, enable };
}

test('judges once when the settings listener enables balancing', async () => {
  const env = harness();
  const passes = /** @type {Promise<void>[]} */ ([]);
  env.store.onChange(() => passes.push(evaluateActiveBalance(env.input)));

  env.enable();
  await Promise.all(passes);

  expect(env.apply).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ key: 'b' })
  );
});

test('defers a global pass when the existing observation expired', async () => {
  const env = harness();
  env.enable();
  const observe = vi.fn(() => ({ ok: /** @type {const} */ (false) }));

  await evaluateActiveBalance({ ...env.input, observe });

  expect(env.apply).not.toHaveBeenCalled();
  expect(balanceStatusOf('codex')?.decision?.reason).toBe(
    'active_usage_unknown'
  );
});

test('blocks a global change while a start is reserved', async () => {
  const env = harness();
  env.enable();
  const start = reserveBalanceStart('codex');
  try {
    await evaluateActiveBalance(env.input);
  } finally {
    start.release();
  }

  expect(env.apply).not.toHaveBeenCalled();
});

test('retries a failed switch without advancing the cooldown', async () => {
  const env = harness();
  env.enable();
  env.apply.mockResolvedValueOnce({ ok: false });

  await evaluateActiveBalance(env.input);
  const failed = env.store.balanceSelection('codex');
  await evaluateActiveBalance(env.input);

  expect(failed).toBeNull();
  expect(env.store.balanceSelection('codex')).toEqual({
    account: 'b',
    at: 10_000
  });
});

test('keeps the original timestamp when a new launch reuses a selection', () => {
  const env = harness();
  env.store.recordBalanceSelection('codex', { account: 'b', at: 1000 });

  reportBalance(
    'codex',
    { reason: 'reuse', account: 'b', credit_mode: false, scope: 'launch' },
    { key: 'b', number: 2, credit_mode: false, reused: true },
    2000
  );

  expect(env.store.balanceSelection('codex')).toEqual({
    account: 'b',
    at: 1000
  });
});

test('blocks an unresolved recovery card for the same runner', () => {
  const queues = [
    {
      key: '/other/repo',
      queue: {
        attempts: {
          pending: {
            attempt_id: 'pending',
            runner: 'codex',
            status: 'running',
            hub_phase: 'recovery_wait'
          }
        }
      }
    }
  ];

  const result = inspectBalanceQueues('codex', queues, () => false);

  expect(result.busy).toBe(true);
});

test('treats a recovery card with a confirmed exit as idle', () => {
  const queues = [
    {
      key: '/other/repo',
      queue: {
        attempts: {
          exited: {
            attempt_id: 'exited',
            runner: 'codex',
            status: 'running',
            hub_phase: 'recovery_wait'
          }
        }
      }
    }
  ];

  const result = inspectBalanceQueues(
    'codex',
    queues,
    (_workspace, id) => id === 'exited'
  );

  expect(result.busy).toBe(false);
});

test('blocks the actual runner of a delegated review in another workspace', () => {
  const queues = [
    {
      key: '/other/repo',
      queue: {
        attempts: {
          parent: {
            attempt_id: 'parent',
            runner: 'claude',
            status: 'running',
            delegation_sessions: [{ provider: 'codex', status: 'running' }]
          }
        }
      }
    }
  ];

  const result = inspectBalanceQueues('codex', queues, () => false);

  expect(result.busy).toBe(true);
});

test('serializes starts on one runner while another runner proceeds', async () => {
  let resolveFirst = () => {};
  const first = new Promise((resolve) => {
    resolveFirst = () => resolve(undefined);
  });
  const events = /** @type {string[]} */ ([]);
  const a = withBalanceRunner('codex', async () => {
    events.push('codex 1 begin');
    await first;
    events.push('codex 1 end');
  });
  const b = withBalanceRunner('codex', async () => {
    events.push('codex 2');
  });

  await withBalanceRunner('claude', async () => {
    events.push('claude');
  });
  resolveFirst();
  await Promise.all([a, b]);

  expect(events).toEqual(['codex 1 begin', 'claude', 'codex 1 end', 'codex 2']);
});

test('treats an agy conversation waiting for input as occupied', () => {
  const queues = [
    {
      key: '/other/repo',
      queue: {
        interactive_sessions: {
          question: { provider: 'agy', turn_state: 'question' }
        }
      }
    }
  ];

  const result = inspectBalanceQueues('agy', queues, () => false);

  expect(result.busy).toBe(true);
});

test('reports why an agy launch keeps the shared login when occupied', async () => {
  const store = limitPolicySettingsStore();
  store.set({
    expected_revision: 0,
    runners: {
      agy: {
        auto_switch: true,
        balance_enabled: true,
        accounts: ['other@example.test']
      }
    }
  });

  await evaluateAgyBalance('gemini-3-pro', { launch: true, busy: () => true });

  expect(balanceStatusOf('agy')).toMatchObject({
    decision: { reason: 'occupied', scope: 'launch' },
    last_selection: null
  });
});

test('checks live delegations before a running parent projects them into its queue', () => {
  const queues = [
    {
      key: '/other/repo',
      queue: {
        attempts: {
          parent: {
            attempt_id: 'parent',
            status: 'running',
            runner: 'claude'
          }
        }
      }
    }
  ];
  const delegationBusy = vi.fn(() => true);

  const result = inspectBalanceQueues(
    'codex',
    queues,
    () => false,
    delegationBusy
  );

  expect(result.busy).toBe(true);
  expect(delegationBusy).toHaveBeenCalledWith(
    '/other/repo',
    'parent',
    undefined
  );
});

describe('occupancy of recorded work around the last boot', () => {
  const WORKSPACE = '/repo/project-a';
  const BOOT_AT = Date.parse('2026-12-04T10:45:02.000Z');
  const BEFORE_BOOT = BOOT_AT - 1;
  const AFTER_BOOT = BOOT_AT + 1;

  beforeEach(() => {
    vi.stubEnv('HOME', directory);
    __resetWorkerRuntimeForTest();
  });
  afterEach(() => {
    __resetWorkerRuntimeForTest();
  });

  /** @param {Record<string, unknown>} queue */
  function writeQueue(queue) {
    const file = queueFilePath(WORKSPACE);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(queue));
  }

  function registerWorkspaceOnDisk() {
    fs.mkdirSync(path.join(directory, '.beads'));
    fs.writeFileSync(
      path.join(directory, '.beads', 'registry.json'),
      JSON.stringify([{ workspace_path: WORKSPACE, database_path: '' }])
    );
  }

  /** @param {Record<string, unknown>} [fields] */
  function runningAttempt(fields = {}) {
    return {
      attempts: {
        'S1-1': {
          attempt_id: 'S1-1',
          bead_id: 'S1',
          repo: '/repo',
          status: 'running',
          ...fields
        }
      }
    };
  }

  /** @param {Record<string, unknown>} [fields] */
  function runningDelegation(fields = {}) {
    return {
      launch_id: 'review-1',
      provider: 'codex',
      role: 'review-consult',
      model: 'gpt-test',
      effort: 'high',
      session_id: 'thread-1',
      turn_id: 'turn-1',
      status: 'running',
      completed_at: null,
      ...fields
    };
  }

  /** @param {number|null} started_at */
  function writeMonitor(started_at) {
    const { dir } = /** @type {{ dir: string }} */ (
      ensureDelegationMonitorDir(WORKSPACE, 'S1-1')
    );
    const line = {
      schema: 'codex-delegation-monitor-v1',
      attempt_id: 'S1-1',
      launch_id: 'review-1',
      provider: 'codex',
      role: 'review-consult',
      model: 'gpt-test',
      thread_id: 'thread-1',
      turn_id: null,
      recorded_at:
        started_at === null ? null : new Date(started_at).toISOString(),
      event: { type: 'session.started' }
    };
    fs.writeFileSync(
      path.join(dir, 'review-1.jsonl'),
      JSON.stringify(line) + '\n',
      { mode: 0o600 }
    );
  }

  test.each(/** @type {const} */ (['claude', 'codex', 'agy']))(
    'treats %s as idle when an unregistered attempt without a runner predates the boot',
    (runner) => {
      writeQueue(runningAttempt({ started_at: BEFORE_BOOT }));

      const result = registeredBalanceOccupancy(runner, { boot_at: BOOT_AT });

      expect(result.busy).toBe(false);
    }
  );

  test('ignores an unregistered conversation window launched before the boot', () => {
    writeQueue({
      interactive_sessions: {
        'S1:session_lane': { provider: 'claude', launched_at: BEFORE_BOOT }
      }
    });

    const result = registeredBalanceOccupancy('claude', { boot_at: BOOT_AT });

    expect(result.busy).toBe(false);
  });

  test('ignores an unregistered stored delegation started before the boot', () => {
    writeQueue(
      runningAttempt({
        runner: 'claude',
        started_at: BEFORE_BOOT,
        delegation_sessions: [runningDelegation({ started_at: BEFORE_BOOT })]
      })
    );

    const result = registeredBalanceOccupancy('codex', { boot_at: BOOT_AT });

    expect(result.busy).toBe(false);
  });

  test('ignores an unregistered monitored delegation started before the boot', () => {
    writeQueue(runningAttempt({ runner: 'claude', started_at: BEFORE_BOOT }));
    writeMonitor(BEFORE_BOOT);

    const result = registeredBalanceOccupancy('codex', { boot_at: BOOT_AT });

    expect(result.busy).toBe(false);
  });

  test.each([
    ['started after the boot', AFTER_BOOT],
    ['has no start time', undefined],
    ['has a non-finite start time', NaN]
  ])(
    'counts a stored delegation of a pre-boot attempt when it %s',
    (_case, started_at) => {
      writeQueue(
        runningAttempt({
          runner: 'claude',
          started_at: BEFORE_BOOT,
          delegation_sessions: [runningDelegation({ started_at })]
        })
      );

      const result = registeredBalanceOccupancy('codex', { boot_at: BOOT_AT });

      expect(result.busy).toBe(true);
    }
  );

  test.each([
    ['started after the boot', AFTER_BOOT],
    ['has no start time', null]
  ])(
    'counts a monitored delegation of a pre-boot attempt when it %s',
    (_case, started_at) => {
      writeQueue(runningAttempt({ runner: 'claude', started_at: BEFORE_BOOT }));
      writeMonitor(started_at);

      const result = registeredBalanceOccupancy('codex', { boot_at: BOOT_AT });

      expect(result.busy).toBe(true);
    }
  );

  test.each([
    ['after the boot', AFTER_BOOT],
    ['exactly at the boot', BOOT_AT],
    ['at an unknown time', undefined],
    ['at a non-numeric time', '1000']
  ])(
    'counts an unregistered attempt without a runner started %s',
    (_case, started_at) => {
      writeQueue(runningAttempt({ started_at }));

      const result = registeredBalanceOccupancy('agy', { boot_at: BOOT_AT });

      expect(result.busy).toBe(true);
    }
  );

  test.each([
    ['after the boot', AFTER_BOOT],
    ['at an unknown time', undefined]
  ])(
    'counts an unregistered conversation window launched %s',
    (_case, launched_at) => {
      writeQueue({
        interactive_sessions: {
          'S1:session_lane': { provider: 'claude', launched_at }
        }
      });

      const result = registeredBalanceOccupancy('claude', {
        boot_at: BOOT_AT
      });

      expect(result.busy).toBe(true);
    }
  );

  test.each([NaN, Infinity])(
    'counts every unregistered attempt when the boot time reads %s',
    (boot_at) => {
      writeQueue(runningAttempt({ started_at: BEFORE_BOOT }));

      const result = registeredBalanceOccupancy('claude', { boot_at });

      expect(result.busy).toBe(true);
    }
  );

  test('counts a pre-boot attempt of a registered workspace for its own runner', () => {
    registerWorkspaceOnDisk();
    writeQueue(runningAttempt({ runner: 'claude', started_at: BEFORE_BOOT }));

    const claude = registeredBalanceOccupancy('claude', { boot_at: BOOT_AT });
    const codex = registeredBalanceOccupancy('codex', { boot_at: BOOT_AT });

    expect([claude.busy, codex.busy]).toEqual([true, false]);
  });

  test('counts a pre-boot monitored delegation of a registered workspace', () => {
    registerWorkspaceOnDisk();
    writeQueue(runningAttempt({ runner: 'claude', started_at: BEFORE_BOOT }));
    writeMonitor(BEFORE_BOOT);

    const codex = registeredBalanceOccupancy('codex', { boot_at: BOOT_AT });
    const agy = registeredBalanceOccupancy('agy', { boot_at: BOOT_AT });

    expect([codex.busy, agy.busy]).toEqual([true, false]);
  });

  test('counts an unreadable unregistered queue file', () => {
    writeQueue({});
    fs.writeFileSync(queueFilePath(WORKSPACE), '{');

    const result = registeredBalanceOccupancy('claude', { boot_at: BOOT_AT });

    expect(result.busy).toBe(true);
  });

  test('keeps an account hold of an unregistered workspace with only pre-boot work', () => {
    writeQueue({
      ...runningAttempt({ runner: 'codex', started_at: BEFORE_BOOT }),
      provider_hold: {
        codex: { targets: [{ kind: 'usage_limit', account: 'held@test' }] }
      }
    });

    const result = registeredBalanceOccupancy('codex', { boot_at: BOOT_AT });

    expect([...result.held]).toEqual(['held@test']);
  });
});
