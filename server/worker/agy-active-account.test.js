import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { createDepartureStore } from '../active-login-return-store.js';
import { createClaudeActiveReturn } from '../claude-active-return.js';
import { createCodexActiveReturn } from '../codex-active-return.js';
import {
  agyBalanceWindows,
  agySlotDigest,
  chooseIsolatedAgy,
  createAgyActiveAccount,
  observeIsolatedAgy
} from './agy-active-account.js';
import { agySlotKey } from './agy-model-list.js';
import { selectCodexSwitchCandidate } from './codex-switch-candidate.js';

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

test.each([true, false])(
  'chooses an inactive slot only if it lists the model (%s)',
  async (supported) => {
    const main = { ...slot('main'), isolated: true };
    const spare = { ...slot('spare'), isolated: true };
    const run = vi.fn(async (/** @type {string[]} */ args) => ({
      code: 0,
      stderr: '',
      stdout: JSON.stringify(
        args[0] === 'models'
          ? {
              ok: true,
              models: supported
                ? ['gemini-4-neon-high']
                : ['gemini-4-carbon-high']
            }
          : { ok: true, slot: spare }
      )
    }));

    const selected = await chooseIsolatedAgy({
      accounts: [spare.account],
      slots: [main, spare],
      model: 'gemini-4-neon-high',
      policy: {
        mode: 'switch',
        accounts: [spare.account],
        preempt_5h_pct: null,
        preempt_weekly_pct: null,
        candidate_order: 'listed'
      },
      eligible: () => true,
      run
    });

    expect(selected).toBe(supported ? spare : null);
    expect(run.mock.calls.map(([args]) => args)).toEqual([
      ['usage', 'spare', '--json'],
      ['models', 'spare', '--json']
    ]);
  }
);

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
    const notify = vi.fn();
    const policy = createAgyActiveAccount(
      /** @type {any} */ ({
        ...h.deps,
        notify,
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
    expect(notify.mock.calls).toEqual(
      busy
        ? []
        : [
            [
              expect.stringContaining(
                '무슨 일 · 검토에 사용한 계정의 사용 한도가 확인됐습니다.'
              ),
              'info'
            ]
          ]
    );
  }
);
function setup() {
  const slots = ['main', 'starter', 'limited', 'spare'].map(slot);
  const list = {
    ok: /** @type {const} */ (true),
    active: 'main',
    slots,
    capabilities: { switch: true, save: true, remove: true, restore: true },
    checkpoint: null
  };
  const settings = {
    auto_switch: true,
    default_account: slots[0].account,
    accounts: slots.slice(1).map((s) => s.account),
    preempt_5h_pct: /** @type {number|null} */ (80),
    preempt_weekly_pct: /** @type {number|null} */ (80),
    candidate_order: /** @type {const} */ ('listed')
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
    usage: () => observedUsage(slots[0], slots[0].usage[0]),
    change: async (/** @type {any} */ action) => action(),
    switchTo,
    supports: (/** @type {any} */ s) => s.name !== 'starter',
    verify: async () => true,
    now: () => Date.parse('2026-12-05T00:00:00Z')
  };
  const policy = createAgyActiveAccount(/** @type {any} */ (deps));
  return { policy, settings, slots, departures, switchTo, deps, list };
}

/**
 * @param {ReturnType<typeof slot>} active
 * @param {ReturnType<typeof slot>['usage'][number]} bucket
 */
function observedUsage(active, bucket) {
  return {
    identity: agySlotKey(active),
    quota: /** @type {const} */ ({ state: 'ok' }),
    read_at: Date.parse('2026-12-02T00:00:00Z'),
    groups: [{ name: bucket.group, buckets: [bucket] }]
  };
}
/**
 * @param {boolean} busy
 * @param {boolean} [balance]
 * @param {boolean} [cold]
 * @param {boolean} [queue_occupied]
 */
async function setupAgyActiveAccountModule(
  busy,
  balance = false,
  cold = false,
  queue_occupied = false
) {
  const h = setup();
  const model = 'gemini-4-neon-high';
  const target = h.slots[2];
  h.settings.accounts = [target.account];
  const active_bucket = {
    ...h.slots[0].usage[0],
    window: balance || cold ? 'weekly' : '5h',
    remaining_fraction: cold ? 0 : 0.1
  };
  let usage_read = !cold;
  if (cold) {
    h.settings.preempt_5h_pct = null;
    h.settings.preempt_weekly_pct = null;
  }
  if (balance) {
    target.usage.push({ ...target.usage[0], window: 'weekly' });
  }

  vi.resetModules();
  onTestFinished(() => {
    vi.doUnmock('../active-login-return-store.js');
    vi.doUnmock('../limit-policy-settings.js');
    vi.doUnmock('../routes/agy-usage.js');
    vi.doUnmock('./agy-model-list.js');
    vi.doUnmock('./balance-runtime.js');
    vi.resetModules();
  });
  vi.doMock('../active-login-return-store.js', async (importOriginal) => ({
    ...(await importOriginal()),
    activeLoginReturnStore: () => h.departures
  }));
  vi.doMock('../limit-policy-settings.js', async (importOriginal) => ({
    ...(await importOriginal()),
    activeSwitchSettingsOf: () => ({ ...h.settings, balance_enabled: balance }),
    limitPolicySettingsStore: () => ({
      balanceSelection: () => null,
      recordBalanceSelection: vi.fn()
    })
  }));
  vi.doMock('../routes/agy-usage.js', async (importOriginal) => ({
    ...(await importOriginal()),
    agyActivityBusy: async () => busy,
    agyRunLive: () => busy,
    listAgyAccounts: h.deps.list,
    peekAgySlots: () => h.list,
    runAgyCredentialChange: h.deps.change,
    runAgySwitch: h.switchTo
  }));
  vi.doMock('./agy-model-list.js', async (importOriginal) => ({
    ...(await importOriginal()),
    agyCredentialChangeActive: () => false,
    agyModelList: () => ({
      supports: h.deps.supports,
      isActive: (/** @type {{name: string}} */ account) =>
        account.name === h.list.active,
      observedAt: () => target.usage_at,
      confirmIdentity: async () => true,
      refresh: async () => true,
      names: () => [model],
      quota: async () => {
        usage_read = true;
        return { state: 'ok' };
      },
      usage: () =>
        h.list.active === target.name
          ? observedUsage(target, target.usage[0])
          : usage_read
            ? {
                ...observedUsage(h.slots[0], active_bucket),
                read_at: Date.now()
              }
            : null
    })
  }));
  vi.doMock('./balance-runtime.js', async (importOriginal) => ({
    ...(await importOriginal()),
    registeredBalanceOccupancy: () => ({
      busy: queue_occupied,
      held: new Set()
    })
  }));

  const {
    registerAgySwitchNotifier,
    rememberAgyBalanceModel,
    checkAgyActiveAccount
  } = await import('./agy-active-account.js');
  const notify = vi.fn();
  registerAgySwitchNotifier(notify);
  if (!cold) {
    rememberAgyBalanceModel(model);
  }
  return { checkAgyActiveAccount, notify, switchTo: h.switchTo, list: h.list };
}

test('switches the shared active login before any Worker request', async () => {
  const h = await setupAgyActiveAccountModule(false, false, true);

  await h.checkAgyActiveAccount('gemini-4-neon-high');

  expect(h.list.active).toBe('limited');
});

test('switches at the limit when only the general Worker queue reports occupancy', async () => {
  const h = await setupAgyActiveAccountModule(false, false, true, true);

  await h.checkAgyActiveAccount('gemini-4-neon-high');

  expect(h.list.active).toBe('limited');
});

test('notifies the registered listener when an idle agy account crosses its threshold', async () => {
  const h = await setupAgyActiveAccountModule(false);

  await h.checkAgyActiveAccount();

  expect(h.list.active).toBe('limited');
  expect(h.notify).toHaveBeenCalledExactlyOnceWith(
    [
      '🔁 Antigravity 계정 자동 전환 — main@example.test → limited@example.test',
      '무슨 일 · 기존 계정의 사용량이 전환 기준에 닿았습니다(5시간 90%).',
      '영향 · 새 실행에 쓸 계정을 바꿨고 요청한 모델을 쓸 수 있는지는 확인 중입니다.',
      '할 일 · 없음. 시스템이 전환된 계정의 모델과 사용 여유를 확인합니다.'
    ].join('\n'),
    'info'
  );
});

test('defers an agy account switch and its notice while a run is active', async () => {
  const h = await setupAgyActiveAccountModule(true);

  await h.checkAgyActiveAccount();

  expect(h.switchTo).not.toHaveBeenCalled();
  expect(h.notify).not.toHaveBeenCalled();
});

test('explains the lower weekly usage that triggered login balancing', async () => {
  const h = await setupAgyActiveAccountModule(false, true);

  await h.checkAgyActiveAccount();

  expect(h.notify).toHaveBeenCalledExactlyOnceWith(
    [
      '🔁 Antigravity 계정 자동 전환 — main@example.test → limited@example.test',
      '무슨 일 · 주간 사용량이 더 낮은 계정을 확인해 전환했습니다.',
      '영향 · 새로 시작하는 실행부터 전환된 계정을 사용합니다.',
      '할 일 · 없음'
    ].join('\n'),
    'info'
  );
});

describe('agy active account policy', () => {
  test.each([
    ['confirmed', 'spare'],
    ['unreadable', 'main'],
    ['unsupported', 'main'],
    ['replaced', 'main']
  ])(
    'uses the standby with %s isolated model evidence',
    async (state, expected) => {
      const h = setup();
      const model = 'gemini-4-neon-high';
      const spare = Object.assign(h.slots[3], { isolated: true });
      h.slots[0].usage[0].remaining_fraction = 0;
      h.slots[2].usage[0].remaining_fraction = 0;
      const run = async (/** @type {string[]} */ [command, name]) => ({
        code: 0,
        stderr: '',
        stdout: JSON.stringify(
          name !== spare.name
            ? { ok: false }
            : command === 'usage'
              ? { ok: true, slot: spare }
              : state === 'unreadable'
                ? { ok: false }
                : {
                    ok: true,
                    models: [state === 'unsupported' ? 'another-model' : model]
                  }
        )
      });
      const policy = createAgyActiveAccount({
        ...h.deps,
        supports: () => false,
        observedAt: (account) => (account === spare ? null : 1),
        observeStandby: (account, id, settings) =>
          observeIsolatedAgy(account, id, settings, run),
        change: async (action) => {
          if (state === 'replaced') {
            spare.saved_at = '2026-12-05T00:00:00Z';
          }
          return action();
        }
      });

      await policy.tick(model, () => false);

      expect(h.list.active).toBe(expected);
    }
  );

  test('moves past an isolated standby with no saved machine login', async () => {
    const h = setup();
    const model = 'gemini-4-neon-high';
    const first = Object.assign(h.slots[1], { isolated: true });
    h.slots[0].usage[0].remaining_fraction = 0;
    const policy = createAgyActiveAccount({
      ...h.deps,
      observedAt: (account) => (account === first ? null : 1),
      observeStandby: async () => ({
        state: 'ready',
        windows: [{ key: '5h', pct: 20, resetsAt: null }]
      }),
      switchTo: (name) =>
        name === first.name
          ? Promise.resolve({ ok: false, error: 'unknown_slot' })
          : h.switchTo(name)
    });

    await policy.tick(model, () => false);
    await policy.tick(model, () => false);

    expect(h.list.active).toBe('limited');
  });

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
    const notify = vi.fn();
    const restarted = createAgyActiveAccount(
      /** @type {any} */ ({ ...h.deps, notify })
    );

    await restarted.evaluate(null, []);

    expect(h.list.active).toBe('main');
    expect(h.departures.get('agy')).toBeNull();
    expect(notify).toHaveBeenCalledExactlyOnceWith(
      [
        '↩ Antigravity 기본 계정으로 복귀 — limited@example.test → main@example.test',
        '무슨 일 · 기본 계정에서 다시 사용할 수 있는 여유를 확인했습니다.',
        '영향 · 새 실행에 쓸 계정을 바꿨고 요청한 모델을 쓸 수 있는지는 확인 중입니다.',
        '할 일 · 없음. 시스템이 전환된 계정의 모델과 사용 여유를 확인합니다.'
      ].join('\n'),
      'info'
    );
  });
});

