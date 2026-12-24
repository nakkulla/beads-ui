import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { removeTempDir } from '../../test/remove-temp-dir.js';
import { createDepartureStore } from '../active-login-return-store.js';
import { listAgyAccounts } from '../routes/agy-usage.js';
import {
  __resetTimingSettingsForTest,
  __setTimingOverridesForTest
} from '../timing-settings.js';
import { createAccountCatalog } from './account-catalog.js';
import { agySlotDigest, createAgyActiveAccount } from './agy-active-account.js';
import { createBeadTimeline } from './bead-timeline.js';
import { OUTAGE_BACKOFF_MS, createProviderHealth } from './provider-health.js';
import {
  createFakeChannel,
  startReserved,
  stopAttempt
} from './provider-notices-fixture.js';
import { createQueueStore } from './queue-store.js';
import { queueFilePath } from './state-paths.js';

const WS = '/tmp/example-workspace/project-a';
const NOW = Date.parse('2026-09-03T08:00:00Z');

/** @type {string} */
let tmp_state;

beforeEach(() => {
  tmp_state = fs.mkdtempSync(path.join(os.tmpdir(), 'bdui-provider-health-'));
  process.env.XDG_STATE_HOME = tmp_state;
});

afterEach(() => {
  __resetTimingSettingsForTest();
  delete process.env.XDG_STATE_HOME;
  removeTempDir(tmp_state);
});

/**
 * Let queued child-process and async probe continuations settle.
 */
async function flush() {
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
}

/**
 * Build a controllable timer surface that distinguishes fired and cleared work.
 */
function makeTimers() {
  /** @type {Array<{ fn: () => void, delay: number, fired: boolean, cleared: boolean, unref: () => void }>} */
  const entries = [];
  return {
    entries,
    setTimeoutImpl(/** @type {() => void} */ fn, /** @type {number} */ delay) {
      const entry = {
        fn,
        delay,
        fired: false,
        cleared: false,
        unref: vi.fn()
      };
      entries.push(entry);
      return entry;
    },
    clearTimeoutImpl(/** @type {any} */ entry) {
      entry.cleared = true;
    },
    next() {
      return entries.find((entry) => !entry.fired && !entry.cleared);
    },
    fireNext() {
      const entry = this.next();
      if (!entry) {
        throw new Error('no active timer');
      }
      entry.fired = true;
      entry.fn();
      return entry.delay;
    }
  };
}

/**
 * Return a fake spawn that emits one configured result, or the given
 * stream-json events one per line.
 *
 * @param {Record<string, unknown>|Record<string, unknown>[]} output
 * @param {number} code
 */
function makeSpawn(output, code) {
  const events = Array.isArray(output)
    ? output
    : [{ type: 'result', ...output }];
  return vi.fn(() => {
    const child = /** @type {any} */ (new EventEmitter());
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = vi.fn();
    queueMicrotask(() => {
      child.stdout.write(
        events.map((event) => JSON.stringify(event)).join('\n')
      );
      child.stdout.end();
      child.stderr.end();
      child.emit('close', code);
    });
    return child;
  });
}

/**
 * Return a fake spawn whose child never terminates, so the probe stays in
 * flight for the whole test.
 */
function makeHangingSpawn() {
  return vi.fn(() => {
    const child = /** @type {any} */ (new EventEmitter());
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = vi.fn();
    return child;
  });
}

/**
 * Seed one durable target and return its generation.
 *
 * @param {ReturnType<typeof createQueueStore>} store
 * @param {'outage'|'usage_limit'} kind
 * @param {string|null} account
 * @param {Partial<{ resets_at: number|null, rearm_count: number, attempt_id: string, model: string, runner: string }>} [patch]
 */
function seedHold(store, kind, account, patch = {}) {
  const attempt_id = patch.attempt_id ?? 'att-1';
  const model = patch.model ?? 'opus';
  const runner = patch.runner ?? 'claude';
  store.appendAttempt(WS, {
    expected_revision: store.snapshot(WS).revision,
    attempt: { attempt_id, bead_id: `B${attempt_id.slice(4)}` }
  });
  store.updateAttempt(WS, {
    attempt_id,
    patch: { runner, model, status: 'running' }
  });
  return store.holdProviderAttempt(WS, {
    attempt_id,
    patch: {
      status: 'paused',
      cause: `provider_outage:${kind}`,
      finished_at: NOW
    },
    runner,
    target: {
      kind,
      model,
      account,
      detail: kind,
      last_error: kind,
      resets_at: patch.resets_at ?? null,
      rearm_count: patch.rearm_count ?? 0,
      attempt_ids: []
    }
  }).generation;
}

/**
 * Make a seeded held attempt the second automatic resume in a row that moved
 * no commit (UI-87gn §3.2): it and a prior record of the same bead are both
 * `provider_outage` resumes without a stop tip.
 *
 * @param {any} store
 * @param {string} attempt_id
 */
function capWithoutProgress(store, attempt_id) {
  const prior_id = `${attempt_id}-prior`;
  store.appendAttempt(WS, {
    expected_revision: store.snapshot(WS).revision,
    attempt: { attempt_id: prior_id, bead_id: `B${attempt_id.slice(4)}` }
  });
  store.updateAttempt(WS, {
    attempt_id: prior_id,
    patch: {
      runner: 'claude',
      status: 'superseded',
      auto_resume_kind: 'provider_outage',
      head_oid: 'a'.repeat(40)
    }
  });
  store.updateAttempt(WS, {
    attempt_id,
    patch: {
      auto_resume_kind: 'provider_outage',
      resumed_from: prior_id,
      head_oid: 'a'.repeat(40)
    }
  });
}

/**
 * Build the controller with deterministic catalog, timers, and collaborators.
 * No per-account agy run and no registered workspace is the default, so a
 * probe never reads this machine's `agy-auth` or workspace registry.
 *
 * @param {ReturnType<typeof createQueueStore>} store
 * @param {ReturnType<typeof makeTimers>} timers
 * @param {any} spawnImpl
 * @param {Record<string, any>} [overrides]
 */
function setup(store, timers, spawnImpl, overrides = {}) {
  const notify = { providerChanged: vi.fn() };
  const onPending = vi.fn(async () => ({
    resumed_beads: ['B1'],
    refusals: []
  }));
  const tick = vi.fn(async () => {});
  const health = createProviderHealth({
    store,
    accountCatalog: {
      readClaude: vi.fn(async (email) => ({
        ok: true,
        account: { email, status: 'ok', windows: [] }
      })),
      activeClaude: vi.fn(async () => ({
        ok: true,
        account: { email: 'active@example.com', status: 'ok', windows: [] }
      }))
    },
    notify,
    onPending,
    tick,
    repo: '/repo',
    spawnImpl,
    acquireClaudeLaunch: async () => () => {},
    resolveCswapPath: () => '/bin/cswap',
    catalog: {
      model_index: { opus: 'claude', sonnet: 'claude' },
      runners: {
        claude: {
          command: 'claude',
          efforts: [],
          models: {
            opus: { id: 'claude-opus-4-8' },
            sonnet: { id: 'claude-sonnet-4-8' }
          }
        }
      }
    },
    runAgyAuth: async () => ({
      code: 0,
      stderr: '',
      stdout: JSON.stringify({ ok: true, isolation: 'shared' })
    }),
    registeredWorkspaces: () => [],
    now: () => NOW,
    setTimeoutImpl: timers.setTimeoutImpl,
    clearTimeoutImpl: timers.clearTimeoutImpl,
    ...overrides
  });
  return { health, notify, onPending, tick };
}

describe('none-held account switch reevaluation', () => {
  /**
   * Persist a switchable hold without an available receiving account.
   *
   * @param {ReturnType<typeof createQueueStore>} store
   */
  function seedSwitchHold(store) {
    seedHold(store, 'usage_limit', 'old@example.com', {
      resets_at: NOW + 90_000
    });
    store.setProviderLimitPolicy(WS, {
      expected_revision: store.snapshot(WS).revision,
      runner: 'claude',
      patch: { mode: 'switch', accounts: ['new@example.com'] }
    });
    store.holdProviderAttempt(WS, {
      attempt_id: 'att-1',
      patch: {},
      runner: 'claude',
      target: store.snapshot(WS).provider_hold.claude.targets[0],
      auto_switch: { candidate_account: null }
    });
    return store.snapshot(WS).provider_hold.claude.generation;
  }

  test('reconsiders persisted none holds on startup without a stored switch deadline', async () => {
    const store = createQueueStore({ now: () => NOW });
    seedSwitchHold(store);
    const onSwitchReady = vi.fn(async () => {});
    const { health } = setup(store, makeTimers(), makeSpawn({}, 0), {
      onSwitchReady
    });

    await health.start(WS);

    expect(onSwitchReady).toHaveBeenCalledExactlyOnceWith(WS);
    health.stop(WS);
  });

  test('reevaluates at the switch deadline and rearms from the renewed target', async () => {
    const store = createQueueStore({ now: () => NOW });
    const generation = seedSwitchHold(store);
    const timers = makeTimers();
    const spawnImpl = makeSpawn({}, 0);
    const identity = {
      runner: 'claude',
      generation: /** @type {number} */ (generation),
      kind: /** @type {const} */ ('usage_limit'),
      model: 'opus',
      account: 'old@example.com'
    };
    store.updateProviderTarget(WS, {
      ...identity,
      patch: {
        switch_ready_at: NOW + 10_000,
        switch_ready_account: 'new@example.com'
      }
    });
    const onSwitchReady = vi.fn(async () => {
      store.updateProviderTarget(WS, {
        ...identity,
        patch: {
          switch_ready_at: NOW + 30_000,
          switch_ready_account: 'new@example.com'
        }
      });
    });
    const { health } = setup(store, timers, spawnImpl, { onSwitchReady });
    health.sync(WS);
    const ready = timers.entries.find((entry) => entry.delay === 10_000);
    expect(ready).toBeDefined();

    /** @type {NonNullable<typeof ready>} */ (ready).fired = true;
    /** @type {NonNullable<typeof ready>} */ (ready).fn();
    await flush();

    expect(onSwitchReady).toHaveBeenCalledExactlyOnceWith(WS);
    expect(
      timers.entries
        .filter((entry) => !entry.fired && !entry.cleared)
        .map((entry) => entry.delay)
    ).toContain(30_000);
    expect(spawnImpl).not.toHaveBeenCalled();
    expect(store.snapshot(WS).provider_hold.claude.targets[0].account).toBe(
      'old@example.com'
    );
    health.stop(WS);
    expect(
      timers.entries.filter((entry) => !entry.fired && !entry.cleared)
    ).toEqual([]);
  });

  test('reconsiders other none holds immediately after a successful recovery', async () => {
    const store = createQueueStore({ now: () => NOW });
    seedSwitchHold(store);
    seedHold(store, 'usage_limit', 'new@example.com', {
      attempt_id: 'att-2',
      resets_at: NOW
    });
    const timers = makeTimers();
    const onSwitchReady = vi.fn(async () => {});
    const { health } = setup(store, timers, makeSpawn({ is_error: false }, 0), {
      onSwitchReady
    });
    health.sync(WS);

    const recovered_timer = timers.entries.find(
      (entry) => entry.delay === 60_000
    );
    /** @type {NonNullable<typeof recovered_timer>} */ (recovered_timer).fired =
      true;
    /** @type {NonNullable<typeof recovered_timer>} */ (recovered_timer).fn();
    await flush();

    expect(onSwitchReady).toHaveBeenCalledExactlyOnceWith(WS);
    expect(
      store
        .snapshot(WS)
        .provider_hold.claude.targets.map((target) => target.account)
    ).toEqual(['old@example.com']);
    health.stop(WS);
  });

  test('reconsiders a none hold when the Claude catalog observes another account', async () => {
    const store = createQueueStore({ now: () => NOW });
    seedSwitchHold(store);
    const accountCatalog = createAccountCatalog({
      listClaude: async () => ({
        ok: true,
        active_key: null,
        accounts: [
          {
            key: 'new@example.com',
            email: 'new@example.com',
            status: 'ok',
            windows: [{ key: '5h', pct: 0, resetsAt: null }]
          }
        ]
      }),
      listCodex: async () => ({ ok: true, active_key: null, accounts: [] })
    });
    const onSwitchReady = vi.fn(async () => {});
    const { health } = setup(store, makeTimers(), makeSpawn({}, 0), {
      onSwitchReady,
      accountCatalog
    });
    health.sync(WS);

    await accountCatalog.listClaude();
    await flush();

    expect(onSwitchReady).toHaveBeenCalledExactlyOnceWith(
      WS,
      expect.arrayContaining([
        expect.objectContaining({ key: 'new@example.com' })
      ])
    );
    health.stop(WS);
    await accountCatalog.listClaude();
    expect(onSwitchReady).toHaveBeenCalledTimes(1);
  });
});

