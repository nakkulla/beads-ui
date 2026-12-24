import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { removeTempDir } from '../../test/remove-temp-dir.js';
import { registerWorkspace } from '../registry-watcher.js';
import { agySlotDigest } from '../worker/agy-active-account.js';
import {
  __resetWorkerRuntimeForTest,
  getWorkerRuntime
} from '../worker/runtime.js';
import { queueFilePath } from '../worker/state-paths.js';
import {
  __resetCacheForTest,
  agyConversationOpen,
  createAgyUsageHandler,
  invalidateCache,
  parseAgyAuthList,
  readAgyWorker,
  runAgyCredentialChange
} from './agy-usage.js';

const NOW = Date.parse('2026-11-28T03:00:00Z');
const READ_AT = Date.parse('2026-11-28T02:59:30Z');

// `/usage` groups in the shape `agy -p /usage --output-format json` prints
// (dotfiles agy fixtures); the numbers are invented.
const GROUPS = [
  {
    name: 'Gemini Models',
    buckets: [
      {
        id: 'gemini-5h',
        window: '5h',
        remaining_fraction: 0.75,
        reset_time: '2026-11-28T05:00:00Z'
      },
      {
        id: 'gemini-weekly',
        window: 'weekly',
        remaining_fraction: 0.4,
        reset_time: '2026-12-02T00:00:00Z'
      }
    ]
  },
  {
    name: 'Claude and GPT models',
    buckets: [
      { id: 'cg-5h', window: '5h', reset_time: '2026-11-28T04:00:00Z' },
      {
        id: 'cg-weekly',
        window: 'weekly',
        remaining_fraction: 1,
        reset_time: '1970-01-01T00:00:00Z'
      }
    ]
  }
];

const LIVE_WINDOWS = [
  { key: '5h', pct: 25, resetsAt: '2026-11-28T05:00:00.000Z' },
  { key: '7d', pct: 60, resetsAt: '2026-12-02T00:00:00.000Z' },
  { key: 'Claude·GPT 5h', pct: 100, resetsAt: '2026-11-28T04:00:00.000Z' },
  { key: 'Claude·GPT 7d', pct: 0, resetsAt: null }
];

/**
 * An `agy-auth list --json` answer.
 *
 * @param {Record<string, unknown>} [overrides]
 */
function authList(overrides = {}) {
  return {
    ok: true,
    capabilities: { save: true, switch: true, remove: true },
    active: 'main',
    slots: [
      {
        name: 'main',
        account: 'main@gmail.test',
        active: true,
        saved_at: '2026-11-27T00:00:00Z',
        usage: null,
        usage_at: null
      },
      {
        name: 'spare',
        account: 'spare@gmail.test',
        active: false,
        saved_at: '2026-11-27T00:00:00Z',
        usage: [
          {
            group: 'Gemini Models',
            id: 'gemini-5h',
            window: '5h',
            remaining_fraction: 0.9,
            reset_time: '2026-11-28T06:00:00Z'
          },
          {
            group: 'Gemini Models',
            id: 'gemini-weekly',
            window: 'weekly',
            remaining_fraction: 0.5,
            reset_time: '2026-12-03T00:00:00Z'
          }
        ],
        usage_at: '2026-11-28T02:00:00Z'
      }
    ],
    ...overrides
  };
}

/**
 * @returns {any}
 */
function fakeResponse() {
  const res = {
    statusCode: 0,
    /** @type {any} */
    body: undefined,
    /** @type {Record<string, string>} */
    headers: {},
    /**
     * @param {string} name
     * @param {string} value
     */
    set(name, value) {
      res.headers[name] = value;
      return res;
    },
    type() {
      return res;
    },
    /**
     * @param {number} code
     */
    status(code) {
      res.statusCode = code;
      return res;
    },
    /**
     * @param {unknown} payload
     */
    send(payload) {
      res.body = payload;
      return res;
    }
  };
  return res;
}

/**
 * @param {{ usage?: any, list?: any, now?: () => number, read_at?: () => number, isolation?: () => Promise<boolean>, readWorker?: typeof readAgyWorker }} [options]
 */
