import express from 'express';
import { EventEmitter } from 'node:events';
import { createServer } from 'node:http';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { createClaudeActiveReturn } from '../claude-active-return.js';
import { createCodexActiveReturn } from '../codex-active-return.js';
import { selectCodexSwitchCandidate } from '../worker/codex-switch-candidate.js';
import {
  __resetSwitchStateForTest,
  acquireSwitchLock,
  createAccountSwitchHandler,
  createAccountSwitchRunner,
  isSwitchInFlight,
  performAccountSwitch,
  recentClaudeSwitch,
  releaseSwitchLock,
  runningBeadsUsingAccount,
  subscribeAccountSwitched
} from './account-switch.js';
import { createAgySwitchHandler } from './agy-account.js';
import { runAgyCredentialChange } from './agy-usage.js';

/**
 * @import { RequestHandler } from 'express'
 * @typedef {EventEmitter & { stdout: PassThrough, stderr: PassThrough, kill: import('vitest').Mock<(signal: NodeJS.Signals) => boolean> }} TestChild
 */

const CLAUDE_ROUTE = '/api/claude-account/switch';
const CODEX_ROUTE = '/api/codex-account/switch';

const account_deps = vi.hoisted(() => ({
  listClaude: vi.fn(),
  listCodex: vi.fn(),
  workspaces: vi.fn(),
  snapshot: vi.fn()
}));

vi.mock('./claude-usage.js', () => ({
  invalidateCache: vi.fn(),
  listAccounts: account_deps.listClaude
}));
vi.mock('./codex-usage.js', () => ({
  invalidateCache: vi.fn(),
  listAccounts: account_deps.listCodex
}));
vi.mock('../registry-watcher.js', () => ({
  getAvailableWorkspaces: account_deps.workspaces
}));
vi.mock('../worker/runtime.js', () => ({
  getWorkerRuntime: () => ({ queueStore: { snapshot: account_deps.snapshot } })
}));

beforeEach(() => {
  vi.resetAllMocks();
  account_deps.listClaude.mockResolvedValue({ ok: true, accounts: [] });
  account_deps.listCodex.mockResolvedValue({ ok: true, accounts: [] });
  account_deps.workspaces.mockReturnValue([]);
});

/**
 * @param {Record<string, unknown>} [overrides]
 */
function switchResult(overrides = {}) {
  return {
    code: 0,
    stdout: '{}',
    stderr: '',
    not_found: false,
    timed_out: false,
    ...overrides
  };
}

/**
 * @param {{ claude?: RequestHandler, codex?: RequestHandler }} handlers
 */