describe('wait-mode account follow triggers (UI-np4t)', () => {
  /**
   * Hold `att-1` on an account's usage limit in a workspace that waits.
   *
   * @param {ReturnType<typeof createQueueStore>} store
   */
  function seedWaitHold(store) {
    store.setProviderLimitPolicy(WS, {
      expected_revision: store.snapshot(WS).revision,
      runner: 'claude',
      patch: { mode: 'wait' }
    });
    return seedHold(store, 'usage_limit', 'held@example.com');
  }

  /**
   * The active 60 s follow-read timers.
   *
   * @param {ReturnType<typeof makeTimers>} timers
   */
  function followTimers(timers) {
    return timers.entries.filter(
      (entry) => entry.delay === 60_000 && !entry.fired && !entry.cleared
    );
  }

  test('active key change in an observed catalog triggers a follow pass', async () => {
    const store = createQueueStore({ now: () => NOW });
    seedWaitHold(store);
    let active_key = 'held@example.com';
    const accountCatalog = createAccountCatalog({
      listClaude: async () => ({ ok: true, active_key, accounts: [] }),
      listCodex: async () => ({ ok: true, active_key: null, accounts: [] })
    });
    const onSwitchReady = vi.fn(async () => {});
    const { health } = setup(store, makeTimers(), makeSpawn({}, 0), {
      onSwitchReady,
      accountCatalog
    });
    health.sync(WS);
    await accountCatalog.listClaude();
    await flush();
    onSwitchReady.mockClear();
    active_key = 'unist@example.com';

    await accountCatalog.listClaude();
    await flush();

    expect(onSwitchReady).toHaveBeenCalledExactlyOnceWith(WS);
    health.stop(WS);
  });

  test('codex catalog read follows only a changed active login', async () => {
    const store = createQueueStore({ now: () => NOW });
    let active_key = 'codex-hot';
    const accountCatalog = createAccountCatalog({
      listClaude: async () => ({ ok: true, active_key: null, accounts: [] }),
      listCodex: async () => ({ ok: true, active_key, accounts: [] })
    });
    const onSwitchReady = vi.fn(async () => {});
    const { health } = setup(store, makeTimers(), makeSpawn({}, 0), {
      onSwitchReady,
      accountCatalog
    });
    health.sync(WS);
    await accountCatalog.listCodex();
    await accountCatalog.listCodex();
    const unchanged = onSwitchReady.mock.calls.length;
    active_key = 'codex-cool';

    await accountCatalog.listCodex();
    await flush();

    expect(unchanged).toBe(0);
    expect(onSwitchReady).toHaveBeenCalledExactlyOnceWith(WS);
    health.stop(WS);
  });

  test('periodic catalog read runs only while a follow member exists', async () => {
    const store = createQueueStore({ now: () => NOW });
    seedWaitHold(store);
    const timers = makeTimers();
    const listClaude = vi.fn(async () => ({
      ok: /** @type {const} */ (true),
      active_key: 'held@example.com',
      accounts: []
    }));
    const accountCatalog = createAccountCatalog({
      listClaude,
      listCodex: async () => ({ ok: true, active_key: null, accounts: [] })
    });
    const { health } = setup(store, timers, makeSpawn({}, 0), {
      onSwitchReady: vi.fn(async () => {}),
      accountCatalog
    });
    health.sync(WS);
    const armed = followTimers(timers);
    armed[0].fired = true;
    armed[0].fn();
    await flush();
    const reads_while_waiting = listClaude.mock.calls.length;
    store.updateAttempt(WS, {
      attempt_id: 'att-1',
      patch: { dismissed_at: NOW }
    });
    const rearmed = followTimers(timers);

    rearmed[0].fired = true;
    rearmed[0].fn();
    await flush();

    expect(armed).toHaveLength(1);
    expect(reads_while_waiting).toBe(1);
    expect(listClaude).toHaveBeenCalledTimes(1);
    expect(followTimers(timers)).toEqual([]);
    health.stop(WS);
  });

  test('arms no periodic catalog read for a switch-mode hold', () => {
    const store = createQueueStore({ now: () => NOW });
    seedHold(store, 'usage_limit', 'held@example.com');
    const timers = makeTimers();
    const { health } = setup(store, timers, makeSpawn({}, 0));

    health.sync(WS);

    expect(followTimers(timers)).toEqual([]);
    health.stop(WS);
  });

  test('release that ends in a rebind records no recovery', async () => {
    const store = createQueueStore({ now: () => NOW });
    seedWaitHold(store);
    const timers = makeTimers();
    const timeline = { append: vi.fn() };
    const onPending = vi.fn(async () => ({
      resumed_beads: [],
      refusals: [],
      rebound_attempt_ids: ['att-1'],
      disarmed_attempt_ids: [],
      switched_attempt_ids: [],
      deferred_attempt_ids: []
    }));
    const env = setup(store, timers, makeSpawn({ is_error: false }, 0), {
      onPending,
      timeline
    });
    await env.health.start(WS);
    const probe = timers.entries.find(
      (entry) => !entry.fired && !entry.cleared && entry.delay !== 60_000
    );

    /** @type {NonNullable<typeof probe>} */ (probe).fired = true;
    /** @type {NonNullable<typeof probe>} */ (probe).fn();
    await flush();

    expect(store.snapshot(WS).provider_hold).toEqual({});
    expect(onPending).toHaveBeenCalled();
    expect(timeline.append).not.toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'provider_recovered' })
    );
    env.health.stop(WS);
  });

  test('release whose wait receipt meets the cap at consumption records a disarmed release', async () => {
    const store = createQueueStore({ now: () => NOW });
    seedWaitHold(store);
    const timers = makeTimers();
    const timeline = { append: vi.fn() };
    const onPending = vi.fn(async () => ({
      resumed_beads: [],
      refusals: [],
      rebound_attempt_ids: [],
      disarmed_attempt_ids: ['att-1'],
      switched_attempt_ids: [],
      deferred_attempt_ids: []
    }));
    const env = setup(store, timers, makeSpawn({ is_error: false }, 0), {
      onPending,
      timeline
    });
    await env.health.start(WS);
    const probe = timers.entries.find(
      (entry) => !entry.fired && !entry.cleared && entry.delay !== 60_000
    );

    /** @type {NonNullable<typeof probe>} */ (probe).fired = true;
    /** @type {NonNullable<typeof probe>} */ (probe).fn();
    await flush();

    expect(timeline.append).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        attempt_id: 'att-1',
        kind: 'provider_hold_released'
      })
    );
    env.health.stop(WS);
  });

  test('release whose wait receipt judgment was deferred records no recovery', async () => {
    const store = createQueueStore({ now: () => NOW });
    seedWaitHold(store);
    const timers = makeTimers();
    const timeline = { append: vi.fn() };
    const onPending = vi.fn(async () => ({
      resumed_beads: [],
      refusals: [],
      rebound_attempt_ids: [],
      disarmed_attempt_ids: [],
      switched_attempt_ids: [],
      deferred_attempt_ids: ['att-1']
    }));
    const env = setup(store, timers, makeSpawn({ is_error: false }, 0), {
      onPending,
      timeline
    });
    await env.health.start(WS);
    const probe = timers.entries.find(
      (entry) => !entry.fired && !entry.cleared && entry.delay !== 60_000
    );

    /** @type {NonNullable<typeof probe>} */ (probe).fired = true;
    /** @type {NonNullable<typeof probe>} */ (probe).fn();
    await flush();

    expect(store.snapshot(WS).provider_hold).toEqual({});
    expect(timeline.append).not.toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'provider_recovered' })
    );
    env.health.stop(WS);
  });

  test('periodic catalog read runs a follow pass on a login switched before the first observation', async () => {
    const store = createQueueStore({ now: () => NOW });
    seedWaitHold(store);
    const timers = makeTimers();
    const accountCatalog = createAccountCatalog({
      listClaude: async () => ({
        ok: true,
        active_key: 'unist@example.com',
        accounts: []
      }),
      listCodex: async () => ({ ok: true, active_key: null, accounts: [] })
    });
    const onSwitchReady = vi.fn(async () => {});
    const { health } = setup(store, timers, makeSpawn({}, 0), {
      onSwitchReady,
      accountCatalog
    });
    health.sync(WS);
    const [timer] = followTimers(timers);

    timer.fired = true;
    timer.fn();
    await flush();

    expect(onSwitchReady.mock.calls).toContainEqual([WS]);
    health.stop(WS);
  });

  test('periodic catalog read runs the follow pass again after a failed one', async () => {
    const store = createQueueStore({ now: () => NOW });
    seedWaitHold(store);
    const timers = makeTimers();
    let active_key = 'held@example.com';
    const accountCatalog = createAccountCatalog({
      listClaude: async () => ({ ok: true, active_key, accounts: [] }),
      listCodex: async () => ({ ok: true, active_key: null, accounts: [] })
    });
    const onSwitchReady = vi.fn(async () => {});
    const { health } = setup(store, timers, makeSpawn({}, 0), {
      onSwitchReady,
      accountCatalog
    });
    health.sync(WS);
    await accountCatalog.listClaude();
    await flush();
    active_key = 'unist@example.com';
    onSwitchReady.mockRejectedValue(new Error('bd show failed'));
    const [failed] = followTimers(timers);
    failed.fired = true;
    failed.fn();
    await flush();
    onSwitchReady.mockReset();
    const [next] = followTimers(timers);

    next.fired = true;
    next.fn();
    await flush();

    expect(onSwitchReady.mock.calls).toContainEqual([WS]);
    health.stop(WS);
  });
});

describe('catalog-driven usage probes', () => {
  /**
   * Exercise the same catalog read used by the existing hold-evaluation tick.
   *
   * @param {import('./account-catalog.js').Account['windows']} windows
   * @param {any} [spawnImpl]
   */
  async function setupUsage(windows, spawnImpl = makeHangingSpawn()) {
    const store = createQueueStore({ now: () => NOW });
    const timers = makeTimers();
    const account = {
      key: 'held@example.com',
      email: 'held@example.com',
      status: 'ok',
      windows
    };
    const listClaude = vi.fn(async () => ({
      ok: /** @type {const} */ (true),
      accounts: [account],
      active_key: account.key
    }));
    const accountCatalog = createAccountCatalog({
      listClaude,
      listCodex: async () => ({ ok: true, accounts: [], active_key: null })
    });
    const env = setup(store, timers, spawnImpl, { accountCatalog });
    seedHold(store, 'usage_limit', account.email, {
      resets_at: NOW + 172_800_000
    });
    await env.health.start(WS);
    return {
      ...env,
      store,
      timers,
      account,
      accountCatalog,
      listClaude,
      spawnImpl
    };
  }

  test('advances the existing timer to a model window reset plus grace', async () => {
    const env = await setupUsage([
      {
        key: 'Opus',
        pct: 100,
        resetsAt: new Date(NOW + 3_600_000).toISOString()
      },
      { key: '5h', pct: 2, resetsAt: new Date(NOW + 60_000).toISOString() }
    ]);
    const original = env.timers.next();

    await env.accountCatalog.listClaude();

    expect(original?.cleared).toBe(true);
    expect(env.timers.next()?.delay).toBe(3_660_000);
    expect(
      env.store.snapshot(WS).provider_hold.claude.targets[0]
    ).toMatchObject({
      resets_at: NOW + 172_800_000,
      next_probe_at: NOW + 3_660_000
    });
    expect(env.spawnImpl).not.toHaveBeenCalled();
  });

  test('uses the earlier generic reset when no model window exists', async () => {
    const env = await setupUsage([
      { key: 'Fable', pct: 1, resetsAt: new Date(NOW + 30_000).toISOString() },
      {
        key: '5h',
        pct: 100,
        resetsAt: new Date(NOW + 7_200_000).toISOString()
      },
      { key: '7d', pct: 100, resetsAt: new Date(NOW + 3_600_000).toISOString() }
    ]);

    await env.accountCatalog.listClaude();

    expect(env.timers.next()?.delay).toBe(3_660_000);
  });

  test.each([
    { windows: [] },
    { windows: [{ key: 'Fable', pct: 1, resetsAt: null }] },
    { windows: [{ key: 'Opus', pct: 100, resetsAt: 'invalid' }] },
    {
      windows: [
        {
          key: 'Opus',
          pct: 100,
          resetsAt: new Date(NOW + 259_200_000).toISOString()
        }
      ]
    }
  ])(
    'retains the CLI deadline without an earlier matching hint: %j',
    async ({ windows }) => {
      const env = await setupUsage(windows);
      const original = env.timers.next();
      const revision = env.store.snapshot(WS).revision;

      await env.accountCatalog.listClaude();

      expect(env.timers.next()).toBe(original);
      expect(env.store.snapshot(WS).revision).toBe(revision);
    }
  );

  test('probes immediately on available usage without clearing the target', async () => {
    const env = await setupUsage([{ key: 'Opus', pct: 4, resetsAt: null }]);

    await env.accountCatalog.listClaude();
    expect(env.timers.fireNext()).toBe(0);
    await flush();
    await env.accountCatalog.listClaude();

    expect(env.spawnImpl).toHaveBeenCalledOnce();
    expect(env.store.snapshot(WS).provider_hold.claude.targets).toHaveLength(1);
    expect(
      env.timers.entries.filter((entry) => !entry.cleared && !entry.fired)
    ).toHaveLength(1);
    env.health.stop(WS);
  });

  test.each([100, 4])(
    'rearms a rejected accelerated probe from CLI evidence at pct=%s',
    async (pct) => {
      const reset_at = NOW + 86_400_000;
      const spawnImpl = makeSpawn(
        [
          {
            type: 'rate_limit_event',
            rate_limit_info: { status: 'rejected', resetsAt: reset_at / 1000 }
          },
          {
            type: 'result',
            is_error: true,
            api_error_status: 429,
            result: "You've hit your limit"
          }
        ],
        1
      );
      const env = await setupUsage(
        [
          {
            key: 'Opus',
            pct,
            resetsAt: new Date(NOW + 3_600_000).toISOString()
          }
        ],
        spawnImpl
      );
      await env.accountCatalog.listClaude();

      env.timers.fireNext();
      await flush();
      const timer = env.timers.next();
      await env.accountCatalog.listClaude();

      expect(
        env.store.snapshot(WS).provider_hold.claude.targets[0]
      ).toMatchObject({
        resets_at: reset_at,
        next_probe_at: reset_at + 60_000,
        rearm_count: 1
      });
      expect(env.timers.next()).toBe(timer);
      expect(env.spawnImpl).toHaveBeenCalledOnce();
    }
  );

  test('observes a later catalog change without adding catalog reads', async () => {
    const env = await setupUsage([
      {
        key: 'Opus',
        pct: 100,
        resetsAt: new Date(NOW + 86_400_000).toISOString()
      }
    ]);
    await env.accountCatalog.listClaude();
    env.account.windows = [
      {
        key: 'Opus',
        pct: 100,
        resetsAt: new Date(NOW + 3_600_000).toISOString()
      }
    ];

    await env.accountCatalog.listClaude();
    const revision = env.store.snapshot(WS).revision;
    await env.accountCatalog.listClaude();

    expect(env.listClaude).toHaveBeenCalledTimes(3);
    expect(env.timers.next()?.delay).toBe(3_660_000);
    expect(env.store.snapshot(WS).revision).toBe(revision);
  });

  test('unsubscribes on stop and observes again after restart', async () => {
    const env = await setupUsage([{ key: 'Opus', pct: 4, resetsAt: null }]);
    env.health.stop(WS);

    await env.accountCatalog.listClaude();
    expect(env.timers.next()).toBeUndefined();
    await env.health.start(WS);
    await env.accountCatalog.listClaude();

    expect(env.timers.next()?.delay).toBe(0);
  });

  test('releases the hold only after an accelerated probe succeeds', async () => {
    const env = await setupUsage(
      [{ key: 'Opus', pct: 4, resetsAt: null }],
      makeSpawn({ is_error: false, result: 'ok' }, 0)
    );
    await env.accountCatalog.listClaude();
    expect(env.store.snapshot(WS).provider_hold.claude.targets).toHaveLength(1);

    env.timers.fireNext();
    await flush();

    expect(env.store.snapshot(WS).provider_hold).toEqual({});
  });
});

