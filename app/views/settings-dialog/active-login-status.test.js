import { afterEach, describe, expect, test, vi } from 'vitest';
import { createLimitPolicySettingsStore } from '../../data/limit-policy-settings-store.js';
import {
  WORKER_LOGIN_NOTE,
  accountTabStatusText,
  createActiveLoginStatus,
  runnerStatusText,
  warnsPinnedEmpty
} from './active-login-status.js';

const UNTIL = new Date(2026, 10, 10, 14, 5).toISOString();

const CLAUDE = {
  accounts: [
    { key: 'a@example.com', email: 'a@example.com', alias: 'main' },
    { key: 'b@example.com', email: 'b@example.com', active: true }
  ],
  active: { key: 'b@example.com', email: 'b@example.com' }
};

const AGY = {
  accounts: [{ key: 'main', email: 'main@gmail.test', alias: null }],
  active: { key: 'main', email: 'main@gmail.test', alias: null }
};

const ENTRY = {
  auto_switch: true,
  default_account: 'a@example.com',
  accounts: [],
  preempt_pct: null
};

/**
 * @param {any} departures
 */
function storeWith(departures) {
  const store = createLimitPolicySettingsStore();
  store.set({
    revision: 1,
    runners: { claude: ENTRY, codex: { ...ENTRY, auto_switch: false } },
    departures
  });
  return store;
}

afterEach(() => {
  document.body.innerHTML = '';
});

describe('active-login status wording (UI-32oq §4.4)', () => {
  test('names the active login alone without settings', () => {
    const text = runnerStatusText('Claude', CLAUDE, null);

    expect(text).toBe('Claude 활성 로그인 b@example.com');
  });

  test('shares the matching departure hint across both summaries', () => {
    const record = {
      default_account: 'a@example.com',
      to_account: 'b@example.com',
      until: UNTIL
    };

    const state = storeWith({ claude: record, codex: null }).get();

    const text = runnerStatusText('Claude', CLAUDE, state, 'claude');

    expect(text).toBe(
      'Claude 활성 로그인 b@example.com · 자동 전환 · 14:05 이후 기본 계정 a@example.com (main)의 사용량 회복을 확인하면 복귀'
    );
    expect(accountTabStatusText({ claude: CLAUDE, codex: null }, state)).toBe(
      '활성 로그인: Claude b@example.com (자동 전환 · 14:05 이후 기본 계정 a@example.com (main)의 사용량 회복을 확인하면 복귀) · Codex 확인 불가'
    );
  });

  test('says the usage recovery when the record has no until', () => {
    const record = {
      default_account: 'a@example.com',
      to_account: 'b@example.com',
      until: null
    };

    const state = storeWith({ claude: record, codex: null }).get();

    const text = runnerStatusText('Claude', CLAUDE, state, 'claude');

    expect(text).toBe(
      'Claude 활성 로그인 b@example.com · 자동 전환 · 기본 계정 a@example.com (main)의 사용량 회복을 확인하면 복귀'
    );
  });

  test('says the login is unknown when the list cannot be read', () => {
    const text = runnerStatusText('Codex', null, null);

    expect(text).toBe('Codex 활성 로그인 확인 불가');
  });

  test('hides the return hint for a malformed record', () => {
    const state = storeWith({
      claude: {
        default_account: 'a@example.com',
        to_account: 'b@example.com',
        until: 'later'
      },
      codex: null
    }).get();

    const text = runnerStatusText('Claude', CLAUDE, state, 'claude');

    expect(text).toBe('Claude 활성 로그인 b@example.com');
  });

  test('joins both runners on the account tab line', () => {
    const text = accountTabStatusText({ claude: CLAUDE, codex: null }, null);

    expect(text).toBe('활성 로그인: Claude b@example.com · Codex 확인 불가');
  });

  test('adds the agy login to the account tab line', () => {
    const text = accountTabStatusText(
      { claude: CLAUDE, codex: null, agy: AGY },
      null
    );

    expect(text).toBe(
      '활성 로그인: Claude b@example.com · Codex 확인 불가 · agy main@gmail.test'
    );
  });

  test('says the agy login is unknown on the account tab line when its list fails', () => {
    const text = accountTabStatusText(
      { claude: CLAUDE, codex: null, agy: null },
      null
    );

    expect(text).toBe(
      '활성 로그인: Claude b@example.com · Codex 확인 불가 · agy 확인 불가'
    );
  });
});

describe('pinned-empty warning condition (UI-32oq §4.4)', () => {
  test('warns a waiting runner with an empty pin and the auto switch on', () => {
    const warns = warnsPinnedEmpty({
      mode: 'wait',
      pinned: '',
      auto_switch: true
    });

    expect(warns).toBe(true);
  });

  test('stays quiet for a runner that switches accounts', () => {
    const warns = warnsPinnedEmpty({
      mode: 'switch',
      pinned: '',
      auto_switch: true
    });

    expect(warns).toBe(false);
  });

  test('stays quiet once the runner has a pinned account', () => {
    const warns = warnsPinnedEmpty({
      mode: 'wait',
      pinned: 'a@example.com',
      auto_switch: true
    });

    expect(warns).toBe(false);
  });

  test('stays quiet while the auto switch is off', () => {
    const warns = warnsPinnedEmpty({
      mode: 'wait',
      pinned: '',
      auto_switch: false
    });

    expect(warns).toBe(false);
  });
});

