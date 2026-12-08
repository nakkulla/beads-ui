import { describe, expect, test, vi } from 'vitest';
import { createDepartureStore } from '../active-login-return-store.js';
import {
  agyBalanceWindows,
  agySlotDigest,
  createAgyActiveAccount
} from './agy-active-account.js';

test('does not compare Gemini usage to a Claude model', () => {
  const buckets = [
    { group: 'Gemini Models', window: 'weekly', remaining_fraction: 0.9 }
  ];

  const windows = agyBalanceWindows(buckets, 'claude-sonnet');

  expect(windows).toEqual([]);
});

/** @param {string} name */
function slot(name) {
  return {
    name,
    account: name + '@example.test',
    active: name === 'main',
    saved_at: '2026-12-01T00:00:00Z',
    usage_at: '2026-12-02T00:00:00Z',
    usage: [
      {
        group: 'Gemini Models',
        window: '5h',
        remaining_fraction: 1,
        reset_time: null
      }
    ]
  };
}

test('matches the bridge account key for a stored slot generation', () => {
  const saved = { ...slot('first'), account: 'FIRST@example.test' };

  const key = agySlotDigest(saved);

  expect(key).toBe(
    '581b9b1d298a4b40973c4697b1e492a1408a1b57b75cd49a874806fc495b5b70'
  );
});

test('switches to a verified alternate before an individual limit resets', async () => {
  const h = setup();
  const key = /** @type {string} */ (agySlotDigest(h.slots[0]));

  const result = await h.policy.probeReview(
    {
      account: key,
      model: 'neon',
      limit_kind: 'gemini-individual',
      resets_at: h.deps.now() + 1000
    },
    { held: () => false, busy: () => false, alternate: true }
  );

  expect(result).toEqual({
    state: 'ready',
    account: agySlotDigest(h.slots[2])
  });
  expect(h.switchTo).toHaveBeenCalledExactlyOnceWith('limited');
});

test.each(['alternate disabled', 'no eligible alternate'])(
  'keeps the failed account waiting before reset with %s',
  async (mode) => {
    const h = setup();
    const alternate = mode === 'no eligible alternate';
    if (alternate) {
      h.settings.accounts = [h.slots[0].account];
    }

    const result = await h.policy.probeReview(
      {
        account: /** @type {string} */ (agySlotDigest(h.slots[0])),
        model: 'neon',
        limit_kind: 'gemini-individual',
        resets_at: h.deps.now() + 1000
      },
      { held: () => false, busy: () => false, alternate }
    );

    expect(result).toEqual({ state: 'waiting' });
    expect(h.switchTo).not.toHaveBeenCalled();
  }
);