describe('provider health probe', () => {
  test('retains the exact agy target until its model and quota pass', async () => {
    const store = createQueueStore({ now: () => NOW });
    const timers = makeTimers();
    const confirm = vi
      .fn()
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(true);
    const env = setup(store, timers, makeHangingSpawn(), {
      agyQuota: async () => ({ state: 'unknown', reason: 'unavailable' }),
      confirmAgyModel: confirm
    });
    const target = {
      model: 'gemini-4-neon-high',
      account: 'agy:active',
      kind: 'usage_limit'
    };

    const pending = await env.health.probeTarget(WS, 'agy', target);
    const recovered = await env.health.probeTarget(WS, 'agy', target);

    expect(pending.ok).toBe(false);
    expect(recovered.ok).toBe(true);
    expect(confirm).toHaveBeenCalledWith(target.model);
  });

  test.each(['claude', 'codex'])(
    'releases an absent %s account without spawning a probe',
    async (runner) => {
      const store = createQueueStore({ now: () => NOW });
      const timers = makeTimers();
      const spawnImpl = makeHangingSpawn();
      const list = vi.fn(async () => ({ ok: true, accounts: [] }));
      const timeline = createBeadTimeline({ workspace_root: WS });
      const env = setup(store, timers, spawnImpl, {
        accountCatalog: { listClaude: list, listCodex: list },
        timeline
      });
      seedHold(store, 'outage', 'deleted', { runner });
      await env.health.start(WS);
      env.onPending.mockClear();

      timers.fireNext();
      await flush();

      expect(spawnImpl).not.toHaveBeenCalled();
      expect(store.snapshot(WS).provider_hold).toEqual({});
      expect(store.snapshot(WS).auto_resume_pending).toEqual([
        expect.objectContaining({ account: null, kind: 'provider_outage' })
      ]);
      expect(timeline.readTimeline('B1')).toEqual([
        expect.objectContaining({
          kind: 'provider_hold_released',
          summary: `${runner} 보류 해제 · account_absent`
        })
      ]);
      expect(env.onPending).toHaveBeenCalledOnce();
      expect(env.tick).toHaveBeenCalledWith(WS);
      expect(timers.next()).toBeUndefined();
    }
  );

  test('records release for attempts joining during the account lookup', async () => {
    const store = createQueueStore({ now: () => NOW });
    const timers = makeTimers();
    const timeline = createBeadTimeline({ workspace_root: WS });
    /** @type {() => void} */
    let finishListing = () => {};
    const listing = new Promise((resolve) => {
      finishListing = () => resolve({ ok: true, accounts: [] });
    });
    const env = setup(store, timers, makeHangingSpawn(), {
      accountCatalog: { listClaude: () => listing },
      timeline
    });
    seedHold(store, 'outage', 'deleted');
    await env.health.start(WS);
    timers.fireNext();
    await flush();

    seedHold(store, 'outage', 'deleted', { attempt_id: 'att-2' });
    finishListing();
    await flush();

    expect(
      store.snapshot(WS).auto_resume_pending.map((entry) => entry.attempt_id)
    ).toEqual(['att-1', 'att-2']);
    expect(timeline.readTimeline('B2')).toEqual([
      expect.objectContaining({
        attempt_id: 'att-2',
        kind: 'provider_hold_released'
      })
    ]);
  });

  test.each(['present', 'unavailable', 'throws'])(
    'keeps probing when the account catalog is %s',
    async (state) => {
      const store = createQueueStore({ now: () => NOW });
      const timers = makeTimers();
      const spawnImpl = makeHangingSpawn();
      const env = setup(store, timers, spawnImpl, {
        accountCatalog: {
          listClaude: async () => {
            if (state === 'throws') {
              throw new Error('catalog unavailable');
            }
            return {
              ok: state === 'present',
              accounts: [{ key: 'held@example.com' }]
            };
          }
        }
      });
      seedHold(store, 'usage_limit', 'held@example.com');
      await env.health.start(WS);

      timers.fireNext();
      await flush();

      expect(spawnImpl).toHaveBeenCalledOnce();
      expect(store.snapshot(WS).provider_hold.claude.targets).toHaveLength(1);
      env.health.stop(WS);
    }
  );

  test('keeps an unbound outage target when the catalog is empty', async () => {
    const store = createQueueStore({ now: () => NOW });
    const timers = makeTimers();
    const spawnImpl = makeHangingSpawn();
    const listClaude = vi.fn(async () => ({ ok: true, accounts: [] }));
    const env = setup(store, timers, spawnImpl, {
      accountCatalog: { listClaude }
    });
    seedHold(store, 'outage', null);
    await env.health.start(WS);

    timers.fireNext();
    await flush();

    expect(listClaude).not.toHaveBeenCalled();
    expect(spawnImpl).toHaveBeenCalledOnce();
    expect(store.snapshot(WS).provider_hold.claude.targets).toHaveLength(1);
    env.health.stop(WS);
  });

  test('keeps an attempt the no-progress cap stopped from resuming after a successful probe', async () => {
    const store = createQueueStore({ now: () => NOW });
    const timers = makeTimers();
    const env = setup(
      store,
      timers,
      makeSpawn({ is_error: false, result: 'ok' }, 0)
    );
    seedHold(store, 'usage_limit', 'held@example.com', { resets_at: NOW });
    capWithoutProgress(store, 'att-1');
    await env.health.start(WS);

    timers.fireNext();
    await flush();

    expect(store.snapshot(WS).attempts['att-1'].auto_resume_refused).toBe(
      'no_progress'
    );
    expect(store.snapshot(WS).auto_resume_pending).toEqual([]);
    expect(store.snapshot(WS).provider_hold).toEqual({});
  });

  test('reports a recovered release with only a disarmed attempt as a plain release', async () => {
    const store = createQueueStore({ now: () => NOW });
    const timers = makeTimers();
    const timeline = createBeadTimeline({ workspace_root: WS });
    const env = setup(
      store,
      timers,
      makeSpawn({ is_error: false, result: 'ok' }, 0),
      { timeline }
    );
    seedHold(store, 'usage_limit', 'held@example.com', { resets_at: NOW });
    capWithoutProgress(store, 'att-1');
    await env.health.start(WS);

    timers.fireNext();
    await flush();

    expect(
      timeline.readTimeline('B1').map((entry) => [entry.kind, entry.summary])
    ).toEqual([
      [
        'provider_hold_released',
        'claude 보류 해제 · 자동 재개 안 함 — 진척 없는 자동 재개 2회 연속'
      ]
    ]);
  });

  test('records a recovery beside the release of a disarmed attempt', async () => {
    const store = createQueueStore({ now: () => NOW });
    const timers = makeTimers();
    const timeline = createBeadTimeline({ workspace_root: WS });
    const env = setup(
      store,
      timers,
      makeSpawn({ is_error: false, result: 'ok' }, 0),
      { timeline }
    );
    seedHold(store, 'usage_limit', 'held@example.com', { resets_at: NOW });
    capWithoutProgress(store, 'att-1');
    seedHold(store, 'usage_limit', 'held@example.com', {
      resets_at: NOW,
      attempt_id: 'att-2'
    });
    await env.health.start(WS);

    timers.fireNext();
    await flush();

    expect([
      timeline.readTimeline('B2').map((entry) => entry.kind),
      timeline.readTimeline('B1').map((entry) => entry.kind)
    ]).toEqual([['provider_recovered'], ['provider_hold_released']]);
  });

  test('records a recovery for every receipted attempt in one workspace', async () => {
    const store = createQueueStore({ now: () => NOW });
    const timers = makeTimers();
    const timeline = createBeadTimeline({ workspace_root: WS });
    const env = setup(
      store,
      timers,
      makeSpawn({ is_error: false, result: 'ok' }, 0),
      { timeline }
    );
    seedHold(store, 'usage_limit', 'held@example.com', { resets_at: NOW });
    seedHold(store, 'usage_limit', 'held@example.com', {
      resets_at: NOW,
      attempt_id: 'att-2'
    });
    await env.health.start(WS);

    timers.fireNext();
    await flush();

    expect([
      timeline.readTimeline('B1').map((entry) => entry.kind),
      timeline.readTimeline('B2').map((entry) => entry.kind)
    ]).toEqual([['provider_recovered'], ['provider_recovered']]);
  });

  test('records a leaf-held session recovery without the codex account (UI-gggh)', async () => {
    const store = createQueueStore({ now: () => NOW });
    const timers = makeTimers();
    const timeline = createBeadTimeline({ workspace_root: WS });
    const env = setup(
      store,
      timers,
      makeSpawn(
        [
          { type: 'thread.started', thread_id: 'probe-thread' },
          { type: 'turn.started' },
          {
            type: 'item.completed',
            item: { id: 'item_0', type: 'agent_message', text: 'ok' }
          },
          { type: 'turn.completed', usage: { input_tokens: 1 } }
        ],
        0
      ),
      {
        timeline,
        catalog: {
          model_index: { opus: 'claude', astra: 'codex' },
          runners: {
            claude: {
              command: 'claude',
              efforts: [],
              models: { opus: { id: 'claude-opus-4-8' } }
            },
            codex: {
              command: 'codex',
              efforts: [],
              models: { astra: { id: 'gpt-6-astra' } }
            }
          }
        },
        prepareCodexAccountHome: vi.fn(
          async (/** @type {any} */ input) =>
            /** @type {any} */ ({ ok: true, home_dir: input.home_dir })
        ),
        codexAccountHomeDir: (/** @type {string} */ key) =>
          `/state/homes/${key}`,
        codexRoot: '/root/.codex'
      }
    );
    store.appendAttempt(WS, {
      expected_revision: store.snapshot(WS).revision,
      attempt: { attempt_id: 'att-1', bead_id: 'B1' }
    });
    store.updateAttempt(WS, {
      attempt_id: 'att-1',
      patch: { runner: 'claude', model: 'opus', status: 'running' }
    });
    store.holdProviderAttempt(WS, {
      attempt_id: 'att-1',
      patch: {
        status: 'paused',
        cause: 'provider_outage:usage_limit',
        finished_at: NOW
      },
      runner: 'codex',
      target: {
        kind: 'usage_limit',
        model: 'astra',
        account: 'codex-two',
        detail: 'usage_limit',
        last_error: 'usage_limit',
        resets_at: NOW,
        rearm_count: 0,
        attempt_ids: []
      },
      cross_runner: true
    });
    seedHold(store, 'usage_limit', 'codex-two', {
      attempt_id: 'att-2',
      runner: 'codex',
      model: 'astra',
      resets_at: NOW
    });
    await env.health.start(WS);

    timers.fireNext();
    await flush();

    expect([
      timeline
        .readTimeline('B1')
        .map((entry) => [entry.kind, entry.summary, entry.account ?? null]),
      timeline
        .readTimeline('B2')
        .map((entry) => [entry.kind, entry.summary, entry.account ?? null])
    ]).toEqual([
      [['provider_recovered', 'codex 공급자 회복 (리프)', null]],
      [['provider_recovered', 'codex 공급자 회복', 'codex-two']]
    ]);
  });

  test('records only plain releases for an account-absent receipt and disarm', async () => {
    const store = createQueueStore({ now: () => NOW });
    const timers = makeTimers();
    const timeline = createBeadTimeline({ workspace_root: WS });
    const list = vi.fn(async () => ({ ok: true, accounts: [] }));
    const env = setup(store, timers, makeHangingSpawn(), {
      accountCatalog: { listClaude: list },
      timeline
    });
    seedHold(store, 'outage', 'deleted');
    capWithoutProgress(store, 'att-1');
    seedHold(store, 'outage', 'deleted', { attempt_id: 'att-2' });
    await env.health.start(WS);

    timers.fireNext();
    await flush();

    expect([
      timeline.readTimeline('B1').map((entry) => [entry.kind, entry.summary]),
      timeline.readTimeline('B2').map((entry) => [entry.kind, entry.summary])
    ]).toEqual([
      [
        [
          'provider_hold_released',
          'claude 보류 해제 · account_absent · 자동 재개 안 함 — 진척 없는 자동 재개 2회 연속'
        ]
      ],
      [['provider_hold_released', 'claude 보류 해제 · account_absent']]
    ]);
  });

  test('uses the catalog model and held Claude account route', async () => {
    const store = createQueueStore({ now: () => NOW });
    const timers = makeTimers();
    const spawnImpl = makeSpawn({ is_error: false, result: 'ok' }, 0);
    const env = setup(store, timers, spawnImpl);

    const result = await env.health.probeTarget(WS, 'claude', {
      kind: 'outage',
      model: 'opus',
      account: 'held@example.com',
      detail: 'overloaded_529',
      last_error: 'API Error: 529',
      resets_at: null,
      rearm_count: 0,
      attempt_ids: ['att-1']
    });

    expect(result.ok).toBe(true);
    expect(spawnImpl).toHaveBeenCalledWith(
      '/bin/cswap',
      [
        'run',
        'held@example.com',
        '--share-history',
        '--',
        'claude',
        '-p',
        'ok',
        '--model',
        'claude-opus-4-8',
        '--output-format',
        'stream-json',
        '--verbose'
      ],
      expect.objectContaining({ cwd: WS, shell: false })
    );
  });

  // RED 2 (spec §5)
  test('advances the outage backoff and caps at one hour', async () => {
    const store = createQueueStore({ now: () => NOW });
    const timers = makeTimers();
    const spawnImpl = makeSpawn(
      { type: 'result', is_error: true, result: 'API Error: 529 Overloaded' },
      1
    );
    const env = setup(store, timers, spawnImpl);
    seedHold(store, 'outage', null);
    await env.health.start(WS);
    /** @type {number[]} */
    const observed = [];

    for (let index = 0; index < OUTAGE_BACKOFF_MS.length + 1; index += 1) {
      observed.push(timers.fireNext());
      await flush();
    }

    expect(observed).toEqual([...OUTAGE_BACKOFF_MS, 3_600_000]);
  });

  test('persists recovery before consuming resumes and opening the gate', async () => {
    const store = createQueueStore({ now: () => NOW });
    const timers = makeTimers();
    const spawnImpl = makeSpawn({ is_error: false, result: 'ok' }, 0);
    /** @type {string[]} */
    const order = [];
    const settle = store.settleProviderMembers.bind(store);
    vi.spyOn(store, 'settleProviderMembers').mockImplementation(
      (workspace, input) => {
        const settled = settle(workspace, input);
        if (settled.ok) {
          order.push('persist');
        }
        return settled;
      }
    );
    const env = setup(store, timers, spawnImpl, {
      onPending: async () => {
        order.push('consume');
        if (order.includes('persist')) {
          expect(store.snapshot(WS).provider_hold).toEqual({});
        }
        return { resumed_beads: ['B1'], refusals: [] };
      },
      notify: { providerChanged: () => order.push('notify') },
      tick: async () => {
        order.push('tick');
      }
    });
    seedHold(store, 'outage', null);
    await env.health.start(WS);
    order.length = 0;

    timers.fireNext();
    await flush();

    expect(order).toEqual(['persist', 'notify', 'consume', 'tick']);
    expect(store.snapshot(WS).auto_resume_pending[0]).toMatchObject({
      attempt_id: 'att-1',
      account: null,
      kind: 'provider_outage'
    });
  });

  test('rearms a repeated usage limit with its new reset', async () => {
    const store = createQueueStore({ now: () => NOW });
    const timers = makeTimers();
    const spawnImpl = makeSpawn(
      {
        type: 'result',
        is_error: true,
        api_error_status: 429,
        result: "You've hit your session limit · resets 6pm (Asia/Seoul)"
      },
      1
    );
    const env = setup(store, timers, spawnImpl);
    seedHold(store, 'usage_limit', 'held@example.com', {
      resets_at: NOW - 60_000
    });
    const original = store.snapshot(WS).provider_hold.claude.targets[0];
    store.providerHolds.update(String(original.target_id), {
      detail: 'credential'
    });
    await env.health.start(WS);

    expect(timers.fireNext()).toBe(0);
    await flush();

    const target = store.snapshot(WS).provider_hold.claude.targets[0];
    expect(target.kind).toBe('usage_limit');
    expect(target.detail).toBe('usage_limit');
    expect(target.rearm_count).toBe(1);
    expect(target.resets_at).toBe(Date.parse('2026-09-03T09:00:00Z'));
  });

  test('marks a usage target as credential held after a session login rejection', async () => {
    const store = createQueueStore({ now: () => NOW });
    const timers = makeTimers();
    const env = setup(
      store,
      timers,
      makeSpawn(
        { is_error: true, result: 'Account-3 session login is not valid' },
        1
      )
    );
    seedHold(store, 'usage_limit', 'held@example.com', { resets_at: NOW });
    await env.health.start(WS);

    timers.fireNext();
    await flush();

    expect(store.snapshot(WS).provider_hold.claude.targets[0]).toMatchObject({
      kind: 'usage_limit',
      detail: 'credential',
      account: 'held@example.com',
      rearm_count: 1
    });
  });

  test('waits fifteen minutes when a usage limit has no reset time', async () => {
    const store = createQueueStore({ now: () => NOW });
    const timers = makeTimers();
    const env = setup(
      store,
      timers,
      makeSpawn({ is_error: false, result: 'ok' }, 0)
    );
    seedHold(store, 'usage_limit', 'held@example.com');

    await env.health.start(WS);

    expect(timers.next()?.delay).toBe(900_000);
  });

  test('promotes a usage target only for a classified provider outage', async () => {
    const store = createQueueStore({ now: () => NOW });
    const timers = makeTimers();
    const spawnImpl = makeSpawn(
      { type: 'result', is_error: true, result: 'API Error: 529 Overloaded' },
      1
    );
    const env = setup(store, timers, spawnImpl);
    seedHold(store, 'usage_limit', 'held@example.com', {
      resets_at: NOW - 60_000
    });
    await env.health.start(WS);

    timers.fireNext();
    await flush();

    const target = store.snapshot(WS).provider_hold.claude.targets[0];
    expect(target.kind).toBe('outage');
    expect(target.attempt_ids).toEqual(['att-1']);
  });

  test.each([
    { result: 'permission denied' },
    { api_error_status: 401, result: '401 Unauthorized: Missing bearer' },
    {
      api_error_status: 403,
      result:
        'Your organization has disabled Claude subscription access for Claude Code'
    }
  ])(
    'keeps failed account probes scoped to the usage target: %j',
    async (failure) => {
      const store = createQueueStore({ now: () => NOW });
      const timers = makeTimers();
      const spawnImpl = makeSpawn(
        { type: 'result', is_error: true, ...failure },
        1
      );
      const env = setup(store, timers, spawnImpl);
      seedHold(store, 'usage_limit', 'held@example.com', {
        resets_at: NOW - 60_000
      });
      await env.health.start(WS);

      timers.fireNext();
      await flush();

      const target = store.snapshot(WS).provider_hold.claude.targets[0];
      expect(target).toMatchObject({
        kind: 'usage_limit',
        account: 'held@example.com',
        rearm_count: 1,
        resets_at: NOW - 60_000,
        last_error:
          'api_error_status' in failure ? failure.result : 'probe_failed',
        attempt_ids: ['att-1']
      });
      expect(timers.next()?.delay).toBe(OUTAGE_BACKOFF_MS[1]);
    }
  );

  test('backs off repeated unclassified usage probes instead of reusing an expired reset', async () => {
    const store = createQueueStore({ now: () => NOW });
    const timers = makeTimers();
    const env = setup(
      store,
      timers,
      makeSpawn({ type: 'result', is_error: true, result: 'unknown' }, 1)
    );
    seedHold(store, 'usage_limit', 'held@example.com', {
      resets_at: NOW - 60_000
    });
    await env.health.start(WS);
    /** @type {number[]} */
    const delays = [];

    for (let index = 0; index < OUTAGE_BACKOFF_MS.length + 1; index += 1) {
      timers.fireNext();
      await flush();
      env.health.sync(WS);
      const next = timers.next();
      if (!next) {
        throw new Error('usage probe was not rearmed');
      }
      delays.push(next.delay);
    }

    expect(delays).toEqual([
      ...OUTAGE_BACKOFF_MS.slice(1),
      3_600_000,
      3_600_000
    ]);
    expect(store.snapshot(WS).provider_hold.claude.targets[0]).toMatchObject({
      kind: 'usage_limit',
      rearm_count: OUTAGE_BACKOFF_MS.length + 1
    });
  });

  test('rearms usage targets beyond three resets', async () => {
    const store = createQueueStore({ now: () => NOW });
    const timers = makeTimers();
    const spawnImpl = makeSpawn(
      {
        type: 'result',
        is_error: true,
        api_error_status: 429,
        result: "You've hit your session limit · resets 6pm (Asia/Seoul)"
      },
      1
    );
    const env = setup(store, timers, spawnImpl);
    seedHold(store, 'usage_limit', 'held@example.com', { rearm_count: 3 });

    await env.health.start(WS);
    expect(timers.next()?.delay).toBe(900_000);
    timers.fireNext();
    await flush();

    expect(timers.next()).toBeDefined();
    expect(spawnImpl).toHaveBeenCalledTimes(1);
    expect(store.snapshot(WS).provider_hold.claude.targets[0].rearm_count).toBe(
      4
    );
  });

  test('restores usage probing across a cold restart without disarming', async () => {
    const first_store = createQueueStore({ now: () => NOW });
    const first_timers = makeTimers();
    const probe_result = {
      type: 'result',
      is_error: true,
      api_error_status: 429,
      result: "You've hit your session limit · resets 6pm (Asia/Seoul)"
    };
    const first = setup(first_store, first_timers, makeSpawn(probe_result, 1));
    seedHold(first_store, 'usage_limit', 'held@example.com', {
      rearm_count: 3
    });
    await first.health.start(WS);
    await flush();
    first.health.stop(WS);

    const restarted_store = createQueueStore({ now: () => NOW });
    const restarted_timers = makeTimers();
    const restarted_spawn = makeSpawn(probe_result, 1);
    const restarted = setup(restarted_store, restarted_timers, restarted_spawn);

    await restarted.health.start(WS);
    await flush();

    expect(
      restarted_store.snapshot(WS).attempts['att-1'].auto_resume_refused
    ).toBeNull();
    expect(restarted_spawn).not.toHaveBeenCalled();
    expect(restarted_timers.next()?.delay).toBe(900_000);
  });

  test('recovers a repeatedly rearmed usage target at the scheduled probe', async () => {
    const store = createQueueStore({ now: () => NOW });
    const timers = makeTimers();
    const spawnImpl = makeSpawn({ is_error: false, result: 'ok' }, 0);
    const env = setup(store, timers, spawnImpl);
    seedHold(store, 'usage_limit', 'held@example.com', { rearm_count: 3 });

    await env.health.start(WS);
    timers.fireNext();
    await flush();

    expect(store.snapshot(WS).provider_hold).toEqual({});
  });

  // RED 1 (spec §5)
  test('keeps arming an outage probe past the twenty-four hour mark', async () => {
    const store = createQueueStore({ now: () => NOW });
    const timers = makeTimers();
    const spawnImpl = makeSpawn(
      { type: 'result', is_error: true, result: 'API Error: 529 Overloaded' },
      1
    );
    const env = setup(store, timers, spawnImpl, {
      now: () => NOW + 25 * 60 * 60 * 1000
    });
    seedHold(store, 'outage', null);

    await env.health.start(WS);
    await flush();

    expect(timers.next()).toBeDefined();
    expect(store.snapshot(WS).provider_hold.claude.targets).toHaveLength(1);
  });

  test('arms an aged usage target at reset plus sixty seconds', async () => {
    const store = createQueueStore({ now: () => NOW });
    const timers = makeTimers();
    const spawnImpl = makeSpawn({ is_error: false, result: 'ok' }, 0);
    const env = setup(store, timers, spawnImpl, {
      now: () => NOW + 25 * 60 * 60 * 1000
    });
    seedHold(store, 'usage_limit', 'held@example.com', {
      resets_at: NOW + 26 * 60 * 60 * 1000
    });

    await env.health.start(WS);
    await flush();

    expect(timers.next()?.delay).toBe(3_660_000);
    expect(spawnImpl).not.toHaveBeenCalled();
  });

  test('arms an outage target at the first rung of the backoff setting', async () => {
    __setTimingOverridesForTest({
      provider_outage_backoff_seconds: [180, 300, 600, 900, 1800, 7200]
    });
    const store = createQueueStore({ now: () => NOW });
    const timers = makeTimers();
    const env = setup(
      store,
      timers,
      makeSpawn({ is_error: false, result: 'ok' }, 0)
    );
    seedHold(store, 'outage', null);

    await env.health.start(WS);

    expect(timers.next()?.delay).toBe(180_000);
  });

  test('arms an unknown-reset usage target at the unknown-reset setting', async () => {
    __setTimingOverridesForTest({ provider_usage_unknown_reset_seconds: 1800 });
    const store = createQueueStore({ now: () => NOW });
    const timers = makeTimers();
    const env = setup(
      store,
      timers,
      makeSpawn({ is_error: false, result: 'ok' }, 0)
    );
    seedHold(store, 'usage_limit', 'held@example.com', { resets_at: null });

    await env.health.start(WS);

    expect(timers.next()?.delay).toBe(1_800_000);
  });

  test('arms a usage target at reset plus the grace setting', async () => {
    __setTimingOverridesForTest({ provider_usage_reset_grace_seconds: 120 });
    const store = createQueueStore({ now: () => NOW });
    const timers = makeTimers();
    const env = setup(
      store,
      timers,
      makeSpawn({ is_error: false, result: 'ok' }, 0)
    );
    seedHold(store, 'usage_limit', 'held@example.com', {
      resets_at: NOW + 3_600_000
    });

    await env.health.start(WS);

    expect(timers.next()?.delay).toBe(3_720_000);
  });

  test('schedules a repeatedly rearmed target during a standalone sync', async () => {
    const store = createQueueStore({ now: () => NOW });
    const timers = makeTimers();
    const spawnImpl = makeSpawn({ is_error: false, result: 'ok' }, 0);
    const env = setup(store, timers, spawnImpl);
    seedHold(store, 'usage_limit', 'held@example.com', { rearm_count: 3 });

    env.health.sync(WS);
    await flush();

    expect(spawnImpl).not.toHaveBeenCalled();
    expect(timers.next()?.delay).toBe(900_000);
    expect(store.snapshot(WS).provider_hold.claude.targets).toHaveLength(1);
  });

  test('keeps the revision stable for an already scheduled usage target', async () => {
    const store = createQueueStore({ now: () => NOW });
    const timers = makeTimers();
    const env = setup(
      store,
      timers,
      makeSpawn({ is_error: false, result: 'ok' }, 0)
    );
    seedHold(store, 'usage_limit', 'held@example.com', { rearm_count: 3 });
    env.health.sync(WS);
    await flush();
    const revision = store.snapshot(WS).revision;

    env.health.sync(WS);
    await flush();

    expect(store.snapshot(WS).revision).toBe(revision);
  });

  test('skips a repeatedly rearmed target whose probe is already in flight', async () => {
    const store = createQueueStore({ now: () => NOW });
    const timers = makeTimers();
    const spawnImpl = makeHangingSpawn();
    const env = setup(store, timers, spawnImpl);
    seedHold(store, 'usage_limit', 'held@example.com', { rearm_count: 3 });
    env.health.probeNow('claude');

    await env.health.start(WS);
    await flush();

    expect(spawnImpl).toHaveBeenCalledTimes(1);
  });

  test('keeps probing a young outage target', async () => {
    const store = createQueueStore({ now: () => NOW });
    const timers = makeTimers();
    const spawnImpl = makeSpawn(
      { type: 'result', is_error: true, result: 'API Error: 529 Overloaded' },
      1
    );
    const env = setup(store, timers, spawnImpl, {
      now: () => NOW + 23 * 60 * 60 * 1000
    });
    seedHold(store, 'outage', null);

    await env.health.start(WS);
    await flush();

    expect(timers.next()).toBeDefined();
  });

  test('does not probe or recover an unscoped usage-limit target', async () => {
    const store = createQueueStore({ now: () => NOW });
    const timers = makeTimers();
    const spawnImpl = makeSpawn({ is_error: false, result: 'ok' }, 0);
    const env = setup(store, timers, spawnImpl);
    seedHold(store, 'usage_limit', null);

    await env.health.start(WS);

    expect(timers.next()).toBeUndefined();
    expect(spawnImpl).not.toHaveBeenCalled();
    expect(env.onPending).toHaveBeenCalledTimes(1);
    expect(store.snapshot(WS).provider_hold.claude.targets).toHaveLength(1);
  });

  // RED 3 (spec §5)
  test('demotes an accounted outage target whose probe reads as a usage limit', async () => {
    const store = createQueueStore({ now: () => NOW });
    const timers = makeTimers();
    const spawnImpl = makeSpawn(
      {
        type: 'result',
        is_error: true,
        api_error_status: 429,
        result: "You've hit your session limit · resets 6pm (Asia/Seoul)"
      },
      1
    );
    const env = setup(store, timers, spawnImpl);
    seedHold(store, 'outage', 'held@example.com');
    await env.health.start(WS);

    timers.fireNext();
    await flush();

    const target = store.snapshot(WS).provider_hold.claude.targets[0];
    expect(target.kind).toBe('usage_limit');
    expect(target.resets_at).toBe(Date.parse('2026-09-03T09:00:00Z'));
  });

  test('demotes an outage whose probe stream carries a rejected account window', async () => {
    const store = createQueueStore({ now: () => NOW });
    const timers = makeTimers();
    const spawnImpl = makeSpawn(
      [
        { type: 'system', subtype: 'init' },
        {
          type: 'rate_limit_event',
          rate_limit_info: { status: 'rejected', resetsAt: 1790679600 }
        },
        {
          type: 'result',
          is_error: true,
          api_error_status: 429,
          result: "You've reached your Fable limit."
        }
      ],
      1
    );
    const env = setup(store, timers, spawnImpl);
    seedHold(store, 'outage', 'held@example.com');
    await env.health.start(WS);

    timers.fireNext();
    await flush();

    expect(store.snapshot(WS).provider_hold.claude.targets[0]).toMatchObject({
      kind: 'usage_limit',
      resets_at: 1790679600000
    });
  });

  test.each([
    { api_error_status: 401, result: '401 Unauthorized: Missing bearer' },
    {
      api_error_status: 403,
      result:
        'Your organization has disabled Claude subscription access for Claude Code'
    }
  ])(
    'narrows an existing outage after an account failure: %j',
    async (failure) => {
      const store = createQueueStore({ now: () => NOW });
      const timers = makeTimers();
      const spawnImpl = makeSpawn(
        { type: 'result', is_error: true, ...failure },
        1
      );
      const env = setup(store, timers, spawnImpl);
      seedHold(store, 'outage', 'held@example.com', { rearm_count: 49 });
      await env.health.start(WS);

      timers.fireNext();
      await flush();

      expect(store.snapshot(WS).provider_hold.claude.targets[0]).toMatchObject({
        kind: 'usage_limit',
        account: 'held@example.com',
        resets_at: null,
        rearm_count: 49,
        last_error: failure.result,
        attempt_ids: ['att-1']
      });
      expect(env.tick).toHaveBeenCalledTimes(1);
      expect(timers.next()?.delay).toBe(900_000);
    }
  );

  test('keeps an existing outage when the failed probe is unclassified', async () => {
    const store = createQueueStore({ now: () => NOW });
    const timers = makeTimers();
    const env = setup(
      store,
      timers,
      makeSpawn({ type: 'result', is_error: true, result: 'unknown' }, 1)
    );
    seedHold(store, 'outage', 'held@example.com');
    await env.health.start(WS);

    timers.fireNext();
    await flush();

    expect(store.snapshot(WS).provider_hold.claude.targets[0].kind).toBe(
      'outage'
    );
    expect(env.tick).not.toHaveBeenCalled();
  });

  // RED 4 (spec §5)
  test('carries the rearm count and hold since through that demotion', async () => {
    const store = createQueueStore({ now: () => NOW });
    const timers = makeTimers();
    const spawnImpl = makeSpawn(
      {
        type: 'result',
        is_error: true,
        api_error_status: 429,
        result: "You've hit your session limit · resets 6pm (Asia/Seoul)"
      },
      1
    );
    const env = setup(store, timers, spawnImpl);
    seedHold(store, 'outage', 'held@example.com', { rearm_count: 2 });
    await env.health.start(WS);

    timers.fireNext();
    await flush();

    const hold = store.snapshot(WS).provider_hold.claude;
    expect(hold.targets[0].kind).toBe('usage_limit');
    expect(hold.targets[0].rearm_count).toBe(2);
    expect(hold.since).toBe(NOW);
  });

  // impl review r1 — 재분류로 게이트가 계정 단위로 좁아진 즉시 다른 계정의
  // 대기 행이 흘러야 하므로 스케줄러 tick이 한 번 돈다.
  test('ticks the scheduler once the demotion has narrowed the gate', async () => {
    const store = createQueueStore({ now: () => NOW });
    const timers = makeTimers();
    const spawnImpl = makeSpawn(
      {
        type: 'result',
        is_error: true,
        api_error_status: 429,
        result: "You've hit your session limit · resets 6pm (Asia/Seoul)"
      },
      1
    );
    const env = setup(store, timers, spawnImpl);
    seedHold(store, 'outage', 'held@example.com');
    await env.health.start(WS);

    timers.fireNext();
    await flush();

    expect(store.snapshot(WS).provider_hold.claude.targets[0].kind).toBe(
      'usage_limit'
    );
    expect(env.tick).toHaveBeenCalledWith(WS);
  });

  // 보존 22 (spec §5)
  test('keeps an unaccounted outage target on the outage path', async () => {
    const store = createQueueStore({ now: () => NOW });
    const timers = makeTimers();
    const spawnImpl = makeSpawn(
      {
        type: 'result',
        is_error: true,
        api_error_status: 429,
        result: "You've hit your session limit · resets 6pm (Asia/Seoul)"
      },
      1
    );
    const env = setup(store, timers, spawnImpl);
    seedHold(store, 'outage', null);
    await env.health.start(WS);

    timers.fireNext();
    await flush();

    expect(store.snapshot(WS).provider_hold.claude.targets[0].kind).toBe(
      'outage'
    );
  });

  // RED 5 (spec §5)
  test('probes every eligible target now and clears their armed timers', async () => {
    const store = createQueueStore({ now: () => NOW });
    const timers = makeTimers();
    const spawnImpl = makeSpawn(
      { type: 'result', is_error: true, result: 'API Error: 529 Overloaded' },
      1
    );
    const env = setup(store, timers, spawnImpl);
    seedHold(store, 'outage', null);
    seedHold(store, 'outage', 'held@example.com', {
      attempt_id: 'att-2',
      model: 'sonnet'
    });
    await env.health.start(WS);
    const armed_before = timers.entries.length;

    const result = env.health.probeNow('claude');
    await flush();

    expect(result.armed).toBe(2);
    expect(
      timers.entries.slice(0, armed_before).every((entry) => entry.cleared)
    ).toBe(true);
    expect(spawnImpl).toHaveBeenCalledTimes(2);
  });

  // RED 6 (spec §5)
  test('probes a capped usage-limit target that has no timer left', async () => {
    const store = createQueueStore({ now: () => NOW });
    const timers = makeTimers();
    const spawnImpl = makeSpawn({ is_error: false, result: 'ok' }, 0);
    const env = setup(store, timers, spawnImpl);
    seedHold(store, 'usage_limit', 'held@example.com', { rearm_count: 3 });
    env.health.sync(WS);
    await flush();

    const result = env.health.probeNow('claude');
    await flush();

    expect(timers.next()).toBeUndefined();
    expect(result.armed).toBe(1);
    expect(spawnImpl).toHaveBeenCalledTimes(1);
  });

  // RED 7 (spec §5)
  test('skips an unaccounted usage-limit target on a manual probe', async () => {
    const store = createQueueStore({ now: () => NOW });
    const timers = makeTimers();
    const spawnImpl = makeSpawn({ is_error: false, result: 'ok' }, 0);
    const env = setup(store, timers, spawnImpl);
    seedHold(store, 'usage_limit', null);
    await env.health.start(WS);

    const result = env.health.probeNow('claude');
    await flush();

    expect(result).toEqual({ armed: 0, eligible: 0 });
    expect(spawnImpl).not.toHaveBeenCalled();
  });

  test('probes only the verified login account when another account is also held', async () => {
    const store = createQueueStore({ now: () => NOW });
    const timers = makeTimers();
    const spawnImpl = makeHangingSpawn();
    const env = setup(store, timers, spawnImpl);
    seedHold(store, 'usage_limit', 'first@example.com');
    seedHold(store, 'usage_limit', 'second@example.com', {
      attempt_id: 'att-2'
    });
    await env.health.start(WS);

    const result = env.health.probeNow('claude', 'first@example.com');

    expect(result).toEqual({ armed: 1, eligible: 1 });
  });

  // RED 8 (spec §5)
  test('keeps the outage failure count across a manual probe', async () => {
    const store = createQueueStore({ now: () => NOW });
    const timers = makeTimers();
    const spawnImpl = makeSpawn(
      { type: 'result', is_error: true, result: 'API Error: 529 Overloaded' },
      1
    );
    const env = setup(store, timers, spawnImpl);
    seedHold(store, 'outage', null);
    await env.health.start(WS);
    timers.fireNext();
    await flush();
    timers.fireNext();
    await flush();

    env.health.probeNow('claude');
    await flush();

    expect(timers.next()?.delay).toBe(480_000);
  });

  // RED 9 (spec §5)
  test('counts an in-flight target as eligible but does not fire it twice', async () => {
    const store = createQueueStore({ now: () => NOW });
    const timers = makeTimers();
    const spawnImpl = makeHangingSpawn();
    const env = setup(store, timers, spawnImpl);
    seedHold(store, 'outage', null);
    await env.health.start(WS);

    const first = env.health.probeNow('claude');
    const second = env.health.probeNow('claude');

    expect([first.armed, second.armed, second.eligible]).toEqual([1, 0, 1]);
  });

  // RED 10 (spec §5)
  test('arms no second timer while a probe is still running', async () => {
    const store = createQueueStore({ now: () => NOW });
    const timers = makeTimers();
    const spawnImpl = makeHangingSpawn();
    const env = setup(store, timers, spawnImpl);
    seedHold(store, 'outage', null);
    await env.health.start(WS);
    timers.fireNext();
    const armed_before = timers.entries.length;

    env.health.sync(WS);

    expect(timers.entries.length).toBe(armed_before);
  });

  // RED 11 (spec §5)
  test('fires the same target again once its probe has finished', async () => {
    const store = createQueueStore({ now: () => NOW });
    const timers = makeTimers();
    const spawnImpl = makeSpawn(
      { type: 'result', is_error: true, result: 'API Error: 529 Overloaded' },
      1
    );
    const env = setup(store, timers, spawnImpl);
    seedHold(store, 'outage', null);
    await env.health.start(WS);
    env.health.probeNow('claude');
    await flush();

    const again = env.health.probeNow('claude');
    await flush();

    expect(again.armed).toBe(1);
    expect(spawnImpl).toHaveBeenCalledTimes(2);
  });

  test('keeps the target identity through a demotion', async () => {
    const store = createQueueStore({ now: () => NOW });
    const timers = makeTimers();
    const spawnImpl = makeSpawn(
      {
        type: 'result',
        is_error: true,
        api_error_status: 429,
        result: "You've hit your session limit · resets 6pm (Asia/Seoul)"
      },
      1
    );
    const env = setup(store, timers, spawnImpl);
    seedHold(store, 'outage', 'held@example.com');
    const before = store.snapshot(WS).provider_hold.claude.targets[0];
    await env.health.start(WS);

    timers.fireNext();
    await flush();

    expect(store.snapshot(WS).provider_hold.claude.targets[0]).toMatchObject({
      kind: 'usage_limit',
      target_id: before.target_id,
      attempt_ids: ['att-1']
    });
  });
});

