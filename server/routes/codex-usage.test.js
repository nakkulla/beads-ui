import express from 'express';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { codexAccountAuthFile } from '../worker/codex-account-home.js';
import {
  __resetCacheForTest,
  createCodexAuthRunner,
  createCodexUsageHandler,
  invalidateCache,
  listAccounts,
  listAccountsFresh,
  normalizeCodexUsage,
  peekCodexAccounts,
  subscribeCreditObservations
} from './codex-usage.js';

test('peeks valid usage and lets it expire without starting another lookup', async () => {
  const clock = 1_786_334_358_000;
  const runCodexAuth = vi.fn().mockResolvedValue({
    code: 0,
    stdout: JSON.stringify(usageSnapshot()),
    stderr: ''
  });
  await listAccounts({ runCodexAuth, now: () => clock });

  const valid = peekCodexAccounts(() => clock + 179_999);
  const expired = peekCodexAccounts(() => clock + 180_000);

  expect(valid.ok).toBe(true);
  expect(expired.ok).toBe(false);
  expect(runCodexAuth).toHaveBeenCalledTimes(1);
});

/**
 * @typedef {EventEmitter & { stdout: PassThrough, stderr: PassThrough, kill: import('vitest').Mock<(signal: NodeJS.Signals) => boolean> }} TestChild
 */

/**
 * @param {Record<string, unknown>} [overrides]
 */
function usageSnapshot(overrides = {}) {
  return {
    schema_version: 1,
    command: 'list',
    active_account_key: 'active-account',
    accounts: [
      {
        account_key: 'inactive-account',
        usage: { source: 'none' }
      },
      {
        account_key: 'active-account',
        email: 'private@example.com',
        credits: 42,
        usage: {
          source: 'api',
          updated_at: 1_786_334_358,
          primary: {
            used_percent: 26,
            window_minutes: 300,
            resets_at: 1_786_344_000
          },
          secondary: {
            used_percent: 74,
            window_minutes: 10_080,
            resets_at: 1_786_852_800
          },
          refresh: { status: 'ok', error: 'private detail' }
        }
      }
    ],
    ...overrides
  };
}

/**
 * An account row carrying the fields the multi-account card consumes.
 *
 * @param {Record<string, unknown>} [overrides]
 */
function accountRow(overrides = {}) {
  return {
    number: 1,
    account_key: 'account-1',
    email: 'user@example.com',
    alias: null,
    plan: 'pro',
    usage: {
      source: 'api',
      updated_at: 1_786_334_358,
      primary: {
        used_percent: 26,
        window_minutes: 300,
        resets_at: 1_786_344_000
      }
    },
    ...overrides
  };
}

/**
 * @param {unknown[]} accounts
 * @param {string} [active_account_key]
 */
function listSnapshot(accounts, active_account_key = 'account-1') {
  return {
    schema_version: 1,
    command: 'list',
    active_account_key,
    accounts
  };
}

/**
 * @param {() => Promise<{ code: number, stdout: string, stderr: string }>} runCodexAuth
 * @param {() => number} [now]
 * @param {() => Record<string, { targets: { account: string, detail: string }[] }>} [readProviderHolds]
 * @param {string} [codex_root]
 */