function usageHarness(options = {}) {
  const readUsage = vi.fn(async () =>
    options.usage === undefined
      ? {
          quota: { state: 'ok' },
          groups: GROUPS,
          read_at: options.read_at ? options.read_at() : READ_AT
        }
      : options.usage
  );
  const listAccounts = vi.fn(async () =>
    options.list === undefined
      ? parseAgyAuthList(JSON.stringify(authList()))
      : options.list
  );
  const handler = createAgyUsageHandler({
    readUsage,
    listAccounts,
    now: options.now || (() => NOW),
    isolation: options.isolation,
    readWorker: options.readWorker
  });
  /** @param {Record<string, string>} [query] */
  async function get(query = {}) {
    const res = fakeResponse();
    await handler(/** @type {any} */ ({ query }), res, () => {});
    return res;
  }
  return { get, readUsage, listAccounts };
}

beforeEach(() => {
  __resetCacheForTest();
});

afterEach(() => {
  __resetCacheForTest();
});

describe('GET /api/agy-usage', () => {
  test('reports whether each saved slot is ready for isolated use', async () => {
    const list = authList();
    const h = usageHarness({
      list: parseAgyAuthList(
        JSON.stringify({
          ...list,
          slots: list.slots.map((slot) => ({ ...slot, isolated: !slot.active }))
        })
      )
    });

    const res = await h.get();

    expect(
      res.body.accounts.map((/** @type {any} */ row) => row.isolated)
    ).toEqual([false, true]);
  });

  test('includes restore among the agy account capabilities', async () => {
    const h = usageHarness({
      list: parseAgyAuthList(
        JSON.stringify(authList({ capabilities: { restore: true } }))
      )
    });

    const res = await h.get();

    expect(res.body.capabilities.restore).toBe(true);
  });

  test('answers the shared usage frame without HTTP caching', async () => {
    const h = usageHarness();

    const res = await h.get();

    expect(res.statusCode).toBe(200);
    expect(res.headers['Cache-Control']).toBe('no-store');
    expect(res.body).toMatchObject({
      available: true,
      provider: 'agy',
      windows: LIVE_WINDOWS,
      fetchedAt: '2026-11-28T02:59:30.000Z',
      ageSeconds: 30,
      capabilities: { save: true, switch: true, remove: true }
    });
    expect(Array.isArray(res.body.accounts)).toBe(true);
  });

  test('reads 5h and 7d windows for each bucket with Gemini first', async () => {
    const h = usageHarness();

    const res = await h.get();

    expect(res.body.windows.map((/** @type {any} */ w) => w.key)).toEqual([
      '5h',
      '7d',
      'Claude·GPT 5h',
      'Claude·GPT 7d'
    ]);
  });

  test('gives the active slot the live read and other slots their stored observation', async () => {
    const h = usageHarness();

    const res = await h.get();

    expect(res.body.accounts).toEqual([
      {
        key: 'main',
        policy_email: 'main@gmail.test',
        number: 1,
        email: 'main@gmail.test',
        alias: 'main',
        plan: null,
        active: true,
        status: 'ok',
        windows: LIVE_WINDOWS,
        fetchedAt: '2026-11-28T02:59:30.000Z',
        ageSeconds: 30
      },
      {
        key: 'spare',
        policy_email: 'spare@gmail.test',
        number: 2,
        email: 'spare@gmail.test',
        alias: 'spare',
        plan: null,
        active: false,
        status: 'ok',
        windows: [
          { key: '5h', pct: 10, resetsAt: '2026-11-28T06:00:00.000Z' },
          { key: '7d', pct: 50, resetsAt: '2026-12-03T00:00:00.000Z' }
        ],
        fetchedAt: '2026-11-28T02:00:00Z',
        ageSeconds: 3600
      }
    ]);
  });

  test('marks a slot without a stored observation as no_usage', async () => {
    const list = authList();
    list.slots[1].usage = null;
    list.slots[1].usage_at = null;
    const h = usageHarness({
      list: parseAgyAuthList(JSON.stringify(list))
    });

    const res = await h.get();

    expect(res.body.accounts[1]).toMatchObject({
      key: 'spare',
      status: 'no_usage',
      windows: [],
      fetchedAt: null,
      ageSeconds: null
    });
  });

  test('adds the active row only when the tool confirms an unsaved login', async () => {
    const h = usageHarness({
      list: parseAgyAuthList(
        JSON.stringify(
          authList({
            capabilities: { save: false, switch: false, remove: false },
            active: null,
            active_state: 'unsaved',
            slots: []
          })
        )
      )
    });

    const res = await h.get();

    expect(res.body.capabilities).toEqual({
      save: false,
      switch: false,
      remove: false,
      restore: false
    });
    expect(res.body.accounts).toEqual([
      expect.objectContaining({
        key: 'active',
        number: 1,
        active: true,
        status: 'ok',
        windows: LIVE_WINDOWS
      })
    ]);
  });

  test.each(['signed_out', 'pending', 'unknown', undefined])(
    'reports the %s state without inventing an active row',
    async (active_state) => {
      const h = usageHarness({
        list: parseAgyAuthList(
          JSON.stringify(authList({ active: null, active_state, slots: [] }))
        )
      });

      const res = await h.get();

      expect(res.body).toMatchObject({
        active_state: active_state ?? 'unknown',
        accounts: []
      });
    }
  );

  test('suppresses every active marker when the saved slot conflicts with the list', async () => {
    const h = usageHarness({
      list: parseAgyAuthList(
        JSON.stringify(authList({ active: 'spare', active_state: 'saved' }))
      )
    });

    const res = await h.get();

    expect(res.body.active_state).toBe('unknown');
    expect(
      res.body.accounts.every((/** @type {any} */ row) => !row.active)
    ).toBe(true);
  });

  test('turns every capability off when agy-auth list fails', async () => {
    const h = usageHarness({ list: { ok: false } });

    const res = await h.get();

    expect(res.body.available).toBe(false);
    expect(res.body.capabilities).toEqual({
      save: false,
      switch: false,
      remove: false,
      restore: false
    });
  });

  test('answers available false when the usage and list reads both fail', async () => {
    const h = usageHarness({ usage: null, list: { ok: false } });

    const res = await h.get();

    expect(res.body).toMatchObject({
      available: false,
      active_state: 'unknown',
      list_available: false,
      accounts: []
    });
  });

  test('answers available false when the usage read throws', async () => {
    const h = usageHarness();
    h.readUsage.mockRejectedValue(new Error('private detail'));

    const res = await h.get();

    expect(res.body).toMatchObject({ available: false, active_state: 'saved' });
  });

  test('keeps the slot rows without windows when only the usage read fails', async () => {
    const h = usageHarness({ usage: null });

    const res = await h.get();

    expect(res.body.available).toBe(false);
    expect(res.body.windows).toBeUndefined();
    expect(res.body.accounts[0]).toMatchObject({
      key: 'main',
      active: true,
      status: 'unavailable',
      windows: []
    });
  });

  test('reuses one read for 180 seconds', async () => {
    let clock = NOW;
    const h = usageHarness({ now: () => clock, read_at: () => clock });

    await h.get();
    clock += 179_999;
    await h.get();
    clock += 1;
    await h.get();

    expect(h.readUsage).toHaveBeenCalledTimes(2);
  });

  test('reads again when an external switch leaves the credential stat unchanged', async () => {
    const h = usageHarness();
    await h.get();
    const other = authList({ active: 'spare' });
    other.slots.forEach((slot) => {
      slot.active = slot.name === 'spare';
    });
    h.listAccounts.mockResolvedValue(parseAgyAuthList(JSON.stringify(other)));

    const res = await h.get();

    expect(
      res.body.accounts.find((/** @type {any} */ row) => row.active)
        ?.policy_email
    ).toBe('spare@gmail.test');
    expect(h.readUsage).toHaveBeenCalledTimes(2);
  });

  test('drops an in-flight usage response when its account changed', async () => {
    const h = usageHarness();
    const switched = authList({ active: 'spare' });
    switched.slots.forEach((slot) => {
      slot.active = slot.name === 'spare';
    });
    h.listAccounts
      .mockResolvedValueOnce(parseAgyAuthList(JSON.stringify(authList())))
      .mockResolvedValue(parseAgyAuthList(JSON.stringify(switched)));

    const stale = await h.get();

    expect(stale.body.available).toBe(false);
    expect(stale.body.windows).toBeUndefined();
  });

  test('disowns a list response from before a cache invalidation', async () => {
    const h = usageHarness();
    const old = parseAgyAuthList(JSON.stringify(authList()));
    const restored = parseAgyAuthList(
      JSON.stringify(
        authList({
          active: null,
          active_state: 'signed_out',
          slots: []
        })
      )
    );
    let release = () => {};
    const delayed = new Promise((resolve) => {
      release = () => resolve(old);
    });
    h.listAccounts.mockReturnValueOnce(delayed).mockResolvedValue(restored);
    const first = h.get();

    invalidateCache();
    const second = await h.get();
    release();

    expect((await first).body.accounts).toEqual([]);
    expect(second.body.active_state).toBe('signed_out');
    expect((await h.get()).body.active_state).toBe('signed_out');
  });

  test('expires a reused observation 180 seconds after it was observed', async () => {
    let clock = NOW;
    const h = usageHarness({ now: () => clock });

    await h.get();
    clock = READ_AT + 179_999;
    await h.get();
    clock = READ_AT + 180_000;
    await h.get();

    expect(h.readUsage).toHaveBeenCalledTimes(2);
  });

  test('answers the expired payload without waiting for the new read', async () => {
    let clock = NOW;
    const h = usageHarness({ now: () => clock });
    await h.get();
    clock = READ_AT + 180_000;
    h.readUsage.mockReturnValue(new Promise(() => {}));

    const res = await h.get();

    expect(res.body.fetchedAt).toBe(new Date(READ_AT).toISOString());
    expect(h.readUsage).toHaveBeenCalledTimes(2);
  });

  test('answers the background read once it lands', async () => {
    let clock = NOW;
    const h = usageHarness({ now: () => clock });
    await h.get();
    clock = READ_AT + 180_000;
    const fresh_at = clock - 1_000;
    h.readUsage.mockResolvedValue({
      quota: { state: 'ok' },
      groups: GROUPS,
      read_at: fresh_at
    });
    await h.get();
    await vi.waitFor(() => expect(h.listAccounts).toHaveBeenCalledTimes(4));

    const res = await h.get();

    expect(res.body.fetchedAt).toBe(new Date(fresh_at).toISOString());
  });

  test('waits for a new read instead of the expired payload after an account change', async () => {
    let clock = NOW;
    const h = usageHarness({ now: () => clock });
    await h.get();
    clock = READ_AT + 180_000;
    const other = authList({ active: 'spare' });
    other.slots.forEach((slot) => {
      slot.active = slot.name === 'spare';
    });
    h.listAccounts.mockResolvedValue(parseAgyAuthList(JSON.stringify(other)));
    h.readUsage.mockResolvedValue({
      quota: { state: 'ok' },
      groups: GROUPS,
      read_at: clock
    });

    const res = await h.get();

    expect(res.body.fetchedAt).toBe(new Date(clock).toISOString());
  });

  test('keeps a failed read for 180 seconds', async () => {
    let clock = NOW;
    const h = usageHarness({ usage: null, now: () => clock });

    await h.get();
    clock += 179_999;
    await h.get();
    clock += 1;
    await h.get();

    expect(h.readUsage).toHaveBeenCalledTimes(2);
  });

  test('reads again after the cache is invalidated', async () => {
    const h = usageHarness();
    await h.get();

    invalidateCache();
    await h.get();

    expect(h.readUsage).toHaveBeenCalledTimes(2);
  });

  test('recalculates the age while reusing the cache', async () => {
    let clock = NOW;
    const h = usageHarness({ now: () => clock });
    await h.get();
    clock += 60_000;

    const res = await h.get();

    expect(res.body.ageSeconds).toBe(90);
  });

  test('reports isolated logins on a fresh list answer too', async () => {
    const h = usageHarness({ isolation: async () => true });

    const res = await h.get({ fresh: '1' });

    expect(res.body.capabilities.isolated_login).toBe(true);
  });
});