test.each([
  ['5h', false, 'switched'],
  ['5h', true, 'deferred'],
  ['model', false, 'none'],
  ['other account', false, 'none']
])(
  'checks idle agy thresholds for %s with busy=%s',
  async (window, busy, expected) => {
    const h = setup();
    if (window === 'other account') {
      h.slots[0].usage[0].remaining_fraction = 0;
    }
    const observation = observedUsage(
      window === 'other account' ? h.slots[2] : h.slots[0],
      {
        ...h.slots[0].usage[0],
        group: window === 'model' ? 'Claude and GPT Models' : 'Gemini Models',
        remaining_fraction: 0.1
      }
    );
    const notify = vi.fn();
    const policy = createAgyActiveAccount(
      /** @type {any} */ ({ ...h.deps, usage: () => observation, notify })
    );

    const result = await policy.tick('neon', () => busy);

    expect(result).toBe(expected);
    expect(notify.mock.calls.map(([message]) => message)).toEqual(
      expected === 'switched'
        ? [
            expect.stringContaining(
              '무슨 일 · 기존 계정의 사용량이 전환 기준에 닿았습니다(5시간 90%).'
            )
          ]
        : []
    );
  }
);

test.each([
  ['claude', 'model', false, false],
  ['codex', 'model', false, true],
  ['agy', 'model', false, false],
  ['claude', '5h', true, false],
  ['codex', '5h', true, true],
  ['agy', '5h', true, true],
  ['claude', '5h', false, true],
  ['codex', '5h', false, true],
  ['agy', '5h', false, true]
])(
  'judges %s windows and a candidate in use (%s, %s)',
  async (runner, window, candidate_in_use, move) => {
    const h = setup();
    const from = h.slots[0].account;
    const to = h.slots[2].account;
    h.settings.accounts = [to];
    h.slots[0].usage[0].remaining_fraction = 0;
    if (window === 'model') {
      h.slots[0].usage[0].group = 'Claude and GPT Models';
    }
    const accounts = [
      {
        key: from,
        number: 1,
        active: true,
        status: 'ok',
        windows: [
          { key: window === 'model' ? 'Opus' : '5h', pct: 100, resetsAt: null }
        ]
      },
      {
        key: to,
        number: 2,
        active: false,
        status: 'ok',
        sessionLoginOwn: false,
        windows: [{ key: '5h', pct: 0, resetsAt: null }]
      }
    ];
    const list = { ok: true, accounts, active_key: from };
    const switchAccount = vi.fn(async () => ({ ok: true }));
    const deps = {
      listAccounts: async () => list,
      listAccountsFresh: async () => list,
      settingsOf: () => h.settings,
      departures: h.departures,
      listWorkspaces: () => [{ key: '/workspace', name: 'workspace' }],
      queueSnapshot: () => ({
        attempts: candidate_in_use
          ? { a1: { status: 'running', runner: 'claude', claude_account: to } }
          : {}
      }),
      acquireLock: () => true,
      releaseLock: () => {},
      isLocked: () => false,
      now: h.deps.now,
      notify: vi.fn(),
      setInterval: () => ({}),
      clearInterval: () => {},
      switchAccount
    };
    const pass =
      runner === 'claude'
        ? createClaudeActiveReturn(deps)
        : createCodexActiveReturn({
            ...deps,
            activeAccountOf: () => null,
            selectCandidate: selectCodexSwitchCandidate
          });

    if (runner === 'agy') {
      await h.policy.tick('neon', () => false);
    } else {
      await pass.observe(list);
    }

    expect(
      runner === 'agy'
        ? h.switchTo.mock.calls.length
        : switchAccount.mock.calls.length
    ).toBe(move ? 1 : 0);
  }
);
