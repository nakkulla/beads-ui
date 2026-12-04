import express from 'express';
import { createServer } from 'node:http';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  __resetCacheForTest,
  createClaudeUsageHandler,
  invalidateCache,
  listAccounts,
  normalizeClaudeUsage,
  resolveCswapPath
} from './claude-usage.js';

/**
 * @param {Record<string, unknown>} [overrides]
 */
function activeAccount(overrides = {}) {
  return {
    active: true,
    email: 'user@example.com',
    usage: {
      fiveHour: { pct: 26, resetsAt: '2026-08-06T03:09:59Z' },
      sevenDay: { pct: 74, resetsAt: '2026-08-09T15:59:59Z' },
      scoped: [{ name: 'Fable', pct: 46, resetsAt: '2026-08-09T16:00:00Z' }]
    },
    usageFetchedAt: '2026-08-06T02:16:46Z',
    usageAgeSeconds: 209,
    ...overrides
  };
}

/**
 * An account row carrying the fields the multi-account card consumes.
 *
 * @param {Record<string, unknown>} [overrides]
 */
function accountRow(overrides = {}) {
  return { ...activeAccount(), number: 1, usageStatus: 'ok', ...overrides };
}

/**
 * @param {Record<string, unknown>} [overrides]
 */
function expiredRow(overrides = {}) {
  return accountRow({
    active: false,
    usageStatus: 'token_expired',
    usage: null,
    usageFetchedAt: null,
    usageAgeSeconds: null,
    ...overrides
  });
}

/**
 * @param {() => Promise<{ code: number, stdout: string, stderr: string }>} runCswap
 * @param {() => number} [now]
 * @param {() => Record<string, { targets: { account: string, detail: string }[] }>} [readProviderHolds]
 */
async function requestUsage(runCswap, now, readProviderHolds) {
  const app = express();
  app.get(
    '/api/claude-usage',
    createClaudeUsageHandler({
      runCswap,
      now: now || (() => Date.now()),
      readProviderHolds
    })
  );
  const server = createServer(app);
  await new Promise((resolve) => {
    server.listen({ port: 0, host: '127.0.0.1' }, () => resolve(undefined));
  });
  const address = /** @type {import('node:net').AddressInfo} */ (
    server.address()
  );

  try {
    const response = await fetch(
      `http://127.0.0.1:${address.port}/api/claude-usage`
    );
    return {
      status: response.status,
      cache_control: response.headers.get('cache-control'),
      body: await response.json()
    };
  } finally {
    await new Promise((resolve) => server.close(() => resolve(undefined)));
  }
}

test('overlays current Claude credential holds on a cached usage response', async () => {
  const accounts = [
    accountRow(),
    accountRow({ number: 2, active: false, email: 'second@example.com' })
  ];
  const run = vi.fn(async () => ({
    code: 0,
    stdout: JSON.stringify({ schemaVersion: 1, accounts }),
    stderr: ''
  }));
  const targets = [
    { account: 'user@example.com', detail: 'credential' },
    { account: 'second@example.com', detail: 'usage_limit' }
  ];
  const readProviderHolds = () => ({ claude: { targets } });

  const held = await requestUsage(run, undefined, readProviderHolds);
  targets.shift();
  const cleared = await requestUsage(run, undefined, readProviderHolds);

  expect(
    held.body.accounts.map((/** @type {any} */ row) => row.loginHeld)
  ).toEqual([true, undefined]);
  expect(
    cleared.body.accounts.map((/** @type {any} */ row) => row.loginHeld)
  ).toEqual([undefined, undefined]);
  expect(held.body.accounts[0].windows).toEqual(
    cleared.body.accounts[0].windows
  );
  expect(run).toHaveBeenCalledTimes(1);
});

test('serves Claude usage when the credential hold store cannot be read', async () => {
  const accounts = [accountRow()];
  const run = async () => ({
    code: 0,
    stdout: JSON.stringify({ schemaVersion: 1, accounts }),
    stderr: ''
  });

  const response = await requestUsage(run, undefined, () => {
    throw new Error('hold store unavailable');
  });

  expect(response.body.accounts[0]).not.toHaveProperty('loginHeld');
});

afterEach(() => {
  __resetCacheForTest();
  vi.useRealTimers();
});