describe('server-global probes and releases (UI-3v1h §5.4)', () => {
  const OTHER = '/tmp/example-workspace/project-b';

  /**
   * Hold one attempt of a workspace on a target.
   *
   * @param {ReturnType<typeof createQueueStore>} store
   * @param {string} workspace
   * @param {string} attempt_id
   * @param {{ kind?: 'outage'|'usage_limit', account?: string|null, resets_at?: number|null, auto_switch?: { candidate_account: string|null } }} [input]
   */
  function holdIn(store, workspace, attempt_id, input = {}) {
    const kind = input.kind ?? 'usage_limit';
    store.appendAttempt(workspace, {
      expected_revision: store.snapshot(workspace).revision,
      attempt: { attempt_id, bead_id: `B-${attempt_id}` }
    });
    store.updateAttempt(workspace, {
      attempt_id,
      patch: { runner: 'claude', model: 'opus', status: 'running' }
    });
    return store.holdProviderAttempt(workspace, {
      attempt_id,
      patch: {
        status: 'paused',
        cause: `provider_outage:${kind}`,
        finished_at: NOW
      },
      runner: 'claude',
      target: {
        kind,
        model: 'opus',
        account:
          input.account === undefined ? 'held@example.com' : input.account,
        detail: kind,
        last_error: kind,
        resets_at: input.resets_at === undefined ? NOW : input.resets_at,
        rearm_count: 0,
        attempt_ids: []
      },
      ...(input.auto_switch ? { auto_switch: input.auto_switch } : {})
    });
  }

  /**
   * Register OTHER's own collaborators on the shared controller.
   *
   * @param {ReturnType<typeof setup>} env
   * @param {string[]} [resumed_beads]
   */
  function registerOther(env, resumed_beads = ['B-b1']) {
    const hooks = {
      repo: OTHER,
      notify: env.notify,
      onPending: vi.fn(async () => ({ resumed_beads, refusals: [] })),
      tick: vi.fn(async () => {})
    };
    env.health.register(OTHER, hooks);
    return hooks;
  }

  test('probes a target two workspaces wait on with one process', async () => {
    const store = createQueueStore({ now: () => NOW });
    const timers = makeTimers();
    const spawnImpl = makeHangingSpawn();
    const env = setup(store, timers, spawnImpl);
    registerOther(env);
    holdIn(store, WS, 'a1');
    holdIn(store, OTHER, 'b1');
    await env.health.start(WS);
    await env.health.start(OTHER);
    const armed = timers.entries.filter(
      (entry) => !entry.fired && !entry.cleared
    ).length;

    timers.fireNext();
    await flush();

    expect(armed).toBe(1);
    expect(spawnImpl).toHaveBeenCalledOnce();
  });

  test('writes a receipt in both workspaces and ticks both', async () => {
    const store = createQueueStore({ now: () => NOW });
    const timers = makeTimers();
    const env = setup(
      store,
      timers,
      makeSpawn({ is_error: false, result: 'ok' }, 0)
    );
    const other = registerOther(env);
    holdIn(store, WS, 'a1');
    holdIn(store, OTHER, 'b1');
    await env.health.start(WS);
    await env.health.start(OTHER);

    timers.fireNext();
    await flush();

    expect(
      [WS, OTHER].map((workspace) =>
        store
          .snapshot(workspace)
          .auto_resume_pending.map((entry) => [
            entry.attempt_id,
            entry.account,
            entry.kind
          ])
      )
    ).toEqual([
      [['a1', 'held@example.com', 'provider_outage']],
      [['b1', 'held@example.com', 'provider_outage']]
    ]);
    expect(env.tick).toHaveBeenCalledWith(WS);
    expect(other.tick).toHaveBeenCalledWith(OTHER);
  });

  test('drops a target both workspaces switched their attempts away from', async () => {
    const store = createQueueStore({ now: () => NOW });
    const timers = makeTimers();
    const env = setup(
      store,
      timers,
      makeSpawn({ is_error: false, result: 'ok' }, 0)
    );
    registerOther(env, []);
    env.onPending.mockImplementation(async () => ({
      resumed_beads: [],
      refusals: []
    }));
    for (const workspace of [WS, OTHER]) {
      store.setProviderLimitPolicy(workspace, {
        expected_revision: store.snapshot(workspace).revision,
        runner: 'claude',
        patch: { mode: 'switch', accounts: ['new@example.com'] }
      });
    }
    holdIn(store, WS, 'a1', {
      auto_switch: { candidate_account: 'new@example.com' }
    });
    holdIn(store, OTHER, 'b1', {
      auto_switch: { candidate_account: 'new@example.com' }
    });
    await env.health.start(WS);
    await env.health.start(OTHER);

    timers.fireNext();
    await flush();

    expect(store.providerHolds.holds()).toEqual({});
  });

  test('reproduces a release a restart interrupted with exactly one receipt', async () => {
    const store = createQueueStore({ now: () => NOW });
    holdIn(store, WS, 'a1');
    const target = store.snapshot(WS).provider_hold.claude.targets[0];
    store.providerHolds.remove(String(target.target_id));
    const restarted = createQueueStore({ now: () => NOW });
    const first = setup(restarted, makeTimers(), makeHangingSpawn());
    await first.health.start(WS);
    first.health.stop(WS);
    const second = setup(
      createQueueStore({ now: () => NOW }),
      makeTimers(),
      makeHangingSpawn()
    );

    await second.health.start(WS);

    expect(createQueueStore().snapshot(WS).auto_resume_pending).toEqual([
      expect.objectContaining({
        attempt_id: 'a1',
        account: 'held@example.com',
        kind: 'provider_outage'
      })
    ]);
  });

  test('consumes a released receipt while another workspace holds the runner anew', async () => {
    const store = createQueueStore({ now: () => NOW });
    holdIn(store, WS, 'a1');
    const target = store.snapshot(WS).provider_hold.claude.targets[0];
    store.providerHolds.remove(String(target.target_id));
    store.settleProviderMembers(WS);
    holdIn(store, OTHER, 'b1', { account: 'other@example.com' });
    /** @type {string[]} */
    const seen = [];
    const env = setup(store, makeTimers(), makeHangingSpawn(), {
      onPending: async () => {
        seen.push(
          ...store.snapshot(WS).auto_resume_pending.map((e) => e.attempt_id)
        );
        return { resumed_beads: [], refusals: [] };
      }
    });

    await env.health.start(WS);

    expect(seen).toEqual(['a1']);
  });

  test('consumes that receipt after a cold restart too', async () => {
    const store = createQueueStore({ now: () => NOW });
    holdIn(store, WS, 'a1');
    const target = store.snapshot(WS).provider_hold.claude.targets[0];
    store.providerHolds.remove(String(target.target_id));
    store.settleProviderMembers(WS);
    holdIn(store, OTHER, 'b1', { account: 'other@example.com' });
    const restarted = createQueueStore({ now: () => NOW });
    /** @type {string[]} */
    const seen = [];
    const env = setup(restarted, makeTimers(), makeHangingSpawn(), {
      onPending: async () => {
        seen.push(
          ...restarted.snapshot(WS).auto_resume_pending.map((e) => e.attempt_id)
        );
        return { resumed_beads: [], refusals: [] };
      }
    });

    await env.health.start(WS);

    expect(seen).toEqual(['a1']);
  });

  test('consumes a receipt that predates the migration at the first start', async () => {
    /** @param {string} attempt_id */
    const paused = (attempt_id) => ({
      attempt_id,
      bead_id: `B-${attempt_id}`,
      runner: 'claude',
      status: 'paused',
      cause: 'provider_outage:usage_limit'
    });
    fs.mkdirSync(path.dirname(queueFilePath(WS)), { recursive: true });
    fs.writeFileSync(
      queueFilePath(WS),
      JSON.stringify({
        attempts: { a1: paused('a1'), older: paused('older') },
        provider_hold: {
          claude: {
            since: NOW,
            generation: 5,
            targets: [
              {
                kind: 'usage_limit',
                model: 'opus',
                account: 'held@example.com',
                detail: 'usage_limit',
                attempt_ids: ['a1']
              }
            ]
          }
        },
        auto_resume_pending: [
          {
            attempt_id: 'older',
            generation: 4,
            account: null,
            kind: 'provider_outage'
          }
        ]
      })
    );
    const store = createQueueStore({ now: () => NOW });
    store.migrateProviderHolds(WS);
    /** @type {string[]} */
    const seen = [];
    const env = setup(store, makeTimers(), makeHangingSpawn(), {
      onPending: async () => {
        seen.push(
          ...store.snapshot(WS).auto_resume_pending.map((e) => e.attempt_id)
        );
        return { resumed_beads: [], refusals: [] };
      }
    });

    await env.health.start(WS);

    expect(seen).toEqual(['older']);
  });

  test('probes in the state directory when the origin is not attached', async () => {
    const store = createQueueStore({ now: () => NOW });
    const timers = makeTimers();
    const spawnImpl = makeHangingSpawn();
    const env = setup(store, timers, spawnImpl);
    holdIn(store, OTHER, 'b1');
    await env.health.start(WS);

    timers.fireNext();
    await flush();

    expect(spawnImpl).toHaveBeenCalledWith(
      '/bin/cswap',
      expect.any(Array),
      expect.objectContaining({ cwd: path.join(tmp_state, 'bdui') })
    );
  });

  test('widens a credential outage to its runner on a provider-scope probe failure', async () => {
    const store = createQueueStore({ now: () => NOW });
    const timers = makeTimers();
    const env = setup(
      store,
      timers,
      makeSpawn(
        { type: 'result', is_error: true, result: 'API Error: 529 Overloaded' },
        1
      )
    );
    holdIn(store, WS, 'a1', { kind: 'outage' });
    const target = store.snapshot(WS).provider_hold.claude.targets[0];
    store.providerHolds.update(String(target.target_id), {
      detail: 'credential'
    });
    await env.health.start(WS);

    timers.fireNext();
    await flush();

    expect(store.snapshot(WS).provider_hold.claude.targets[0]).toMatchObject({
      kind: 'outage',
      detail: 'overloaded_529',
      account: 'held@example.com',
      last_error: 'API Error: 529 Overloaded'
    });
  });

  test('retries a failed membership settlement and ticks that workspace', async () => {
    const store = createQueueStore({ now: () => NOW });
    const timers = makeTimers();
    const env = setup(
      store,
      timers,
      makeSpawn({ is_error: false, result: 'ok' }, 0)
    );
    holdIn(store, WS, 'a1');
    await env.health.start(WS);
    vi.spyOn(store, 'settleProviderMembers').mockImplementationOnce(() => {
      throw new Error('disk full');
    });
    timers.fireNext();
    await flush();
    env.tick.mockClear();

    timers.fireNext();
    await flush();

    expect(store.snapshot(WS).auto_resume_pending).toEqual([
      expect.objectContaining({
        attempt_id: 'a1',
        account: 'held@example.com',
        kind: 'provider_outage'
      })
    ]);
    expect(env.tick).toHaveBeenCalledWith(WS);
  });

  test('skips a timer whose target left before it fired', async () => {
    const store = createQueueStore({ now: () => NOW });
    const timers = makeTimers();
    const spawnImpl = makeHangingSpawn();
    const env = setup(store, timers, spawnImpl);
    holdIn(store, WS, 'a1');
    await env.health.start(WS);
    const stale = timers.next();
    const target = store.snapshot(WS).provider_hold.claude.targets[0];
    store.providerHolds.remove(String(target.target_id));
    holdIn(store, OTHER, 'b1', { account: 'other@example.com' });

    /** @type {NonNullable<typeof stale>} */ (stale).fired = true;
    /** @type {NonNullable<typeof stale>} */ (stale).fn();
    await flush();

    expect(spawnImpl).not.toHaveBeenCalled();
    expect(store.snapshot(WS).auto_resume_pending).toEqual([]);
  });

  test('probes in the origin workspace while it is attached', async () => {
    const store = createQueueStore({ now: () => NOW });
    const timers = makeTimers();
    const spawnImpl = makeHangingSpawn();
    const env = setup(store, timers, spawnImpl);
    registerOther(env);
    holdIn(store, OTHER, 'b1');
    await env.health.start(OTHER);

    timers.fireNext();
    await flush();

    expect(spawnImpl).toHaveBeenCalledWith(
      '/bin/cswap',
      expect.any(Array),
      expect.objectContaining({ cwd: OTHER })
    );
  });
});