test.each([false, true])(
  'checks model support and active review occupancy before switching (busy=%s)',
  async (busy) => {
    const h = setup();
    const policy = createAgyActiveAccount(
      /** @type {any} */ ({
        ...h.deps,
        verify: async (/** @type {any} */ active) => active.name !== 'main'
      })
    );
    const key = /** @type {string} */ (agySlotDigest(h.slots[0]));

    const answer = await policy.probeReview(
      {
        account: key,
        model: 'neon',
        resets_at: h.deps.now() - 1
      },
      { alternate: true, held: () => false, busy: () => busy }
    );

    expect(answer).toEqual(
      busy
        ? { state: 'waiting' }
        : { state: 'ready', account: agySlotDigest(h.slots[2]) }
    );
    expect(h.list.active).toBe(busy ? 'main' : 'limited');
  }
);
function setup() {
  const slots = ['main', 'starter', 'limited', 'spare'].map(slot);
  const list = {
    ok: true,
    active: 'main',
    slots,
    capabilities: { switch: true }
  };
  const settings = {
    auto_switch: true,
    default_account: slots[0].account,
    accounts: slots.slice(1).map((s) => s.account),
    preempt_5h_pct: 80,
    preempt_weekly_pct: 80,
    candidate_order: 'listed'
  };
  const departures = createDepartureStore({ filePath: null });
  const switchTo = vi.fn(async (/** @type {string} */ name) => {
    const target = slots.find((s) => s.name === name);
    if (!target) {
      throw new Error('fixture');
    }
    list.active = name;
    slots.forEach((s) => {
      s.active = s === target;
    });
    return {
      ok: true,
      active: name,
      account: target.account,
      usage: target.usage
    };
  });
  const deps = {
    settings: () => settings,
    departures,
    list: async () => list,
    change: async (/** @type {any} */ action) => action(),
    switchTo,
    supports: (/** @type {any} */ s) => s.name !== 'starter',
    verify: async () => true,
    now: () => Date.parse('2026-12-05T00:00:00Z')
  };
  const policy = createAgyActiveAccount(/** @type {any} */ (deps));
  return { policy, settings, slots, departures, switchTo, deps, list };
}
describe('agy active account policy', () => {
  test('ranks model-eligible accounts by reported weekly usage', async () => {
    const h = setup();
    Object.assign(h.settings, {
      preempt_5h_pct: null,
      preempt_weekly_pct: 80,
      candidate_order: 'weekly'
    });
    for (const [index, remaining_fraction] of [
      [1, 1],
      [2, 0.4],
      [3, 0.7]
    ]) {
      h.slots[index].usage.push({
        group: 'Gemini Models',
        window: 'weekly',
        remaining_fraction,
        reset_time: null
      });
    }

    await h.policy.evaluate('neon', [{ key: '7d', pct: 80, resetsAt: null }]);

    expect(h.switchTo).toHaveBeenCalledExactlyOnceWith('spare');
  });

  test('selects the first observed model with room in all reported groups', async () => {
    const h = setup();
    h.slots[2].usage.push({
      group: 'Claude and GPT models',
      window: 'weekly',
      remaining_fraction: 0.1,
      reset_time: null
    });

    const result = await h.policy.evaluate('neon', [
      { key: '5h', pct: 85, resetsAt: null }
    ]);

    expect(result).toBe('switched');
    expect(h.switchTo).toHaveBeenCalledExactlyOnceWith('spare');
    expect(h.departures.get('agy')).toMatchObject({
      default_slot: 'main',
      to_slot: 'spare',
      model: 'neon'
    });
  });
  test.each(['off', 'empty', 'unmanaged', 'below threshold'])(
    'skips automatic movement for %s',
    async (mode) => {
      const h = setup();
      if (mode === 'off') {
        h.settings.auto_switch = false;
      }
      if (mode === 'empty') {
        h.settings.accounts = [];
      }
      if (mode === 'unmanaged') {
        h.settings.default_account = 'other@example.test';
      }

      await h.policy.evaluate('neon', [
        {
          key: '5h',
          pct: mode === 'below threshold' ? 79 : 100,
          resetsAt: null
        }
      ]);

      expect(h.switchTo).not.toHaveBeenCalled();
    }
  );
  test.each(['disabled', 'changed default', 'external switch', 'reused slot'])(
    'ends a departure after %s',
    async (event) => {
      const h = setup();
      await h.policy.evaluate('neon', [
        { key: '5h', pct: 100, resetsAt: null }
      ]);
      if (event === 'disabled') {
        h.settings.auto_switch = false;
      }
      if (event === 'changed default') {
        h.settings.default_account = 'other@example.test';
      }
      if (event === 'external switch') {
        h.list.active = 'starter';
        h.slots.forEach((s) => {
          s.active = s.name === 'starter';
        });
      }
      if (event === 'reused slot') {
        h.slots[2].saved_at = '2026-12-06T01:00:00Z';
      }

      await h.policy.evaluate(null, []);

      expect(h.departures.get('agy')).toBeNull();
      expect(h.switchTo).toHaveBeenCalledTimes(1);
    }
  );
  test('waits for a fresh home observation after an unknown reset', async () => {
    const h = setup();
    await h.policy.evaluate('neon', [{ key: '5h', pct: 100, resetsAt: null }]);

    await h.policy.evaluate(null, []);
    expect(h.list.active).toBe('limited');
    h.slots[0].usage_at = '2026-12-05T00:01:00Z';
    await h.policy.evaluate(null, []);

    expect(h.list.active).toBe('main');
  });
  test('keeps a record across a failed list or a busy return', async () => {
    const h = setup();
    await h.policy.evaluate('neon', [
      { key: '5h', pct: 100, resetsAt: '2026-12-04T00:00:00Z' }
    ]);
    const blocked = createAgyActiveAccount(
      /** @type {any} */ ({ ...h.deps, list: async () => ({ ok: false }) })
    );
    await blocked.evaluate(null, []);
    await h.policy.evaluate(null, [], () => true);

    expect(h.departures.get('agy')?.to_slot).toBe('limited');
    expect(h.switchTo).toHaveBeenCalledTimes(1);
  });
  test('follows the next automatic destination before the default resets', async () => {
    const h = setup();
    const windows = [{ key: '5h', pct: 100, resetsAt: '2026-12-06T00:00:00Z' }];
    await h.policy.evaluate('neon', windows);

    await h.policy.evaluate('neon', windows);

    expect(h.departures.get('agy')).toMatchObject({
      default_slot: 'main',
      to_slot: 'spare',
      to_saved_at: h.slots[3].saved_at,
      until: new Date(windows[0].resetsAt).toISOString()
    });
  });
  test('hands an exhausted destination back to the quota hold when no candidate remains', async () => {
    const h = setup();
    h.settings.accounts = [h.slots[2].account];
    h.deps.verify = async () => false;
    const windows = [{ key: '5h', pct: 100, resetsAt: null }];

    const moved = await h.policy.evaluate('neon', windows);
    const exhausted = await h.policy.evaluate('neon', windows);
    const next = await h.policy.evaluate('neon', []);

    expect(h.switchTo).toHaveBeenCalledExactlyOnceWith('limited');
    expect(moved).toBe('deferred');
    expect(exhausted).toBe('none');
    expect(next).toBe('none');
  });
  test('clears pending verification when automatic switching is disabled', async () => {
    const h = setup();
    const verify = vi.fn(async () => false);
    h.deps.verify = verify;
    const moved = await h.policy.evaluate('neon', [
      { key: '7d', pct: 85, resetsAt: null }
    ]);

    h.settings.auto_switch = false;
    const result = await h.policy.evaluate('neon', []);
    h.settings.auto_switch = true;
    const next = await h.policy.evaluate('neon', []);

    expect(moved).toBe('deferred');
    expect(result).toBe('none');
    expect(next).toBe('none');
    expect(verify).toHaveBeenCalledTimes(1);
  });
  test('rejects a different account returned by a successful switch', async () => {
    const h = setup();
    const policy = createAgyActiveAccount(
      /** @type {any} */ ({
        ...h.deps,
        switchTo: async () => ({
          ok: true,
          active: 'stranger',
          account: 'someone@example.test'
        })
      })
    );

    const result = await policy.evaluate('neon', [
      { key: '5h', pct: 100, resetsAt: null }
    ]);

    expect(result).toBe('deferred');
    expect(h.departures.get('agy')).toBeNull();
  });
  test('returns to a recovered default outside the allowed list after restart', async () => {
    const h = setup();
    await h.policy.evaluate('neon', [
      { key: '5h', pct: 100, resetsAt: '2026-12-04T00:00:00Z' }
    ]);
    const restarted = createAgyActiveAccount(/** @type {any} */ (h.deps));

    await restarted.evaluate(null, []);

    expect(h.list.active).toBe('main');
    expect(h.departures.get('agy')).toBeNull();
  });
});