describe('claude usage normalization', () => {
  test('selects the active account and preserves window order', () => {
    const payload = normalizeClaudeUsage({
      schemaVersion: 1,
      activeAccountNumber: 2,
      accounts: [
        { ...activeAccount(), active: false, email: 'old@example.com' },
        activeAccount()
      ]
    });

    expect(payload).toEqual({
      available: true,
      email: 'user@example.com',
      windows: [
        { key: '5h', pct: 26, resetsAt: '2026-08-06T03:09:59Z' },
        { key: '7d', pct: 74, resetsAt: '2026-08-09T15:59:59Z' },
        { key: 'Fable', pct: 46, resetsAt: '2026-08-09T16:00:00Z' }
      ],
      fetchedAt: '2026-08-06T02:16:46Z',
      ageSeconds: 209,
      accounts: []
    });
  });

  test('treats a missing scoped array as no scoped windows', () => {
    const account = activeAccount();
    const usage = /** @type {any} */ (account.usage);
    delete usage.scoped;

    const payload = normalizeClaudeUsage({ accounts: [account] });

    expect(payload).toMatchObject({
      available: true,
      windows: [
        { key: '5h', pct: 26 },
        { key: '7d', pct: 74 }
      ]
    });
  });

  test('keeps the active account on a plan without a seven-day window', () => {
    const account = activeAccount({
      usage: { fiveHour: { pct: 26, resetsAt: '2026-08-06T03:09:59Z' } }
    });

    const payload = normalizeClaudeUsage({ accounts: [account] });

    expect(payload).toMatchObject({
      available: true,
      windows: [{ key: '5h', pct: 26 }]
    });
  });

  test('returns unavailable when the active account reports no window', () => {
    const account = activeAccount({ usage: {} });

    const payload = normalizeClaudeUsage({ accounts: [account] });

    expect(payload).toMatchObject({ available: false });
  });
});

describe('GET /api/claude-usage', () => {
  test('returns a normalized successful response without HTTP caching', async () => {
    const runCswap = vi.fn().mockResolvedValue({
      code: 0,
      stdout: JSON.stringify({ accounts: [activeAccount()] }),
      stderr: ''
    });

    const response = await requestUsage(runCswap);

    expect(response.status).toBe(200);
    expect(response.cache_control).toBe('no-store');
    expect(response.body).toMatchObject({
      available: true,
      email: 'user@example.com',
      windows: [
        { key: '5h', pct: 26 },
        { key: '7d', pct: 74 },
        { key: 'Fable', pct: 46 }
      ]
    });
  });

  test('returns unavailable when cswap cannot be spawned', async () => {
    const runCswap = vi.fn().mockRejectedValue(new Error('spawn ENOENT'));

    const response = await requestUsage(runCswap);

    expect(response.status).toBe(200);
    expect(response.body).toEqual({ available: false });
  });

  test('negative-caches an unavailable response for 30 seconds', async () => {
    const runCswap = vi.fn().mockRejectedValue(new Error('spawn ENOENT'));

    const first = await requestUsage(runCswap);
    const second = await requestUsage(runCswap);

    expect(first.body).toEqual({ available: false });
    expect(second.body).toEqual({ available: false });
    expect(runCswap).toHaveBeenCalledTimes(1);
  });

  test('reuses one spawn until the 30 second TTL expires', async () => {
    let clock = 1_000;
    const now = () => clock;
    const runCswap = vi.fn().mockResolvedValue({
      code: 0,
      stdout: JSON.stringify({ accounts: [activeAccount()] }),
      stderr: ''
    });

    await requestUsage(runCswap, now);
    clock += 29_999;
    await requestUsage(runCswap, now);
    clock += 1;
    await requestUsage(runCswap, now);

    expect(runCswap).toHaveBeenCalledTimes(2);
  });

  test('coalesces concurrent cache misses into one spawn', async () => {
    const result = {
      code: 0,
      stdout: JSON.stringify({ accounts: [activeAccount()] }),
      stderr: ''
    };
    /** @type {() => void} */
    let release = () => {};
    const gate = new Promise((resolve) => {
      release = () => resolve(result);
    });
    const runCswap = vi.fn(() => gate);

    const responses = Promise.all([
      requestUsage(runCswap),
      requestUsage(runCswap),
      requestUsage(runCswap)
    ]);
    await vi.waitFor(() => expect(runCswap).toHaveBeenCalled());
    release();
    await responses;

    expect(runCswap).toHaveBeenCalledTimes(1);
  });
});