describe('Worker state on the agy usage rows (UI-3drb)', () => {
  const ONE = '/tmp/example-workspace/agy-usage-one';
  const TWO = '/tmp/example-workspace/agy-usage-two';
  const MODEL = 'gemini-4-neon-high';
  const RESETS_AT = NOW + 3_600_000;
  const SPARE = agySlotDigest(authList().slots[1]);
  let home = '';

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'bdui-agy-usage-'));
    vi.stubEnv('HOME', home);
    vi.stubEnv('XDG_STATE_HOME', path.join(home, 'state'));
    __resetWorkerRuntimeForTest();
    registerWorkspace({ path: ONE, database: '' });
    registerWorkspace({ path: TWO, database: '' });
  });

  afterEach(() => {
    __resetWorkerRuntimeForTest();
    vi.unstubAllEnvs();
    removeTempDir(home);
  });

  /**
   * @param {Partial<import('../worker/provider-holds.js').GlobalProviderTarget>} [patch]
   */
  function enterHold(patch = {}) {
    getWorkerRuntime().queueStore.providerHolds.enter({
      runner: 'agy',
      origin: ONE,
      target: {
        kind: 'usage_limit',
        model: MODEL,
        account: SPARE,
        detail: 'usage_limit',
        resets_at: RESETS_AT,
        ...patch
      }
    });
  }

  /**
   * @param {string} workspace
   * @param {string} attempt_id
   * @param {Partial<import('../worker/queue-store.js').Attempt>} [patch]
   */
  function addAttempt(workspace, attempt_id, patch = {}) {
    const store = getWorkerRuntime().queueStore;
    store.appendAttempt(workspace, {
      expected_revision: store.snapshot(workspace).revision,
      attempt: { attempt_id, bead_id: `B-${attempt_id}` }
    });
    store.updateAttempt(workspace, {
      attempt_id,
      patch: {
        status: 'running',
        runner: 'claude',
        agy_account: 'spare@gmail.test',
        agy_isolated: true,
        ...patch
      }
    });
  }

  /** @param {any} res */
  function workerOf(res) {
    return res.body.accounts.map((/** @type {any} */ row) => row.worker);
  }

  test('carries the holds and pinned runs of each slot account', async () => {
    enterHold();
    addAttempt(ONE, 'parent');
    addAttempt(TWO, 'leaf', { runner: 'agy' });
    addAttempt(TWO, 'ended', { status: 'done' });
    addAttempt(TWO, 'shared', { runner: 'agy', agy_isolated: false });
    const h = usageHarness({ readWorker: readAgyWorker });

    const res = await h.get();

    expect(workerOf(res)).toEqual([
      { holds: [], pinned_runs: 0 },
      {
        holds: [
          {
            kind: 'usage_limit',
            model: MODEL,
            resets_at: RESETS_AT,
            next_probe_at: null
          }
        ],
        pinned_runs: 2
      }
    ]);
  });

  test('tells a login hold from an outage', async () => {
    enterHold({ kind: 'outage', detail: 'credential' });
    enterHold({ kind: 'outage', detail: 'overloaded', model: 'gemini-4-pro' });
    const h = usageHarness({ readWorker: readAgyWorker });

    const res = await h.get();

    expect(
      workerOf(res)[1].holds.map((/** @type {any} */ hold) => hold.kind)
    ).toEqual(['credential', 'outage']);
  });

  test('leaves out a hold that names no single saved slot', async () => {
    enterHold({ kind: 'outage', detail: 'overloaded', account: null });
    enterHold({ account: 'agy:active' });
    enterHold({ account: 'c'.repeat(64) });
    const h = usageHarness({ readWorker: readAgyWorker });

    const res = await h.get();

    expect(
      workerOf(res).map((/** @type {any} */ worker) => worker.holds)
    ).toEqual([[], []]);
  });

  test('answers as before when a registered queue cannot be read', async () => {
    enterHold();
    fs.mkdirSync(path.dirname(queueFilePath(TWO)), { recursive: true });
    fs.writeFileSync(queueFilePath(TWO), '{');
    const plain = await usageHarness().get();
    __resetCacheForTest();

    const res = await usageHarness({ readWorker: readAgyWorker }).get();

    expect(res.body).toEqual(plain.body);
  });

  test('reads the Worker state again while the usage answer is cached', async () => {
    const h = usageHarness({ readWorker: readAgyWorker });
    await h.get();
    enterHold();

    const res = await h.get();

    expect(h.readUsage).toHaveBeenCalledTimes(1);
    expect(workerOf(res)[1].holds).toHaveLength(1);
  });

  test('carries the Worker state on a fresh list answer', async () => {
    enterHold();
    const h = usageHarness({ readWorker: readAgyWorker });

    const res = await h.get({ fresh: '1' });

    expect(workerOf(res)[1].holds).toHaveLength(1);
  });
});