async function requestUsage(runCodexAuth, now, readProviderHolds, codex_root) {
  const app = express();
  app.get(
    '/api/codex-usage',
    createCodexUsageHandler({
      runCodexAuth,
      now: now || (() => 1_786_334_400_000),
      readProviderHolds,
      codex_root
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
      `http://127.0.0.1:${address.port}/api/codex-usage`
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

test('adds only dated login evidence to the display response for an unknown plan', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'usage-plan-'));
  const key = 'user::ws';
  const row = accountRow({ account_key: key, plan: ' UNKNOWN ' });
  const run = vi.fn(async () => ({
    code: 0,
    stdout: JSON.stringify(listSnapshot([row], key)),
    stderr: ''
  }));
  const claims = {
    iat: 1_700_000_000,
    exp: 1_700_000_100,
    'https://api.openai.com/auth': {
      chatgpt_user_id: 'user',
      chatgpt_account_id: 'ws',
      chatgpt_plan_type: 'self_serve_business_prolite'
    }
  };
  const id_token = `e30.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.sig`;
  try {
    await fs.mkdir(path.join(root, 'accounts'));
    await fs.writeFile(
      codexAccountAuthFile(root, key),
      JSON.stringify({ tokens: { id_token, access_token: 'private' } })
    );

    const { body } = await requestUsage(run, undefined, () => ({}), root);

    expect(body.accounts[0]).toEqual({
      ...normalizeCodexUsage(listSnapshot([row], key), () => 1_786_334_400_000)
        .accounts?.[0],
      plan: null,
      lastPlan: {
        value: 'self_serve_business_prolite',
        observedAt: '2023-11-14T22:13:20.000Z'
      }
    });
    expect(
      await listAccounts({ runCodexAuth: run, now: () => 1_786_334_400_000 })
    ).toMatchObject({ accounts: [{ plan: ' UNKNOWN ' }] });
    expect(run).toHaveBeenCalledTimes(1);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('overlays current Codex credential holds on a cached usage response', async () => {
  const accounts = [
    accountRow(),
    accountRow({
      number: 2,
      active: false,
      account_key: 'account-2',
      email: 'second@example.com'
    })
  ];
  const run = vi.fn(async () => ({
    code: 0,
    stdout: JSON.stringify(listSnapshot(accounts)),
    stderr: ''
  }));
  const targets = [
    { account: 'account-1', detail: 'credential' },
    { account: 'second@example.com', detail: 'usage_limit' }
  ];
  const readProviderHolds = () => ({ codex: { targets } });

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

test('serves Codex usage when the credential hold store cannot be read', async () => {
  const accounts = [accountRow()];
  const run = async () => ({
    code: 0,
    stdout: JSON.stringify(listSnapshot(accounts)),
    stderr: ''
  });

  const response = await requestUsage(run, undefined, () => {
    throw new Error('hold store unavailable');
  });

  expect(response.body.accounts[0]).not.toHaveProperty('loginHeld');
});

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
  __resetCacheForTest();
  vi.useRealTimers();
});

describe('codex usage normalization', () => {
  test('maps reversed windows by reported duration', () => {
    const snapshot = usageSnapshot();
    const usage = /** @type {any} */ (snapshot.accounts[1]).usage;
    [usage.primary, usage.secondary] = [usage.secondary, usage.primary];

    const payload = normalizeCodexUsage(snapshot, () => 1_786_334_400_000);

    expect(payload.available && payload.windows.map(({ key }) => key)).toEqual([
      '7d',
      '5h'
    ]);
  });

  test('selects the active account and normalizes windows', () => {
    const payload = normalizeCodexUsage(
      usageSnapshot(),
      () => 1_786_334_400_000
    );

    expect(payload).toEqual({
      available: true,
      provider: 'codex',
      windows: [
        {
          key: '5h',
          pct: 26,
          resetsAt: new Date(1_786_344_000_000).toISOString()
        },
        {
          key: '7d',
          pct: 74,
          resetsAt: new Date(1_786_852_800_000).toISOString()
        }
      ],
      fetchedAt: new Date(1_786_334_358_000).toISOString(),
      ageSeconds: 42,
      accounts: []
    });
  });

  test('shows a valid cached snapshot after refresh failure', () => {
    const snapshot = usageSnapshot();
    const account = /** @type {any} */ (snapshot.accounts[1]);
    account.usage.source = 'cache';
    account.usage.refresh = { status: 'error', error: 'private detail' };

    const payload = normalizeCodexUsage(snapshot, () => 1_786_334_400_000);

    expect(payload).toMatchObject({ available: true, provider: 'codex' });
  });

  test('hides the active summary after an HTTP 401 refresh', () => {
    const row = accountRow({
      usage: {
        ...accountRow().usage,
        source: 'cache',
        refresh: { status: 'http_error', http_status: 401 }
      }
    });

    const payload = normalizeCodexUsage(listSnapshot([row]));

    expect(payload).toEqual({
      available: false,
      accounts: [expect.objectContaining({ key: 'account-1', active: true })]
    });
  });

  test('clamps negative snapshot age to zero', () => {
    const payload = normalizeCodexUsage(
      usageSnapshot(),
      () => 1_786_334_000_000
    );

    expect(payload).toMatchObject({ ageSeconds: 0 });
  });

  test.each([
    // A rejected ROOT never parses a list, so it carries no `accounts`; a
    // parsed list that yields no usable row carries an empty one.
    ['unknown schema', { schema_version: 2 }, { available: false }],
    ['wrong command', { command: 'status' }, { available: false }],
    [
      'missing active account',
      { active_account_key: 'missing' },
      { available: false, accounts: [] }
    ]
  ])('returns unavailable for %s', (_name, overrides, expected) => {
    const payload = normalizeCodexUsage(usageSnapshot(overrides));

    expect(payload).toEqual(expected);
  });

  test.each([
    ['none source', { source: 'none' }],
    ['missing primary', { primary: undefined }],
    [
      'invalid percent',
      {
        primary: {
          used_percent: 101,
          window_minutes: 300,
          resets_at: 1_786_344_000
        }
      }
    ],
    [
      'invalid epoch',
      { primary: { used_percent: 26, window_minutes: 300, resets_at: -1 } }
    ]
  ])('returns unavailable for %s', (_name, usage_overrides) => {
    const snapshot = usageSnapshot();
    const account = /** @type {any} */ (snapshot.accounts[1]);
    account.usage = { ...account.usage, ...usage_overrides };

    const payload = normalizeCodexUsage(snapshot);

    expect(payload).toEqual({ available: false, accounts: [] });
  });

  test('omits identity, credits and refresh errors from the response', () => {
    const payload = normalizeCodexUsage(
      usageSnapshot(),
      () => 1_786_334_400_000
    );

    expect(payload).toEqual({
      available: true,
      provider: 'codex',
      windows: [
        {
          key: '5h',
          pct: 26,
          resetsAt: new Date(1_786_344_000_000).toISOString()
        },
        {
          key: '7d',
          pct: 74,
          resetsAt: new Date(1_786_852_800_000).toISOString()
        }
      ],
      fetchedAt: new Date(1_786_334_358_000).toISOString(),
      ageSeconds: 42,
      accounts: []
    });
  });
});

describe('codex-auth runner', () => {
  test('spawns list --json without a shell', async () => {
    const spawn_process = vi.fn(() =>
      spawnedChild((child) => child.emit('close', 0))
    );
    const runCodexAuth = createCodexAuthRunner({ spawn_process });

    await runCodexAuth();

    expect(spawn_process).toHaveBeenCalledWith(
      'codex-auth',
      ['list', '--json'],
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
    const runCodexAuth = createCodexAuthRunner({
      spawn_process,
      home_dir: '/private/home'
    });

    await runCodexAuth();

    expect(spawn_process).toHaveBeenNthCalledWith(
      2,
      '/private/home/.local/bin/codex-auth',
      ['list', '--json'],
      { shell: false, windowsHide: true }
    );
  });

  test('kills a process after ten seconds', async () => {
    vi.useFakeTimers();
    const child = spawnedChild(() => {});
    child.kill.mockImplementation(() => child.emit('close', null));
    const spawn_process = vi.fn(() => child);
    const runCodexAuth = createCodexAuthRunner({ spawn_process });

    const pending = runCodexAuth();
    await vi.advanceTimersByTimeAsync(10_000);
    const result = await pending;

    expect(child.kill).toHaveBeenCalledWith('SIGKILL');
    expect(result.code).toBe(124);
  });
});

describe('GET /api/codex-usage', () => {
  test('returns a normalized response without HTTP caching', async () => {
    const runCodexAuth = vi.fn().mockResolvedValue({
      code: 0,
      stdout: JSON.stringify(usageSnapshot()),
      stderr: ''
    });

    const response = await requestUsage(runCodexAuth);

    expect(response.status).toBe(200);
    expect(response.cache_control).toBe('no-store');
    expect(response.body).toMatchObject({ available: true, provider: 'codex' });
  });

  test('returns unavailable for invalid JSON', async () => {
    const runCodexAuth = vi.fn().mockResolvedValue({
      code: 0,
      stdout: 'not-json',
      stderr: 'private detail'
    });

    const response = await requestUsage(runCodexAuth);

    expect(response.body).toEqual({ available: false });
  });

  test('returns unavailable for a non-zero process exit', async () => {
    const runCodexAuth = vi.fn().mockResolvedValue({
      code: 1,
      stdout: JSON.stringify(usageSnapshot()),
      stderr: 'private detail'
    });

    const response = await requestUsage(runCodexAuth);

    expect(response.body).toEqual({ available: false });
  });

  test('negative-caches unavailable responses for 180 seconds', async () => {
    let clock = 1_786_334_400_000;
    const now = () => clock;
    const runCodexAuth = vi.fn().mockRejectedValue(new Error('private detail'));

    await requestUsage(runCodexAuth, now);
    clock += 179_999;
    await requestUsage(runCodexAuth, now);
    clock += 1;
    await requestUsage(runCodexAuth, now);

    expect(runCodexAuth).toHaveBeenCalledTimes(2);
  });

  test('refreshes the positive cache after 180 seconds', async () => {
    let clock = 1_786_334_400_000;
    const now = () => clock;
    const runCodexAuth = vi.fn().mockResolvedValue({
      code: 0,
      stdout: JSON.stringify(usageSnapshot()),
      stderr: ''
    });

    await requestUsage(runCodexAuth, now);
    clock += 179_999;
    await requestUsage(runCodexAuth, now);
    clock += 1;
    await requestUsage(runCodexAuth, now);

    expect(runCodexAuth).toHaveBeenCalledTimes(2);
  });

  test('recalculates snapshot age while reusing the positive cache', async () => {
    let clock = 1_786_334_948_000;
    const now = () => clock;
    const runCodexAuth = vi.fn().mockResolvedValue({
      code: 0,
      stdout: JSON.stringify(usageSnapshot()),
      stderr: ''
    });

    const first = await requestUsage(runCodexAuth, now);
    clock += 20_000;
    const second = await requestUsage(runCodexAuth, now);

    expect(first.body).toMatchObject({ ageSeconds: 590 });
    expect(second.body).toMatchObject({ ageSeconds: 610 });
    expect(runCodexAuth).toHaveBeenCalledTimes(1);
  });

  test('coalesces concurrent cache misses into one process', async () => {
    const result = {
      code: 0,
      stdout: JSON.stringify(usageSnapshot()),
      stderr: ''
    };
    /** @type {() => void} */
    let release = () => {};
    const gate = new Promise((resolve) => {
      release = () => resolve(result);
    });
    const runCodexAuth = vi.fn(() => gate);

    const responses = Promise.all([
      requestUsage(runCodexAuth),
      requestUsage(runCodexAuth),
      requestUsage(runCodexAuth)
    ]);
    await vi.waitFor(() => expect(runCodexAuth).toHaveBeenCalled());
    release();
    await responses;

    expect(runCodexAuth).toHaveBeenCalledTimes(1);
  });
});

describe('codex account rows', () => {
  test.each(['cache', 'api', 'local', 'none'])(
    'marks an HTTP 401 refresh as token_expired for source %s',
    (source) => {
      const row = accountRow({
        usage: {
          ...accountRow().usage,
          source,
          refresh: {
            status: 'http_error',
            http_status: 401,
            error_code: 'unauthorized_unknown'
          }
        }
      });

      const payload = normalizeCodexUsage(listSnapshot([row], 'other'));

      expect(payload.accounts).toEqual([
        {
          key: 'account-1',
          number: 1,
          email: 'user@example.com',
          alias: null,
          plan: 'pro',
          active: false,
          status: 'token_expired',
          windows: [],
          fetchedAt: null,
          ageSeconds: null
        }
      ]);
    }
  );

  test.each([
    ['missing refresh', undefined],
    ['null refresh', null],
    ['malformed refresh', 'http_error'],
    ['empty refresh', {}],
    ['successful refresh', { status: 'ok', http_status: 200 }],
    ['server failure', { status: 'http_error', http_status: 500 }],
    ['forbidden refresh', { status: 'http_error', http_status: 403 }],
    ['network failure', { status: 'error' }],
    ['different status', { status: 'ok', http_status: 401 }],
    ['string HTTP status', { status: 'http_error', http_status: '401' }]
  ])('preserves cached usage for %s', (_name, refresh) => {
    const row = accountRow({
      usage: { ...accountRow().usage, source: 'cache', refresh }
    });
    const snapshot = listSnapshot([row]);
    const now = () => 1_786_334_400_000;
    const expected = normalizeCodexUsage(listSnapshot([accountRow()]), now);

    const payload = normalizeCodexUsage(snapshot, now);

    expect(payload).toEqual(expected);
  });

  test('keeps the plan of every same-email account', () => {
    const payload = normalizeCodexUsage(
      listSnapshot([
        accountRow(),
        accountRow({ number: 2, account_key: 'account-2', plan: 'max' })
      ]),
      () => 1_786_334_400_000
    );

    expect(payload).toMatchObject({
      accounts: [
        { number: 1, email: 'user@example.com', plan: 'pro' },
        { number: 2, email: 'user@example.com', plan: 'max' }
      ]
    });
  });

  test('marks the row matching active_account_key as active', () => {
    const payload = normalizeCodexUsage(
      listSnapshot(
        [
          accountRow({ active: true }),
          accountRow({ number: 2, account_key: 'account-2', active: false })
        ],
        'account-2'
      ),
      () => 1_786_334_400_000
    );

    expect(payload).toMatchObject({
      accounts: [
        { number: 2, active: true },
        { number: 1, active: false }
      ]
    });
  });

  test('lists the active account first and then ascending numbers', () => {
    const payload = normalizeCodexUsage(
      listSnapshot(
        [
          accountRow({ number: 2, account_key: 'account-2' }),
          accountRow({ number: 3, account_key: 'account-3' }),
          accountRow({ number: 1, account_key: 'account-1' })
        ],
        'account-3'
      ),
      () => 1_786_334_400_000
    );

    expect(payload).toMatchObject({
      accounts: [{ number: 3 }, { number: 1 }, { number: 2 }]
    });
  });

  test('marks a row without a usable snapshot as unavailable', () => {
    const payload = normalizeCodexUsage(
      listSnapshot([
        accountRow(),
        accountRow({
          number: 2,
          account_key: 'account-2',
          usage: { source: 'none' }
        })
      ]),
      () => 1_786_334_400_000
    );

    expect(payload).toMatchObject({
      accounts: [
        { number: 1, status: 'ok' },
        { number: 2, status: 'unavailable', windows: [], fetchedAt: null }
      ]
    });
  });

  test('exposes only the account key while omitting credits', () => {
    const payload = normalizeCodexUsage(
      listSnapshot([accountRow({ credits: 42 })]),
      () => 1_786_334_400_000
    );

    expect(payload).toMatchObject({ accounts: [{ key: 'account-1' }] });
    expect(JSON.stringify(payload)).not.toMatch(/credits/);
  });

  test('drops only a row missing account_key', () => {
    const broken = accountRow({ number: 2 });
    delete (/** @type {any} */ (broken).account_key);

    const payload = normalizeCodexUsage(
      listSnapshot([accountRow(), broken]),
      () => 1_786_334_400_000
    );

    expect(payload).toMatchObject({ accounts: [{ key: 'account-1' }] });
  });
});

describe('codex usage cache invalidation', () => {
  test('runs a new process for a GET that arrives after invalidation', async () => {
    const runCodexAuth = vi.fn().mockResolvedValue({
      code: 0,
      stdout: JSON.stringify(usageSnapshot()),
      stderr: ''
    });

    await requestUsage(runCodexAuth);
    invalidateCache();
    await requestUsage(runCodexAuth);

    expect(runCodexAuth).toHaveBeenCalledTimes(2);
  });

  test('never caches a lookup that started before invalidation', async () => {
    /** @type {() => void} */
    let release = () => {};
    const gate = new Promise((resolve) => {
      release = () =>
        resolve({
          code: 0,
          stdout: JSON.stringify(usageSnapshot()),
          stderr: ''
        });
    });
    const runCodexAuth = vi
      .fn()
      .mockReturnValueOnce(gate)
      .mockResolvedValue({
        code: 0,
        stdout: JSON.stringify(usageSnapshot()),
        stderr: ''
      });

    const pending = requestUsage(runCodexAuth);
    await vi.waitFor(() => expect(runCodexAuth).toHaveBeenCalled());
    invalidateCache();
    release();
    await pending;
    await requestUsage(runCodexAuth);

    expect(runCodexAuth).toHaveBeenCalledTimes(2);
  });

  test('does not hand the pre-invalidation result to a later GET', async () => {
    /** @type {() => void} */
    let release = () => {};
    const gate = new Promise((resolve) => {
      release = () =>
        resolve({
          code: 0,
          stdout: JSON.stringify(listSnapshot([accountRow()])),
          stderr: ''
        });
    });
    const runCodexAuth = vi
      .fn()
      .mockReturnValueOnce(gate)
      .mockResolvedValue({
        code: 0,
        stdout: JSON.stringify(
          listSnapshot(
            [accountRow({ number: 9, account_key: 'account-9' })],
            'account-9'
          )
        ),
        stderr: ''
      });

    const pending = requestUsage(runCodexAuth);
    await vi.waitFor(() => expect(runCodexAuth).toHaveBeenCalled());
    invalidateCache();
    const second = await requestUsage(runCodexAuth);
    release();
    await pending;

    expect(second.body).toMatchObject({ accounts: [{ number: 9 }] });
  });
});

describe('codex account listing', () => {
  test('returns normalized keys and the active key', async () => {
    const runCodexAuth = vi.fn().mockResolvedValue({
      code: 0,
      stdout: JSON.stringify(
        listSnapshot(
          [accountRow(), accountRow({ number: 2, account_key: 'account-2' })],
          'account-2'
        )
      ),
      stderr: ''
    });

    const result = await listAccounts({
      runCodexAuth,
      now: () => 1_786_334_400_000
    });

    expect(result).toMatchObject({
      ok: true,
      active_key: 'account-2',
      accounts: [{ key: 'account-2' }, { key: 'account-1' }]
    });
  });

  test('returns a successful empty list when every row is unusable', async () => {
    const runCodexAuth = vi.fn().mockResolvedValue({
      code: 0,
      stdout: JSON.stringify(listSnapshot([accountRow({ account_key: 7 })])),
      stderr: ''
    });

    const result = await listAccounts({ runCodexAuth });

    expect(result).toEqual({ ok: true, accounts: [], active_key: null });
  });

  test('returns an error when codex-auth fails', async () => {
    const runCodexAuth = vi.fn().mockResolvedValue({
      code: 1,
      stdout: '',
      stderr: 'failed'
    });

    const result = await listAccounts({ runCodexAuth });

    expect(result).toEqual({
      ok: false,
      error: 'codex_account_list_unavailable'
    });
  });
});

describe('codex account credits (UI-9y1k §4.3)', () => {
  test('adds the normalized credits of a row that prints them', () => {
    const row = accountRow({
      usage: {
        ...accountRow().usage,
        credits: { has_credits: true, unlimited: false, balance: '62500.5' }
      }
    });

    const payload = normalizeCodexUsage(listSnapshot([row]));

    expect(payload.accounts?.[0].credits).toEqual({
      has_credits: true,
      unlimited: false,
      balance: 62500.5
    });
  });

  test('reads a null balance as no balance', () => {
    const row = accountRow({
      usage: {
        ...accountRow().usage,
        credits: { has_credits: false, unlimited: false, balance: null }
      }
    });

    const payload = normalizeCodexUsage(listSnapshot([row]));

    expect(payload.accounts?.[0].credits).toEqual({
      has_credits: false,
      unlimited: false,
      balance: null
    });
  });

  test('keeps the credits of a row whose windows are unavailable', () => {
    const row = accountRow({
      usage: {
        source: 'none',
        credits: { has_credits: true, unlimited: true, balance: '0' }
      }
    });

    const payload = normalizeCodexUsage(listSnapshot([row]));

    expect(payload.accounts?.[0]).toMatchObject({
      status: 'unavailable',
      credits: { has_credits: true, unlimited: true, balance: 0 }
    });
  });

  test('omits credits from a row without a credits block', () => {
    const payload = normalizeCodexUsage(listSnapshot([accountRow()]));

    expect(payload.accounts?.[0]).not.toHaveProperty('credits');
  });

  test('hands every parsed list credit observation to subscribers', async () => {
    const listener = vi.fn();
    subscribeCreditObservations(listener);
    const row = accountRow({
      usage: {
        ...accountRow().usage,
        credits: { has_credits: true, unlimited: false, balance: '10' }
      }
    });
    const runCodexAuth = vi.fn().mockResolvedValue({
      code: 0,
      stdout: JSON.stringify(listSnapshot([row])),
      stderr: ''
    });

    await listAccounts({ runCodexAuth });

    expect(listener.mock.calls[0][0]).toEqual([
      {
        key: 'account-1',
        number: 1,
        source: 'api',
        updated_at: 1_786_334_358,
        credits: { has_credits: true, unlimited: false, balance: 10 }
      }
    ]);
  });

  test('hands the same read account rows to credit subscribers', async () => {
    const listener = vi.fn();
    subscribeCreditObservations(listener);
    const row = accountRow({
      usage: {
        ...accountRow().usage,
        credits: { has_credits: true, unlimited: false, balance: '10' }
      }
    });
    const runCodexAuth = vi.fn().mockResolvedValue({
      code: 0,
      stdout: JSON.stringify(listSnapshot([row])),
      stderr: ''
    });

    await listAccounts({ runCodexAuth });

    expect(
      listener.mock.calls[0][1].map((/** @type {any} */ a) => a.key)
    ).toEqual(['account-1']);
  });
});

describe('fresh codex account listing (UI-9y1k §4.4)', () => {
  test('spawns list --json --api for an api read', async () => {
    const spawn_process = vi.fn(() =>
      spawnedChild((child) => child.emit('close', 0))
    );
    const runCodexAuth = createCodexAuthRunner({ spawn_process });

    await runCodexAuth({ api: true });

    expect(spawn_process).toHaveBeenCalledWith(
      'codex-auth',
      ['list', '--json', '--api'],
      { shell: false, windowsHide: true }
    );
  });

  test('bypasses a warm cache with an api read', async () => {
    const runCodexAuth = vi.fn().mockResolvedValue({
      code: 0,
      stdout: JSON.stringify(listSnapshot([accountRow()])),
      stderr: ''
    });
    await listAccounts({ runCodexAuth, now: () => 1_786_334_400_000 });

    await listAccountsFresh({ runCodexAuth, now: () => 1_786_334_400_000 });

    expect(runCodexAuth.mock.calls).toEqual([[], [{ api: true }]]);
  });

  test('returns an error when the api read fails', async () => {
    const runCodexAuth = vi.fn().mockResolvedValue({
      code: 1,
      stdout: '',
      stderr: 'failed'
    });

    const result = await listAccountsFresh({ runCodexAuth });

    expect(result).toEqual({
      ok: false,
      error: 'codex_account_list_unavailable'
    });
  });
});