describe('claude account rows', () => {
  test.each([
    ['ok', {}],
    ['token_expired', { usageStatus: 'token_expired' }],
    ['no_usage_windows', { usage: {} }]
  ])('preserves an own session login on a %s row', (status, overrides) => {
    const account = accountRow({ ...overrides, sessionLogin: 'own' });

    const payload = normalizeClaudeUsage({ accounts: [account] });

    expect(payload.accounts).toMatchObject([{ status, sessionLoginOwn: true }]);
  });

  test.each([undefined, 'shared', 'OWN', true, null])(
    'treats sessionLogin %s as a shared login',
    (session_login) => {
      const account = accountRow({ sessionLogin: session_login });

      const payload = normalizeClaudeUsage({ accounts: [account] });

      expect(payload.accounts).toMatchObject([{ sessionLoginOwn: false }]);
    }
  );

  test('lists the active account first and then ascending numbers', () => {
    const payload = normalizeClaudeUsage({
      accounts: [
        accountRow({ number: 3, active: false, email: 'c@example.com' }),
        accountRow({ number: 2, active: true, email: 'b@example.com' }),
        accountRow({ number: 1, active: false, email: 'a@example.com' })
      ]
    });

    expect(payload).toMatchObject({
      accounts: [{ number: 2 }, { number: 1 }, { number: 3 }]
    });
  });

  test('passes the cswap usageStatus through unchanged', () => {
    const payload = normalizeClaudeUsage({
      accounts: [accountRow(), expiredRow({ number: 2 })]
    });

    expect(payload).toMatchObject({
      accounts: [{ status: 'ok' }, { status: 'token_expired' }]
    });
  });

  test('empties windows and timestamps on a row that is not ok', () => {
    const payload = normalizeClaudeUsage({
      accounts: [expiredRow({ number: 2, alias: 'work' })]
    });

    expect(payload).toMatchObject({
      accounts: [
        {
          number: 2,
          alias: 'work',
          plan: null,
          windows: [],
          fetchedAt: null,
          ageSeconds: null
        }
      ]
    });
  });

  test('drops only the malformed row and keeps the rest', () => {
    const broken = accountRow({ number: 2, active: false, usage: null });

    const payload = normalizeClaudeUsage({
      accounts: [accountRow(), broken, accountRow({ number: 7, active: false })]
    });

    expect(payload).toMatchObject({
      accounts: [{ number: 1 }, { number: 7 }]
    });
  });

  test('keeps a five-hour-only account row', () => {
    const team = accountRow({
      number: 4,
      active: false,
      email: 'team@example.com',
      usage: { fiveHour: { pct: 31, resetsAt: '2026-09-02T08:00:00Z' } }
    });

    const payload = normalizeClaudeUsage({ accounts: [accountRow(), team] });

    const accounts = payload.accounts || [];
    expect(accounts).toHaveLength(2);
    expect(accounts[1]).toMatchObject({
      number: 4,
      email: 'team@example.com',
      status: 'ok',
      windows: [{ key: '5h', pct: 31, resetsAt: '2026-09-02T08:00:00Z' }]
    });
  });

  test('keeps a windowless ok row and states the reason in status', () => {
    const windowless = accountRow({
      number: 5,
      active: false,
      email: 'empty@example.com',
      usage: {}
    });

    const payload = normalizeClaudeUsage({
      accounts: [accountRow(), windowless]
    });

    const accounts = payload.accounts || [];
    expect(accounts[1]).toMatchObject({
      number: 5,
      status: 'no_usage_windows',
      windows: []
    });
  });

  test('keeps an unused window without resetsAt as a null reset', () => {
    const unused = accountRow({
      number: 3,
      active: false,
      usage: {
        fiveHour: { pct: 0 },
        sevenDay: { pct: 18, resetsAt: '2026-08-25T10:59:59Z' }
      }
    });

    const payload = normalizeClaudeUsage({ accounts: [accountRow(), unused] });

    const accounts = payload.accounts || [];
    expect(accounts).toHaveLength(2);
    expect(accounts[1]).toMatchObject({
      number: 3,
      status: 'ok',
      windows: [
        { key: '5h', pct: 0, resetsAt: null },
        { key: '7d', pct: 18, resetsAt: '2026-08-25T10:59:59Z' }
      ]
    });
  });

  test('returns account rows even when the active account is unavailable', () => {
    const payload = normalizeClaudeUsage({
      accounts: [expiredRow({ number: 1, active: true })]
    });

    expect(payload).toEqual({
      available: false,
      accounts: [
        {
          key: 'user@example.com',
          number: 1,
          email: 'user@example.com',
          alias: null,
          plan: null,
          active: true,
          sessionLoginOwn: false,
          status: 'token_expired',
          windows: [],
          fetchedAt: null,
          ageSeconds: null,
          loginExpiresAt: null
        }
      ]
    });
  });

  test.each([
    ['ok', {}],
    ['token_expired', { usageStatus: 'token_expired' }],
    ['no_usage_windows', { usage: {} }]
  ])('passes the login expiry through on a %s row', (status, overrides) => {
    const account = accountRow({
      ...overrides,
      loginExpiresAt: '2026-11-23T20:20:56Z'
    });

    const payload = normalizeClaudeUsage({ accounts: [account] });

    expect(payload.accounts).toMatchObject([
      { status, loginExpiresAt: '2026-11-23T20:20:56Z' }
    ]);
  });

  test.each([
    undefined,
    null,
    '',
    'not-a-date',
    1795409184373,
    '2026-02-29T00:00:00Z',
    '2026-11-23'
  ])('reports a null login expiry for %s', (login_expires_at) => {
    const account = accountRow({ loginExpiresAt: login_expires_at });

    const payload = normalizeClaudeUsage({ accounts: [account] });

    expect(payload.accounts).toMatchObject([
      { status: 'ok', loginExpiresAt: null }
    ]);
  });

  test('reports the top level unavailable when the active status is not ok', () => {
    const expired_active = accountRow({
      active: true,
      usageStatus: 'token_expired'
    });

    const result = normalizeClaudeUsage({ accounts: [expired_active] });

    expect(result.available).toBe(false);
  });
});