describe('agy-auth list parsing', () => {
  test('reads capabilities, the active slot and the slots', () => {
    const parsed = parseAgyAuthList(JSON.stringify(authList()));

    expect(parsed).toMatchObject({
      ok: true,
      capabilities: { save: true, switch: true, remove: true },
      active: 'main'
    });
    expect(parsed.ok && parsed.slots.map((slot) => slot.name)).toEqual([
      'main',
      'spare'
    ]);
  });

  test('reads a missing capability as false', () => {
    const parsed = parseAgyAuthList(
      JSON.stringify(authList({ capabilities: { save: true } }))
    );

    expect(parsed.ok && parsed.capabilities).toEqual({
      save: true,
      switch: false,
      remove: false,
      restore: false
    });
  });

  test.each([true, 'true', undefined])(
    'advertises account preparation only when the tool reports boolean true (%s)',
    (provision) => {
      const parsed = parseAgyAuthList(
        JSON.stringify(authList({ capabilities: { save: true, provision } }))
      );

      expect(parsed.ok && parsed.capabilities.provision).toBe(
        provision === true ? true : undefined
      );
    }
  );

  test('reads the four checkpoint fields', () => {
    const checkpoint = {
      slot: 'main',
      account: 'main@gmail.test',
      owner: 'bdui:111:login-1',
      created_at: '2026-12-05T00:00:00Z'
    };

    const parsed = parseAgyAuthList(
      JSON.stringify(authList({ checkpoint: { ...checkpoint, extra: true } }))
    );

    expect(parsed.ok && parsed.checkpoint).toEqual(checkpoint);
  });

  test('leaves restore off when the capability is not a boolean true', () => {
    const parsed = parseAgyAuthList(
      JSON.stringify(authList({ capabilities: { restore: 'true' } }))
    );

    expect(parsed.ok && parsed.capabilities.restore).toBe(false);
  });

  test.each([
    undefined,
    null,
    'main',
    { slot: 'main', account: 'main@gmail.test', owner: 'bdui:111:login-1' },
    {
      slot: 'main',
      account: 'main@gmail.test',
      owner: 111,
      created_at: '2026-12-05T00:00:00Z'
    }
  ])('reads checkpoint %j as null', (checkpoint) => {
    const parsed = parseAgyAuthList(JSON.stringify(authList({ checkpoint })));

    expect(parsed.ok && parsed.checkpoint).toBeNull();
  });

  test('refuses output that is not a list answer', () => {
    expect(parseAgyAuthList('not json')).toEqual({ ok: false });
    expect(parseAgyAuthList('{"ok": false, "error": "busy"}')).toEqual({
      ok: false
    });
  });
});