describe('active-login status lines on 활성 계정 (UI-32oq §4.4)', () => {
  /**
   * @param {any} store
   * @param {any} [catalog]
   */
  async function mountStatus(store, catalog = { claude: CLAUDE, codex: null }) {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const loadCatalog = vi.fn(async () => catalog);
    const status = createActiveLoginStatus(host, {
      limitPolicySettingsStore: store,
      loadCatalog
    });
    await vi.waitFor(() => expect(loadCatalog).toHaveBeenCalled());
    await Promise.resolve();
    return { host, status, loadCatalog };
  }

  /**
   * @param {HTMLElement} host
   * @param {string} runner
   */
  function lineOf(host, runner) {
    return host
      .querySelector(`[data-active-login-line="${runner}"]`)
      ?.textContent?.trim();
  }

  test('draws one line per runner with the pending return', async () => {
    const store = storeWith({
      claude: {
        default_account: 'a@example.com',
        to_account: 'b@example.com',
        until: UNTIL
      },
      codex: null
    });

    const { host, status } = await mountStatus(store);

    expect(lineOf(host, 'claude')).toBe(
      'Claude 활성 로그인 b@example.com · 자동 전환 · 14:05 이후 기본 계정 a@example.com (main)의 사용량 회복을 확인하면 복귀'
    );
    expect(lineOf(host, 'codex')).toBe('Codex 활성 로그인 확인 불가');
    status.destroy();
  });

  test('draws a read-only agy line naming the active agy login', async () => {
    const store = storeWith({ claude: null, codex: null });

    const { host, status } = await mountStatus(store, {
      claude: CLAUDE,
      codex: null,
      agy: AGY
    });

    expect(lineOf(host, 'agy')).toBe('agy 활성 로그인 main@gmail.test');
    status.destroy();
  });

  test('says the agy login is unknown when its list cannot be read', async () => {
    const store = storeWith({ claude: null, codex: null });

    const { host, status } = await mountStatus(store, {
      claude: CLAUDE,
      codex: null,
      agy: null
    });

    expect(lineOf(host, 'agy')).toBe('agy 활성 로그인 확인 불가');
    status.destroy();
  });

  test('draws no agy line when the catalog carries no agy entry', async () => {
    const store = storeWith({ claude: null, codex: null });

    const { host, status } = await mountStatus(store);

    expect(host.querySelector('[data-active-login-line="agy"]')).toBeNull();
    status.destroy();
  });

  test('says repos without a pinned account run their Workers on this login', async () => {
    const store = storeWith({ claude: null, codex: null });

    const { host, status } = await mountStatus(store);

    expect(
      host.querySelector('[data-active-login-note]')?.textContent?.trim()
    ).toBe(WORKER_LOGIN_NOTE);
    status.destroy();
  });

  test('reads the account list again when a departure record changes', async () => {
    const store = storeWith({ claude: null, codex: null });
    const { loadCatalog, status } = await mountStatus(store);

    store.set({
      .../** @type {any} */ (store.get()),
      departures: {
        claude: {
          default_account: 'a@example.com',
          to_account: 'b@example.com',
          until: null
        },
        codex: null
      }
    });

    expect(loadCatalog).toHaveBeenCalledTimes(2);
    status.destroy();
  });

  test('hides the return hint during catalog reload and reconciles with the new account', async () => {
    const record = {
      default_account: 'a@example.com',
      to_account: 'b@example.com',
      until: null
    };
    const store = storeWith({ claude: record, codex: null });
    const { host, status, loadCatalog } = await mountStatus(store);
    const active = {
      key: 'c@example.com',
      email: 'c@example.com',
      active: true
    };
    const next = {
      claude: { accounts: [CLAUDE.accounts[0], active], active },
      codex: null
    };
    /** @type {Array<() => void>} */
    const pending = [];
    loadCatalog.mockReturnValueOnce(
      new Promise((resolve) => {
        pending.push(() => resolve(next));
      })
    );

    store.set({
      .../** @type {any} */ (store.get()),
      departures: { claude: { ...record, until: UNTIL }, codex: null }
    });

    expect(lineOf(host, 'claude')).not.toContain('복귀');
    pending[0]();
    await vi.waitFor(() =>
      expect(lineOf(host, 'claude')).toBe('Claude 활성 로그인 c@example.com')
    );
    status.destroy();
  });

  test('opens a fresh line without a previous return hint while the catalog loads', async () => {
    const record = {
      default_account: 'a@example.com',
      to_account: 'b@example.com',
      until: null
    };
    const store = storeWith({ claude: record, codex: null });
    const { host, status } = await mountStatus(store);
    status.destroy();
    const read = new Promise(() => {});

    const reopened = createActiveLoginStatus(host, {
      limitPolicySettingsStore: store,
      loadCatalog: () => read
    });
    reopened.render();

    expect(lineOf(host, 'claude')).toBe('Claude 활성 로그인 확인 불가');
    reopened.destroy();
  });

  test('keeps the account list when only the settings change', async () => {
    const store = storeWith({ claude: null, codex: null });
    const { loadCatalog, status } = await mountStatus(store);

    store.set({ .../** @type {any} */ (store.get()), revision: 2 });

    expect(loadCatalog).toHaveBeenCalledTimes(1);
    status.destroy();
  });
});