describe('claude usage cache invalidation', () => {
  test('runs a new process for a GET that arrives after invalidation', async () => {
    const runCswap = vi.fn().mockResolvedValue({
      code: 0,
      stdout: JSON.stringify({ accounts: [activeAccount()] }),
      stderr: ''
    });

    await requestUsage(runCswap);
    invalidateCache();
    await requestUsage(runCswap);

    expect(runCswap).toHaveBeenCalledTimes(2);
  });

  test('never caches a lookup that started before invalidation', async () => {
    /** @type {() => void} */
    let release = () => {};
    const gate = new Promise((resolve) => {
      release = () =>
        resolve({
          code: 0,
          stdout: JSON.stringify({ accounts: [activeAccount()] }),
          stderr: ''
        });
    });
    const runCswap = vi
      .fn()
      .mockReturnValueOnce(gate)
      .mockResolvedValue({
        code: 0,
        stdout: JSON.stringify({ accounts: [activeAccount()] }),
        stderr: ''
      });

    const pending = requestUsage(runCswap);
    await vi.waitFor(() => expect(runCswap).toHaveBeenCalled());
    invalidateCache();
    release();
    await pending;
    await requestUsage(runCswap);

    expect(runCswap).toHaveBeenCalledTimes(2);
  });

  test('does not hand the pre-invalidation result to a later GET', async () => {
    /** @type {() => void} */
    let release = () => {};
    const gate = new Promise((resolve) => {
      release = () =>
        resolve({
          code: 0,
          stdout: JSON.stringify({
            accounts: [activeAccount({ email: 'old@example.com' })]
          }),
          stderr: ''
        });
    });
    const runCswap = vi
      .fn()
      .mockReturnValueOnce(gate)
      .mockResolvedValue({
        code: 0,
        stdout: JSON.stringify({
          accounts: [activeAccount({ email: 'new@example.com' })]
        }),
        stderr: ''
      });

    const pending = requestUsage(runCswap);
    await vi.waitFor(() => expect(runCswap).toHaveBeenCalled());
    invalidateCache();
    const second = await requestUsage(runCswap);
    release();
    await pending;

    expect(second.body).toMatchObject({ email: 'new@example.com' });
  });
});