describe('agy credential change coordination', () => {
  /**
   * @param {{ held?: boolean, busy?: boolean }} [options]
   */
  function coordination(options = {}) {
    /** @type {string[]} */
    const order = [];
    let active = options.held === true;
    const deps = {
      begin: vi.fn(() => {
        if (active) {
          return false;
        }
        active = true;
        order.push('begin');
        return true;
      }),
      end: vi.fn(() => {
        active = false;
        order.push('end');
      }),
      busy: vi.fn(async () => options.busy === true),
      settle: vi.fn(async () => {
        order.push('settle');
      }),
      invalidateModels: vi.fn(() => order.push('invalidate models')),
      invalidateUsage: vi.fn(() => order.push('invalidate usage'))
    };
    return { deps, order, isActive: () => active };
  }

  test('answers busy without running the action while an agy run or window is live', async () => {
    const c = coordination({ busy: true });
    const action = vi.fn(async () => ({ ok: true }));

    const result = await runAgyCredentialChange(action, c.deps);

    expect(result).toEqual({ ok: false, error: 'busy' });
    expect(action).not.toHaveBeenCalled();
    expect(c.isActive()).toBe(false);
  });

  test('answers busy while another credential change runs', async () => {
    const c = coordination({ held: true });
    const action = vi.fn(async () => ({ ok: true }));

    const result = await runAgyCredentialChange(action, c.deps);

    expect(result).toEqual({ ok: false, error: 'busy' });
    expect(action).not.toHaveBeenCalled();
    expect(c.deps.busy).not.toHaveBeenCalled();
  });

  test('settles reads first and invalidates both caches after a success', async () => {
    const c = coordination();
    const action = vi.fn(async () => {
      c.order.push('action');
      return { ok: true };
    });

    await runAgyCredentialChange(action, c.deps);

    expect(c.order).toEqual([
      'begin',
      'settle',
      'action',
      'end',
      'invalidate models',
      'invalidate usage'
    ]);
  });

  test('ends the change without invalidating after a failure', async () => {
    const c = coordination();

    const result = await runAgyCredentialChange(
      async () => ({ ok: false, error: 'switch_failed' }),
      c.deps
    );

    expect(result).toEqual({ ok: false, error: 'switch_failed' });
    expect(c.deps.invalidateModels).not.toHaveBeenCalled();
    expect(c.isActive()).toBe(false);
  });

  test('ends the change when the action throws', async () => {
    const c = coordination();

    await expect(
      runAgyCredentialChange(async () => {
        throw new Error('boom');
      }, c.deps)
    ).rejects.toThrow('boom');

    expect(c.isActive()).toBe(false);
  });
});