test.each(['question', 'unmatched review'])(
  'verifies an allowed agy account before reset for a %s member',
  async (mode) => {
    const store = createQueueStore({ now: () => NOW });
    const question = mode === 'question';
    const [failed, spare] = ['failed', 'spare'].map((name) => ({
      name,
      account: name + '@example.test',
      active: name === 'failed',
      saved_at: new Date(NOW).toISOString(),
      usage_at: new Date(NOW).toISOString(),
      usage: [
        {
          group: 'Gemini Models',
          window: '5h',
          reset_time: new Date(NOW + 3_600_000).toISOString(),
          remaining_fraction: name === 'spare' ? 1 : 0
        }
      ]
    }));
    const model = 'gemini-4-neon-high';
    const account = /** @type {string} */ (agySlotDigest(failed));
    const list = {
      ok: /** @type {const} */ (true),
      active: failed.name,
      slots: [failed, spare],
      capabilities: { switch: true },
      checkpoint: null
    };
    const policy = createAgyActiveAccount({
      settings: () => ({
        auto_switch: true,
        accounts: [spare.account],
        default_account: failed.account,
        candidate_order: 'listed',
        preempt_5h_pct: null,
        preempt_weekly_pct: null
      }),
      departures: createDepartureStore({ filePath: null }),
      list: async () => /** @type {any} */ (list),
      change: async (action) => action(),
      switchTo: async (name) => {
        list.active = name;
        failed.active = false;
        spare.active = true;
        return {
          ok: true,
          active: name,
          account: spare.account,
          usage: spare.usage
        };
      },
      supports: () => true,
      verify: async (slot) => slot.name === spare.name,
      now: () => NOW
    });
    store.appendAttempt(WS, {
      expected_revision: store.snapshot(WS).revision,
      attempt: {
        attempt_id: 'parent',
        bead_id: 'B1',
        runner: 'claude',
        session_id: 'sid'
      }
    });
    store.holdProviderAttempt(WS, {
      attempt_id: 'parent',
      runner: 'agy',
      cross_runner: true,
      patch: {
        status: question ? 'running' : 'paused',
        cause: question ? null : 'provider_outage:usage_limit',
        ...(question
          ? {
              leaf_limit_question: {
                session_id: 'sid',
                q: 'aaaabbbb',
                launch: 'launch-1',
                text: '하위 한도 질문',
                at: NOW
              }
            }
          : {}),
        cause_detail: {
          agy_review: {
            stage: 'implementation_review',
            state: 'held',
            reason: 'review_input_unavailable',
            session_id: 'sid',
            launch_id: 'launch-1',
            model,
            account_key: account,
            limit_kind: 'gemini-individual',
            resets_at: NOW + 3_600_000,
            input: null,
            reservation: null
          }
        }
      },
      target: {
        kind: 'usage_limit',
        model,
        account,
        detail: 'usage_limit',
        last_error: 'limit',
        resets_at: NOW + 3_600_000,
        limit_kind: 'gemini-individual',
        attempt_ids: [],
        rearm_count: 0
      }
    });
    const timers = makeTimers();
    const { health } = setup(store, timers, makeSpawn({}, 0), {
      probeAgyReview: policy.probeReview
    });
    await health.start(WS);

    timers.fireNext();
    await flush();

    const queue = store.snapshot(WS);
    expect(list.active).toBe(spare.name);
    if (question) {
      expect(queue.attempts.parent).toMatchObject({
        status: 'running',
        leaf_limit_question: { ready: { account: agySlotDigest(spare) } }
      });
    } else {
      expect(queue.auto_resume_pending).toMatchObject([
        { attempt_id: 'parent', account: null }
      ]);
    }
    health.stop(WS);
  }
);