describe('claude usage switch target', () => {
  /**
   * @param {number} number
   */
  function usageResult(number) {
    return {
      code: 0,
      stdout: JSON.stringify({
        accounts: [
          accountRow({ number, email: `account-${number}@example.com` })
        ]
      }),
      stderr: ''
    };
  }

  test('waits for the switch target before sharing and caching usage', async () => {
    vi.useFakeTimers();
    const runCswap = vi
      .fn()
      .mockResolvedValueOnce(usageResult(1))
      .mockResolvedValue(usageResult(2));
    invalidateCache(2);
    const settled = vi.fn();

    const pending = listAccounts({ runCswap }).then(settled);
    const concurrent = listAccounts({ runCswap });
    await vi.advanceTimersByTimeAsync(1_999);

    expect(settled).not.toHaveBeenCalled();
    expect(runCswap).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await pending;
    expect(await concurrent).toMatchObject({
      active_key: 'account-2@example.com'
    });
    expect(await listAccounts({ runCswap })).toMatchObject({
      active_key: 'account-2@example.com'
    });
    expect(runCswap).toHaveBeenCalledTimes(2);
  });

  test('returns the last result after 15 switch target retries', async () => {
    vi.useFakeTimers();
    const runCswap = vi.fn().mockResolvedValue(usageResult(1));
    invalidateCache(2);
    const settled = vi.fn();

    const pending = listAccounts({ runCswap }).then(settled);
    await vi.advanceTimersByTimeAsync(29_999);

    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await pending;
    expect(settled).toHaveBeenCalledWith(
      expect.objectContaining({ active_key: 'account-1@example.com' })
    );
    expect(runCswap).toHaveBeenCalledTimes(16);
    await vi.advanceTimersByTimeAsync(30_000);
    await listAccounts({ runCswap });
    expect(runCswap).toHaveBeenCalledTimes(17);
  });

  test.each([
    { code: 1, stdout: '', stderr: 'failed' },
    { code: 0, stdout: 'invalid JSON', stderr: '' }
  ])(
    'returns a failed switch target lookup without retrying: %j',
    async (failure) => {
      vi.useFakeTimers();
      const runCswap = vi.fn().mockResolvedValue(failure);
      invalidateCache(2);

      const result = await listAccounts({ runCswap });
      await vi.advanceTimersByTimeAsync(30_000);

      expect(result).toEqual({
        ok: false,
        error: 'claude_account_list_unavailable'
      });
      expect(runCswap).toHaveBeenCalledTimes(1);
    }
  );

  test('stops an obsolete switch target retry without replacing a newer cache', async () => {
    vi.useFakeTimers();
    const runCswap = vi
      .fn()
      .mockResolvedValueOnce(usageResult(1))
      .mockResolvedValue(usageResult(3));
    invalidateCache(2);

    const obsolete = listAccounts({ runCswap });
    await vi.advanceTimersByTimeAsync(1);
    invalidateCache(3);
    const current = await listAccounts({ runCswap });
    await vi.advanceTimersByTimeAsync(2_000);
    await obsolete;

    expect(current).toMatchObject({ active_key: 'account-3@example.com' });
    expect(await listAccounts({ runCswap })).toEqual(current);
    expect(runCswap).toHaveBeenCalledTimes(2);
  });
});

describe('cswap path resolution', () => {
  test('skips an executable PATH entry that is not a regular file', () => {
    const result = resolveCswapPath({
      path_env: '/dir:/bin',
      home_dir: '/home/user',
      access: () => undefined,
      stat: (candidate) => ({ isFile: () => candidate === '/bin/cswap' })
    });

    expect(result).toEqual('/bin/cswap');
  });

  test('returns null when no candidate is an executable file', () => {
    const result = resolveCswapPath({
      path_env: '/dir',
      home_dir: '/home/user',
      access: () => undefined,
      stat: () => ({ isFile: () => false })
    });

    expect(result).toEqual(null);
  });
});

describe('claude account listing', () => {
  test('returns normalized keys and the active key', async () => {
    const runCswap = vi.fn().mockResolvedValue({
      code: 0,
      stdout: JSON.stringify({
        accounts: [
          accountRow({ active: false, email: 'old@example.com' }),
          accountRow({
            number: 2,
            email: 'active@example.com',
            sessionLogin: 'own'
          })
        ]
      }),
      stderr: ''
    });

    const result = await listAccounts({ runCswap });

    expect(result).toMatchObject({
      ok: true,
      active_key: 'active@example.com',
      accounts: [
        { key: 'active@example.com', sessionLoginOwn: true },
        { key: 'old@example.com', sessionLoginOwn: false }
      ]
    });
  });

  test('returns a successful empty list when every row is unusable', async () => {
    const runCswap = vi.fn().mockResolvedValue({
      code: 0,
      stdout: JSON.stringify({ accounts: [{ number: 'nope' }] }),
      stderr: ''
    });

    const result = await listAccounts({ runCswap });

    expect(result).toEqual({ ok: true, accounts: [], active_key: null });
  });

  test('returns an error when cswap fails', async () => {
    const runCswap = vi.fn().mockResolvedValue({
      code: 1,
      stdout: '',
      stderr: 'failed'
    });

    const result = await listAccounts({ runCswap });

    expect(result).toEqual({
      ok: false,
      error: 'claude_account_list_unavailable'
    });
  });
});
