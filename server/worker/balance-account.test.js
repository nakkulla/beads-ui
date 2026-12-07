import { expect, test } from 'vitest';
import { chooseBalanceAccounts } from './balance-account.js';
import { selectCodexSwitchCandidate } from './codex-switch-candidate.js';

const SETTINGS = {
  auto_switch: true,
  balance_enabled: true,
  default_account: 'a',
  accounts: ['a', 'b', 'c'],
  candidate_order: 'listed',
  preempt_5h_pct: null,
  preempt_weekly_pct: null
};

/**
 * @param {string} key
 * @param {number|null} weekly
 * @param {number} short
 * @param {string|null} resets_at
 */
function account(key, weekly, short = 40, resets_at = null) {
  return {
    key,
    email: key,
    status: 'ok',
    windows: [
      { key: '5h', pct: short, resetsAt: null },
      ...(weekly === null
        ? []
        : [{ key: '7d', pct: weekly, resetsAt: resets_at }])
    ]
  };
}

const NOW = 600_000;
/** @type {Parameters<typeof chooseBalanceAccounts>[0]} */
const INPUT = {
  runner: 'codex',
  settings: { ...SETTINGS, candidate_order: 'listed' },
  current: 'a',
  accounts: [],
  now: NOW,
  last: null,
  launch: true
};

test('ranks weekly usage before five-hour usage', () => {
  const accounts = [account('a', 35, 40), account('b', 10, 75)];

  const outcome = chooseBalanceAccounts({ ...INPUT, accounts });

  expect(outcome.candidates.map(({ key }) => key)).toEqual(['b']);
});

test.each([
  [30, ['b']],
  [31, []],
  [35, []]
])('applies the weekly delta boundary at %s', (pct, keys) => {
  const accounts = [account('a', 35), account('b', pct)];

  const outcome = chooseBalanceAccounts({ ...INPUT, accounts });

  expect(outcome.candidates.map(({ key }) => key)).toEqual(keys);
});

test('ranks equally used accounts by confirmed reset then allow-list order', () => {
  const accounts = [
    account('a', 35),
    account('b', 10),
    account('c', 10, 40, '2030-01-01T00:00:00Z')
  ];

  const outcome = chooseBalanceAccounts({ ...INPUT, accounts });

  expect(outcome.candidates.map(({ key }) => key)).toEqual(['c', 'b']);
});

test('skips candidates without weekly data', () => {
  const accounts = [account('a', 35), account('b', null), account('c', 10)];

  const outcome = chooseBalanceAccounts({ ...INPUT, accounts });

  expect(outcome.candidates.map(({ key }) => key)).toEqual(['c']);
});

test('defers when the active account has no weekly data', () => {
  const accounts = [account('a', null), account('b', 10)];

  const outcome = chooseBalanceAccounts({ ...INPUT, accounts });

  expect(outcome.reason).toBe('active_usage_unknown');
});

test('reuses the previously selected account within the cooldown', () => {
  const accounts = [account('a', 35), account('b', 20), account('c', 10)];

  const outcome = chooseBalanceAccounts({
    ...INPUT,
    accounts,
    last: { account: 'b', at: 1 }
  });

  expect(outcome.candidates[0]).toMatchObject({ key: 'b', reused: true });
});

test('reconsiders against the global account when the previous choice is held', () => {
  const accounts = [account('a', 35), account('b', 2), account('c', 20)];

  const outcome = chooseBalanceAccounts({
    ...INPUT,
    accounts,
    last: { account: 'b', at: 1 },
    held: ['b']
  });

  expect(outcome.candidates[0]).toMatchObject({ key: 'c', reused: false });
});

test('releases the cooldown at ten minutes', () => {
  const accounts = [account('a', 35), account('b', 20), account('c', 10)];

  const outcome = chooseBalanceAccounts({
    ...INPUT,
    accounts,
    last: { account: 'b', at: 0 },
    launch: false
  });

  expect(outcome.candidates[0]).toMatchObject({ key: 'c', reused: false });
});

test('holds the global login during the cooldown', () => {
  const accounts = [account('a', 35), account('b', 10)];

  const outcome = chooseBalanceAccounts({
    ...INPUT,
    accounts,
    last: { account: 'b', at: 1 },
    launch: false
  });

  expect(outcome.reason).toBe('cooldown');
});

const PAID = {
  ...account('b', 10, 100),
  credits: { has_credits: true, unlimited: false, balance: 50 }
};

test.each([
  [true, 0, true],
  [false, 0, false],
  [true, 10, false]
])(
  'honors paid eligibility (allowed=%s, consumed=%s)',
  (allow_credits, consumed, eligible) => {
    const accounts = [account('a', 35), PAID];
    const credit = {
      settingsOf: () => ({ allow_credits, daily_cap: 10 }),
      consumedToday: () => consumed
    };

    const outcome = chooseBalanceAccounts({ ...INPUT, accounts, credit });

    expect(
      outcome.candidates.some((row) => row.key === 'b' && row.credit_mode)
    ).toBe(eligible);
  }
);

test('ranks a paid account ahead of basic headroom only in balance mode', () => {
  const accounts = [account('a', 55), PAID, account('c', 35)];
  const credit = {
    settingsOf: () => ({ allow_credits: true, daily_cap: 10 }),
    consumedToday: () => 0
  };

  const balance = chooseBalanceAccounts({ ...INPUT, accounts, credit });
  const ordinary = selectCodexSwitchCandidate({
    accounts,
    allowed: SETTINGS.accounts,
    current_account: 'a',
    credit
  });

  expect(balance.candidates[0]).toMatchObject({ key: 'b', credit_mode: true });
  expect(ordinary).toMatchObject({ key: 'c', credit_mode: false });
});

test('uses the shared workspace hold rules for paid and basic candidates', () => {
  const current = 'a::workspace';
  const basic = 'c::workspace';
  const paid = 'b::workspace';
  const accounts = [
    account(current, 40),
    { ...PAID, key: paid },
    account(basic, 15)
  ];
  const credit = {
    settingsOf: () => ({ allow_credits: true, daily_cap: 10 }),
    consumedToday: () => 0
  };

  const outcome = chooseBalanceAccounts({
    ...INPUT,
    current,
    accounts,
    credit,
    held_credit_workspaces: ['workspace'],
    settings: { ...INPUT.settings, accounts: [current, basic, paid] }
  });

  expect(outcome.candidates.map(({ key }) => key)).toEqual([basic]);
});

test('excludes a paid candidate in a held inactive workspace', () => {
  const current = 'u1::ws-a';
  const paid = 'u3::ws-b';
  const accounts = [account(current, 35), { ...PAID, key: paid }];
  const credit = {
    settingsOf: () => ({ allow_credits: true, daily_cap: 10 }),
    consumedToday: () => 0
  };

  const outcome = chooseBalanceAccounts({
    ...INPUT,
    current,
    accounts,
    credit,
    held_credit_workspaces: ['ws-b'],
    settings: { ...INPUT.settings, accounts: [paid] }
  });

  expect(outcome.candidates).toEqual([]);
});

test('skips a legacy Claude profile for an isolated launch', () => {
  const accounts = [
    account('a', 35),
    account('b', 5),
    {
      ...account('c', 15),
      sessionLoginOwn: true
    }
  ];

  const outcome = chooseBalanceAccounts({
    ...INPUT,
    runner: 'claude',
    accounts
  });

  expect(outcome.candidates.map(({ key }) => key)).toEqual(['c']);
});