test('resumes only the repository that allows an isolated agy alternate', async () => {
  const store = createQueueStore({ now: () => NOW });
  const other = WS + '-wait';
  const model = 'gemini-4-neon-high';
  const failed = {
    name: 'main',
    account: 'main@example.test',
    active: true,
    isolated: true,
    saved_at: '2026-09-01T08:00:00Z',
    usage_at: '2026-09-03T07:00:00Z',
    usage: [{ group: 'Gemini Models', window: '5h', remaining_fraction: 0 }]
  };
  const spare = {
    ...failed,
    name: 'spare',
    account: 'spare@example.test',
    active: false,
    usage: [{ group: 'Gemini Models', window: '5h', remaining_fraction: 0.9 }]
  };
  const account = agySlotDigest(failed);
  const runAgyAuth = vi.fn(async (/** @type {string[]} */ args) => ({
    code: 0,
    stderr: '',
    stdout: JSON.stringify(
      args[0] === 'state'
        ? { ok: true, isolation: 'per_account' }
        : args[0] === 'list'
          ? {
              ok: true,
              active: 'main',
              slots: [failed, spare],
              capabilities: { switch: true },
              checkpoint: null
            }
          : args[0] === 'models'
            ? { ok: true, models: [model] }
            : { ok: true, slot: args[1] === spare.name ? spare : failed }
    )
  }));
  for (const [workspace, mode] of /** @type {const} */ ([
    [WS, 'switch'],
    [other, 'wait']
  ])) {
    store.setProviderLimitPolicy(workspace, {
      expected_revision: store.snapshot(workspace).revision,
      runner: 'agy',
      patch: { mode, accounts: [spare.account] }
    });
    store.appendAttempt(workspace, {
      expected_revision: store.snapshot(workspace).revision,
      attempt: {
        attempt_id: mode,
        bead_id: 'B1',
        runner: 'agy',
        session_id: mode,
        agy_account: failed.account,
        agy_isolated: true,
        agy_slot_key: account
      }
    });
    store.holdProviderAttempt(workspace, {
      attempt_id: mode,
      runner: 'agy',
      patch: { status: 'paused', cause: 'provider_outage:usage_limit' },
      target: {
        kind: 'usage_limit',
        model,
        account,
        detail: 'usage_limit',
        last_error: 'limit',
        resets_at: NOW + 3_600_000,
        attempt_ids: [],
        limit_kind: 'gemini-individual',
        rearm_count: 0
      }
    });
  }
  const timers = makeTimers();
  const { health } = setup(store, timers, makeSpawn({}, 0), { runAgyAuth });
  await health.start(WS);
  await health.start(other);

  timers.fireNext();
  await flush();

  expect(
    store.snapshot(WS).auto_resume_pending.map((entry) => entry.attempt_id)
  ).toEqual(['switch']);
  expect(store.snapshot(other).auto_resume_pending).toEqual([]);
  expect(store.snapshot(other).provider_hold_members.wait.account).toBe(
    account
  );
  health.stop(WS);
  health.stop(other);
});