async function startSwitchServer(handlers) {
  const app = express();
  app.use(express.json());
  if (handlers.claude) {
    app.post(CLAUDE_ROUTE, handlers.claude);
  }
  if (handlers.codex) {
    app.post(CODEX_ROUTE, handlers.codex);
  }
  const server = createServer(app);
  await new Promise((resolve) => {
    server.listen({ port: 0, host: '127.0.0.1' }, () => resolve(undefined));
  });
  const address = /** @type {import('node:net').AddressInfo} */ (
    server.address()
  );

  return {
    /**
     * @param {string} route
     * @param {unknown} body
     */
    async post(route, body) {
      const response = await fetch(`http://127.0.0.1:${address.port}${route}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body)
      });
      return { status: response.status, body: await response.json() };
    },
    close: () =>
      new Promise((resolve) => server.close(() => resolve(undefined)))
  };
}

/**
 * @param {(account_number: number) => Promise<any>} runSwitch
 * @param {unknown} body
 * @param {(expected_number?: number) => void} [invalidateUsageCache]
 */
async function requestSwitch(runSwitch, body, invalidateUsageCache) {
  const server = await startSwitchServer({
    claude: createAccountSwitchHandler({
      provider: 'claude',
      runSwitch,
      invalidateUsageCache: invalidateUsageCache || (() => {})
    })
  });

  try {
    return await server.post(CLAUDE_ROUTE, body);
  } finally {
    await server.close();
  }
}

/**
 * @param {(child: TestChild) => void} finish
 */
function spawnedChild(finish) {
  const child = /** @type {TestChild} */ (new EventEmitter());
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = vi.fn(
    (/** @type {NodeJS.Signals} */ signal) => signal === 'SIGKILL'
  );
  queueMicrotask(() => finish(child));
  return child;
}

afterEach(() => {
  __resetSwitchStateForTest();
});

describe('switch request validation', () => {
  test.each([
    ['an empty body', {}],
    ['zero', { number: 0 }],
    ['a negative number', { number: -1 }],
    ['a fractional number', { number: 1.5 }],
    ['a string', { number: '2' }]
  ])('rejects %s with 400', async (_name, body) => {
    const runSwitch = vi.fn();

    const response = await requestSwitch(runSwitch, body);

    expect(response.status).toBe(400);
    expect(response.body).toEqual({ ok: false, error: 'invalid_number' });
    expect(runSwitch).not.toHaveBeenCalled();
  });
});

describe('successful switches', () => {
  test('normalizes a cswap switch payload', async () => {
    const runSwitch = vi.fn().mockResolvedValue(
      switchResult({
        stdout: JSON.stringify({
          schemaVersion: 1,
          switched: true,
          from: { number: 1, email: 'old@example.com' },
          to: { number: 2, email: 'new@example.com' },
          strategy: 'manual',
          reason: null,
          message: 'switched',
          warnings: ['token expires soon', '']
        })
      })
    );

    const response = await requestSwitch(runSwitch, { number: 2 });

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      ok: true,
      switched: true,
      from: { number: 1, email: 'old@example.com' },
      to: { number: 2, email: 'new@example.com' },
      warnings: ['token expires soon']
    });
  });

  test('passes the requested number to the runner', async () => {
    const runSwitch = vi.fn().mockResolvedValue(switchResult());

    await requestSwitch(runSwitch, { number: 3 });

    expect(runSwitch).toHaveBeenCalledWith(3);
  });

  test('reports already-active as a successful unswitched run', async () => {
    const runSwitch = vi.fn().mockResolvedValue(
      switchResult({
        stdout: JSON.stringify({
          switched: false,
          reason: 'already-active',
          from: { number: 2, email: 'user@example.com' },
          to: { number: 2, email: 'user@example.com' }
        })
      })
    );

    const response = await requestSwitch(runSwitch, { number: 2 });

    expect(response.body).toMatchObject({ ok: true, switched: false });
  });

  test('fills missing codex-auth fields with null and an empty list', async () => {
    const runSwitch = vi
      .fn()
      .mockResolvedValue(switchResult({ stdout: JSON.stringify({}) }));

    const response = await requestSwitch(runSwitch, { number: 1 });

    expect(response.body).toEqual({
      ok: true,
      switched: false,
      from: null,
      to: null,
      warnings: []
    });
  });

  test('invalidates the usage cache after a successful switch', async () => {
    const runSwitch = vi.fn().mockResolvedValue(switchResult());
    const invalidateUsageCache = vi.fn();

    await requestSwitch(runSwitch, { number: 2 }, invalidateUsageCache);

    expect(invalidateUsageCache).toHaveBeenCalledTimes(1);
    expect(invalidateUsageCache).toHaveBeenCalledWith(2);
  });

  test('tells switch listeners after the usage cache was dropped', async () => {
    /** @type {string[]} */
    const order = [];
    const runSwitch = vi.fn().mockResolvedValue(switchResult());
    const listener = vi.fn(() => {
      order.push('listener');
    });
    const unsubscribe = subscribeAccountSwitched(listener);

    try {
      await requestSwitch(runSwitch, { number: 2 }, () => {
        order.push('invalidate');
      });
    } finally {
      unsubscribe();
    }

    expect(listener).toHaveBeenCalledExactlyOnceWith('claude');
    expect(order).toEqual(['invalidate', 'listener']);
  });

  test('answers without waiting for a switch listener', async () => {
    const runSwitch = vi.fn().mockResolvedValue(switchResult());
    const unsubscribe = subscribeAccountSwitched(() => new Promise(() => {}));

    try {
      const response = await requestSwitch(runSwitch, { number: 2 });

      expect(response.body).toMatchObject({ ok: true });
    } finally {
      unsubscribe();
    }
  });
});

describe('failed switches', () => {
  test('returns switch_failed for a non-zero exit', async () => {
    const runSwitch = vi.fn().mockResolvedValue(switchResult({ code: 1 }));

    const response = await requestSwitch(runSwitch, { number: 2 });

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ ok: false, error: 'switch_failed' });
  });

  test('returns timeout when the process was killed', async () => {
    const runSwitch = vi
      .fn()
      .mockResolvedValue(switchResult({ code: 124, timed_out: true }));

    const response = await requestSwitch(runSwitch, { number: 2 });

    expect(response.body).toEqual({ ok: false, error: 'timeout' });
  });

  test('returns not_found when the tool is missing', async () => {
    const runSwitch = vi
      .fn()
      .mockResolvedValue(switchResult({ code: 127, not_found: true }));

    const response = await requestSwitch(runSwitch, { number: 2 });

    expect(response.body).toEqual({ ok: false, error: 'not_found' });
  });

  test('returns invalid_output for unparsable stdout', async () => {
    const runSwitch = vi
      .fn()
      .mockResolvedValue(switchResult({ stdout: 'not-json' }));

    const response = await requestSwitch(runSwitch, { number: 2 });

    expect(response.body).toEqual({ ok: false, error: 'invalid_output' });
  });

  test('returns switch_failed when the runner rejects', async () => {
    const runSwitch = vi.fn().mockRejectedValue(new Error('private detail'));

    const response = await requestSwitch(runSwitch, { number: 2 });

    expect(response.body).toEqual({ ok: false, error: 'switch_failed' });
  });

  test('leaves the usage cache untouched on failure', async () => {
    const runSwitch = vi.fn().mockResolvedValue(switchResult({ code: 1 }));
    const invalidateUsageCache = vi.fn();

    await requestSwitch(runSwitch, { number: 2 }, invalidateUsageCache);

    expect(invalidateUsageCache).not.toHaveBeenCalled();
  });

  test('tells no switch listener about a failed switch', async () => {
    const runSwitch = vi.fn().mockResolvedValue(switchResult({ code: 1 }));
    const listener = vi.fn();
    const unsubscribe = subscribeAccountSwitched(listener);

    try {
      await requestSwitch(runSwitch, { number: 2 });
    } finally {
      unsubscribe();
    }

    expect(listener).not.toHaveBeenCalled();
  });
});

describe.each(/** @type {const} */ (['claude', 'codex']))(
  '%s account in use confirmation',
  (provider) => {
    const route = provider === 'claude' ? CLAUDE_ROUTE : CODEX_ROUTE;
    const account_key =
      provider === 'claude' ? 'worker@example.com' : 'worker-key';
    const account_field = `${provider}_account`;
    const listAccounts =
      provider === 'claude' ? account_deps.listClaude : account_deps.listCodex;

    beforeEach(() => {
      listAccounts.mockResolvedValue({
        ok: true,
        accounts: [
          { number: 2, email: 'worker@example.com', key: 'worker-key' }
        ]
      });
      account_deps.workspaces.mockReturnValue([
        { path: '/workspace/one' },
        { path: '/workspace/two' }
      ]);
      account_deps.snapshot.mockImplementation((workspace) => ({
        attempts:
          workspace === '/workspace/one'
            ? {
                a: {
                  bead_id: 'UI-one',
                  status: 'running',
                  [account_field]: account_key
                }
              }
            : {
                b: {
                  bead_id: 'UI-two',
                  status: 'running',
                  [account_field]: account_key
                },
                duplicate: {
                  bead_id: 'UI-one',
                  status: 'running',
                  [account_field]: account_key
                },
                done: {
                  bead_id: 'UI-done',
                  status: 'succeeded',
                  [account_field]: account_key
                },
                other: {
                  bead_id: 'UI-other',
                  status: 'running',
                  [account_field]: 'other-account'
                }
              }
      }));
    });

    /**
     * @param {unknown} body
     */
    async function request(body) {
      const runSwitch = vi.fn().mockResolvedValue(switchResult());
      const invalidateUsageCache = vi.fn();
      const server = await startSwitchServer({
        [provider]: createAccountSwitchHandler({
          provider,
          runSwitch,
          invalidateUsageCache
        })
      });
      try {
        return {
          ...(await server.post(route, body)),
          runSwitch,
          invalidateUsageCache
        };
      } finally {
        await server.close();
      }
    }

    test('returns running Beads across workspaces without switching', async () => {
      const response = await request({ number: 2 });

      expect(response.body).toEqual({
        ok: false,
        error: 'account_in_use',
        in_use: ['UI-one', 'UI-two']
      });
      expect(response.runSwitch).not.toHaveBeenCalled();
      expect(response.invalidateUsageCache).not.toHaveBeenCalled();
    });

    test('switches after explicit confirmation', async () => {
      const response = await request({ number: 2, confirm: true });

      expect(response.body.ok).toBe(true);
      expect(response.runSwitch).toHaveBeenCalledWith(2);
      expect(listAccounts).not.toHaveBeenCalled();
    });

    test('skips in-use confirmation only for a Claude own session login', async () => {
      listAccounts.mockResolvedValue({
        ok: true,
        accounts: [
          {
            number: 2,
            email: 'worker@example.com',
            key: 'worker-key',
            sessionLoginOwn: true
          }
        ]
      });

      const response = await request({ number: 2 });

      if (provider === 'claude') {
        expect(response.body.ok).toBe(true);
        expect(response.runSwitch).toHaveBeenCalledWith(2);
        expect(response.invalidateUsageCache).toHaveBeenCalledOnce();
      } else {
        expect(response.body.error).toBe('account_in_use');
        expect(response.runSwitch).not.toHaveBeenCalled();
      }
    });

    test('keeps in-use confirmation for a shared session login', async () => {
      listAccounts.mockResolvedValue({
        ok: true,
        accounts: [
          {
            number: 2,
            email: 'worker@example.com',
            key: 'worker-key',
            sessionLoginOwn: false
          }
        ]
      });

      const response = await request({ number: 2 });

      expect(response.body.error).toBe('account_in_use');
      expect(response.runSwitch).not.toHaveBeenCalled();
    });

    test.each([false, 'true', 1])(
      'requires boolean true instead of %s',
      async (confirm) => {
        const response = await request({ number: 2, confirm });

        expect(response.body.error).toBe('account_in_use');
        expect(response.runSwitch).not.toHaveBeenCalled();
      }
    );

    test('switches immediately when no running attempt uses the account', async () => {
      account_deps.snapshot.mockReturnValue({
        attempts: {
          done: { status: 'succeeded', [account_field]: account_key },
          other: { status: 'running', [account_field]: 'other-account' }
        }
      });

      const response = await request({ number: 2 });

      expect(response.runSwitch).toHaveBeenCalledWith(2);
    });

    test('switches when the account number cannot be mapped', async () => {
      const response = await request({ number: 3 });

      expect(response.runSwitch).toHaveBeenCalledWith(3);
    });

    test('switches when the account list is unavailable', async () => {
      listAccounts.mockResolvedValue({ ok: false, error: 'unavailable' });

      const response = await request({ number: 2 });

      expect(response.runSwitch).toHaveBeenCalledWith(2);
    });

    test('switches when reading accounts rejects', async () => {
      listAccounts.mockRejectedValue(new Error('unavailable'));

      const response = await request({ number: 2 });

      expect(response.runSwitch).toHaveBeenCalledWith(2);
    });

    test('switches when reading a queue snapshot fails', async () => {
      account_deps.snapshot.mockImplementation(() => {
        throw new Error('unavailable');
      });

      const response = await request({ number: 2 });

      expect(response.runSwitch).toHaveBeenCalledWith(2);
    });

    test('reads the registry and queues leniently for the advisory check', async () => {
      account_deps.workspaces.mockImplementation((options) => {
        if (options?.strict) {
          throw new Error('registry unreadable');
        }
        return [{ path: '/workspace/one' }];
      });

      const response = await request({ number: 2 });

      expect(response.body).toEqual({
        ok: false,
        error: 'account_in_use',
        in_use: ['UI-one']
      });
      expect(account_deps.snapshot).toHaveBeenCalledWith('/workspace/one', {
        strict: false
      });
    });

    test('releases the provider guard after requesting confirmation', async () => {
      await request({ number: 2 });

      const response = await request({ number: 2, confirm: true });

      expect(response.runSwitch).toHaveBeenCalledWith(2);
    });
  }
);

describe('per-provider concurrency', () => {
  test('rejects a second switch of the same provider with 409', async () => {
    /** @type {() => void} */
    let release = () => {};
    const gate = new Promise((resolve) => {
      release = () => resolve(switchResult());
    });
    const runSwitch = vi.fn(() => gate);
    const server = await startSwitchServer({
      claude: createAccountSwitchHandler({
        provider: 'claude',
        runSwitch,
        invalidateUsageCache: () => {}
      })
    });

    try {
      const first = server.post(CLAUDE_ROUTE, { number: 2 });
      await vi.waitFor(() => expect(runSwitch).toHaveBeenCalled());
      const second = await server.post(CLAUDE_ROUTE, { number: 3 });
      release();
      await first;

      expect(second.status).toBe(409);
      expect(second.body).toEqual({ ok: false, error: 'switch_in_flight' });
      expect(runSwitch).toHaveBeenCalledTimes(1);
    } finally {
      await server.close();
    }
  });

  test('allows a codex switch while a claude switch is in flight', async () => {
    /** @type {() => void} */
    let release = () => {};
    const gate = new Promise((resolve) => {
      release = () => resolve(switchResult());
    });
    const runClaudeSwitch = vi.fn(() => gate);
    const runCodexSwitch = vi.fn().mockResolvedValue(switchResult());
    const server = await startSwitchServer({
      claude: createAccountSwitchHandler({
        provider: 'claude',
        runSwitch: runClaudeSwitch,
        invalidateUsageCache: () => {}
      }),
      codex: createAccountSwitchHandler({
        provider: 'codex',
        runSwitch: runCodexSwitch,
        invalidateUsageCache: () => {}
      })
    });

    try {
      const claude = server.post(CLAUDE_ROUTE, { number: 2 });
      await vi.waitFor(() => expect(runClaudeSwitch).toHaveBeenCalled());
      const codex = await server.post(CODEX_ROUTE, { number: 1 });
      release();
      await claude;

      expect(codex.status).toBe(200);
      expect(codex.body).toMatchObject({ ok: true });
    } finally {
      await server.close();
    }
  });

  test('accepts a later switch once the in-flight one settles', async () => {
    const runSwitch = vi.fn().mockResolvedValue(switchResult());

    const first = await requestSwitch(runSwitch, { number: 2 });
    const second = await requestSwitch(runSwitch, { number: 3 });

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
  });
});

describe('switch runner', () => {
  test('spawns switch <number> --json without a shell', async () => {
    const spawn_process = vi.fn(() =>
      spawnedChild((child) => child.emit('close', 0))
    );
    const runSwitch = createAccountSwitchRunner({
      provider: 'claude',
      spawn_process
    });

    await runSwitch(4);

    expect(spawn_process).toHaveBeenCalledWith(
      'cswap',
      ['switch', '4', '--json'],
      { shell: false, windowsHide: true }
    );
  });

  test('falls back to the user-local binary only after ENOENT', async () => {
    const spawn_process = vi
      .fn()
      .mockImplementationOnce(() =>
        spawnedChild((child) =>
          child.emit(
            'error',
            Object.assign(new Error('missing'), { code: 'ENOENT' })
          )
        )
      )
      .mockImplementationOnce(() =>
        spawnedChild((child) => child.emit('close', 0))
      );
    const runSwitch = createAccountSwitchRunner({
      provider: 'codex',
      spawn_process,
      home_dir: '/private/home'
    });

    await runSwitch(2);

    expect(spawn_process).toHaveBeenNthCalledWith(
      2,
      '/private/home/.local/bin/codex-auth',
      ['switch', '2', '--json'],
      { shell: false, windowsHide: true }
    );
  });

  test('kills a switch process after thirty seconds', async () => {
    vi.useFakeTimers();
    const child = spawnedChild(() => {});
    child.kill.mockImplementation(() => child.emit('close', null));
    const spawn_process = vi.fn(() => child);
    const runSwitch = createAccountSwitchRunner({
      provider: 'claude',
      spawn_process
    });

    const pending = runSwitch(1);
    await vi.advanceTimersByTimeAsync(30_000);
    const result = await pending;

    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
    expect(result.timed_out).toBe(true);
    vi.useRealTimers();
  });
});

describe('codex active-account return through the shared switch path', () => {
  const K1 = 'user-1::ws-a';
  const K2 = 'user-2::ws-a';
  const K3 = 'user-3::ws-b';

  /**
   * @param {string} key
   * @param {number} number
   * @param {number} pct
   * @param {boolean} [active]
   */
  function row(key, number, pct, active = false) {
    return {
      key,
      number,
      email: null,
      alias: null,
      plan: null,
      active,
      status: 'ok',
      windows: [{ key: '5h', pct, resetsAt: '2026-10-21T00:00:00.000Z' }],
      fetchedAt: null,
      ageSeconds: null
    };
  }

  /**
   * @param {any[]} accounts
   */
  function listOf(accounts) {
    return {
      ok: /** @type {const} */ (true),
      accounts,
      active_key: accounts.find((account) => account.active)?.key ?? null
    };
  }

  const STALE = listOf([row(K1, 1, 0), row(K2, 2, 0), row(K3, 3, 100, true)]);

  /**
   * @param {{ runSwitch: (account_number: number) => Promise<any>, invalidateUsageCache?: () => void, listAccountsFresh?: () => Promise<any> }} options
   */
  function autoPass(options) {
    const notify = vi.fn();
    const pass = createCodexActiveReturn({
      listAccounts: async () => STALE,
      listAccountsFresh: options.listAccountsFresh ?? (async () => STALE),
      settingsOf: () => ({
        auto_switch: true,
        default_account: null,
        accounts: [K1, K2, K3],
        preempt_5h_pct: null,
        preempt_weekly_pct: null,
        candidate_order: 'listed'
      }),
      listWorkspaces: () => [{ key: '/repos/beads-ui', name: 'beads-ui' }],
      queueSnapshot: () => ({
        provider_hold: {},
        attempts: {}
      }),
      activeAccountOf: () => null,
      acquireLock: acquireSwitchLock,
      releaseLock: releaseSwitchLock,
      isLocked: isSwitchInFlight,
      switchAccount: (account_number) =>
        performAccountSwitch({
          provider: 'codex',
          account_number,
          runSwitch: options.runSwitch,
          invalidateUsageCache: options.invalidateUsageCache ?? (() => {})
        }),
      selectCandidate: selectCodexSwitchCandidate,
      notify,
      setInterval: () => null,
      clearInterval: () => {}
    });
    return { pass, notify };
  }

  test('drops the usage cache and tells switch listeners on an auto switch', async () => {
    /** @type {string[]} */
    const order = [];
    const runSwitch = vi.fn().mockResolvedValue(switchResult());
    const listener = vi.fn(() => {
      order.push('listener');
    });
    const unsubscribe = subscribeAccountSwitched(listener);
    const { pass } = autoPass({
      runSwitch,
      invalidateUsageCache: () => {
        order.push('invalidate');
      }
    });

    try {
      await pass.observe(STALE);
      await vi.waitFor(() => expect(listener).toHaveBeenCalled());
    } finally {
      unsubscribe();
    }

    expect(runSwitch).toHaveBeenCalledExactlyOnceWith(1);
    expect(listener).toHaveBeenCalledExactlyOnceWith('codex');
    expect(order).toEqual(['invalidate', 'listener']);
  });

  test('tells no switch listener and sends no notice after a failed auto switch', async () => {
    const runSwitch = vi.fn().mockResolvedValue(switchResult({ code: 1 }));
    const invalidateUsageCache = vi.fn();
    const listener = vi.fn();
    const unsubscribe = subscribeAccountSwitched(listener);
    const { pass, notify } = autoPass({ runSwitch, invalidateUsageCache });

    try {
      await pass.observe(STALE);
      await new Promise((resolve) => setTimeout(resolve, 0));
    } finally {
      unsubscribe();
    }

    expect(invalidateUsageCache).not.toHaveBeenCalled();
    expect(listener).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
  });

  test('makes no auto switch while a manual switch is in flight', async () => {
    /** @type {() => void} */
    let release = () => {};
    const gate = new Promise((resolve) => {
      release = () => resolve(switchResult());
    });
    const runSwitch = vi.fn(() => gate);
    const listAccountsFresh = vi.fn(async () => STALE);
    const { pass } = autoPass({ runSwitch, listAccountsFresh });
    const server = await startSwitchServer({
      codex: createAccountSwitchHandler({
        provider: 'codex',
        runSwitch,
        invalidateUsageCache: () => {}
      })
    });

    try {
      const manual = server.post(CODEX_ROUTE, { number: 2, confirm: true });
      await vi.waitFor(() => expect(runSwitch).toHaveBeenCalled());
      await pass.observe(STALE);
      release();
      await manual;
    } finally {
      await server.close();
    }

    expect(listAccountsFresh).not.toHaveBeenCalled();
    expect(runSwitch).toHaveBeenCalledExactlyOnceWith(2);
  });

  test('answers 409 to a manual switch while the auto pass holds the lock', async () => {
    /** @type {(value: any) => void} */
    let release_fresh = () => {};
    const listAccountsFresh = vi.fn(
      () => new Promise((resolve) => (release_fresh = resolve))
    );
    const runSwitch = vi.fn().mockResolvedValue(switchResult());
    const { pass } = autoPass({ runSwitch, listAccountsFresh });
    const server = await startSwitchServer({
      codex: createAccountSwitchHandler({
        provider: 'codex',
        runSwitch,
        invalidateUsageCache: () => {}
      })
    });

    /** @type {{ status: number, body: any }} */
    let manual;
    try {
      const auto = pass.observe(STALE);
      await vi.waitFor(() => expect(listAccountsFresh).toHaveBeenCalled());
      manual = await server.post(CODEX_ROUTE, { number: 2, confirm: true });
      release_fresh(STALE);
      await auto;
    } finally {
      await server.close();
    }

    expect(manual.status).toBe(409);
    expect(manual.body).toEqual({ ok: false, error: 'switch_in_flight' });
    expect(runSwitch).toHaveBeenCalledExactlyOnceWith(1);
  });

  test('judges the fresh active account when a manual switch landed first', async () => {
    const runSwitch = vi.fn().mockResolvedValue(switchResult());
    const after_manual = listOf([
      row(K1, 1, 0),
      row(K2, 2, 10, true),
      row(K3, 3, 100)
    ]);
    const { pass, notify } = autoPass({
      runSwitch,
      listAccountsFresh: async () => after_manual
    });
    const server = await startSwitchServer({
      codex: createAccountSwitchHandler({
        provider: 'codex',
        runSwitch,
        invalidateUsageCache: () => {}
      })
    });

    try {
      await server.post(CODEX_ROUTE, { number: 2, confirm: true });
      await pass.observe(STALE);
    } finally {
      await server.close();
    }

    expect(runSwitch).toHaveBeenCalledExactlyOnceWith(2);
    expect(notify).not.toHaveBeenCalled();
    expect(isSwitchInFlight('codex')).toBe(false);
  });
});

describe('recent Claude switch record', () => {
  const SWITCHED = JSON.stringify({
    switched: true,
    from: { number: 3, email: 'three@hanmail.example' },
    to: { number: 4, email: 'four@unist.example' }
  });

  test('records from, to and time after a manual Claude switch', async () => {
    const runSwitch = vi
      .fn()
      .mockResolvedValue(switchResult({ stdout: SWITCHED }));
    const before = Date.now();

    await requestSwitch(runSwitch, { number: 4 });

    const record = recentClaudeSwitch();
    expect(record).toMatchObject({
      from: { number: 3, email: 'three@hanmail.example' },
      to: { number: 4, email: 'four@unist.example' }
    });
    expect(record?.at).toBeGreaterThanOrEqual(before);
    expect(record?.at).toBeLessThanOrEqual(Date.now());
  });

  test('records the switch before the switch listeners hear of it', async () => {
    const runSwitch = vi
      .fn()
      .mockResolvedValue(switchResult({ stdout: SWITCHED }));
    /** @type {any[]} */
    const seen = [];
    const unsubscribe = subscribeAccountSwitched(() => {
      seen.push(recentClaudeSwitch());
    });

    try {
      await requestSwitch(runSwitch, { number: 4 });
      await vi.waitFor(() => expect(seen).toHaveLength(1));
    } finally {
      unsubscribe();
    }

    expect(seen[0]).toMatchObject({ to: { number: 4 } });
  });

  test('records nothing for an unswitched Claude run', async () => {
    const runSwitch = vi.fn().mockResolvedValue(
      switchResult({
        stdout: JSON.stringify({
          switched: false,
          from: { number: 4, email: 'four@unist.example' },
          to: { number: 4, email: 'four@unist.example' }
        })
      })
    );

    await requestSwitch(runSwitch, { number: 4 });

    expect(recentClaudeSwitch()).toBe(null);
  });

  test('records nothing for a failed Claude switch', async () => {
    const runSwitch = vi.fn().mockResolvedValue(switchResult({ code: 1 }));

    await requestSwitch(runSwitch, { number: 4 });

    expect(recentClaudeSwitch()).toBe(null);
  });

  test('records nothing for a Codex switch', async () => {
    const runSwitch = vi
      .fn()
      .mockResolvedValue(switchResult({ stdout: SWITCHED }));

    await performAccountSwitch({
      provider: 'codex',
      account_number: 4,
      runSwitch,
      invalidateUsageCache: () => {}
    });

    expect(recentClaudeSwitch()).toBe(null);
  });

  test('falls back to the requested number when the tool omits the target', async () => {
    const runSwitch = vi.fn().mockResolvedValue(
      switchResult({
        stdout: JSON.stringify({ switched: true, from: { number: 3 } })
      })
    );

    await requestSwitch(runSwitch, { number: 4 });

    expect(recentClaudeSwitch()).toMatchObject({
      from: { number: 3, email: null },
      to: { number: 4, email: null }
    });
  });
});

describe('claude active-account return through the shared switch path', () => {
  const A3 = 'three@hanmail.example';
  const A4 = 'four@unist.example';

  /**
   * @param {string} email
   * @param {number} number
   * @param {number} pct
   * @param {boolean} [active]
   */
  function row(email, number, pct, active = false) {
    return {
      key: email,
      number,
      email,
      alias: null,
      plan: null,
      active,
      sessionLoginOwn: true,
      status: 'ok',
      windows: [
        { key: '5h', pct, resetsAt: '2026-11-07T05:00:00.000Z' },
        { key: '7d', pct: 10, resetsAt: '2026-11-12T00:00:00.000Z' }
      ],
      fetchedAt: null,
      ageSeconds: null
    };
  }

  /**
   * @param {any[]} accounts
   */
  function listOf(accounts) {
    return {
      ok: /** @type {const} */ (true),
      accounts,
      active_key: accounts.find((account) => account.active)?.key ?? null
    };
  }

  const EXHAUSTED = listOf([row(A3, 3, 100, true), row(A4, 4, 0)]);
  const SWITCHED = JSON.stringify({
    switched: true,
    from: { number: 3, email: A3 },
    to: { number: 4, email: A4 }
  });

  /**
   * @param {{ runSwitch: (account_number: number) => Promise<any>, invalidateUsageCache?: (expected_number?: number) => void, listAccountsFresh?: () => Promise<any> }} options
   */
  function autoPass(options) {
    const notify = vi.fn();
    const pass = createClaudeActiveReturn({
      listAccounts: async () => EXHAUSTED,
      listAccountsFresh: options.listAccountsFresh ?? (async () => EXHAUSTED),
      settingsOf: () => ({
        auto_switch: true,
        default_account: null,
        accounts: [A3, A4],
        preempt_5h_pct: null,
        preempt_weekly_pct: null,
        candidate_order: 'listed'
      }),
      listWorkspaces: () => [{ key: '/repos/beads-ui', name: 'beads-ui' }],
      queueSnapshot: () => ({
        provider_hold: {},
        attempts: {}
      }),
      acquireLock: acquireSwitchLock,
      releaseLock: releaseSwitchLock,
      isLocked: isSwitchInFlight,
      switchAccount: (account_number) =>
        performAccountSwitch({
          provider: 'claude',
          account_number,
          runSwitch: options.runSwitch,
          invalidateUsageCache: options.invalidateUsageCache ?? (() => {})
        }),
      notify,
      setInterval: () => null,
      clearInterval: () => {}
    });
    return { pass, notify };
  }

  test('drops the usage cache for the expected account and tells switch listeners', async () => {
    /** @type {string[]} */
    const order = [];
    const runSwitch = vi
      .fn()
      .mockResolvedValue(switchResult({ stdout: SWITCHED }));
    const invalidateUsageCache = vi.fn(() => {
      order.push('invalidate');
    });
    const listener = vi.fn(() => {
      order.push('listener');
    });
    const unsubscribe = subscribeAccountSwitched(listener);
    const { pass, notify } = autoPass({ runSwitch, invalidateUsageCache });

    try {
      await pass.observe(EXHAUSTED);
      await vi.waitFor(() => expect(listener).toHaveBeenCalled());
    } finally {
      unsubscribe();
    }

    expect(runSwitch).toHaveBeenCalledExactlyOnceWith(4);
    expect(invalidateUsageCache).toHaveBeenCalledExactlyOnceWith(4);
    expect(listener).toHaveBeenCalledExactlyOnceWith('claude');
    expect(order).toEqual(['invalidate', 'listener']);
    expect(notify).toHaveBeenCalledExactlyOnceWith(expect.any(String), 'info');
  });

  test('records the auto switch for error attribution', async () => {
    const runSwitch = vi
      .fn()
      .mockResolvedValue(switchResult({ stdout: SWITCHED }));
    const { pass } = autoPass({ runSwitch });

    await pass.observe(EXHAUSTED);

    expect(recentClaudeSwitch()).toMatchObject({
      from: { number: 3, email: A3 },
      to: { number: 4, email: A4 }
    });
  });

  test('tells no switch listener, sends no notice and records nothing after a failed auto switch', async () => {
    const runSwitch = vi.fn().mockResolvedValue(switchResult({ code: 1 }));
    const invalidateUsageCache = vi.fn();
    const listener = vi.fn();
    const unsubscribe = subscribeAccountSwitched(listener);
    const { pass, notify } = autoPass({ runSwitch, invalidateUsageCache });

    try {
      await pass.observe(EXHAUSTED);
      await new Promise((resolve) => setTimeout(resolve, 0));
    } finally {
      unsubscribe();
    }

    expect(invalidateUsageCache).not.toHaveBeenCalled();
    expect(listener).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
    expect(recentClaudeSwitch()).toBe(null);
  });

  test('makes no auto switch while a manual switch is in flight', async () => {
    /** @type {() => void} */
    let release = () => {};
    const gate = new Promise((resolve) => {
      release = () => resolve(switchResult());
    });
    const runSwitch = vi.fn(() => gate);
    const listAccountsFresh = vi.fn(async () => EXHAUSTED);
    const { pass } = autoPass({ runSwitch, listAccountsFresh });
    const server = await startSwitchServer({
      claude: createAccountSwitchHandler({
        provider: 'claude',
        runSwitch,
        invalidateUsageCache: () => {}
      })
    });

    try {
      const manual = server.post(CLAUDE_ROUTE, { number: 4, confirm: true });
      await vi.waitFor(() => expect(runSwitch).toHaveBeenCalled());
      await pass.observe(EXHAUSTED);
      release();
      await manual;
    } finally {
      await server.close();
    }

    expect(listAccountsFresh).not.toHaveBeenCalled();
    expect(runSwitch).toHaveBeenCalledExactlyOnceWith(4);
  });

  test('answers 409 to a manual switch while the auto pass holds the lock', async () => {
    /** @type {(value: any) => void} */
    let release_fresh = () => {};
    const listAccountsFresh = vi.fn(
      () => new Promise((resolve) => (release_fresh = resolve))
    );
    const runSwitch = vi
      .fn()
      .mockResolvedValue(switchResult({ stdout: SWITCHED }));
    const { pass } = autoPass({ runSwitch, listAccountsFresh });
    const server = await startSwitchServer({
      claude: createAccountSwitchHandler({
        provider: 'claude',
        runSwitch,
        invalidateUsageCache: () => {}
      })
    });

    /** @type {{ status: number, body: any }} */
    let manual;
    try {
      const auto = pass.observe(EXHAUSTED);
      await vi.waitFor(() => expect(listAccountsFresh).toHaveBeenCalled());
      manual = await server.post(CLAUDE_ROUTE, { number: 4, confirm: true });
      release_fresh(EXHAUSTED);
      await auto;
    } finally {
      await server.close();
    }

    expect(manual.status).toBe(409);
    expect(manual.body).toEqual({ ok: false, error: 'switch_in_flight' });
    expect(runSwitch).toHaveBeenCalledExactlyOnceWith(4);
  });
});

describe('strict in-use scan for account removal', () => {
  test('returns each running Bead on the account once across workspaces', () => {
    account_deps.workspaces.mockReturnValue([
      { path: '/workspace/one' },
      { path: '/workspace/two' }
    ]);
    account_deps.snapshot.mockImplementation((workspace) => ({
      attempts:
        workspace === '/workspace/one'
          ? { a: { bead_id: 'UI-one', status: 'running', codex_account: 'k' } }
          : {
              b: { bead_id: 'UI-one', status: 'running', codex_account: 'k' },
              c: { bead_id: 'UI-two', status: 'succeeded', codex_account: 'k' }
            }
    }));

    const in_use = runningBeadsUsingAccount('codex', 'k');

    expect(in_use).toEqual(['UI-one']);
  });

  test('throws when a queue snapshot cannot be read', () => {
    account_deps.workspaces.mockReturnValue([{ path: '/workspace/one' }]);
    account_deps.snapshot.mockImplementation(() => {
      throw new Error('unavailable');
    });

    expect(() => runningBeadsUsingAccount('claude', 'a@example.com')).toThrow(
      'unavailable'
    );
  });

  test('reads the registry and every queue strictly', () => {
    account_deps.workspaces.mockReturnValue([{ path: '/workspace/one' }]);
    account_deps.snapshot.mockReturnValue({ attempts: {} });

    runningBeadsUsingAccount('codex', 'k');

    expect(account_deps.workspaces).toHaveBeenCalledWith({ strict: true });
    expect(account_deps.snapshot).toHaveBeenCalledWith('/workspace/one', {
      strict: true
    });
  });

  test('throws when the registry cannot be read', () => {
    account_deps.workspaces.mockImplementation((options) => {
      if (options?.strict) {
        throw new Error('registry unreadable');
      }
      return [];
    });

    expect(() => runningBeadsUsingAccount('codex', 'k')).toThrow(
      'registry unreadable'
    );
  });
});

describe('agy account switch', () => {
  /**
   * @param {{ busy?: boolean, capabilities?: { save: boolean, switch: boolean, remove: boolean }, switched?: any, stale_after?: boolean, unsaved?: boolean }} [options]
   */
  function agySwitchHarness(options = {}) {
    let switched_live = false;
    const listAccounts = vi.fn(async () => ({
      ok: /** @type {const} */ (true),
      capabilities: {
        restore: false,
        ...(options.capabilities || {
          save: true,
          switch: true,
          remove: true
        })
      },
      active_state: options.unsaved
        ? /** @type {const} */ ('unsaved')
        : /** @type {const} */ ('saved'),
      active: options.unsaved ? null : switched_live ? 'spare' : 'main',
      slots: [
        {
          name: 'main',
          account: 'main@gmail.test',
          active: !options.unsaved && !switched_live,
          saved_at: null,
          usage: null,
          usage_at: null
        },
        {
          name: 'spare',
          account: 'spare@gmail.test',
          active: switched_live,
          saved_at: null,
          usage: null,
          usage_at: null
        }
      ]
    }));
    const runSwitch = vi.fn(async () => {
      if (!options.stale_after && options.switched?.ok !== false) {
        switched_live = true;
      }
      return (
        options.switched || {
          ok: true,
          active: 'spare',
          account: 'spare@gmail.test'
        }
      );
    });
    const invalidateModels = vi.fn();
    const invalidateUsage = vi.fn();
    let active = false;
    const change = (/** @type {() => Promise<any>} */ action) =>
      runAgyCredentialChange(action, {
        begin: () => {
          if (active) {
            return false;
          }
          active = true;
          return true;
        },
        end: () => {
          active = false;
        },
        busy: async () => options.busy === true,
        settle: async () => {},
        invalidateModels,
        invalidateUsage
      });
    const clearDeparture = vi.fn();
    const handler = createAgySwitchHandler({
      listAccounts,
      runSwitch,
      change,
      clearDeparture
    });
    /**
     * @param {unknown} body
     */
    async function post(body) {
      /** @type {{ status: number, body: any }} */
      const out = { status: 0, body: undefined };
      const res = {
        status(/** @type {number} */ code) {
          out.status = code;
          return res;
        },
        json(/** @type {unknown} */ payload) {
          out.body = payload;
          return res;
        }
      };
      await handler(
        /** @type {any} */ ({ body }),
        /** @type {any} */ (res),
        () => {}
      );
      return out;
    }
    return {
      post,
      runSwitch,
      invalidateModels,
      invalidateUsage,
      clearDeparture
    };
  }

  test('switches to the slot the row number names and invalidates usage', async () => {
    const h = agySwitchHarness();

    const response = await h.post({ number: 2, key: 'spare' });

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ ok: true, active: 'spare' });
    expect(h.runSwitch).toHaveBeenCalledWith('spare');
    expect(h.clearDeparture).toHaveBeenCalledOnce();
    expect(h.invalidateModels).toHaveBeenCalledOnce();
    expect(h.invalidateUsage).toHaveBeenCalledOnce();
  });

  test('answers busy without switching while an agy run is going', async () => {
    const h = agySwitchHarness({ busy: true });

    const response = await h.post({ number: 2, key: 'spare' });

    expect(response.status).toBe(409);
    expect(response.body).toEqual({ ok: false, error: 'busy' });
    expect(h.runSwitch).not.toHaveBeenCalled();
  });

  test('protects a verified unsaved login from a separate switch', async () => {
    const h = agySwitchHarness({ unsaved: true });

    const response = await h.post({ number: 2, key: 'spare' });

    expect(response.body).toEqual({ ok: false, error: 'active_unsaved' });
    expect(h.runSwitch).not.toHaveBeenCalled();
  });

  test('reports an unconfirmed switch when a fresh list still shows the old slot', async () => {
    const h = agySwitchHarness({ stale_after: true });

    const response = await h.post({ number: 2, key: 'spare' });

    expect(response.body).toEqual({ ok: false, error: 'switch_unverified' });
    expect(h.clearDeparture).not.toHaveBeenCalled();
    expect(h.invalidateUsage).toHaveBeenCalledOnce();
  });

  test('refuses a switch agy-auth does not support', async () => {
    const h = agySwitchHarness({
      capabilities: { save: false, switch: false, remove: false }
    });

    const response = await h.post({ number: 2, key: 'spare' });

    expect(response.body).toEqual({ ok: false, error: 'not_supported' });
    expect(h.runSwitch).not.toHaveBeenCalled();
  });

  test('reports a failed switch without invalidating', async () => {
    const h = agySwitchHarness({
      switched: { ok: false, error: 'switch_failed' }
    });

    const response = await h.post({ number: 2, key: 'spare' });

    expect(response.body).toEqual({ ok: false, error: 'switch_failed' });
    expect(h.invalidateModels).not.toHaveBeenCalled();
  });

  test('answers account_changed for a number no slot holds', async () => {
    const h = agySwitchHarness();

    const response = await h.post({ number: 3, key: 'spare' });

    expect(response.body).toEqual({ ok: false, error: 'account_changed' });
    expect(h.runSwitch).not.toHaveBeenCalled();
  });

  test('answers account_changed when the number now names another slot', async () => {
    const h = agySwitchHarness();

    const response = await h.post({ number: 1, key: 'spare' });

    expect(response.body).toEqual({ ok: false, error: 'account_changed' });
    expect(h.runSwitch).not.toHaveBeenCalled();
  });

  test('refuses a switch that names no slot key', async () => {
    const h = agySwitchHarness();

    const response = await h.post({ number: 2 });

    expect(response.status).toBe(400);
    expect(response.body).toEqual({ ok: false, error: 'invalid_key' });
    expect(h.runSwitch).not.toHaveBeenCalled();
  });
});
