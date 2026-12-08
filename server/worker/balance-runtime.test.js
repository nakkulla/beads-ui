import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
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
  reportBalance,
  reserveBalanceStart,
  withBalanceRunner
} from './balance-runtime.js';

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