test('resumes a machine-login agy member that shares an isolated target', async () => {
  const store = createQueueStore({ now: () => NOW });
  const plain = WS + '-plain';
  const model = 'gemini-4-neon-high';
  const failed = {
    name: 'main',
    account: 'main@example.test',
    active: true,
    isolated: true,
    saved_at: '2026-09-01T08:00:00Z',
    usage_at: '2026-09-03T07:00:00Z',
    usage: [{ group: 'Gemini Models', window: '5h', remaining_fraction: 0 }]
  };
  const spare = {
    ...failed,
    name: 'spare',
    account: 'spare@example.test',
    active: false,
    usage: [{ group: 'Gemini Models', window: '5h', remaining_fraction: 0.9 }]
  };
  const account = agySlotDigest(failed);
  const runAgyAuth = vi.fn(async (/** @type {string[]} */ args) => ({
    code: 0,
    stderr: '',
    stdout: JSON.stringify(
      args[0] === 'state'
        ? { ok: true, isolation: 'per_account' }
        : args[0] === 'list'
          ? {
              ok: true,
              active: 'main',
              slots: [failed, spare],
              capabilities: { switch: true },
              checkpoint: null
            }
          : args[0] === 'models'
            ? { ok: true, models: [model] }
            : { ok: true, slot: args[1] === spare.name ? spare : failed }
    )
  }));
  store.setProviderLimitPolicy(WS, {
    expected_revision: store.snapshot(WS).revision,
    runner: 'agy',
    patch: { mode: 'wait', accounts: [spare.account] }
  });
  for (const [workspace, isolated] of /** @type {const} */ ([
    [WS, true],
    [plain, false]
  ])) {
    store.appendAttempt(workspace, {
      expected_revision: store.snapshot(workspace).revision,
      attempt: {
        attempt_id: 'A',
        bead_id: 'B1',
        runner: 'agy',
        session_id: 'sid',
        agy_slot_key: account,
        ...(isolated ? { agy_account: failed.account, agy_isolated: true } : {})
      }
    });
    store.holdProviderAttempt(workspace, {
      attempt_id: 'A',
      runner: 'agy',
      patch: { status: 'paused', cause: 'provider_outage:usage_limit' },
      target: {
        kind: 'usage_limit',
        model,
        account,
        detail: 'usage_limit',
        last_error: 'limit',
        resets_at: NOW + 3_600_000,
        attempt_ids: [],
        limit_kind: 'gemini-individual',
        rearm_count: 0
      }
    });
  }
  const timers = makeTimers();
  const { health } = setup(store, timers, makeSpawn({}, 0), {
    runAgyAuth,
    probeAgyReview: vi.fn(async () => ({
      state: /** @type {const} */ ('ready'),
      account: /** @type {string} */ (agySlotDigest(spare))
    }))
  });
  await health.start(WS);
  await health.start(plain);

  timers.fireNext();
  await flush();

  expect(
    store.snapshot(plain).auto_resume_pending.map((entry) => entry.attempt_id)
  ).toEqual(['A']);
  health.stop(WS);
  health.stop(plain);
});

describe('an agy hold no attempt is attached to (UI-3drb)', () => {
  const MODEL = 'gemini-4-neon-high';
  const HOUR = 3_600_000;
  const UNSTARTED = WS + '-unstarted';

  /**
   * @param {string} name
   * @param {Partial<import('../routes/agy-usage.js').AgyAuthSlot>} [patch]
   * @returns {import('../routes/agy-usage.js').AgyAuthSlot}
   */
  function agySlot(name, patch = {}) {
    return {
      name,
      account: `${name}@example.test`,
      active: false,
      isolated: true,
      saved_at: '2026-08-20T00:00:00Z',
      usage_at: '2026-09-03T07:59:00Z',
      usage: agyUsage(0.75),
      ...patch
    };
  }

  /** @param {number} remaining_fraction */
  function agyUsage(remaining_fraction) {
    return [{ group: 'Gemini Models', window: '5h', remaining_fraction }];
  }

  /**
   * One standing hold whose reset passed nine days ago, beside a machine login
   * on another account. `agy-auth` is the only fake: the machine login probe
   * is the real one, reading the same slot list.
   *
   * @param {{
   *   slot?: Partial<import('../routes/agy-usage.js').AgyAuthSlot>,
   *   target?: Partial<import('./provider-holds.js').GlobalProviderTarget>,
   *   isolation?: string,
   *   listed?: boolean,
   *   failed_lists?: number,
   *   models?: string[],
   *   usage_code?: number,
   *   registered?: () => string[]
   * }} [options]
   */
  function agyHold(options = {}) {
    const store = createQueueStore({ now: () => NOW });
    let failed_lists = options.failed_lists ?? 0;
    const held = agySlot('held', options.slot);
    const machine = agySlot('machine', { active: !held.active });
    const account = String(agySlotDigest(held));
    /** @type {{ usage: (() => void)|null }} */
    const during = { usage: null };
    const runAgyAuth = vi.fn(async (/** @type {string[]} */ args) => {
      const [command, name] = args;
      if (command === 'usage') {
        during.usage?.();
      }
      if (command === 'list' && failed_lists > 0) {
        failed_lists -= 1;
        return { code: 1, stderr: '', stdout: '' };
      }
      /** @type {Record<string, unknown>} */
      const answers = {
        state: { ok: true, isolation: options.isolation ?? 'per_account' },
        list: {
          ok: true,
          active: held.active ? held.name : machine.name,
          slots: options.listed === false ? [machine] : [held, machine],
          capabilities: { switch: true },
          checkpoint: null
        },
        models: { ok: true, models: options.models ?? [MODEL] },
        usage: { ok: true, slot: name === held.name ? held : machine }
      };
      return {
        code: command === 'usage' ? (options.usage_code ?? 0) : 0,
        stderr: '',
        stdout: JSON.stringify(answers[command])
      };
    });
    /** @type {any} */
    const target = {
      kind: 'usage_limit',
      model: MODEL,
      account,
      detail: 'usage_limit',
      last_error: 'agy_runner review usage_limit',
      resets_at: NOW - 9 * 24 * HOUR,
      limit_kind: 'gemini-individual',
      rearm_count: 0,
      attempt_ids: [],
      ...options.target
    };
    store.providerHolds.enter({ runner: 'agy', origin: WS, target });
    const timers = makeTimers();
    const { health } = setup(store, timers, makeSpawn({}, 0), {
      runAgyAuth,
      registeredWorkspaces: options.registered ?? (() => [WS]),
      probeAgyReview: createAgyActiveAccount({
        settings: () => ({
          auto_switch: false,
          accounts: [],
          default_account: null,
          candidate_order: 'listed',
          preempt_5h_pct: null,
          preempt_weekly_pct: null
        }),
        departures: createDepartureStore({ filePath: null }),
        list: () => listAgyAccounts({ run: runAgyAuth }),
        change: async (action) => action(),
        switchTo: async () => ({ ok: false }),
        supports: () => true,
        verify: async () => true,
        now: () => NOW
      }).probeReview
    });

    /**
     * Hold one attempt on the target: an agy run of either login kind, or a
     * Claude session whose delegated agy review hit the limit.
     *
     * @param {string} attempt_id
     * @param {'isolated'|'machine-login'|'review'} kind
     * @param {string} [workspace]
     */
    function attach(attempt_id, kind, workspace = WS) {
      const review = kind === 'review';
      store.appendAttempt(workspace, {
        expected_revision: store.snapshot(workspace).revision,
        attempt: {
          attempt_id,
          bead_id: `B-${attempt_id}`,
          runner: review ? 'claude' : 'agy',
          session_id: attempt_id,
          ...(review ? {} : { agy_slot_key: account }),
          ...(kind === 'isolated'
            ? { agy_account: String(held.account), agy_isolated: true }
            : {})
        }
      });
      store.holdProviderAttempt(workspace, {
        attempt_id,
        runner: 'agy',
        ...(review ? { cross_runner: true } : {}),
        patch: {
          status: 'paused',
          cause: 'provider_outage:usage_limit',
          finished_at: NOW,
          ...(review
            ? {
                cause_detail: {
                  agy_review: {
                    stage: 'implementation_review',
                    state: 'held',
                    reason: null,
                    session_id: attempt_id,
                    launch_id: 'leaf-1',
                    model: MODEL,
                    account_key: account,
                    limit_kind: 'gemini-individual',
                    resets_at: target.resets_at,
                    input: null,
                    reservation: null
                  }
                }
              }
            : {})
        },
        target
      });
    }

    return {
      store,
      account,
      attach,
      during,
      /** Attach the workspace and run the target's first due probe. */
      async probe() {
        await health.start(WS);
        timers.fireNext();
        await flush();
        health.stop(WS);
      },
      target: () => store.providerHolds.holds().agy?.targets[0],
      queried: () =>
        runAgyAuth.mock.calls
          .map(([args]) => args)
          .filter(([command]) => command === 'usage')
    };
  }

  test('releases on its own account while another login is active and agy is running', async () => {
    const env = agyHold();
    env.store.appendAttempt(WS, {
      expected_revision: env.store.snapshot(WS).revision,
      attempt: { attempt_id: 'live', bead_id: 'B-live', runner: 'agy' }
    });
    env.store.updateAttempt(WS, {
      attempt_id: 'live',
      patch: { status: 'running' }
    });

    await env.probe();

    expect(env.target()).toBeUndefined();
  });

  test('leaves a personal limit unqueried before its known reset', async () => {
    const env = agyHold({ target: { resets_at: NOW + HOUR } });

    await env.probe();

    expect(env.queried()).toEqual([]);
    expect(env.target()).toMatchObject({ account: env.account });
  });

  test.each([
    ['a spent window', { slot: { usage: agyUsage(0) } }],
    ['a failed usage read', { usage_code: 1 }],
    ['a model the account lost', { models: ['gemini-4-flash'] }]
  ])('keeps the hold for the next check on %s', async (_, options) => {
    const env = agyHold(options);

    await env.probe();

    expect(env.queried()).toEqual([['usage', 'held', '--json']]);
    expect(env.target()?.next_probe_at).toBeGreaterThan(NOW);
  });

  test('releases a personal limit with no known reset once its account recovered', async () => {
    const env = agyHold({ target: { resets_at: null } });

    await env.probe();

    expect(env.target()).toBeUndefined();
  });

  test('judges recovery without the repository switch threshold', async () => {
    const env = agyHold();
    env.store.setProviderLimitPolicy(WS, {
      expected_revision: env.store.snapshot(WS).revision,
      runner: 'agy',
      patch: {
        mode: 'switch',
        accounts: ['held@example.test'],
        preempt_5h_pct: 10
      }
    });

    await env.probe();

    expect(env.target()).toBeUndefined();
  });

  test('keeps a personal limit with no known reset when the query fails', async () => {
    const env = agyHold({ target: { resets_at: null }, usage_code: 1 });

    await env.probe();

    expect(env.queried()).toHaveLength(1);
    expect(env.target()).toMatchObject({ account: env.account });
  });

  test.each(/** @type {const} */ (['isolated', 'machine-login', 'review']))(
    'keeps the hold for a joining %s attempt while the query runs',
    async (kind) => {
      const env = agyHold();
      env.during.usage = () => {
        env.during.usage = null;
        env.attach('late', kind);
      };

      await env.probe();

      expect(env.store.snapshot(WS).provider_hold.agy.targets).toMatchObject([
        { account: env.account, attempt_ids: ['late'] }
      ]);
      expect(env.store.snapshot(WS).auto_resume_pending).toEqual([]);
    }
  );

  test('keeps the hold of an attempt in a registered workspace that has not started', async () => {
    const env = agyHold({ registered: () => [WS, UNSTARTED] });
    env.attach('waiting', 'isolated', UNSTARTED);

    await env.probe();

    expect(
      env.store.snapshot(UNSTARTED).provider_hold.agy?.targets
    ).toMatchObject([{ account: env.account, attempt_ids: ['waiting'] }]);
  });

  test('keeps the hold for an attempt that joined an unstarted workspace during the query', async () => {
    const env = agyHold({ registered: () => [WS, UNSTARTED] });
    env.during.usage = () => {
      env.during.usage = null;
      env.attach('late', 'isolated', UNSTARTED);
    };

    await env.probe();

    expect(env.queried()).toHaveLength(1);
    expect(
      env.store.snapshot(UNSTARTED).provider_hold.agy?.targets
    ).toMatchObject([{ account: env.account, attempt_ids: ['late'] }]);
  });

  // The machine login is the held account here, so handing any of these cases
  // to the machine login probe would release the hold in the same turn.
  test.each([
    [
      'the workspace registry',
      () => {
        throw new Error('registry unreadable');
      }
    ],
    [
      'a registered queue',
      () => {
        fs.mkdirSync(path.dirname(queueFilePath(UNSTARTED)), {
          recursive: true
        });
        fs.writeFileSync(queueFilePath(UNSTARTED), '{');
        return [WS, UNSTARTED];
      }
    ]
  ])(
    'keeps the hold for the next check when %s cannot be read',
    async (_, registered) => {
      const env = agyHold({ slot: { active: true }, registered });

      await env.probe();

      expect(env.target()?.next_probe_at).toBeGreaterThan(NOW);
    }
  );

  test('keeps the hold for the next check when the first account list read fails', async () => {
    const env = agyHold({ slot: { active: true }, failed_lists: 1 });

    await env.probe();

    expect(env.target()?.next_probe_at).toBeGreaterThan(NOW);
  });

  test('releases a hold only a resumed review parent still names and drops that record', async () => {
    const env = agyHold();
    env.attach('old', 'review');
    env.store.appendAttempt(WS, {
      expected_revision: env.store.snapshot(WS).revision,
      attempt: { attempt_id: 'new', bead_id: 'B-old', resumed_from: 'old' }
    });
    env.store.updateAttempt(WS, {
      attempt_id: 'new',
      patch: { runner: 'claude', status: 'done', finished_at: NOW }
    });
    env.store.moveToDone(WS, { bead_id: 'B-old' });

    await env.probe();

    expect(env.target()).toBeUndefined();
    expect(env.store.snapshot(WS).provider_hold_members).toEqual({});
  });

  test('releases the hold of a slot that was removed or saved again', async () => {
    const env = agyHold({ listed: false });

    await env.probe();

    expect(env.target()).toBeUndefined();
  });

  test.each([
    ['no per-account runs', { isolation: 'shared' }],
    ['a slot that is not ready', { slot: { isolated: false } }]
  ])(
    'waits for the machine login to become the held account with %s',
    async (_, options) => {
      const env = agyHold(options);

      await env.probe();

      expect(env.queried()).toEqual([]);
      expect(env.target()).toMatchObject({ account: env.account });
    }
  );

  test.each([
    ['no per-account runs', { isolation: 'shared', slot: { active: true } }],
    ['a slot that is not ready', { slot: { active: true, isolated: false } }]
  ])(
    'releases through the machine login of the held account with %s',
    async (_, options) => {
      const env = agyHold(options);

      await env.probe();

      expect(env.queried()).toEqual([]);
      expect(env.target()).toBeUndefined();
    }
  );

  test('releases an isolated login hold on a spent but signed-in account', async () => {
    const env = agyHold({
      slot: { usage: agyUsage(0) },
      target: {
        kind: 'outage',
        detail: 'credential',
        limit_kind: 'agy-isolated',
        resets_at: null
      }
    });

    await env.probe();

    expect(env.target()).toBeUndefined();
  });

  test.each(
    /** @type {Array<Array<'isolated'|'machine-login'|'review'>>} */ ([
      ['isolated'],
      ['machine-login'],
      ['review'],
      ['isolated', 'machine-login']
    ]).map((kinds) => ({ kinds, name: kinds.join(' and ') }))
  )(
    'keeps waiting out an unknown reset with $name attempts attached',
    async ({ kinds }) => {
      const env = agyHold({ target: { resets_at: null } });
      for (const kind of kinds) {
        env.attach(kind, kind);
      }

      await env.probe();

      expect(env.queried()).toEqual([]);
      expect(env.store.snapshot(WS).provider_hold.agy.targets).toMatchObject([
        { attempt_ids: kinds }
      ]);
    }
  );
});