describe('agy conversation window detection', () => {
  /**
   * @param {Record<string, unknown>[]} sessions
   * @param {number} [code]
   */
  const hub = (sessions, code = 0) =>
    vi.fn(async () => ({
      code,
      stdout: JSON.stringify({ ok: code === 0, sessions }),
      stderr: ''
    }));

  test('finds a live agy row on a tmux window through the hub list', async () => {
    const runSessionHub = hub([
      { agent: 'claude', state: 'idle', pane: '%1', mux: 'tmux' },
      { agent: 'agy', state: 'running', pane: '%2', mux: 'tmux' }
    ]);

    const open = await agyConversationOpen({ runSessionHub });

    expect(open).toBe(true);
    expect(runSessionHub).toHaveBeenCalledWith(['list', '--all']);
  });

  test('finds a live agy row that names its pane as pane_id', async () => {
    const runSessionHub = hub([
      { agent: 'agy', state: 'idle', pane_id: 'wR:p2', mux: 'herdr' }
    ]);

    const open = await agyConversationOpen({ runSessionHub });

    expect(open).toBe(true);
  });

  test('finds a live agy row on a herdr pane', async () => {
    const runSessionHub = hub([
      { agent: 'agy', state: 'idle', pane: 'wR:p2', mux: 'herdr' }
    ]);

    const open = await agyConversationOpen({ runSessionHub });

    expect(open).toBe(true);
  });

  /**
   * @param {{ windows?: Record<string, unknown>[], sessions?: Record<string, unknown>[] }} answers
   */
  const hubBySubcommand = ({ windows = [], sessions = [] }) =>
    vi.fn(async (/** @type {string[]} */ args) => ({
      code: 0,
      stdout: JSON.stringify(
        args[0] === 'windows' ? { ok: true, windows } : { ok: true, sessions }
      ),
      stderr: ''
    }));

  test('finds a live agy window before its conversation id is registered', async () => {
    const runSessionHub = hubBySubcommand({
      windows: [
        {
          marker: '@agent_runtime',
          value: 'agy',
          markers: { '@agent_runtime': 'agy' },
          pane: '%26',
          dead: false,
          mux: 'tmux'
        }
      ],
      sessions: [{ agent: 'claude', state: 'idle', pane: '%26', mux: 'tmux' }]
    });

    const open = await agyConversationOpen({ runSessionHub });

    expect(open).toBe(true);
    expect(runSessionHub).toHaveBeenCalledWith([
      'windows',
      '--marker',
      '@agent_runtime'
    ]);
  });

  test('ignores a dead agy window and a window of another runtime', async () => {
    const runSessionHub = hubBySubcommand({
      windows: [
        {
          markers: { '@agent_runtime': 'agy' },
          pane: '%26',
          dead: true,
          mux: 'tmux'
        },
        {
          markers: { '@agent_runtime': 'codex' },
          pane: '%27',
          dead: false,
          mux: 'tmux'
        }
      ]
    });

    const open = await agyConversationOpen({ runSessionHub });

    expect(open).toBe(false);
  });

  test('ignores an ended agy row and one without a pane', async () => {
    const runSessionHub = hub([
      { agent: 'agy', state: 'ended', pane: '%2', mux: 'tmux' },
      { agent: 'agy', state: 'running', mux: 'herdr' },
      { agent: 'codex', state: 'running', pane: '%3', mux: 'tmux' }
    ]);

    const open = await agyConversationOpen({ runSessionHub });

    expect(open).toBe(false);
  });

  test('reads a hub failure as no window', async () => {
    const runSessionHub = vi.fn(async () => ({
      code: 1,
      stdout: '',
      stderr: 'hub unreachable'
    }));

    const open = await agyConversationOpen({ runSessionHub });

    expect(open).toBe(false);
  });

  test('reads an unparseable hub answer as no window', async () => {
    const runSessionHub = vi.fn(async () => ({
      code: 0,
      stdout: 'not json',
      stderr: ''
    }));

    const open = await agyConversationOpen({ runSessionHub });

    expect(open).toBe(false);
  });
});