describe('provider posts (UI-r7q6)', () => {
  const OTHER = '/tmp/example-workspace/project-b';
  const HELD = 'held@example.com';
  const NEXT = 'next@example.com';
  const MINUTE = 60_000;

  /**
   * The prober over two workspaces, posting to one channel. `resumeAll` stands
   * for each workspace's scheduler: it starts every reserved resume, except the
   * ones `deferred` names a reason for.
   */
  function posting() {
    let clock = NOW;
    const now = () => clock;
    const store = createQueueStore({ now });
    const channel = createFakeChannel({ now });
    /** @type {Record<string, string>} */
    const deferred = {};
    /** @type {Record<string, any>} */
    let notifiers = {};

    /**
     * @param {string} workspace
     * @param {string} [only] - One attempt, when they do not start together.
     */
    async function resumeAll(workspace, only) {
      /** @type {string[]} */
      const deferred_attempt_ids = [];
      for (const { attempt_id } of store.snapshot(workspace)
        .auto_resume_pending) {
        if (only && attempt_id !== only) {
          continue;
        }
        const reason = deferred[attempt_id];
        if (reason) {
          deferred_attempt_ids.push(attempt_id);
          notifiers[workspace].providerChanged({
            deferred: { attempt_id, reason }
          });
        } else {
          startReserved(store, workspace, attempt_id, clock);
          notifiers[workspace].providerChanged({});
        }
      }
      return { resumed_beads: [], refusals: [], deferred_attempt_ids };
    }

    /** Start the server side; the store and the channel outlive it. */
    function boot() {
      const server = channel.start();
      notifiers = {
        [WS]: server.join(WS, store),
        [OTHER]: server.join(OTHER, store)
      };
      const timers = makeTimers();
      const { health } = setup(
        store,
        timers,
        makeSpawn({ is_error: false, result: 'ok' }, 0),
        { now }
      );
      for (const workspace of [WS, OTHER]) {
        health.register(workspace, {
          notify: notifiers[workspace],
          onPending: (workspace_root) => resumeAll(workspace_root)
        });
      }
      return { health, timers };
    }

    /**
     * @param {string} workspace
     * @param {string} bead_id
     * @param {Partial<Parameters<typeof stopAttempt>[3]>} [stop]
     */
    async function hold(workspace, bead_id, stop = {}) {
      const attempt_id = stopAttempt(store, workspace, bead_id, {
        at: clock,
        account: HELD,
        resets_at: NOW + MINUTE,
        ...stop
      });
      notifiers[workspace].providerChanged({});
      await channel.idle();
      return attempt_id;
    }

    /** Let every probe armed now succeed. */
    async function recover(
      /** @type {ReturnType<typeof makeTimers>} */ timers
    ) {
      for (let next = timers.next(); next; next = timers.next()) {
        timers.fireNext();
        await flush();
      }
      await channel.idle();
    }

    return {
      store,
      channel,
      deferred,
      boot,
      hold,
      recover,
      resumeAll,
      wait: (/** @type {number} */ ms) => {
        clock += ms;
      }
    };
  }

  /** @param {{ text: string }} post */
  const kindOf = (post) => post.text.split(' ')[1];
  /** @param {{ text: string }} post */
  const issuesOf = (post) => post.text.match(/B-?\d/g) ?? [];

  test('writes three issues of one account into one ⏳, then into one ✅', async () => {
    const env = posting();
    const { health, timers } = env.boot();
    await env.hold(WS, 'B1', { model: 'opus' });
    await env.hold(OTHER, 'B2', { model: 'sonnet' });
    await env.hold(WS, 'B3', { model: 'sonnet' });
    const waiting = env.channel.posts.map((post) => ({ ...post }));
    env.wait(30 * MINUTE);

    await health.start(WS);
    await health.start(OTHER);
    await env.recover(timers);

    expect(waiting).toEqual([
      expect.objectContaining({ edits: 2, mention: false })
    ]);
    expect(issuesOf(waiting[0])).toEqual(['B1', 'B2', 'B3']);
    expect(env.channel.posts.map(kindOf)).toEqual(['⏳', '✅']);
    expect(env.channel.posts[0].text).toContain('기다리는 이슈 없음');
    expect(issuesOf(env.channel.posts[1]).sort()).toEqual(['B1', 'B2', 'B3']);
    expect(env.channel.posts[1].text).toContain('기다린 시간: 30분');
  });

  test('turns the slot wait of a recovered issue into its start in the same post', async () => {
    const env = posting();
    const { health, timers } = env.boot();
    await env.hold(WS, 'B1');
    const attempt_id = await env.hold(WS, 'B2');
    env.deferred[attempt_id] = 'slots_full';
    await health.start(WS);
    await env.recover(timers);
    const before = env.channel.posts[1].text.split('\n').slice(2);
    env.wait(25 * MINUTE);

    delete env.deferred[attempt_id];
    await env.resumeAll(WS);
    await env.channel.idle();

    expect(before).toEqual([
      '다시 시작: project-a · B1',
      '자리 대기: project-a · B2'
    ]);
    expect(env.channel.posts.map(kindOf)).toEqual(['⏳', '✅']);
    expect(env.channel.posts[1].text.split('\n').slice(2)).toEqual([
      '다시 시작: project-a · B1',
      '다시 시작: project-a · B2'
    ]);
  });

  test.each([
    ['automatic_resume_disabled', '자동 진행이 꺼져 있음'],
    ['provider_gate', '다른 공급자 보류에 걸림'],
    ['account_unresolved', '이어갈 계정 확인 중']
  ])(
    'keeps an issue deferred for %s in its ⏳ until it really starts',
    async (reason, words) => {
      const env = posting();
      const first = env.boot();
      const attempt_id = await env.hold(WS, 'B1');
      env.deferred[attempt_id] = reason;
      await first.health.start(WS);
      await env.recover(first.timers);
      const waiting = env.channel.posts.map((post) => post.text);
      first.health.stop(WS);

      delete env.deferred[attempt_id];
      const second = env.boot();
      await second.health.start(WS);
      await env.channel.idle();

      expect(waiting).toEqual([
        expect.stringContaining(`project-a · B1 · ${words}`)
      ]);
      expect(env.channel.posts.map(kindOf)).toEqual(['⏳', '✅']);
      expect(issuesOf(env.channel.posts[1])).toEqual(['B1']);
    }
  );

  /** Let both workspaces switch from the held account. */
  function allowSwitch(/** @type {ReturnType<typeof posting>} */ env) {
    for (const workspace of [WS, OTHER]) {
      env.store.setProviderLimitPolicy(workspace, {
        expected_revision: env.store.snapshot(workspace).revision,
        runner: 'claude',
        patch: { mode: 'switch', accounts: [HELD, NEXT] }
      });
    }
  }

  // The stops of 2026-12-23 09:29:49, 09:30:38 and 09:31:27, each with its switch
  // reserved in the same write, and their starts at 09:31:20, 09:31:57, 09:32:25.
  test('writes three reserved switches into one 🔀 and no ⏳ or ✅', async () => {
    const env = posting();
    env.boot();
    allowSwitch(env);

    await env.hold(WS, 'B1', {
      detail: 'early_provider_wait',
      switch_to: NEXT
    });
    env.wait(49_000);
    const second = await env.hold(OTHER, 'B2', {
      model: 'sonnet',
      detail: 'early_provider_wait',
      switch_to: NEXT
    });
    env.wait(42_000);
    await env.resumeAll(WS);
    env.wait(7_000);
    await env.hold(OTHER, 'B3', { model: 'sonnet', switch_to: NEXT });
    env.wait(30_000);
    await env.resumeAll(OTHER, second);
    env.wait(28_000);
    await env.resumeAll(OTHER);
    await env.channel.idle();

    expect(env.channel.posts).toEqual([
      expect.objectContaining({ mention: false })
    ]);
    expect(env.channel.posts[0].text.split('\n')).toEqual([
      `🤖 🔀 계정 전환 — Claude · ${HELD} → ${NEXT}`,
      '· project-a · B1 · 사용량 한도',
      '· project-b · B2 · 사용량 한도',
      '· project-b · B3 · 사용량 한도'
    ]);
  });

  test('opens a new 🔀 for a switch eleven minutes later', async () => {
    const env = posting();
    env.boot();
    allowSwitch(env);
    await env.hold(WS, 'B1', { switch_to: NEXT });
    await env.resumeAll(WS);
    await env.channel.idle();
    env.wait(11 * MINUTE);

    await env.hold(WS, 'B2', { switch_to: NEXT });
    await env.resumeAll(WS);
    await env.channel.idle();

    expect(env.channel.posts.map(issuesOf)).toEqual([['B1'], ['B2']]);
  });

  test.each([
    [
      'a limit of an unknown account',
      { account: null },
      '할 일: 계정별 사용량'
    ],
    ['an expired login', { detail: 'credential' }, '할 일: 그 계정으로 다시'],
    ['a disabled access', { detail: 'access_disabled' }, '할 일: 계정의 구독']
  ])('rings once for %s and posts no ⏳', async (_label, stop, todo) => {
    const env = posting();
    const { health } = env.boot();

    await env.hold(WS, 'B1', stop);
    await health.start(WS);
    await env.channel.idle();

    expect(env.channel.posts).toEqual([
      expect.objectContaining({
        text: expect.stringContaining(todo),
        mention: true
      })
    ]);
    expect(kindOf(env.channel.posts[0])).toBe('🚨');
  });

  test('tells the recovery of an issue it had rung for', async () => {
    const env = posting();
    const { health, timers } = env.boot();
    await env.hold(WS, 'B1', { detail: 'credential' });

    await health.start(WS);
    await env.recover(timers);

    expect(env.channel.posts.map(kindOf)).toEqual(['🚨', '✅']);
  });

  test('tells a disabled access as a switch when its receipt reserved one', async () => {
    const env = posting();
    env.boot();
    allowSwitch(env);

    await env.hold(WS, 'B1', { detail: 'access_disabled', switch_to: NEXT });
    await env.resumeAll(WS);
    await env.channel.idle();

    expect(env.channel.posts.map(kindOf)).toEqual(['🔀']);
  });

  test('rings once for a release the no-progress cap stopped', async () => {
    const env = posting();
    const { health, timers } = env.boot();
    const attempt_id = await env.hold(WS, 'B1');
    capWithoutProgress(env.store, attempt_id);

    await health.start(WS);
    await env.recover(timers);

    expect(
      env.channel.posts.map((post) => [kindOf(post), post.mention])
    ).toEqual([
      ['⏳', false],
      ['🚨', true]
    ]);
    expect(env.channel.posts[1].text).toContain('(no_progress)');
  });
});
