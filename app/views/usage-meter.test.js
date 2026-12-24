import { render } from 'lit-html';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { createLimitPolicySettingsStore as createServerStore } from '../../server/limit-policy-settings.js';
import {
  createLimitPolicySettingsStore,
  limitPolicyStateOf
} from '../data/limit-policy-settings-store.js';
import {
  createUsageMeter,
  formatResetClock,
  formatResetTime,
  loginFailureText,
  removeConfirmText,
  splitHeaderWindows
} from './usage-meter.js';

// A pass-through spy: the idle tests count how often the header goes through
// lit (UI-yu2o); every other test renders exactly as before.
vi.mock('lit-html', async (importOriginal) => {
  const actual = /** @type {any} */ (await importOriginal());
  return { ...actual, render: vi.fn(actual.render) };
});

/**
 * @param {Array<{ key: string, pct: number, resetsAt: string }>} windows
 * @param {number} [age_seconds]
 */
function usageResponse(windows, age_seconds = 30) {
  return {
    available: true,
    email: 'user@example.com',
    windows,
    fetchedAt: '2026-08-06T02:16:46Z',
    ageSeconds: age_seconds
  };
}

/**
 * @param {unknown} payload
 */
function stubFetch(payload) {
  const json = vi.fn().mockResolvedValue(payload);
  const codex_json = vi
    .fn()
    .mockResolvedValue({ available: false, accounts: [] });
  const agy_json = vi
    .fn()
    .mockResolvedValue({ available: false, accounts: [] });
  const fetchMock = vi.fn((url) =>
    Promise.resolve({
      ok: true,
      json:
        url === '/api/codex-usage'
          ? codex_json
          : url === '/api/agy-usage'
            ? agy_json
            : json
    })
  );
  vi.stubGlobal('fetch', fetchMock);
  return { fetchMock, json, codex_json, agy_json };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  document.body.innerHTML = '';
});

describe('usage meter header window selection', () => {
  const RESET_AT = '2026-08-06T05:00:00Z';

  test('keeps a scoped window at the warning threshold in the header', () => {
    const windows = [
      { key: '5h', pct: 10, resetsAt: RESET_AT },
      { key: '7d', pct: 20, resetsAt: RESET_AT },
      { key: 'Sonnet', pct: 60, resetsAt: RESET_AT },
      { key: 'Opus', pct: 59, resetsAt: RESET_AT }
    ];

    const { shown, hidden } = splitHeaderWindows(windows, 'claude');

    expect(shown.map((window) => window.key)).toEqual(['5h', '7d', 'Sonnet']);
    expect(hidden.map((window) => window.key)).toEqual(['Opus']);
  });

  test('draws every window when the provider reports no base window', () => {
    const windows = [
      { key: 'Opus', pct: 10, resetsAt: RESET_AT },
      { key: 'Sonnet', pct: 20, resetsAt: RESET_AT }
    ];

    const { shown, hidden } = splitHeaderWindows(windows, 'claude');

    expect(shown).toEqual(windows);
    expect(hidden).toEqual([]);
  });

  test('omits agy Claude·GPT windows even without a base window', () => {
    const windows = [
      { key: 'Claude·GPT 5h', pct: 99, resetsAt: RESET_AT },
      { key: 'Claude·GPT 7d', pct: 32, resetsAt: RESET_AT }
    ];

    const { shown, hidden } = splitHeaderWindows(windows, 'agy');

    expect(shown).toEqual([]);
    expect(hidden).toEqual(windows);
  });
});

describe('usage meter reset time', () => {
  test('formats a same-day reset as countdown and local clock time', () => {
    const now_ms = new Date(2026, 7, 6, 11, 16).getTime();
    const reset_at = new Date(2026, 7, 6, 12, 9).toISOString();

    const formatted = formatResetTime(reset_at, now_ms);

    expect(formatted).toBe('53m · 12:09');
  });

  test('formats a later-date reset with an abbreviated month and day', () => {
    const now_ms = new Date(2026, 7, 6, 11, 16).getTime();
    const reset_at = new Date(2026, 7, 10, 1, 0).toISOString();

    const formatted = formatResetTime(reset_at, now_ms);

    expect(formatted).toBe('3d 13h · Aug 10 01:00');
  });
});

describe('usage meter rendering', () => {
  test('assigns success, warning and danger colors at the thresholds', async () => {
    document.body.innerHTML = '<div id="usage-meter"></div>';
    const mount = /** @type {HTMLElement} */ (
      document.getElementById('usage-meter')
    );
    const reset_at = new Date(Date.now() + 60 * 60_000).toISOString();
    stubFetch(
      usageResponse([
        { key: '5h', pct: 59, resetsAt: reset_at },
        { key: '7d', pct: 60, resetsAt: reset_at },
        { key: 'Fable', pct: 85, resetsAt: reset_at }
      ])
    );

    const meter = createUsageMeter(mount);
    await vi.waitFor(() =>
      expect(mount.querySelectorAll('.usage-meter__window')).toHaveLength(3)
    );

    const windows = mount.querySelectorAll('.usage-meter__window');
    expect(windows[0].classList).toContain('usage-meter__window--success');
    expect(windows[1].classList).toContain('usage-meter__window--warn');
    expect(windows[2].classList).toContain('usage-meter__window--danger');
    meter.destroy();
  });

  test('hides the mount when usage is unavailable', async () => {
    document.body.innerHTML = '<div id="usage-meter"></div>';
    const mount = /** @type {HTMLElement} */ (
      document.getElementById('usage-meter')
    );
    const { json } = stubFetch({ available: false, accounts: [] });

    const meter = createUsageMeter(mount);
    await vi.waitFor(() => expect(mount.hidden).toBe(true));
    expect(json).toHaveBeenCalledTimes(1);

    expect(mount.hidden).toBe(true);
    expect(mount.querySelector('.usage-meter')).toBeNull();
    meter.destroy();
  });

  test('shows a retrying failure state when fetching usage fails', async () => {
    document.body.innerHTML = '<div id="usage-meter"></div>';
    const mount = /** @type {HTMLElement} */ (
      document.getElementById('usage-meter')
    );
    const fetchMock = vi.fn().mockRejectedValue(new Error('offline'));
    vi.stubGlobal('fetch', fetchMock);

    const meter = createUsageMeter(mount);
    await vi.waitFor(() =>
      expect(mount.textContent).toContain('조회 실패 · 재시도 중')
    );

    expect(mount.hidden).toBe(false);
    expect(mount.querySelector('.usage-meter__window')).toBeNull();
    meter.destroy();
  });

  test('marks stale data and adds its measurement age to tooltips', async () => {
    document.body.innerHTML = '<div id="usage-meter"></div>';
    const mount = /** @type {HTMLElement} */ (
      document.getElementById('usage-meter')
    );
    const reset_at = new Date(Date.now() + 60 * 60_000).toISOString();
    stubFetch(usageResponse([{ key: '5h', pct: 26, resetsAt: reset_at }], 601));

    const meter = createUsageMeter(mount);
    await vi.waitFor(() =>
      expect(mount.querySelector('.usage-meter__window')).not.toBeNull()
    );

    expect(mount.querySelector('.usage-meter__group')?.classList).toContain(
      'usage-meter__group--stale'
    );
    expect(
      mount.querySelector('.usage-meter__window')?.getAttribute('title')
    ).toContain('10분 전 측정');
    meter.destroy();
  });

  test('draws 5h, 7d and Fable even below warning', async () => {
    document.body.innerHTML = '<div id="usage-meter"></div>';
    const mount = /** @type {HTMLElement} */ (
      document.getElementById('usage-meter')
    );
    const reset_at = new Date(Date.now() + 60 * 60_000).toISOString();
    stubFetch(
      usageResponse([
        { key: '5h', pct: 26, resetsAt: reset_at },
        { key: '7d', pct: 34, resetsAt: reset_at },
        { key: 'Fable', pct: 46, resetsAt: reset_at },
        { key: 'Sonnet', pct: 32, resetsAt: reset_at }
      ])
    );

    const meter = createUsageMeter(mount);
    await vi.waitFor(() =>
      expect(mount.querySelectorAll('.usage-meter__window')).toHaveLength(3)
    );

    const labels = Array.from(
      mount.querySelectorAll('.usage-meter__label'),
      (label) => label.textContent
    );
    expect(labels).toEqual(['5h', '7d', 'Fable']);
    meter.destroy();
  });

  test('names the hidden windows and their usage in the group tooltip', async () => {
    document.body.innerHTML = '<div id="usage-meter"></div>';
    const mount = /** @type {HTMLElement} */ (
      document.getElementById('usage-meter')
    );
    const reset_at = new Date(Date.now() + 60 * 60_000).toISOString();
    stubFetch(
      usageResponse([
        { key: '5h', pct: 26, resetsAt: reset_at },
        { key: '7d', pct: 74, resetsAt: reset_at },
        { key: 'Fable', pct: 46, resetsAt: reset_at },
        { key: 'Sonnet', pct: 32, resetsAt: reset_at }
      ])
    );

    const meter = createUsageMeter(mount);
    await vi.waitFor(() =>
      expect(mount.querySelector('.usage-meter__group')).not.toBeNull()
    );

    expect(
      mount.querySelector('.usage-meter__group')?.getAttribute('title')
    ).toBe('Sonnet 32%');
    meter.destroy();
  });

  test('draws the label, bar and percentage in order', async () => {
    const mount = mountMeter();
    const reset_at = new Date(Date.now() + 60 * 60_000).toISOString();
    stubFetch(usageResponse([{ key: 'Fable', pct: 83, resetsAt: reset_at }]));

    const meter = createUsageMeter(mount);
    await vi.waitFor(() =>
      expect(mount.querySelector('.usage-meter__window')).not.toBeNull()
    );

    const usage_window = /** @type {HTMLElement} */ (
      mount.querySelector('.usage-meter__window')
    );
    expect(
      Array.from(usage_window.children, (child) => child.className)
    ).toEqual(['usage-meter__label', 'usage-meter__track', 'usage-meter__pct']);
    meter.destroy();
  });

  test('leaves the group without a tooltip when no window is hidden', async () => {
    document.body.innerHTML = '<div id="usage-meter"></div>';
    const mount = /** @type {HTMLElement} */ (
      document.getElementById('usage-meter')
    );
    const reset_at = new Date(Date.now() + 60 * 60_000).toISOString();
    stubFetch(
      usageResponse([
        { key: '5h', pct: 26, resetsAt: reset_at },
        { key: '7d', pct: 74, resetsAt: reset_at }
      ])
    );

    const meter = createUsageMeter(mount);
    await vi.waitFor(() =>
      expect(mount.querySelector('.usage-meter__group')).not.toBeNull()
    );

    expect(
      mount.querySelector('.usage-meter__group')?.hasAttribute('title')
    ).toBe(false);
    meter.destroy();
  });

  test('renders Claude and Codex groups when both providers succeed', async () => {
    document.body.innerHTML = '<div id="usage-meter"></div>';
    const mount = /** @type {HTMLElement} */ (
      document.getElementById('usage-meter')
    );
    const reset_at = new Date(Date.now() + 60 * 60_000).toISOString();
    const fetchMock = vi.fn((url) =>
      Promise.resolve({
        ok: true,
        json: () =>
          Promise.resolve(
            url === '/api/agy-usage'
              ? { available: false, accounts: [] }
              : usageResponse([
                  {
                    key: url === '/api/codex-usage' ? '7d' : '5h',
                    pct: 26,
                    resetsAt: reset_at
                  }
                ])
          )
      })
    );
    vi.stubGlobal('fetch', fetchMock);

    const meter = createUsageMeter(mount);
    await vi.waitFor(() =>
      expect(mount.querySelectorAll('.usage-meter__group')).toHaveLength(2)
    );

    expect(
      Array.from(
        mount.querySelectorAll('.usage-meter__provider'),
        (label) => label.textContent
      )
    ).toEqual(['Claude', 'Codex']);
    const requested_urls = fetchMock.mock.calls.map(([url]) => url);
    expect(requested_urls).toContain('/api/claude-usage');
    expect(requested_urls).toContain('/api/codex-usage');
    meter.destroy();
  });

  test('renders Codex when Claude is unavailable', async () => {
    document.body.innerHTML = '<div id="usage-meter"></div>';
    const mount = /** @type {HTMLElement} */ (
      document.getElementById('usage-meter')
    );
    const reset_at = new Date(Date.now() + 60 * 60_000).toISOString();
    const fetchMock = vi.fn((url) =>
      Promise.resolve({
        ok: true,
        json: () =>
          Promise.resolve(
            url === '/api/codex-usage'
              ? usageResponse([{ key: '5h', pct: 26, resetsAt: reset_at }])
              : { available: false, accounts: [] }
          )
      })
    );
    vi.stubGlobal('fetch', fetchMock);

    const meter = createUsageMeter(mount);
    await vi.waitFor(() =>
      expect(mount.querySelector('.usage-meter__provider')?.textContent).toBe(
        'Codex'
      )
    );

    expect(mount.hidden).toBe(false);
    meter.destroy();
  });

  test('keeps one provider visible when the other fetch fails', async () => {
    document.body.innerHTML = '<div id="usage-meter"></div>';
    const mount = /** @type {HTMLElement} */ (
      document.getElementById('usage-meter')
    );
    const reset_at = new Date(Date.now() + 60 * 60_000).toISOString();
    const fetchMock = vi.fn((url) => {
      if (url === '/api/codex-usage') {
        return Promise.reject(new Error('offline'));
      }
      return Promise.resolve({
        ok: true,
        json: () =>
          Promise.resolve(
            usageResponse([{ key: '5h', pct: 26, resetsAt: reset_at }])
          )
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const meter = createUsageMeter(mount);
    await vi.waitFor(() =>
      expect(mount.querySelector('.usage-meter__provider')?.textContent).toBe(
        'Claude'
      )
    );

    expect(mount.hidden).toBe(false);
    meter.destroy();
  });

  test('applies stale state only to the provider that is stale', async () => {
    document.body.innerHTML = '<div id="usage-meter"></div>';
    const mount = /** @type {HTMLElement} */ (
      document.getElementById('usage-meter')
    );
    const reset_at = new Date(Date.now() + 60 * 60_000).toISOString();
    const fetchMock = vi.fn((url) =>
      Promise.resolve({
        ok: true,
        json: () =>
          Promise.resolve(
            url === '/api/agy-usage'
              ? { available: false, accounts: [] }
              : usageResponse(
                  [{ key: '5h', pct: 26, resetsAt: reset_at }],
                  url === '/api/codex-usage' ? 601 : 30
                )
          )
      })
    );
    vi.stubGlobal('fetch', fetchMock);

    const meter = createUsageMeter(mount);
    await vi.waitFor(() =>
      expect(mount.querySelectorAll('.usage-meter__group')).toHaveLength(2)
    );

    const groups = mount.querySelectorAll('.usage-meter__group');
    expect(groups[0].classList).not.toContain('usage-meter__group--stale');
    expect(groups[1].classList).toContain('usage-meter__group--stale');
    meter.destroy();
  });

  test('clamps displayed percentages to the progress range', async () => {
    document.body.innerHTML = '<div id="usage-meter"></div>';
    const mount = /** @type {HTMLElement} */ (
      document.getElementById('usage-meter')
    );
    const reset_at = new Date(Date.now() + 60 * 60_000).toISOString();
    stubFetch(
      usageResponse([
        { key: '5h', pct: -5, resetsAt: reset_at },
        { key: '7d', pct: 120, resetsAt: reset_at }
      ])
    );

    const meter = createUsageMeter(mount);
    await vi.waitFor(() =>
      expect(mount.querySelectorAll('.usage-meter__pct')).toHaveLength(2)
    );

    expect(
      Array.from(
        mount.querySelectorAll('.usage-meter__pct'),
        (value) => value.textContent
      )
    ).toEqual(['0%', '100%']);
    meter.destroy();
  });

  test('discards responses that finish after destroy', async () => {
    document.body.innerHTML = '<div id="usage-meter"></div>';
    const mount = /** @type {HTMLElement} */ (
      document.getElementById('usage-meter')
    );
    const reset_at = new Date(Date.now() + 60 * 60_000).toISOString();
    /** @type {(value: unknown) => void} */
    let release = () => {};
    const payload = new Promise((resolve) => {
      release = resolve;
    });
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok: true, json: () => payload })
    );
    const clearIntervalMock = vi.spyOn(globalThis, 'clearInterval');

    const meter = createUsageMeter(mount);
    meter.destroy();
    release(usageResponse([{ key: '5h', pct: 26, resetsAt: reset_at }]));
    await Promise.resolve();
    await Promise.resolve();

    expect(clearIntervalMock).toHaveBeenCalledTimes(1);
    expect(mount.hidden).toBe(true);
    expect(mount.querySelector('.usage-meter')).toBeNull();
  });

  test('keeps provider layout and compacts the meter on narrow screens', () => {
    const styles = fs.readFileSync('app/styles.css', 'utf8');

    expect(styles).toMatch(/\.usage-meter__group\s*{/);
    expect(styles).toMatch(/\.usage-meter__provider\s*{/);
    expect(styles).not.toMatch(
      /@media \(max-width: 900px\)[\s\S]*?\.usage-meter-mount\s*{[^}]*display: none;/
    );
    expect(styles).toMatch(
      /@media \(max-width: 900px\)[\s\S]*?\.usage-meter__track\s*{[\s\S]*?display: none;/
    );
  });
});

/**
 * Build one `accounts[]` row on top of the shared contract defaults.
 *
 * @param {Partial<{ number: number, email: string, alias: string | null, plan: string | null, active: boolean, status: string, windows: Array<{ key: string, pct: number, resetsAt: string }>, fetchedAt: string | null, ageSeconds: number | null }>} overrides
 */
function accountRow(overrides) {
  return {
    number: 1,
    email: 'one@example.com',
    alias: null,
    plan: null,
    active: false,
    status: 'ok',
    windows: [],
    fetchedAt: null,
    ageSeconds: null,
    ...overrides
  };
}

/** Mount a fresh usage meter host element. */
function mountMeter() {
  document.body.innerHTML = '<div id="usage-meter"></div>';
  return /** @type {HTMLElement} */ (document.getElementById('usage-meter'));
}

/**
 * Serve one payload per provider endpoint.
 *
 * @param {unknown} claude_payload
 * @param {unknown} [codex_payload]
 */
function stubProviders(
  claude_payload,
  codex_payload = { available: false, accounts: [] }
) {
  const fetchMock = vi.fn((/** @type {string} */ url) =>
    Promise.resolve({
      ok: true,
      json: () =>
        Promise.resolve(
          url === '/api/codex-usage'
            ? codex_payload
            : url === '/api/agy-usage'
              ? { available: false, accounts: [] }
              : claude_payload
        )
    })
  );
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

/**
 * The first provider toggle in source order, or the toggle of one provider.
 *
 * @param {HTMLElement} mount
 * @param {string} [label]
 */
function toggleButton(mount, label) {
  const selector =
    label === undefined
      ? '.usage-meter__toggle'
      : `.usage-meter__toggle[aria-label="${label} usage"]`;
  return /** @type {HTMLButtonElement | null} */ (
    mount.querySelector(selector)
  );
}

/**
 * @param {HTMLElement} mount
 * @param {string} [label]
 */
async function openCard(mount, label) {
  await vi.waitFor(() => expect(toggleButton(mount, label)).not.toBeNull());
  /** @type {HTMLButtonElement} */ (toggleButton(mount, label)).click();
}

/**
 * @param {string} key
 * @returns {HTMLButtonElement}
 */
function star(key) {
  return /** @type {HTMLButtonElement} */ (
    document.querySelector(`[data-default-account="${key}"]`)
  );
}

describe('usage meter account badge', () => {
  test('counts every non-active managed account', async () => {
    const mount = mountMeter();
    const reset_at = new Date(Date.now() + 60 * 60_000).toISOString();
    stubProviders({
      ...usageResponse([{ key: '5h', pct: 10, resetsAt: reset_at }]),
      accounts: [
        accountRow({ number: 2, active: true }),
        accountRow({ number: 1, status: 'token_expired' }),
        accountRow({ number: 3, status: 'token_expired' })
      ]
    });

    const meter = createUsageMeter(mount);
    await vi.waitFor(() =>
      expect(mount.querySelector('.usage-meter__badge')).not.toBeNull()
    );

    expect(mount.querySelector('.usage-meter__badge')?.textContent).toBe('+2');
    meter.destroy();
  });

  test('omits the badge when every managed account is active', async () => {
    const mount = mountMeter();
    const reset_at = new Date(Date.now() + 60 * 60_000).toISOString();
    stubProviders({
      ...usageResponse([{ key: '5h', pct: 10, resetsAt: reset_at }]),
      accounts: [accountRow({ number: 2, active: true })]
    });

    const meter = createUsageMeter(mount);
    await vi.waitFor(() =>
      expect(mount.querySelector('.usage-meter')).not.toBeNull()
    );

    expect(mount.querySelector('.usage-meter__badge')).toBeNull();
    meter.destroy();
  });

  test('renders the static meter without a toggle when accounts are absent', async () => {
    const mount = mountMeter();
    const reset_at = new Date(Date.now() + 60 * 60_000).toISOString();
    stubProviders(usageResponse([{ key: '5h', pct: 10, resetsAt: reset_at }]));

    const meter = createUsageMeter(mount);
    await vi.waitFor(() =>
      expect(mount.querySelector('.usage-meter')).not.toBeNull()
    );

    expect(toggleButton(mount)).toBeNull();
    expect(mount.querySelector('.usage-meter__badge')).toBeNull();
    meter.destroy();
  });

  test('keeps the group with a badge when the active account is unavailable', async () => {
    const mount = mountMeter();
    stubProviders({
      available: false,
      accounts: [
        accountRow({ number: 1, status: 'token_expired' }),
        accountRow({ number: 2, email: 'two@example.com', status: 'api_key' })
      ]
    });

    const meter = createUsageMeter(mount);
    await vi.waitFor(() =>
      expect(mount.querySelector('.usage-meter__empty')).not.toBeNull()
    );

    expect(mount.querySelector('.usage-meter__provider')?.textContent).toBe(
      'Claude'
    );
    expect(mount.querySelector('.usage-meter__badge')?.textContent).toBe('+2');
    meter.destroy();
  });
});

describe('usage meter account card', () => {
  test('opens the card when the meter toggle is clicked', async () => {
    const mount = mountMeter();
    const reset_at = new Date(Date.now() + 60 * 60_000).toISOString();
    stubProviders({
      ...usageResponse([{ key: '5h', pct: 10, resetsAt: reset_at }]),
      accounts: [
        accountRow({ number: 2, active: true }),
        accountRow({ number: 1 })
      ]
    });

    const meter = createUsageMeter(mount);
    await openCard(mount);

    expect(document.querySelector('.usage-meter__card')).not.toBeNull();
    expect(toggleButton(mount)?.getAttribute('aria-expanded')).toBe('true');
    meter.destroy();
  });

  test('spells out each window reset in the card', async () => {
    const mount = mountMeter();
    const now_ms = new Date(2026, 7, 6, 11, 16).getTime();
    vi.useFakeTimers({ now: now_ms, toFake: ['Date'] });
    const reset_at = new Date(2026, 7, 6, 13, 40).toISOString();
    stubProviders({
      ...usageResponse([{ key: '5h', pct: 10, resetsAt: reset_at }]),
      accounts: [
        accountRow({
          number: 1,
          active: true,
          windows: [
            { key: '5h', pct: 10, resetsAt: reset_at },
            { key: '7d', pct: 40, resetsAt: reset_at }
          ]
        })
      ]
    });

    const meter = createUsageMeter(mount);
    await openCard(mount);

    const resets = Array.from(
      document.querySelectorAll('.usage-meter__account-reset'),
      (node) => node.textContent?.trim()
    );
    expect(resets).toEqual(['↻ 2h 24m · 13:40', '↻ 2h 24m · 13:40']);
    meter.destroy();
  });

  test('renders the card and scrim in a body-level layer outside the mount', async () => {
    const mount = mountMeter();
    stubProviders({
      available: false,
      accounts: [accountRow({ number: 1 })]
    });

    const meter = createUsageMeter(mount);
    await openCard(mount);

    const layer = document.getElementById('usage-meter-layer');
    expect(layer?.parentElement).toBe(document.body);
    expect(layer?.querySelector('.usage-meter__card')).not.toBeNull();
    expect(layer?.querySelector('.usage-meter__scrim')).not.toBeNull();
    expect(mount.querySelector('.usage-meter__card')).toBeNull();
    meter.destroy();
  });

  test('keeps the card open on a mousedown inside the card', async () => {
    const mount = mountMeter();
    stubProviders({
      available: false,
      accounts: [accountRow({ number: 1 })]
    });

    const meter = createUsageMeter(mount);
    await openCard(mount);
    document
      .querySelector('.usage-meter__card')
      ?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));

    expect(document.querySelector('.usage-meter__card')).not.toBeNull();
    meter.destroy();
  });

  test('removes the layer when the card closes', async () => {
    const mount = mountMeter();
    stubProviders({
      available: false,
      accounts: [accountRow({ number: 1 })]
    });

    const meter = createUsageMeter(mount);
    await openCard(mount);
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));

    expect(document.getElementById('usage-meter-layer')).toBeNull();
    meter.destroy();
  });

  test('closes the card on an outside mousedown', async () => {
    const mount = mountMeter();
    stubProviders({
      available: false,
      accounts: [accountRow({ number: 1 })]
    });

    const meter = createUsageMeter(mount);
    await openCard(mount);
    document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));

    expect(document.querySelector('.usage-meter__card')).toBeNull();
    meter.destroy();
  });

  test('closes the card on Escape', async () => {
    const mount = mountMeter();
    stubProviders({
      available: false,
      accounts: [accountRow({ number: 1 })]
    });

    const meter = createUsageMeter(mount);
    await openCard(mount);
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));

    expect(document.querySelector('.usage-meter__card')).toBeNull();
    meter.destroy();
  });

  test('keeps the card open across a polling refresh', async () => {
    vi.useFakeTimers();
    const mount = mountMeter();
    stubProviders({
      available: false,
      accounts: [accountRow({ number: 1 })]
    });

    const meter = createUsageMeter(mount);
    await vi.advanceTimersByTimeAsync(1);
    /** @type {HTMLButtonElement} */ (toggleButton(mount)).click();
    await vi.advanceTimersByTimeAsync(60_000);

    expect(document.querySelector('.usage-meter__card')).not.toBeNull();
    meter.destroy();
  });

  test('shows only the clicked provider section in the card', async () => {
    const mount = mountMeter();
    stubProviders(
      { available: false, accounts: [accountRow({ number: 1 })] },
      { available: false, accounts: [accountRow({ number: 1 })] }
    );

    const meter = createUsageMeter(mount);
    await openCard(mount, 'Codex');

    const titles = document.querySelectorAll('.usage-meter__section-title');
    expect(titles.length).toBe(1);
    expect(titles[0].textContent).toContain('Codex');
    expect(
      document.querySelector('.usage-meter__card')?.getAttribute('aria-label')
    ).toBe('Codex 계정 사용량');
    expect(toggleButton(mount, 'Codex')?.getAttribute('aria-expanded')).toBe(
      'true'
    );
    expect(toggleButton(mount, 'Claude')?.getAttribute('aria-expanded')).toBe(
      'false'
    );
    meter.destroy();
  });

  test('switches the card to the other provider without closing it', async () => {
    const mount = mountMeter();
    stubProviders(
      { available: false, accounts: [accountRow({ number: 1 })] },
      { available: false, accounts: [accountRow({ number: 1 })] }
    );

    const meter = createUsageMeter(mount);
    await openCard(mount, 'Claude');
    /** @type {HTMLButtonElement} */ (toggleButton(mount, 'Codex')).click();

    const titles = document.querySelectorAll('.usage-meter__section-title');
    expect(titles.length).toBe(1);
    expect(titles[0].textContent).toContain('Codex');
    meter.destroy();
  });

  test('closes the card when its own provider toggle is clicked again', async () => {
    const mount = mountMeter();
    stubProviders({
      available: false,
      accounts: [accountRow({ number: 1 })]
    });

    const meter = createUsageMeter(mount);
    await openCard(mount, 'Claude');
    /** @type {HTMLButtonElement} */ (toggleButton(mount, 'Claude')).click();

    expect(document.querySelector('.usage-meter__card')).toBeNull();
    expect(toggleButton(mount, 'Claude')?.getAttribute('aria-expanded')).toBe(
      'false'
    );
    meter.destroy();
  });

  test('leaves a provider without accounts as a static group', async () => {
    const mount = mountMeter();
    const reset_at = new Date(Date.now() + 60 * 60_000).toISOString();
    stubProviders(
      { available: false, accounts: [accountRow({ number: 1 })] },
      usageResponse([{ key: '5h', pct: 10, resetsAt: reset_at }])
    );

    const meter = createUsageMeter(mount);
    await vi.waitFor(() =>
      expect(toggleButton(mount, 'Claude')).not.toBeNull()
    );

    expect(toggleButton(mount, 'Codex')).toBeNull();
    expect(
      mount.querySelector('.usage-meter__group[aria-label="Codex usage"]')
    ).not.toBeNull();
    meter.destroy();
  });

  test('closes the card when a poll drops the open provider accounts', async () => {
    vi.useFakeTimers();
    const mount = mountMeter();
    let claude_accounts = [accountRow({ number: 1 })];
    const fetchMock = vi.fn((/** @type {string} */ url) =>
      Promise.resolve({
        ok: true,
        json: () =>
          Promise.resolve(
            url === '/api/codex-usage'
              ? { available: false, accounts: [accountRow({ number: 1 })] }
              : { available: false, accounts: claude_accounts }
          )
      })
    );
    vi.stubGlobal('fetch', fetchMock);

    const meter = createUsageMeter(mount);
    await vi.advanceTimersByTimeAsync(1);
    /** @type {HTMLButtonElement} */ (toggleButton(mount, 'Claude')).click();
    claude_accounts = [];
    await vi.advanceTimersByTimeAsync(60_000);

    expect(document.querySelector('.usage-meter__card')).toBeNull();
    expect(toggleButton(mount, 'Codex')?.getAttribute('aria-expanded')).toBe(
      'false'
    );
    meter.destroy();
  });

  test('shows the email with its alias as the row label and keeps the email as its title', async () => {
    const mount = mountMeter();
    stubProviders({
      available: false,
      accounts: [
        accountRow({ number: 1, email: 'one@example.com', alias: 'work' }),
        accountRow({ number: 2, email: 'two@example.com' })
      ]
    });

    const meter = createUsageMeter(mount);
    await openCard(mount);

    const labels = document.querySelectorAll('.usage-meter__account-label');
    expect(labels[0].textContent).toBe('one@example.com (work)');
    expect(labels[0].getAttribute('title')).toBe('one@example.com');
    expect(labels[1].textContent).toBe('two@example.com');
    meter.destroy();
  });

  test('widens a repeated Codex email by its plan in the row label', async () => {
    const mount = mountMeter();
    stubProviders(
      { available: false, accounts: [] },
      {
        available: false,
        accounts: [
          {
            ...accountRow({ number: 1, email: 'a@x.com', plan: 'plus' }),
            key: 'u1::w1'
          },
          {
            ...accountRow({ number: 2, email: 'a@x.com', plan: 'team' }),
            key: 'u1::w2'
          }
        ]
      }
    );

    const meter = createUsageMeter(mount);
    await openCard(mount);

    const labels = Array.from(
      document.querySelectorAll('.usage-meter__account-label')
    ).map((label) => label.textContent);
    expect(labels).toEqual(['a@x.com · plus', 'a@x.com · team']);
    meter.destroy();
  });

  test('renders the Codex plan tag on an account row', async () => {
    const mount = mountMeter();
    stubProviders(
      { available: false, accounts: [] },
      {
        available: false,
        accounts: [accountRow({ number: 1, plan: 'pro' })]
      }
    );

    const meter = createUsageMeter(mount);
    await openCard(mount);

    expect(
      document.querySelector('.usage-meter__account-tag')?.textContent
    ).toBe('pro');
    meter.destroy();
  });

  test('distinguishes the last dated Codex plan from an unconfirmed workspace', async () => {
    const mount = mountMeter();
    const lastPlan = {
      value: 'sci_plus',
      observedAt: '2023-11-14T22:13:20.000Z'
    };
    stubProviders(
      { available: false, accounts: [] },
      {
        available: false,
        accounts: [
          { ...accountRow({ number: 1 }), key: 'u::one', lastPlan },
          { ...accountRow({ number: 2 }), key: 'u::two' }
        ]
      }
    );
    const meter = createUsageMeter(mount);

    await openCard(mount, 'Codex');

    const rows = document.querySelectorAll('.usage-meter__account');
    expect(rows[0].textContent).toContain('마지막 확인');
    expect(rows[0].textContent).toContain('sci_plus');
    expect(rows[0].querySelector('time')?.dateTime).toBe(lastPlan.observedAt);
    expect(rows[1].textContent).toContain('미확인');
    expect(rows[1].textContent).not.toContain('sci_plus');
    meter.destroy();
  });

  test('keeps the newer dated plan when an older login reappears for the same workspace', async () => {
    vi.useFakeTimers();
    const mount = mountMeter();
    const row = {
      ...accountRow({}),
      key: 'u::one',
      lastPlan: { value: 'sci_plus', observedAt: '2025-02-10T12:00:00Z' }
    };
    stubProviders(
      { available: false, accounts: [] },
      { available: false, accounts: [row] }
    );
    const meter = createUsageMeter(mount);
    await vi.advanceTimersByTimeAsync(1);
    await openCard(mount, 'Codex');

    row.lastPlan = { value: 'pro', observedAt: '2025-01-01T12:00:00Z' };
    await vi.advanceTimersByTimeAsync(60_000);

    expect(
      document.querySelector('.usage-meter__account')?.textContent
    ).toContain('sci_plus');
    expect(document.querySelector('time')?.dateTime).toBe(
      '2025-02-10T12:00:00Z'
    );
    meter.destroy();
  });

  test('draws one bar for a row that reports a single window', async () => {
    const mount = mountMeter();
    stubProviders({
      available: false,
      accounts: [
        accountRow({
          number: 1,
          status: 'ok',
          windows: [{ key: '5h', pct: 31, resetsAt: '' }]
        })
      ]
    });

    const meter = createUsageMeter(mount);
    await openCard(mount);

    const bars = document.querySelectorAll('.usage-meter__account-window');
    expect(bars).toHaveLength(1);
    expect(
      bars[0].querySelector('.usage-meter__account-key')?.textContent
    ).toBe('5h');
    meter.destroy();
  });

  test('replaces the bars with a short expiry status on an expired account', async () => {
    const mount = mountMeter();
    stubProviders({
      available: false,
      accounts: [accountRow({ number: 1, status: 'token_expired' })]
    });

    const meter = createUsageMeter(mount);
    await openCard(mount);

    expect(
      document
        .querySelector('.usage-meter__account-status')
        ?.textContent?.trim()
    ).toBe('토큰 만료');
    expect(document.querySelector('.usage-meter__account-window')).toBeNull();
    meter.destroy();
  });

  test('shows a plain empty message for other non-ok statuses', async () => {
    const mount = mountMeter();
    stubProviders({
      available: false,
      accounts: [accountRow({ number: 1, status: 'api_key' })]
    });

    const meter = createUsageMeter(mount);
    await openCard(mount);

    expect(
      document
        .querySelector('.usage-meter__account-status')
        ?.textContent?.trim()
    ).toBe('사용량 없음');
    meter.destroy();
  });

  test('enables the switch button on a row whose status is not ok', async () => {
    const mount = mountMeter();
    stubProviders({
      available: false,
      accounts: [accountRow({ number: 1, status: 'token_expired' })]
    });

    const meter = createUsageMeter(mount);
    await openCard(mount);

    const button = /** @type {HTMLButtonElement} */ (
      document.querySelector('.usage-meter__switch')
    );
    expect(button.disabled).toBe(false);
    meter.destroy();
  });

  test('counts zero active accounts in the section heading', async () => {
    const mount = mountMeter();
    stubProviders({
      available: false,
      accounts: [
        accountRow({ number: 1 }),
        accountRow({ number: 2, email: 'two@example.com' })
      ]
    });

    const meter = createUsageMeter(mount);
    await openCard(mount);

    expect(
      document
        .querySelector('.usage-meter__section-title')
        ?.textContent?.replace(/\s+/g, ' ')
        .trim()
    ).toBe('Claude · 활성 0 / 전체 2');
    expect(mount.querySelector('.usage-meter__badge')?.textContent).toBe('+2');
    meter.destroy();
  });

  test('renders the persistent card note', async () => {
    const mount = mountMeter();
    stubProviders({
      available: false,
      accounts: [accountRow({ number: 1 })]
    });

    const meter = createUsageMeter(mount);
    await openCard(mount);

    expect(document.querySelector('.usage-meter__note')?.textContent).toBe(
      '전환은 새로 시작하는 세션부터 적용됩니다.'
    );
    meter.destroy();
  });

  test('closes the mobile sheet and returns focus to its provider toggle', async () => {
    vi.stubGlobal('matchMedia', () => ({ matches: true }));
    const mount = mountMeter();
    stubProviders({ available: false, accounts: [accountRow({})] });
    const meter = createUsageMeter(mount);
    await openCard(mount);
    const close = document.querySelector('.usage-meter__sheet-close');

    expect(document.activeElement).toBe(close);
    /** @type {HTMLButtonElement} */ (close).click();

    expect(document.getElementById('usage-meter-layer')).toBeNull();
    expect(document.activeElement).toBe(toggleButton(mount));
    meter.destroy();
  });

  test('keeps focus inside the card when the viewport narrows to the mobile sheet', async () => {
    const media = { matches: false };
    vi.stubGlobal('matchMedia', () => media);
    const mount = mountMeter();
    stubProviders({ available: false, accounts: [accountRow({})] });
    const meter = createUsageMeter(mount);
    await openCard(mount);
    const field = document.createElement('input');
    document.querySelector('.usage-meter__content')?.append(field);
    field.focus();
    media.matches = true;

    window.dispatchEvent(new Event('resize'));

    expect(document.activeElement).toBe(field);
    meter.destroy();
  });

  test('declares the mobile bottom sheet and scrim rules', () => {
    const styles = fs.readFileSync('app/styles.css', 'utf8');

    expect(styles).toMatch(
      /@media \(max-width: 640px\)[\s\S]*?\.usage-meter__scrim\s*{[\s\S]*?display: block;/
    );
    expect(styles).toMatch(
      /@media \(max-width: 640px\)[\s\S]*?\.usage-meter__card\s*{[\s\S]*?position: fixed;/
    );
  });
});

describe('usage meter account switch', () => {
  /**
   * @param {unknown} switch_payload
   * @param {string} [provider]
   */
  function stubSwitch(switch_payload, provider = 'claude') {
    const usage_payload = {
      available: false,
      accounts: [accountRow({ number: 1, status: 'token_expired' })]
    };
    const fetchMock = vi.fn((/** @type {string} */ url) => {
      if (url === `/api/${provider}-account/switch`) {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve(switch_payload)
        });
      }
      return Promise.resolve({
        ok: true,
        json: () =>
          Promise.resolve(
            url === `/api/${provider}-usage`
              ? usage_payload
              : { available: false, accounts: [] }
          )
      });
    });
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  }

  test('posts the account number and refetches usage on success', async () => {
    const mount = mountMeter();
    const fetchMock = stubSwitch({ ok: true, switched: true, warnings: [] });

    const meter = createUsageMeter(mount);
    await openCard(mount);
    /** @type {HTMLButtonElement} */ (
      document.querySelector('.usage-meter__switch')
    ).click();
    await vi.waitFor(() =>
      expect(
        fetchMock.mock.calls.filter((call) => call[0] === '/api/claude-usage')
      ).toHaveLength(2)
    );

    expect(fetchMock).toHaveBeenCalledWith(
      '/api/claude-account/switch',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ number: 1 })
      })
    );
    meter.destroy();
  });

  test('keeps the Claude switch pending until usage refresh settles', async () => {
    const mount = mountMeter();
    const fetchMock = stubSwitch({ ok: true, switched: true, warnings: [] });
    const meter = createUsageMeter(mount);
    await openCard(mount);
    /** @type {(value: unknown) => void} */
    let release = () => {};
    const pending_usage = new Promise((resolve) => {
      release = resolve;
    });
    fetchMock.mockImplementation((url) => {
      if (url === '/api/claude-usage') {
        return pending_usage.then((payload) => ({
          ok: true,
          json: () => Promise.resolve(payload)
        }));
      }
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({ ok: true, switched: true, warnings: [] })
      });
    });

    /** @type {HTMLButtonElement} */ (
      document.querySelector('.usage-meter__switch')
    ).click();
    await vi.waitFor(() =>
      expect(
        fetchMock.mock.calls.filter((call) => call[0] === '/api/claude-usage')
      ).toHaveLength(2)
    );

    const button = /** @type {HTMLButtonElement} */ (
      document.querySelector('.usage-meter__switch')
    );
    expect(button.disabled).toBe(true);
    expect(button.textContent).toContain('전환 중');
    button.click();
    expect(
      fetchMock.mock.calls.filter(
        (call) => call[0] === '/api/claude-account/switch'
      )
    ).toHaveLength(1);
    release({
      available: false,
      accounts: [accountRow({ number: 1, status: 'token_expired' })]
    });
    await vi.waitFor(() => expect(button.disabled).toBe(false));
    meter.destroy();
  });

  test.each(['claude', 'codex'])(
    'shows %s worker usage and login risk on the account row',
    async (provider) => {
      const mount = mountMeter();
      const fetchMock = stubSwitch(
        { ok: false, error: 'account_in_use', in_use: ['UI-one', 'UI-two'] },
        provider
      );

      const meter = createUsageMeter(mount);
      await openCard(mount);
      /** @type {HTMLButtonElement} */ (
        document.querySelector('.usage-meter__switch')
      ).click();
      await vi.waitFor(() =>
        expect(document.querySelector('.usage-meter__confirm')).not.toBeNull()
      );

      const row = document.querySelector('.usage-meter__account');
      expect(row?.textContent).toContain('UI-one, UI-two');
      expect(row?.textContent).toContain('토큰 갱신 충돌');
      expect(row?.textContent).toContain('그래도 전환');
      expect(row?.textContent).toContain('취소');
      expect(
        fetchMock.mock.calls.filter(
          (call) => call[0] === `/api/${provider}-usage`
        )
      ).toHaveLength(1);
      meter.destroy();
    }
  );

  test.each(['claude', 'codex'])(
    'retries %s with confirm true and refreshes after success',
    async (provider) => {
      const mount = mountMeter();
      const fetchMock = stubSwitch(
        { ok: false, error: 'account_in_use', in_use: ['UI-one'] },
        provider
      );

      const meter = createUsageMeter(mount);
      await openCard(mount);
      /** @type {HTMLButtonElement} */ (
        document.querySelector('.usage-meter__switch')
      ).click();
      await vi.waitFor(() =>
        expect(document.querySelector('.usage-meter__confirm')).not.toBeNull()
      );
      fetchMock.mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ ok: true, switched: true, warnings: [] })
      });
      /** @type {HTMLButtonElement} */ (
        document.querySelector('.usage-meter__confirm')
      ).click();
      await vi.waitFor(() =>
        expect(
          fetchMock.mock.calls.filter(
            (call) => call[0] === `/api/${provider}-usage`
          )
        ).toHaveLength(2)
      );

      expect(fetchMock).toHaveBeenCalledWith(
        `/api/${provider}-account/switch`,
        expect.objectContaining({
          body: JSON.stringify({ number: 1, confirm: true })
        })
      );
      expect(document.querySelector('.usage-meter__confirm')).toBeNull();
      meter.destroy();
    }
  );

  test('cancels confirmation without another request', async () => {
    const mount = mountMeter();
    const fetchMock = stubSwitch({
      ok: false,
      error: 'account_in_use',
      in_use: ['UI-one']
    });

    const meter = createUsageMeter(mount);
    await openCard(mount);
    /** @type {HTMLButtonElement} */ (
      document.querySelector('.usage-meter__switch')
    ).click();
    await vi.waitFor(() =>
      expect(document.querySelector('.usage-meter__cancel')).not.toBeNull()
    );
    const calls_before_cancel = fetchMock.mock.calls.length;
    /** @type {HTMLButtonElement} */ (
      document.querySelector('.usage-meter__cancel')
    ).click();

    expect(fetchMock).toHaveBeenCalledTimes(calls_before_cancel);
    expect(document.querySelector('.usage-meter__account-message')).toBeNull();
    expect(
      document.querySelector('.usage-meter__switch')?.textContent?.trim()
    ).toBe('전환');
    meter.destroy();
  });

  test('shows the returned warnings under the switched row', async () => {
    const mount = mountMeter();
    stubSwitch({ ok: true, switched: true, warnings: ['stale keychain'] });

    const meter = createUsageMeter(mount);
    await openCard(mount);
    /** @type {HTMLButtonElement} */ (
      document.querySelector('.usage-meter__switch')
    ).click();
    await vi.waitFor(() =>
      expect(
        document.querySelector('.usage-meter__account-message--warn')
      ).not.toBeNull()
    );

    expect(
      document
        .querySelector('.usage-meter__account-message--warn')
        ?.textContent?.trim()
    ).toBe('stale keychain');
    meter.destroy();
  });

  test('shows the raw error under the row and restores the button on failure', async () => {
    const mount = mountMeter();
    stubSwitch({ ok: false, error: 'not_found' });

    const meter = createUsageMeter(mount);
    await openCard(mount);
    /** @type {HTMLButtonElement} */ (
      document.querySelector('.usage-meter__switch')
    ).click();
    await vi.waitFor(() =>
      expect(
        document.querySelector('.usage-meter__account-message--error')
      ).not.toBeNull()
    );

    expect(
      document
        .querySelector('.usage-meter__account-message--error')
        ?.textContent?.trim()
    ).toBe('전환 실패 — not_found');
    const button = /** @type {HTMLButtonElement} */ (
      document.querySelector('.usage-meter__switch')
    );
    expect(button.disabled).toBe(false);
    meter.destroy();
  });

  test('reports a network failure as a row-level error', async () => {
    const mount = mountMeter();
    const claude_payload = {
      available: false,
      accounts: [accountRow({ number: 1 })]
    };
    const fetchMock = vi.fn((/** @type {string} */ url) => {
      if (url === '/api/claude-account/switch') {
        return Promise.reject(new Error('offline'));
      }
      return Promise.resolve({
        ok: true,
        json: () =>
          Promise.resolve(
            url === '/api/codex-usage'
              ? { available: false, accounts: [] }
              : claude_payload
          )
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const meter = createUsageMeter(mount);
    await openCard(mount);
    /** @type {HTMLButtonElement} */ (
      document.querySelector('.usage-meter__switch')
    ).click();
    await vi.waitFor(() =>
      expect(
        document.querySelector('.usage-meter__account-message--error')
      ).not.toBeNull()
    );

    expect(
      document
        .querySelector('.usage-meter__account-message--error')
        ?.textContent?.trim()
    ).toBe('전환 실패 — network_error');
    meter.destroy();
  });
  test('switches one provider while the other provider switch is in flight', async () => {
    const mount = mountMeter();
    /** @type {(value: unknown) => void} */
    let releaseClaudeSwitch = () => {};
    const claude_switch = new Promise((resolve) => {
      releaseClaudeSwitch = resolve;
    });
    const accounts_payload = {
      available: false,
      accounts: [accountRow({ number: 1, status: 'token_expired' })]
    };
    const fetchMock = vi.fn((/** @type {string} */ url) => {
      if (url === '/api/claude-account/switch') {
        return claude_switch.then(() => ({
          ok: true,
          json: () => Promise.resolve({ ok: true, switched: true })
        }));
      }
      if (url === '/api/codex-account/switch') {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ ok: true, switched: true })
        });
      }
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve(accounts_payload)
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    const meter = createUsageMeter(mount);
    await openCard(mount);
    /**
     * @param {number} index
     */
    function switchButton(index) {
      return /** @type {HTMLButtonElement} */ (
        document.querySelectorAll('.usage-meter__switch')[index]
      );
    }
    switchButton(0).click();
    await vi.waitFor(() => expect(switchButton(0).disabled).toBe(true));
    await openCard(mount, 'Codex');
    switchButton(0).click();
    await vi.waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/codex-account/switch',
        expect.objectContaining({ method: 'POST' })
      )
    );

    await openCard(mount, 'Claude');
    expect(switchButton(0).disabled).toBe(true);
    releaseClaudeSwitch(undefined);
    meter.destroy();
  });
  test('drops a poll that settles after a newer refresh', async () => {
    vi.useFakeTimers();
    const mount = mountMeter();
    /**
     * @param {number} active_number
     */
    function claudePayload(active_number) {
      return {
        available: false,
        accounts: [
          accountRow({
            number: active_number,
            email: `account-${active_number}@example.com`,
            active: true
          }),
          accountRow({
            number: active_number === 1 ? 2 : 1,
            email: `account-${active_number === 1 ? 2 : 1}@example.com`
          })
        ]
      };
    }
    /** @type {(value: unknown) => void} */
    let releaseStalePoll = () => {};
    const stale_poll = new Promise((resolve) => {
      releaseStalePoll = resolve;
    });
    let claude_calls = 0;
    const fetchMock = vi.fn((/** @type {string} */ url) => {
      if (url === '/api/claude-account/switch') {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ ok: true, switched: true })
        });
      }
      if (url !== '/api/claude-usage') {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ available: false, accounts: [] })
        });
      }
      claude_calls += 1;
      const stale = claude_calls === 2;
      const response = {
        ok: true,
        json: () => Promise.resolve(claudePayload(stale ? 1 : claude_calls))
      };
      return stale
        ? stale_poll.then(() => response)
        : Promise.resolve(response);
    });
    vi.stubGlobal('fetch', fetchMock);

    const meter = createUsageMeter(mount);
    await vi.advanceTimersByTimeAsync(1);
    await vi.advanceTimersByTimeAsync(60_000);
    /** @type {HTMLButtonElement} */ (toggleButton(mount)).click();
    /** @type {HTMLButtonElement} */ (
      document.querySelector('.usage-meter__switch')
    ).click();
    await vi.advanceTimersByTimeAsync(1);
    releaseStalePoll(undefined);
    await vi.advanceTimersByTimeAsync(1);

    expect(
      document.querySelector(
        '.usage-meter__account--active .usage-meter__account-label'
      )?.textContent
    ).toBe('account-3@example.com');
    meter.destroy();
  });
});

describe('usage meter snapshot hold', () => {
  test('keeps the last good group when a later poll fails', async () => {
    vi.useFakeTimers();
    const mount = mountMeter();
    const reset_at = new Date(Date.now() + 60 * 60_000).toISOString();
    stubOnceThenFail(
      usageResponse([{ key: '5h', pct: 26, resetsAt: reset_at }])
    );

    const meter = createUsageMeter(mount);
    await vi.advanceTimersByTimeAsync(1);
    await vi.advanceTimersByTimeAsync(60_000);

    expect(mount.querySelectorAll('.usage-meter__window')).toHaveLength(1);
    expect(mount.querySelector('.usage-meter__group')?.classList).toContain(
      'usage-meter__group--stale'
    );
    meter.destroy();
  });

  test('ages the tooltip of a held group while the failures continue', async () => {
    vi.useFakeTimers();
    const mount = mountMeter();
    const reset_at = new Date(Date.now() + 60 * 60_000).toISOString();
    stubOnceThenFail(
      usageResponse([{ key: '5h', pct: 26, resetsAt: reset_at }], 30)
    );

    const meter = createUsageMeter(mount);
    await vi.advanceTimersByTimeAsync(1);
    await vi.advanceTimersByTimeAsync(5 * 60_000);

    expect(
      mount.querySelector('.usage-meter__window')?.getAttribute('title')
    ).toContain('5분 전 측정');
    meter.destroy();
  });

  test('degrades a held group to the empty state past the stale bound', async () => {
    vi.useFakeTimers();
    const mount = mountMeter();
    const reset_at = new Date(Date.now() + 60 * 60_000).toISOString();
    stubOnceThenFail(
      usageResponse([{ key: '5h', pct: 26, resetsAt: reset_at }], 30)
    );

    const meter = createUsageMeter(mount);
    await vi.advanceTimersByTimeAsync(1);
    await vi.advanceTimersByTimeAsync(10 * 60_000);

    expect(mount.querySelector('.usage-meter__provider')?.textContent).toBe(
      'Claude'
    );
    expect(mount.querySelector('.usage-meter__empty')).not.toBeNull();
    expect(mount.querySelector('.usage-meter__window')).toBeNull();
    meter.destroy();
  });

  test('drops the group when the provider reports no managed account', async () => {
    vi.useFakeTimers();
    const mount = mountMeter();
    const reset_at = new Date(Date.now() + 60 * 60_000).toISOString();
    let served = false;
    vi.stubGlobal(
      'fetch',
      vi.fn((/** @type {string} */ url) => {
        if (url !== '/api/claude-usage') {
          return Promise.resolve({
            ok: true,
            json: () => Promise.resolve({ available: false, accounts: [] })
          });
        }
        const payload = served
          ? { available: false, accounts: [] }
          : usageResponse([{ key: '5h', pct: 26, resetsAt: reset_at }]);
        served = true;
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve(payload)
        });
      })
    );

    const meter = createUsageMeter(mount);
    await vi.advanceTimersByTimeAsync(1);
    await vi.advanceTimersByTimeAsync(60_000);

    expect(mount.hidden).toBe(true);
    expect(mount.querySelector('.usage-meter')).toBeNull();
    meter.destroy();
  });
});

/**
 * Serve one good Claude payload, then fail every later lookup — the shape of a
 * usage tool that times out or exits non-zero on a later poll.
 *
 * @param {unknown} claude_payload
 */
function stubOnceThenFail(claude_payload) {
  let served = false;
  const fetchMock = vi.fn((/** @type {string} */ url) => {
    if (url === '/api/claude-usage' && !served) {
      served = true;
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve(claude_payload)
      });
    }
    return Promise.reject(new Error('offline'));
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

describe('usage meter polling while idle (UI-yu2o)', () => {
  /**
   * Make the page read as shown or hidden.
   *
   * @param {'visible'|'hidden'} value
   */
  function setVisibility(value) {
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => value
    });
  }

  afterEach(() => {
    // @ts-expect-error -- drop the instance override, back to the prototype getter.
    delete document.visibilityState;
  });

  /** @returns {HTMLElement} */
  function mountMeter() {
    document.body.innerHTML = '<div id="usage-meter"></div>';
    return /** @type {HTMLElement} */ (document.getElementById('usage-meter'));
  }

  test('skips a poll that comes due while the page is hidden', async () => {
    vi.useFakeTimers();
    const mount = mountMeter();
    const reset_at = new Date(Date.now() + 60 * 60_000).toISOString();
    const { fetchMock } = stubFetch(
      usageResponse([{ key: '5h', pct: 26, resetsAt: reset_at }])
    );
    const meter = createUsageMeter(mount);
    await vi.advanceTimersByTimeAsync(1);
    setVisibility('hidden');

    await vi.advanceTimersByTimeAsync(60_000);

    expect(fetchMock).toHaveBeenCalledTimes(3);
    meter.destroy();
  });

  test('reads once when the page shows again after a missed poll', async () => {
    vi.useFakeTimers();
    const mount = mountMeter();
    const reset_at = new Date(Date.now() + 60 * 60_000).toISOString();
    const { fetchMock } = stubFetch(
      usageResponse([{ key: '5h', pct: 26, resetsAt: reset_at }])
    );
    const meter = createUsageMeter(mount);
    await vi.advanceTimersByTimeAsync(1);
    setVisibility('hidden');
    await vi.advanceTimersByTimeAsync(60_000);

    setVisibility('visible');
    document.dispatchEvent(new Event('visibilitychange'));
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(1);

    expect(fetchMock).toHaveBeenCalledTimes(6);
    meter.destroy();
  });

  test('leaves the header untouched when a poll reads the same usage', async () => {
    vi.useFakeTimers();
    const mount = mountMeter();
    const reset_at = new Date(Date.now() + 3 * 60 * 60_000).toISOString();
    stubFetch(usageResponse([{ key: '5h', pct: 26, resetsAt: reset_at }]));
    const meter = createUsageMeter(mount);
    await vi.advanceTimersByTimeAsync(1);
    const renders = () =>
      vi.mocked(render).mock.calls.filter((call) => call[1] === mount).length;
    const before = renders();

    await vi.advanceTimersByTimeAsync(60_000);

    expect(renders()).toBe(before);
    meter.destroy();
  });

  test('defers the first read of a meter created in a hidden page', async () => {
    vi.useFakeTimers();
    const mount = mountMeter();
    const reset_at = new Date(Date.now() + 60 * 60_000).toISOString();
    const { fetchMock } = stubFetch(
      usageResponse([{ key: '5h', pct: 26, resetsAt: reset_at }])
    );
    setVisibility('hidden');
    const meter = createUsageMeter(mount);
    await vi.advanceTimersByTimeAsync(1);
    const hidden_calls = fetchMock.mock.calls.length;

    setVisibility('visible');
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.advanceTimersByTimeAsync(1);

    expect([hidden_calls, fetchMock.mock.calls.length]).toEqual([0, 3]);
    meter.destroy();
  });

  test('leaves an already empty meter untouched when a poll reads nothing', async () => {
    vi.useFakeTimers();
    const mount = mountMeter();
    vi.stubGlobal(
      'fetch',
      vi.fn(() =>
        Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ available: false, accounts: [] })
        })
      )
    );
    const meter = createUsageMeter(mount);
    await vi.advanceTimersByTimeAsync(1);
    const renders = () =>
      vi.mocked(render).mock.calls.filter((call) => call[1] === mount).length;
    const before = renders();

    await vi.advanceTimersByTimeAsync(60_000);

    expect([renders() - before, mount.hidden]).toEqual([0, true]);
    meter.destroy();
  });

  test('names only the reset clock in the header tooltip', async () => {
    const mount = mountMeter();
    const reset_at = new Date(Date.now() + 3 * 60 * 60_000).toISOString();
    stubFetch(usageResponse([{ key: '5h', pct: 26, resetsAt: reset_at }]));

    const meter = createUsageMeter(mount);
    await vi.waitFor(() =>
      expect(mount.querySelector('.usage-meter__window')).not.toBeNull()
    );

    expect(
      mount.querySelector('.usage-meter__window')?.getAttribute('title')
    ).toBe(`resets ${formatResetClock(reset_at)}`);
    meter.destroy();
  });
});

describe('usage meter default account (UI-32oq §4.4)', () => {
  const ENTRY = {
    auto_switch: true,
    default_account: null,
    accounts: [],
    preempt_pct: null
  };

  /**
   * A settings store whose Claude entry is laid over by `claude`.
   *
   * @param {Record<string, unknown>} [claude]
   * @param {any} [departures]
   */
  function settingsStore(claude = {}, departures) {
    const store = createLimitPolicySettingsStore();
    store.set({
      revision: 5,
      runners: { claude: { ...ENTRY, ...claude }, codex: ENTRY },
      departures: departures ?? { claude: null, codex: null }
    });
    return store;
  }

  function serveTwoClaudeAccounts() {
    stubProviders({
      available: false,
      accounts: [
        accountRow({ number: 1, email: 'one@example.com', active: true }),
        accountRow({ number: 2, email: 'two@example.com' })
      ]
    });
  }

  test('draws no star without a settings snapshot', async () => {
    const mount = mountMeter();
    serveTwoClaudeAccounts();
    const meter = createUsageMeter(mount, {
      limitPolicy: {
        store: createLimitPolicySettingsStore(),
        transport: vi.fn()
      }
    });

    await openCard(mount);

    expect(document.querySelector('.usage-meter__default')).toBeNull();
    meter.destroy();
  });

  test('draws no head line without a settings snapshot', async () => {
    const mount = mountMeter();
    serveTwoClaudeAccounts();
    const meter = createUsageMeter(mount, {
      limitPolicy: {
        store: createLimitPolicySettingsStore(),
        transport: vi.fn()
      }
    });

    await openCard(mount);

    expect(document.querySelector('.usage-meter__policy')).toBeNull();
    meter.destroy();
  });

  test('marks the current default row active', async () => {
    const mount = mountMeter();
    serveTwoClaudeAccounts();
    const meter = createUsageMeter(mount, {
      limitPolicy: {
        store: settingsStore({ default_account: 'two@example.com' }),
        transport: vi.fn()
      }
    });

    await openCard(mount);

    expect(star('two@example.com').classList).toContain('is-active');
    expect(star('one@example.com').classList).not.toContain('is-active');
    meter.destroy();
  });

  test('makes a clicked row the runner default with the current revision', async () => {
    const mount = mountMeter();
    serveTwoClaudeAccounts();
    const transport = vi.fn(async () => ({ ok: true }));
    const meter = createUsageMeter(mount, {
      limitPolicy: { store: settingsStore(), transport }
    });
    await openCard(mount);

    star('two@example.com').click();

    await vi.waitFor(() =>
      expect(transport).toHaveBeenCalledWith('limit-policy-settings-set', {
        expected_revision: 5,
        runners: { claude: { default_account: 'two@example.com' } }
      })
    );
    meter.destroy();
  });

  test('clears the default when its own row is clicked again', async () => {
    const mount = mountMeter();
    serveTwoClaudeAccounts();
    const transport = vi.fn(async () => ({ ok: true }));
    const meter = createUsageMeter(mount, {
      limitPolicy: {
        store: settingsStore({ default_account: 'two@example.com' }),
        transport
      }
    });
    await openCard(mount);

    star('two@example.com').click();

    await vi.waitFor(() =>
      expect(transport).toHaveBeenCalledWith('limit-policy-settings-set', {
        expected_revision: 5,
        runners: { claude: { default_account: null } }
      })
    );
    meter.destroy();
  });

  test('raises an error toast on a conflict', async () => {
    const mount = mountMeter();
    serveTwoClaudeAccounts();
    const toast = vi.fn();
    const transport = vi.fn(async () => ({
      ok: false,
      code: 'conflict',
      message: 'stale',
      snapshot: null
    }));
    const meter = createUsageMeter(mount, {
      limitPolicy: { store: settingsStore(), transport, toast }
    });
    await openCard(mount);

    star('two@example.com').click();

    await vi.waitFor(() => expect(toast).toHaveBeenCalledTimes(1));
    expect(toast.mock.calls[0][1]).toBe('error');
    meter.destroy();
  });

  test('sends a conflicted click only once', async () => {
    const mount = mountMeter();
    serveTwoClaudeAccounts();
    const toast = vi.fn();
    const transport = vi.fn(async () => ({
      ok: false,
      code: 'conflict',
      message: 'stale',
      snapshot: null
    }));
    const meter = createUsageMeter(mount, {
      limitPolicy: { store: settingsStore(), transport, toast }
    });
    await openCard(mount);

    star('two@example.com').click();

    await vi.waitFor(() => expect(toast).toHaveBeenCalled());
    expect(transport).toHaveBeenCalledTimes(1);
    meter.destroy();
  });

  test('redraws the stars from the snapshot a conflict carries', async () => {
    const mount = mountMeter();
    serveTwoClaudeAccounts();
    const store = settingsStore();
    const transport = vi.fn(async () => ({
      ok: false,
      code: 'conflict',
      message: 'stale',
      snapshot: {
        revision: 6,
        runners: {
          claude: { ...ENTRY, default_account: 'one@example.com' },
          codex: ENTRY
        },
        departures: { claude: null, codex: null }
      }
    }));
    const meter = createUsageMeter(mount, {
      limitPolicy: { store, transport, toast: vi.fn() }
    });
    await openCard(mount);

    star('two@example.com').click();

    await vi.waitFor(() =>
      expect(star('one@example.com').classList).toContain('is-active')
    );
    expect(store.get()?.revision).toBe(6);
    meter.destroy();
  });

  test('says the auto switch state and the default on the head line', async () => {
    const mount = mountMeter();
    serveTwoClaudeAccounts();
    const meter = createUsageMeter(mount, {
      limitPolicy: {
        store: settingsStore({ default_account: 'two@example.com' }),
        transport: vi.fn()
      }
    });

    await openCard(mount);

    expect(
      document.querySelector('[data-limit-policy-line="claude"]')?.textContent
    ).toContain('자동 전환 켬 · default two@example.com');
    meter.destroy();
  });

  test('says an empty default when the entry carries no default account', async () => {
    const mount = mountMeter();
    serveTwoClaudeAccounts();
    const meter = createUsageMeter(mount, {
      limitPolicy: {
        store: settingsStore({ default_account: undefined }),
        transport: vi.fn()
      }
    });

    await openCard(mount);

    expect(
      document
        .querySelector('[data-limit-policy-line="claude"]')
        ?.textContent?.trim()
    ).toBe('자동 전환 켬 · default 비움');
    meter.destroy();
  });

  describe.each([
    { runner: 'claude', label: 'Claude' },
    { runner: 'codex', label: 'Codex' }
  ])('$label active account return', ({ runner, label }) => {
    const record = {
      default_account: 'default-key',
      to_account: 'active-key',
      until: null
    };
    const recovery = '기본 계정 two@example.com의 사용량 회복을 확인하면 복귀';
    const future = new Date(2099, 10, 10, 9, 30).toISOString();
    const past = new Date(2000, 10, 10, 8, 15).toISOString();
    const entry = { ...ENTRY, default_account: 'default-key' };

    /**
     * @param {any} snapshot_fields
     * @param {any} [overrides]
     * @param {boolean} [default_active]
     */
    function setupReturn(
      snapshot_fields,
      overrides = {},
      default_active = false
    ) {
      const mount = mountMeter();
      const payload = {
        available: true,
        windows: [],
        accounts: [
          { ...accountRow({ active: !default_active }), key: 'active-key' },
          {
            ...accountRow({
              number: 2,
              email: 'two@example.com',
              active: default_active
            }),
            key: 'default-key'
          }
        ]
      };
      stubProviders(
        runner === 'claude' ? payload : {},
        runner === 'codex' ? payload : {}
      );
      const store = createLimitPolicySettingsStore();
      store.set(
        limitPolicyStateOf({
          revision: 1,
          runners: {
            claude: ENTRY,
            codex: ENTRY,
            [runner]: { ...entry, ...overrides }
          },
          ...snapshot_fields
        })
      );
      const meter = createUsageMeter(mount, {
        limitPolicy: { store, transport: vi.fn() }
      });
      return { mount, meter, store };
    }

    test.each([
      {
        name: 'a future reset clock',
        value: { ...record, until: future },
        expected: `자동 전환 · 09:30 이후 ${recovery}`
      },
      {
        name: 'no reset clock',
        value: record,
        expected: `자동 전환 · ${recovery}`
      },
      {
        name: 'a past reset clock',
        value: { ...record, until: past },
        expected: `자동 전환 · 08:15 이후 ${recovery}`
      },
      {
        name: 'an explicitly empty record',
        value: null,
        expected: '전환 경로 알 수 없음 · 기본 계정 복귀 예정 없음'
      }
    ])(
      'shows the return status once in the active card for $name',
      async ({ value, expected }) => {
        const { mount, meter } = setupReturn({
          departures: { [runner]: value }
        });

        await openCard(mount, label);

        const hints = document.querySelectorAll(
          `[data-active-return="${runner}"]`
        );
        expect(hints).toHaveLength(1);
        expect(
          hints[0]?.closest('.usage-meter__account--active')
        ).not.toBeNull();
        expect(hints[0]?.textContent?.trim()).toBe(expected);
        meter.destroy();
      }
    );

    test('keeps the policy line on the switch setting and default name', async () => {
      const { mount, meter } = setupReturn({
        departures: { [runner]: record }
      });

      await openCard(mount, label);

      expect(
        document
          .querySelector(`[data-limit-policy-line="${runner}"]`)
          ?.textContent?.trim()
      ).toBe('자동 전환 켬 · default two@example.com');
      meter.destroy();
    });

    test.each([
      {
        name: 'the default is active',
        value: record,
        overrides: {},
        default_active: true
      },
      {
        name: 'the destination differs',
        value: { ...record, to_account: 'other' },
        overrides: {}
      },
      {
        name: 'the recorded default differs',
        value: { ...record, default_account: 'other' },
        overrides: {}
      },
      {
        name: 'auto switch is off',
        value: record,
        overrides: { auto_switch: false }
      },
      {
        name: 'the default is unset',
        value: record,
        overrides: { default_account: null }
      },
      { name: 'departures are absent', overrides: {} },
      {
        name: 'the record is malformed',
        value: { ...record, until: 'later' },
        overrides: {}
      }
    ])(
      'hides the return status when $name',
      async ({ value, overrides, default_active }) => {
        const { mount, meter } = setupReturn(
          value === undefined ? {} : { departures: { [runner]: value } },
          overrides,
          default_active
        );

        await openCard(mount, label);

        expect(document.querySelector('[data-active-return]')).toBeNull();
        meter.destroy();
      }
    );

    test('hides the return status when a refresh fails and holds the previous list', async () => {
      const { mount, meter, store } = setupReturn({
        departures: { [runner]: record }
      });
      await openCard(mount, label);
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => ({ ok: false }))
      );

      store.set({
        .../** @type {any} */ (store.get()),
        departures: { [runner]: { ...record, until: future } }
      });

      await vi.waitFor(() =>
        expect(
          toggleButton(mount, label)?.closest('.usage-meter__group--stale')
        ).not.toBeNull()
      );
      expect(document.querySelector('[data-active-return]')).toBeNull();
      meter.destroy();
    });
  });

  test('re-reads the account lists when a departure record appears', async () => {
    const mount = mountMeter();
    serveTwoClaudeAccounts();
    const store = settingsStore();
    const meter = createUsageMeter(mount, {
      limitPolicy: { store, transport: vi.fn() }
    });
    await openCard(mount);
    const fetchMock = /** @type {any} */ (globalThis.fetch);
    const before = fetchMock.mock.calls.length;

    store.set(
      settingsStore(
        {},
        {
          claude: {
            default_account: 'two@example.com',
            to_account: 'one@example.com',
            until: null
          },
          codex: null
        }
      ).get()
    );

    expect(fetchMock.mock.calls.length).toBe(before + 3);
    meter.destroy();
  });

  /**
   * Serve the Claude list the getter returns at each read, and answer every
   * switch with `switch_payload`.
   *
   * @param {() => unknown} claude_payload
   * @param {unknown} [switch_payload]
   */
  function serveClaudeWithSwitch(
    claude_payload,
    switch_payload = { ok: true, switched: true, warnings: [] }
  ) {
    const fetchMock = vi.fn((/** @type {string} */ url) =>
      Promise.resolve({
        ok: true,
        json: () =>
          Promise.resolve(
            url === '/api/claude-account/switch'
              ? switch_payload
              : url === '/api/claude-usage'
                ? claude_payload()
                : { available: false, accounts: [] }
          )
      })
    );
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  }

  /**
   * Four Claude accounts; `active_number` is the active one.
   *
   * @param {number} active_number
   */
  function fourClaudeAccounts(active_number) {
    return {
      available: false,
      accounts: [1, 2, 3, 4].map((number) =>
        accountRow({
          number,
          email: `account-${number}@example.com`,
          active: number === active_number
        })
      )
    };
  }

  function rowLabels() {
    return Array.from(
      document.querySelectorAll('.usage-meter__account-label'),
      (el) => el.textContent?.trim()
    );
  }

  /**
   * @param {any} fetchMock
   */
  function switchCalls(fetchMock) {
    return fetchMock.mock.calls.filter(
      (/** @type {any[]} */ call) => call[0] === '/api/claude-account/switch'
    );
  }

  test('orders the rows default first, then the allow list, then by number', async () => {
    const mount = mountMeter();
    serveClaudeWithSwitch(() => fourClaudeAccounts(1));
    const meter = createUsageMeter(mount, {
      limitPolicy: {
        store: settingsStore({
          default_account: 'account-3@example.com',
          accounts: ['account-4@example.com', 'account-3@example.com']
        }),
        transport: vi.fn()
      }
    });

    await openCard(mount);

    await vi.waitFor(() =>
      expect(rowLabels()).toEqual([
        'account-3@example.com',
        'account-4@example.com',
        'account-1@example.com',
        'account-2@example.com'
      ])
    );
    meter.destroy();
  });

  test('keeps the server order without a settings snapshot', async () => {
    const mount = mountMeter();
    stubProviders({
      available: false,
      accounts: [
        accountRow({ number: 3, email: 'three@example.com', active: true }),
        accountRow({ number: 1, email: 'one@example.com' }),
        accountRow({ number: 2, email: 'two@example.com' })
      ]
    });
    const meter = createUsageMeter(mount, {
      limitPolicy: {
        store: createLimitPolicySettingsStore(),
        transport: vi.fn()
      }
    });

    await openCard(mount);

    await vi.waitFor(() =>
      expect(rowLabels()).toEqual([
        'three@example.com',
        'one@example.com',
        'two@example.com'
      ])
    );
    meter.destroy();
  });

  test('keeps the row order when the active account changes', async () => {
    const mount = mountMeter();
    let active_number = 1;
    serveClaudeWithSwitch(() => fourClaudeAccounts(active_number));
    const meter = createUsageMeter(mount, {
      limitPolicy: {
        store: settingsStore({ default_account: 'account-2@example.com' }),
        transport: vi.fn()
      }
    });
    await openCard(mount);
    await vi.waitFor(() =>
      expect(rowLabels()).toEqual([
        'account-2@example.com',
        'account-1@example.com',
        'account-3@example.com',
        'account-4@example.com'
      ])
    );

    active_number = 4;
    /** @type {HTMLButtonElement} */ (
      document.querySelectorAll('.usage-meter__switch')[2]
    ).click();

    await vi.waitFor(() =>
      expect(
        document.querySelector(
          '.usage-meter__account--active .usage-meter__account-label'
        )?.textContent
      ).toBe('account-4@example.com')
    );
    expect(rowLabels()).toEqual([
      'account-2@example.com',
      'account-1@example.com',
      'account-3@example.com',
      'account-4@example.com'
    ]);
    meter.destroy();
  });

  test.each(['Claude', 'Codex'])(
    'switches to an inactive %s account once its star is saved',
    async (label) => {
      const mount = mountMeter();
      const runner = label.toLowerCase();
      const fetchMock = stubProviders(
        fourClaudeAccounts(1),
        fourClaudeAccounts(1)
      );
      const transport = vi.fn(async () => ({ ok: true }));
      const meter = createUsageMeter(mount, {
        limitPolicy: { store: settingsStore(), transport }
      });
      await openCard(mount, label);

      star('account-3@example.com').click();

      const endpoint = `/api/${runner}-account/switch`;
      await vi.waitFor(() =>
        expect(
          fetchMock.mock.calls.filter(([url]) => url === endpoint)
        ).toHaveLength(1)
      );
      expect(transport).toHaveBeenCalledWith('limit-policy-settings-set', {
        expected_revision: 5,
        runners: { [runner]: { default_account: 'account-3@example.com' } }
      });
      expect(fetchMock).toHaveBeenCalledWith(
        endpoint,
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({ number: 3 })
        })
      );
      meter.destroy();
    }
  );

  test('leaves a switch made while the star save was in flight alone', async () => {
    const mount = mountMeter();
    const fetchMock = serveClaudeWithSwitch(() => fourClaudeAccounts(1));
    /** @type {(value: unknown) => void} */
    let answerSave = () => {};
    const transport = vi.fn(
      () =>
        new Promise((resolve) => {
          answerSave = resolve;
        })
    );
    const meter = createUsageMeter(mount, {
      limitPolicy: { store: settingsStore(), transport }
    });
    await openCard(mount);
    await vi.waitFor(() =>
      expect(star('account-3@example.com')).not.toBeNull()
    );
    star('account-3@example.com').click();
    /** @type {HTMLButtonElement} */ (
      document.querySelectorAll('.usage-meter__switch')[0]
    ).click();
    await vi.waitFor(() => expect(switchCalls(fetchMock)).toHaveLength(1));
    await vi.waitFor(() =>
      expect(
        /** @type {HTMLButtonElement} */ (
          document.querySelector('.usage-meter__switch')
        ).disabled
      ).toBe(false)
    );

    answerSave({ ok: true });

    await vi.waitFor(() =>
      expect(star('account-3@example.com').disabled).toBe(false)
    );
    expect(switchCalls(fetchMock)).toHaveLength(1);
    expect(switchCalls(fetchMock)[0][1].body).toBe(
      JSON.stringify({ number: 2 })
    );
    meter.destroy();
  });

  test('switches nothing when the star save is refused', async () => {
    const mount = mountMeter();
    const fetchMock = serveClaudeWithSwitch(() => fourClaudeAccounts(1));
    const transport = vi.fn(async () => ({
      ok: false,
      code: 'conflict',
      message: 'stale',
      snapshot: null
    }));
    const meter = createUsageMeter(mount, {
      limitPolicy: { store: settingsStore(), transport, toast: vi.fn() }
    });
    await openCard(mount);
    await vi.waitFor(() =>
      expect(star('account-3@example.com')).not.toBeNull()
    );

    star('account-3@example.com').click();

    await vi.waitFor(() =>
      expect(star('account-3@example.com').disabled).toBe(false)
    );
    expect(transport).toHaveBeenCalledTimes(1);
    expect(switchCalls(fetchMock)).toHaveLength(0);
    meter.destroy();
  });

  test('switches nothing when the star save throws', async () => {
    const mount = mountMeter();
    const fetchMock = serveClaudeWithSwitch(() => fourClaudeAccounts(1));
    const transport = vi.fn(async () => {
      throw new Error('offline');
    });
    const meter = createUsageMeter(mount, {
      limitPolicy: { store: settingsStore(), transport, toast: vi.fn() }
    });
    await openCard(mount);
    await vi.waitFor(() =>
      expect(star('account-3@example.com')).not.toBeNull()
    );

    star('account-3@example.com').click();

    await vi.waitFor(() =>
      expect(star('account-3@example.com').disabled).toBe(false)
    );
    expect(transport).toHaveBeenCalledTimes(1);
    expect(switchCalls(fetchMock)).toHaveLength(0);
    meter.destroy();
  });

  test('switches nothing when the star clears the default', async () => {
    const mount = mountMeter();
    const fetchMock = serveClaudeWithSwitch(() => fourClaudeAccounts(1));
    const transport = vi.fn(async () => ({ ok: true }));
    const meter = createUsageMeter(mount, {
      limitPolicy: {
        store: settingsStore({ default_account: 'account-3@example.com' }),
        transport
      }
    });
    await openCard(mount);
    await vi.waitFor(() =>
      expect(star('account-3@example.com')).not.toBeNull()
    );

    star('account-3@example.com').click();

    await vi.waitFor(() =>
      expect(star('account-3@example.com').disabled).toBe(false)
    );
    expect(transport).toHaveBeenCalledWith('limit-policy-settings-set', {
      expected_revision: 5,
      runners: { claude: { default_account: null } }
    });
    expect(switchCalls(fetchMock)).toHaveLength(0);
    meter.destroy();
  });

  test('switches nothing when the starred account is already active', async () => {
    const mount = mountMeter();
    const fetchMock = serveClaudeWithSwitch(() => fourClaudeAccounts(1));
    const transport = vi.fn(async () => ({ ok: true }));
    const meter = createUsageMeter(mount, {
      limitPolicy: { store: settingsStore(), transport }
    });
    await openCard(mount);
    await vi.waitFor(() =>
      expect(star('account-1@example.com')).not.toBeNull()
    );

    star('account-1@example.com').click();

    await vi.waitFor(() =>
      expect(star('account-1@example.com').disabled).toBe(false)
    );
    expect(transport).toHaveBeenCalledWith('limit-policy-settings-set', {
      expected_revision: 5,
      runners: { claude: { default_account: 'account-1@example.com' } }
    });
    expect(switchCalls(fetchMock)).toHaveLength(0);
    meter.destroy();
  });

  test('redraws the open card when the settings store changes', async () => {
    const mount = mountMeter();
    serveTwoClaudeAccounts();
    const store = settingsStore();
    const meter = createUsageMeter(mount, {
      limitPolicy: { store, transport: vi.fn() }
    });
    await openCard(mount);
    await vi.waitFor(() => expect(star('two@example.com')).not.toBeNull());

    store.set(settingsStore({ default_account: 'two@example.com' }).get());

    expect(star('two@example.com').classList).toContain('is-active');
    meter.destroy();
  });
});

describe('usage meter account login and removal (UI-xm29 §4.5)', () => {
  const CODEX = {
    key: 'codex',
    label: 'Codex',
    endpoint: '/api/codex-usage',
    switch_endpoint: '/api/codex-account/switch',
    remove_endpoint: '/api/codex-account/remove',
    login_tools: 'codex·codex-auth'
  };

  /**
   * Serve the usage lists plus scripted account answers. A route key is
   * `<METHOD> <url>`; its queue answers in order and repeats its last entry.
   * A usage payload may be a function, read on every poll.
   *
   * @param {{ claude?: unknown, codex?: unknown, routes?: Record<string, unknown[]> }} options
   */
  function stubAccountApi({
    claude = { available: false, accounts: [] },
    codex = { available: false, accounts: [] },
    routes = {}
  }) {
    /** @type {Record<string, unknown[]>} */
    const queues = {};
    for (const [route, answers] of Object.entries(routes)) {
      queues[route] = [...answers];
    }
    const fetchMock = vi.fn(
      (/** @type {string} */ url, /** @type {RequestInit} */ init) => {
        const method = init?.method ?? 'GET';
        /** @type {unknown} */
        let payload = { ok: false, error: 'unrouted' };
        if (url === '/api/claude-usage') {
          payload = typeof claude === 'function' ? claude() : claude;
        } else if (url === '/api/codex-usage') {
          payload = typeof codex === 'function' ? codex() : codex;
        } else {
          const queue = queues[`${method} ${url}`];
          if (queue !== undefined) {
            payload = queue.length > 1 ? queue.shift() : queue[0];
          }
        }
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve(payload)
        });
      }
    );
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  }

  /**
   * @param {ReturnType<typeof vi.fn>} fetchMock
   * @param {string} method
   * @param {string} url
   */
  function callsTo(fetchMock, method, url) {
    return fetchMock.mock.calls.filter(
      (call) => call[0] === url && (call[1]?.method ?? 'GET') === method
    );
  }

  /**
   * @param {ReturnType<typeof vi.fn>} fetchMock
   * @param {string} url
   */
  function postedBody(fetchMock, url) {
    const calls = callsTo(fetchMock, 'POST', url);
    return JSON.parse(String(calls[calls.length - 1]?.[1]?.body));
  }

  /** Let pending fetch answers and timers due now land. */
  async function flush() {
    await vi.advanceTimersByTimeAsync(1);
  }

  /**
   * Open the card of one provider under fake timers.
   *
   * @param {HTMLElement} mount
   * @param {string} [label]
   */
  async function openFakeCard(mount, label) {
    await flush();
    /** @type {HTMLButtonElement} */ (toggleButton(mount, label)).click();
    await flush();
  }

  /**
   * @param {string} selector
   * @returns {HTMLElement}
   */
  function el(selector) {
    return /** @type {HTMLElement} */ (document.querySelector(selector));
  }

  /**
   * @param {string} selector
   */
  function text(selector) {
    return document
      .querySelector(selector)
      ?.textContent?.replace(/\s+/g, ' ')
      .trim();
  }

  const TWO_CLAUDE = {
    available: false,
    accounts: [
      accountRow({ number: 1, active: true }),
      accountRow({ number: 2, email: 'two@example.com' })
    ]
  };

  const EXPIRED_CLAUDE = {
    available: false,
    accounts: [
      accountRow({ number: 1, active: true }),
      accountRow({
        number: 2,
        email: 'two@example.com',
        status: 'token_expired'
      })
    ]
  };

  const CODEX_AWAITING = {
    ok: true,
    login_id: 'L1',
    provider: 'codex',
    mode: 'add',
    number: null,
    state: 'awaiting_user',
    url: 'https://auth.openai.com/codex/device',
    user_code: 'ABCD-12345',
    needs_code: false
  };

  const CLAUDE_AWAITING = {
    ok: true,
    login_id: 'L1',
    provider: 'claude',
    mode: 'relogin',
    number: 2,
    state: 'awaiting_user',
    url: 'https://claude.ai/oauth/authorize?x=1',
    user_code: null,
    needs_code: true
  };

  test('shows the held login beside usage and starts only the Claude session step', async () => {
    vi.useFakeTimers();
    const mount = mountMeter();
    const fetchMock = stubAccountApi({
      claude: {
        ...TWO_CLAUDE,
        accounts: [
          { ...accountRow({ number: 1, active: true }), loginHeld: true }
        ]
      }
    });
    const meter = createUsageMeter(mount);
    await openFakeCard(mount);

    const row = el('.usage-meter__account');
    el('.usage-meter__relogin').click();

    expect(row.textContent).toContain('로그인 풀림');
    expect(row.querySelector('.usage-meter__account-windows')).not.toBeNull();
    expect(postedBody(fetchMock, '/api/account-login')).toEqual({
      provider: 'claude',
      mode: 'relogin',
      number: 1,
      steps: 'session'
    });
    meter.destroy();
  });

  test('guides a card to the held Claude account after its number changes', async () => {
    const mount = mountMeter();
    const key = 'held@example.com';
    const fetchMock = stubAccountApi({
      claude: {
        available: false,
        accounts: [
          { ...accountRow({ number: 4, email: key }), loginHeld: true }
        ]
      },
      routes: {
        'GET /api/claude-usage?fresh=1': [
          {
            available: false,
            accounts: [
              accountRow({ number: 4, email: 'other@example.com' }),
              { ...accountRow({ number: 7, email: key }), loginHeld: true }
            ]
          }
        ]
      }
    });
    const meter = createUsageMeter(mount);
    try {
      await meter.focusClaudeRelogin(key);

      const button = el('button[data-claude-relogin-target]');
      expect(document.activeElement).toBe(button);
      expect(callsTo(fetchMock, 'POST', '/api/account-login')).toHaveLength(0);
      button.click();
      expect(postedBody(fetchMock, '/api/account-login')).toEqual({
        provider: 'claude',
        mode: 'relogin',
        number: 7,
        steps: 'session',
        key
      });
    } finally {
      meter.destroy();
    }
  });

  test('leaves the Claude relogin target unset when a new account occupies its number', async () => {
    const mount = mountMeter();
    const key = 'held@example.com';
    const fetchMock = stubAccountApi({
      claude: {
        available: false,
        accounts: [
          { ...accountRow({ number: 4, email: key }), loginHeld: true }
        ]
      },
      routes: {
        'GET /api/claude-usage?fresh=1': [
          {
            available: false,
            accounts: [
              {
                ...accountRow({ number: 4, email: 'other@example.com' }),
                loginHeld: true
              }
            ]
          }
        ]
      }
    });
    const meter = createUsageMeter(mount);
    try {
      await meter.focusClaudeRelogin(key);

      expect(document.querySelector('[data-claude-relogin-target]')).toBeNull();
      expect(callsTo(fetchMock, 'POST', '/api/account-login')).toHaveLength(0);
    } finally {
      meter.destroy();
    }
  });

  test.each(['claude', 'codex'])(
    'offers one managed %s relogin per row including expired and held accounts',
    async (provider) => {
      vi.useFakeTimers();
      const mount = mountMeter();
      const fetchMock = stubAccountApi({
        [provider]: {
          ...EXPIRED_CLAUDE,
          accounts: [
            EXPIRED_CLAUDE.accounts[0],
            { ...EXPIRED_CLAUDE.accounts[1], loginHeld: true }
          ]
        }
      });
      const meter = createUsageMeter(mount);
      await openFakeCard(mount, provider === 'claude' ? 'Claude' : 'Codex');

      el('.usage-meter__manage').click();
      const rows = Array.from(
        document.querySelectorAll('.usage-meter__account')
      );
      expect(
        rows.map((row) => row.querySelectorAll('.usage-meter__relogin').length)
      ).toEqual([1, 1]);
      el('.usage-meter__relogin').click();

      expect(postedBody(fetchMock, '/api/account-login')).toEqual({
        provider,
        mode: 'relogin',
        number: 1,
        ...(provider === 'claude' ? { steps: 'both' } : {})
      });
      meter.destroy();
    }
  );

  test('offers 재로그인 only on an expired row when no login expiry is near', async () => {
    vi.useFakeTimers();
    const mount = mountMeter();
    stubAccountApi({ claude: EXPIRED_CLAUDE });
    const meter = createUsageMeter(mount);

    await openFakeCard(mount);

    const buttons = document.querySelectorAll('.usage-meter__relogin');
    expect(buttons).toHaveLength(1);
    expect(buttons[0].closest('.usage-meter__account')?.textContent).toContain(
      'two@example.com'
    );
    expect(buttons[0].className).toBe(
      'op-btn op-btn--primary usage-meter__relogin'
    );
    meter.destroy();
  });

  /**
   * A two-row Claude list whose inactive ok row carries the given expiry.
   *
   * @param {string | undefined} login_expires_at
   */
  function expiringClaude(login_expires_at) {
    return {
      available: false,
      accounts: [
        accountRow({ number: 1, active: true }),
        {
          ...accountRow({ number: 2, email: 'two@example.com' }),
          loginExpiresAt: login_expires_at
        }
      ]
    };
  }

  test('shows the login expiry and 재로그인 on an ok row expiring within 3 days', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse('2026-11-23T00:00:00Z'));
    const mount = mountMeter();
    stubAccountApi({ claude: expiringClaude('2026-11-23T20:20:56Z') });
    const meter = createUsageMeter(mount);

    await openFakeCard(mount);

    const notice = el('.usage-meter__login-expiry');
    expect([
      notice
        .closest('.usage-meter__account')
        ?.textContent?.includes('two@example.com'),
      text('.usage-meter__login-expiry .usage-meter__account-status'),
      notice.querySelector('.usage-meter__relogin')?.className
    ]).toEqual([
      true,
      '로그인 만료 20h 21m',
      'op-btn op-btn--primary usage-meter__relogin'
    ]);
    meter.destroy();
  });

  test('stays quiet on an ok row expiring after 3 days', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse('2026-11-23T00:00:00Z'));
    const mount = mountMeter();
    stubAccountApi({ claude: expiringClaude('2026-11-26T00:01:00Z') });
    const meter = createUsageMeter(mount);

    await openFakeCard(mount);

    expect(document.querySelector('.usage-meter__relogin')).toBeNull();
    meter.destroy();
  });

  test('marks an ok row whose login expiry already passed', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse('2026-11-23T00:00:00Z'));
    const mount = mountMeter();
    stubAccountApi({ claude: expiringClaude('2026-11-22T23:00:00Z') });
    const meter = createUsageMeter(mount);

    await openFakeCard(mount);

    expect(
      text('.usage-meter__login-expiry .usage-meter__account-status')
    ).toBe('로그인 만료 지남');
    meter.destroy();
  });

  test.each([undefined, 'not-a-date', '2026-02-29T00:00:00Z'])(
    'stays quiet on an ok row with login expiry %s',
    async (login_expires_at) => {
      vi.useFakeTimers();
      vi.setSystemTime(Date.parse('2026-11-23T00:00:00Z'));
      const mount = mountMeter();
      stubAccountApi({ claude: expiringClaude(login_expires_at) });
      const meter = createUsageMeter(mount);

      await openFakeCard(mount);

      expect(document.querySelector('.usage-meter__login-expiry')).toBeNull();
      meter.destroy();
    }
  );

  test('opens the relogin panel from the login expiry notice', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse('2026-11-23T00:00:00Z'));
    const mount = mountMeter();
    const fetchMock = stubAccountApi({
      claude: expiringClaude('2026-11-23T20:20:56Z'),
      routes: {
        'POST /api/account-login': [{ ok: true, login_id: 'L1' }],
        'GET /api/account-login/L1': [CLAUDE_AWAITING]
      }
    });
    const meter = createUsageMeter(mount);
    await openFakeCard(mount);

    el('.usage-meter__login-expiry .usage-meter__relogin').click();
    await flush();

    expect(postedBody(fetchMock, '/api/account-login')).toEqual({
      provider: 'claude',
      mode: 'relogin',
      number: 2
    });
    meter.destroy();
  });

  test('draws 계정 추가 and 관리 on the section title row', async () => {
    vi.useFakeTimers();
    const mount = mountMeter();
    stubAccountApi({ claude: TWO_CLAUDE });
    const meter = createUsageMeter(mount);

    await openFakeCard(mount);

    const head = el('.usage-meter__section-head');
    expect(
      Array.from(head.querySelectorAll('button'), (button) =>
        button.textContent?.trim()
      )
    ).toEqual(['+ 계정 추가', '관리']);
    expect(el('.usage-meter__manage').getAttribute('aria-pressed')).toBe(
      'false'
    );
    meter.destroy();
  });

  test('shows 삭제 on the inactive rows while 관리 is on', async () => {
    vi.useFakeTimers();
    const mount = mountMeter();
    stubAccountApi({ claude: TWO_CLAUDE });
    const meter = createUsageMeter(mount);
    await openFakeCard(mount);

    el('.usage-meter__manage').click();

    const removes = document.querySelectorAll('.usage-meter__remove');
    expect(removes).toHaveLength(1);
    expect(removes[0].className).toBe(
      'op-btn op-btn--danger usage-meter__remove'
    );
    expect(el('.usage-meter__manage').getAttribute('aria-pressed')).toBe(
      'true'
    );
    expect(el('.usage-meter__manage').classList).toContain('is-active');
    meter.destroy();
  });

  test('hides 삭제 again when 관리 turns off', async () => {
    vi.useFakeTimers();
    const mount = mountMeter();
    stubAccountApi({ claude: TWO_CLAUDE });
    const meter = createUsageMeter(mount);
    await openFakeCard(mount);
    el('.usage-meter__manage').click();

    el('.usage-meter__manage').click();

    expect(document.querySelector('.usage-meter__remove')).toBeNull();
    expect(document.querySelector('.usage-meter__remove-note')).toBeNull();
    meter.destroy();
  });

  test('shows a muted note instead of 삭제 on the active row', async () => {
    vi.useFakeTimers();
    const mount = mountMeter();
    stubAccountApi({ claude: TWO_CLAUDE });
    const meter = createUsageMeter(mount);
    await openFakeCard(mount);

    el('.usage-meter__manage').click();

    const active_row = el('.usage-meter__account--active');
    expect(active_row.querySelector('.usage-meter__remove')).toBeNull();
    expect(
      active_row.querySelector('.usage-meter__remove-note')?.textContent?.trim()
    ).toBe('활성 계정은 지울 수 없음');
    meter.destroy();
  });

  test('asks the server without confirm on the first 삭제', async () => {
    vi.useFakeTimers();
    const mount = mountMeter();
    const fetchMock = stubAccountApi({
      claude: TWO_CLAUDE,
      routes: {
        'POST /api/claude-account/remove': [
          { ok: false, error: 'confirm_required', refs: [], unchecked_repos: 0 }
        ]
      }
    });
    const meter = createUsageMeter(mount);
    await openFakeCard(mount);
    el('.usage-meter__manage').click();

    el('.usage-meter__remove').click();
    await flush();

    expect(postedBody(fetchMock, '/api/claude-account/remove')).toEqual({
      number: 2,
      key: 'two@example.com'
    });
    meter.destroy();
  });

  test('shows 삭제할까요? on the confirm line when nothing names the account', async () => {
    vi.useFakeTimers();
    const mount = mountMeter();
    stubAccountApi({
      claude: TWO_CLAUDE,
      routes: {
        'POST /api/claude-account/remove': [
          { ok: false, error: 'confirm_required', refs: [], unchecked_repos: 0 }
        ]
      }
    });
    const meter = createUsageMeter(mount);
    await openFakeCard(mount);
    el('.usage-meter__manage').click();

    el('.usage-meter__remove').click();
    await flush();

    const line = el('.usage-meter__account-message');
    expect(text('.usage-meter__message-text')).toBe('삭제할까요?');
    expect(
      Array.from(line.querySelectorAll('button'), (button) =>
        button.textContent?.trim()
      )
    ).toEqual(['삭제', '취소']);
    expect(document.querySelector('.usage-meter__remove')).toBeNull();
    meter.destroy();
  });

  test('lists the settings that name the account on the confirm line', async () => {
    vi.useFakeTimers();
    const mount = mountMeter();
    stubAccountApi({
      claude: TWO_CLAUDE,
      routes: {
        'POST /api/claude-account/remove': [
          {
            ok: false,
            error: 'confirm_required',
            refs: [
              { kind: 'default_account' },
              { kind: 'workspace_pin', workspace: 'a', path: '/a' },
              { kind: 'workspace_pin', workspace: 'b', path: '/b' },
              { kind: 'active_allow_list' }
            ],
            unchecked_repos: 1
          }
        ]
      }
    });
    const meter = createUsageMeter(mount);
    await openFakeCard(mount);
    el('.usage-meter__manage').click();

    el('.usage-meter__remove').click();
    await flush();

    expect(text('.usage-meter__message-text')).toBe(
      '평소 계정 · 저장소 2곳 고정 · 허용 목록 · 저장소 1곳 확인 못 함 — 그래도 삭제할까요? 평소 계정이 사라지면 자동 복귀가 멈춥니다.'
    );
    meter.destroy();
  });

  test('shows only the reason when the removal is blocked', async () => {
    vi.useFakeTimers();
    const mount = mountMeter();
    stubAccountApi({
      claude: TWO_CLAUDE,
      routes: {
        'POST /api/claude-account/remove': [
          { ok: false, error: 'account_in_use', in_use: ['UI-one', 'UI-two'] }
        ]
      }
    });
    const meter = createUsageMeter(mount);
    await openFakeCard(mount);
    el('.usage-meter__manage').click();

    el('.usage-meter__remove').click();
    await flush();

    expect(text('.usage-meter__account-message--error')).toBe(
      '실행 중인 워커가 이 계정을 사용 중이라 지울 수 없음 (UI-one, UI-two)'
    );
    expect(document.querySelector('.usage-meter__remove-confirm')).toBeNull();
    meter.destroy();
  });

  test('sends confirm only from the confirm line', async () => {
    vi.useFakeTimers();
    const mount = mountMeter();
    const fetchMock = stubAccountApi({
      claude: TWO_CLAUDE,
      routes: {
        'POST /api/claude-account/remove': [
          {
            ok: false,
            error: 'confirm_required',
            refs: [],
            unchecked_repos: 0
          },
          { ok: true, removed: { number: 2, email: 'two@example.com' } }
        ]
      }
    });
    const meter = createUsageMeter(mount);
    await openFakeCard(mount);
    el('.usage-meter__manage').click();
    el('.usage-meter__remove').click();
    await flush();

    el('.usage-meter__remove-confirm').click();
    await flush();

    expect(postedBody(fetchMock, '/api/claude-account/remove')).toEqual({
      number: 2,
      key: 'two@example.com',
      confirm: true
    });
    meter.destroy();
  });

  test('reports the removal on the section and re-reads usage', async () => {
    vi.useFakeTimers();
    const mount = mountMeter();
    const fetchMock = stubAccountApi({
      claude: TWO_CLAUDE,
      routes: {
        'POST /api/claude-account/remove': [
          {
            ok: false,
            error: 'confirm_required',
            refs: [],
            unchecked_repos: 0
          },
          { ok: true, removed: { number: 2, email: 'two@example.com' } }
        ]
      }
    });
    const meter = createUsageMeter(mount);
    await openFakeCard(mount);
    el('.usage-meter__manage').click();
    el('.usage-meter__remove').click();
    await flush();
    const usage_reads = callsTo(fetchMock, 'GET', '/api/claude-usage').length;

    el('.usage-meter__remove-confirm').click();
    await flush();

    expect(text('.usage-meter__section-message')).toBe(
      '삭제됨 — two@example.com'
    );
    expect(callsTo(fetchMock, 'GET', '/api/claude-usage').length).toBe(
      usage_reads + 1
    );
    meter.destroy();
  });

  test('re-reads the list when the account changed under the click', async () => {
    vi.useFakeTimers();
    const mount = mountMeter();
    const fetchMock = stubAccountApi({
      claude: TWO_CLAUDE,
      routes: {
        'POST /api/claude-account/remove': [
          { ok: false, error: 'account_changed' }
        ]
      }
    });
    const meter = createUsageMeter(mount);
    await openFakeCard(mount);
    el('.usage-meter__manage').click();
    const usage_reads = callsTo(fetchMock, 'GET', '/api/claude-usage').length;

    el('.usage-meter__remove').click();
    await flush();

    expect(callsTo(fetchMock, 'GET', '/api/claude-usage').length).toBe(
      usage_reads + 1
    );
    expect(text('.usage-meter__section-message')).toBe(
      '계정 목록이 바뀌어 지우지 않음 — 목록을 다시 읽었습니다'
    );
    meter.destroy();
  });

  const CONFIRM_REQUIRED = {
    ok: false,
    error: 'confirm_required',
    refs: [],
    unchecked_repos: 0
  };

  // TWO_CLAUDE after a removal elsewhere renumbered it: #2 is another account.
  const MOVED_CLAUDE = {
    available: false,
    accounts: [
      accountRow({ number: 1, active: true }),
      accountRow({ number: 2, email: 'three@example.com' })
    ]
  };

  /**
   * A route answer the test releases by hand.
   */
  function deferredAnswer() {
    /** @type {(value: unknown) => void} */
    let resolve = () => {};
    const promise = new Promise((done) => {
      resolve = done;
    });
    return { promise, resolve };
  }

  test('drops the confirm when a refresh puts another account at its number', async () => {
    vi.useFakeTimers();
    const mount = mountMeter();
    let moved = false;
    stubAccountApi({
      claude: () => (moved ? MOVED_CLAUDE : TWO_CLAUDE),
      routes: { 'POST /api/claude-account/remove': [CONFIRM_REQUIRED] }
    });
    const meter = createUsageMeter(mount);
    await openFakeCard(mount);
    el('.usage-meter__manage').click();
    el('.usage-meter__remove').click();
    await flush();
    moved = true;

    await vi.advanceTimersByTimeAsync(60_000);

    expect(document.querySelector('.usage-meter__remove-confirm')).toBeNull();
    expect(document.querySelector('.usage-meter__remove')).not.toBeNull();
    meter.destroy();
  });

  test('drops the switch confirm when a refresh puts another account at its number', async () => {
    vi.useFakeTimers();
    const mount = mountMeter();
    let moved = false;
    stubAccountApi({
      claude: () => (moved ? MOVED_CLAUDE : TWO_CLAUDE),
      routes: {
        'POST /api/claude-account/switch': [
          { ok: false, error: 'account_in_use', in_use: ['UI-one'] }
        ]
      }
    });
    const meter = createUsageMeter(mount);
    await openFakeCard(mount);
    el('.usage-meter__switch').click();
    await flush();
    expect(document.querySelector('.usage-meter__confirm')).not.toBeNull();
    moved = true;

    await vi.advanceTimersByTimeAsync(60_000);

    expect(document.querySelector('.usage-meter__confirm')).toBeNull();
    expect(document.querySelector('.usage-meter__switch')).not.toBeNull();
    meter.destroy();
  });

  test('keeps the confirm through a refresh that keeps its account at its number', async () => {
    vi.useFakeTimers();
    const mount = mountMeter();
    stubAccountApi({
      claude: TWO_CLAUDE,
      routes: { 'POST /api/claude-account/remove': [CONFIRM_REQUIRED] }
    });
    const meter = createUsageMeter(mount);
    await openFakeCard(mount);
    el('.usage-meter__manage').click();
    el('.usage-meter__remove').click();
    await flush();

    await vi.advanceTimersByTimeAsync(60_000);

    expect(
      document.querySelector('.usage-meter__remove-confirm')
    ).not.toBeNull();
    meter.destroy();
  });

  test('drops a pre-check answer that lands after the list moved', async () => {
    vi.useFakeTimers();
    const mount = mountMeter();
    const answer = deferredAnswer();
    let moved = false;
    stubAccountApi({
      claude: () => (moved ? MOVED_CLAUDE : TWO_CLAUDE),
      routes: { 'POST /api/claude-account/remove': [answer.promise] }
    });
    const meter = createUsageMeter(mount);
    await openFakeCard(mount);
    el('.usage-meter__manage').click();
    el('.usage-meter__remove').click();
    moved = true;
    await vi.advanceTimersByTimeAsync(60_000);

    answer.resolve(CONFIRM_REQUIRED);
    await flush();

    expect(document.querySelector('.usage-meter__remove-confirm')).toBeNull();
    meter.destroy();
  });

  test('ignores a pre-check answer that lands after 관리 went off and on again', async () => {
    vi.useFakeTimers();
    const mount = mountMeter();
    const answer = deferredAnswer();
    stubAccountApi({
      claude: TWO_CLAUDE,
      routes: { 'POST /api/claude-account/remove': [answer.promise] }
    });
    const meter = createUsageMeter(mount);
    await openFakeCard(mount);
    el('.usage-meter__manage').click();
    el('.usage-meter__remove').click();
    el('.usage-meter__manage').click();
    el('.usage-meter__manage').click();

    answer.resolve(CONFIRM_REQUIRED);
    await flush();

    expect(document.querySelector('.usage-meter__remove-confirm')).toBeNull();
    expect(
      /** @type {HTMLButtonElement} */ (el('.usage-meter__remove')).disabled
    ).toBe(false);
    meter.destroy();
  });

  test('ignores a pre-check answer that lands after the card closed', async () => {
    vi.useFakeTimers();
    const mount = mountMeter();
    const answer = deferredAnswer();
    stubAccountApi({
      claude: TWO_CLAUDE,
      routes: { 'POST /api/claude-account/remove': [answer.promise] }
    });
    const meter = createUsageMeter(mount);
    await openFakeCard(mount);
    el('.usage-meter__manage').click();
    el('.usage-meter__remove').click();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    answer.resolve(CONFIRM_REQUIRED);
    await flush();

    await openFakeCard(mount);
    el('.usage-meter__manage').click();

    expect(document.querySelector('.usage-meter__remove-confirm')).toBeNull();
    meter.destroy();
  });

  test('still reports a confirmed removal that lands after the card closed', async () => {
    vi.useFakeTimers();
    const mount = mountMeter();
    const answer = deferredAnswer();
    stubAccountApi({
      claude: TWO_CLAUDE,
      routes: {
        'POST /api/claude-account/remove': [CONFIRM_REQUIRED, answer.promise]
      }
    });
    const meter = createUsageMeter(mount);
    await openFakeCard(mount);
    el('.usage-meter__manage').click();
    el('.usage-meter__remove').click();
    await flush();
    el('.usage-meter__remove-confirm').click();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    answer.resolve({
      ok: true,
      removed: { number: 2, email: 'two@example.com' }
    });
    await flush();

    await openFakeCard(mount);

    expect(text('.usage-meter__section-message')).toBe(
      '삭제됨 — two@example.com'
    );
    meter.destroy();
  });

  test('starts an add login for the section provider', async () => {
    vi.useFakeTimers();
    const mount = mountMeter();
    const fetchMock = stubAccountApi({
      codex: TWO_CLAUDE,
      routes: {
        'POST /api/account-login': [{ ok: true, login_id: 'L1' }],
        'GET /api/account-login/L1': [CODEX_AWAITING]
      }
    });
    const meter = createUsageMeter(mount);
    await openFakeCard(mount, 'Codex');

    el('.usage-meter__add').click();
    await flush();

    expect(postedBody(fetchMock, '/api/account-login')).toEqual({
      provider: 'codex',
      mode: 'add'
    });
    meter.destroy();
  });

  test('shows the Codex link, device code and waiting line', async () => {
    vi.useFakeTimers();
    const mount = mountMeter();
    stubAccountApi({
      codex: TWO_CLAUDE,
      routes: {
        'POST /api/account-login': [{ ok: true, login_id: 'L1' }],
        'GET /api/account-login/L1': [CODEX_AWAITING]
      }
    });
    const meter = createUsageMeter(mount);
    await openFakeCard(mount, 'Codex');

    el('.usage-meter__add').click();
    await flush();

    const link = /** @type {HTMLAnchorElement} */ (
      el('.usage-meter__login-link')
    );
    expect([
      text('.usage-meter__login-hint'),
      link.getAttribute('href'),
      link.getAttribute('target'),
      link.getAttribute('rel'),
      text('.usage-meter__login-code'),
      text('.usage-meter__login-copy'),
      text('.usage-meter__login-wait'),
      text('.usage-meter__login-cancel')
    ]).toEqual([
      '이 링크를 열어 로그인하고 코드를 입력하세요',
      'https://auth.openai.com/codex/device',
      '_blank',
      'noopener',
      'ABCD-12345',
      '복사',
      '기다리는 중…',
      '취소'
    ]);
    meter.destroy();
  });

  test('copies the Codex device code', async () => {
    vi.useFakeTimers();
    const mount = mountMeter();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText }
    });
    stubAccountApi({
      codex: TWO_CLAUDE,
      routes: {
        'POST /api/account-login': [{ ok: true, login_id: 'L1' }],
        'GET /api/account-login/L1': [CODEX_AWAITING]
      }
    });
    const meter = createUsageMeter(mount);
    await openFakeCard(mount, 'Codex');
    el('.usage-meter__add').click();
    await flush();

    el('.usage-meter__login-copy').click();
    await flush();

    expect(writeText).toHaveBeenCalledWith('ABCD-12345');
    expect(text('.usage-meter__login-copy')).toBe('복사됨');
    meter.destroy();
    // @ts-expect-error -- drop the instance override.
    delete navigator.clipboard;
  });

  test('shows the Claude link and a code field for a relogin', async () => {
    vi.useFakeTimers();
    const mount = mountMeter();
    const fetchMock = stubAccountApi({
      claude: EXPIRED_CLAUDE,
      routes: {
        'POST /api/account-login': [{ ok: true, login_id: 'L1' }],
        'GET /api/account-login/L1': [CLAUDE_AWAITING]
      }
    });
    const meter = createUsageMeter(mount);
    await openFakeCard(mount);

    el('.usage-meter__relogin').click();
    await flush();

    expect(postedBody(fetchMock, '/api/account-login')).toEqual({
      provider: 'claude',
      mode: 'relogin',
      number: 2
    });
    expect([
      text('.usage-meter__login-title'),
      text('.usage-meter__login-hint'),
      el('.usage-meter__login-link').getAttribute('href'),
      el('.usage-meter__login-input').className,
      text('.usage-meter__login-submit')
    ]).toEqual([
      '재로그인 — two@example.com',
      '이 링크를 열어 로그인한 뒤 받은 코드를 붙여 넣으세요',
      'https://claude.ai/oauth/authorize?x=1',
      'ui-input usage-meter__login-input',
      '확인'
    ]);
    meter.destroy();
  });

  test('keeps the typed code across the usage poll re-render', async () => {
    vi.useFakeTimers();
    const mount = mountMeter();
    stubAccountApi({
      claude: EXPIRED_CLAUDE,
      routes: {
        'POST /api/account-login': [{ ok: true, login_id: 'L1' }],
        'GET /api/account-login/L1': [CLAUDE_AWAITING]
      }
    });
    const meter = createUsageMeter(mount);
    await openFakeCard(mount);
    el('.usage-meter__relogin').click();
    await flush();
    const input = /** @type {HTMLInputElement} */ (
      el('.usage-meter__login-input')
    );
    input.value = 'pasted-code';
    input.dispatchEvent(new Event('input', { bubbles: true }));

    await vi.advanceTimersByTimeAsync(60_000);

    expect(
      /** @type {HTMLInputElement} */ (el('.usage-meter__login-input')).value
    ).toBe('pasted-code');
    meter.destroy();
  });

  test('submits the pasted code once and waits for verification', async () => {
    vi.useFakeTimers();
    const mount = mountMeter();
    const fetchMock = stubAccountApi({
      claude: EXPIRED_CLAUDE,
      routes: {
        'POST /api/account-login': [{ ok: true, login_id: 'L1' }],
        'GET /api/account-login/L1': [
          CLAUDE_AWAITING,
          { ...CLAUDE_AWAITING, state: 'verifying', needs_code: false }
        ],
        'POST /api/account-login/L1/code': [{ ok: true, state: 'verifying' }]
      }
    });
    const meter = createUsageMeter(mount);
    await openFakeCard(mount);
    el('.usage-meter__relogin').click();
    await flush();
    const input = /** @type {HTMLInputElement} */ (
      el('.usage-meter__login-input')
    );
    input.value = ' pasted-code ';
    input.dispatchEvent(new Event('input', { bubbles: true }));

    el('.usage-meter__login-submit').click();
    await flush();

    expect(postedBody(fetchMock, '/api/account-login/L1/code')).toEqual({
      code: 'pasted-code'
    });
    expect(document.querySelector('.usage-meter__login-input')).toBeNull();
    expect(text('.usage-meter__login-wait')).toBe('확인하는 중…');
    meter.destroy();
  });

  test('cancels the session and closes the panel', async () => {
    vi.useFakeTimers();
    const mount = mountMeter();
    const fetchMock = stubAccountApi({
      codex: TWO_CLAUDE,
      routes: {
        'POST /api/account-login': [{ ok: true, login_id: 'L1' }],
        'GET /api/account-login/L1': [CODEX_AWAITING],
        'POST /api/account-login/L1/cancel': [
          { ok: true, state: 'cancelled', error: null }
        ]
      }
    });
    const meter = createUsageMeter(mount);
    await openFakeCard(mount, 'Codex');
    el('.usage-meter__add').click();
    await flush();

    el('.usage-meter__login-cancel').click();
    await flush();

    expect(
      callsTo(fetchMock, 'POST', '/api/account-login/L1/cancel')
    ).toHaveLength(1);
    expect(document.querySelector('.usage-meter__login')).toBeNull();
    expect(text('.usage-meter__section-message')).toBe('로그인 취소됨');
    meter.destroy();
  });

  test('opens the running session panel on login_in_flight', async () => {
    vi.useFakeTimers();
    const mount = mountMeter();
    const fetchMock = stubAccountApi({
      claude: EXPIRED_CLAUDE,
      routes: {
        'POST /api/account-login': [
          { ok: false, error: 'login_in_flight', login_id: 'L9' }
        ],
        'GET /api/account-login/L9': [
          { ...CLAUDE_AWAITING, login_id: 'L9', mode: 'add', number: null }
        ]
      }
    });
    const meter = createUsageMeter(mount);
    await openFakeCard(mount);

    el('.usage-meter__relogin').click();
    await flush();

    expect(callsTo(fetchMock, 'GET', '/api/account-login/L9')).toHaveLength(1);
    expect(text('.usage-meter__login-title')).toBe('Claude 계정 추가');
    expect(document.querySelector('.usage-meter__login-input')).not.toBeNull();
    meter.destroy();
  });

  test('reports a jumped-to add on the section, not on the clicked row', async () => {
    vi.useFakeTimers();
    const mount = mountMeter();
    stubAccountApi({
      claude: EXPIRED_CLAUDE,
      routes: {
        'POST /api/account-login': [
          { ok: false, error: 'login_in_flight', login_id: 'L9' }
        ],
        'GET /api/account-login/L9': [
          {
            ...CLAUDE_AWAITING,
            login_id: 'L9',
            mode: 'add',
            number: null,
            state: 'done',
            url: null,
            needs_code: false,
            result: {
              outcome: 'added',
              key: 'three@example.com',
              email: 'three@example.com',
              number: null
            }
          }
        ]
      }
    });
    const meter = createUsageMeter(mount);
    await openFakeCard(mount);

    el('.usage-meter__relogin').click();
    await flush();

    expect([
      text('.usage-meter__section-message'),
      document.querySelector(
        '.usage-meter__account .usage-meter__account-message'
      )
    ]).toEqual(['추가됨 — three@example.com', null]);
    meter.destroy();
  });

  test('reads the session status every 2 seconds while the panel is open', async () => {
    vi.useFakeTimers();
    const mount = mountMeter();
    const fetchMock = stubAccountApi({
      codex: TWO_CLAUDE,
      routes: {
        'POST /api/account-login': [{ ok: true, login_id: 'L1' }],
        'GET /api/account-login/L1': [CODEX_AWAITING]
      }
    });
    const meter = createUsageMeter(mount);
    await openFakeCard(mount, 'Codex');
    el('.usage-meter__add').click();
    await flush();

    await vi.advanceTimersByTimeAsync(4_000);

    expect(callsTo(fetchMock, 'GET', '/api/account-login/L1')).toHaveLength(3);
    meter.destroy();
  });

  test('stops reading the status once the session ends', async () => {
    vi.useFakeTimers();
    const mount = mountMeter();
    const fetchMock = stubAccountApi({
      codex: TWO_CLAUDE,
      routes: {
        'POST /api/account-login': [{ ok: true, login_id: 'L1' }],
        'GET /api/account-login/L1': [
          CODEX_AWAITING,
          {
            ...CODEX_AWAITING,
            state: 'failed',
            url: null,
            user_code: null,
            error: 'login_failed',
            message: 'denied'
          }
        ]
      }
    });
    const meter = createUsageMeter(mount);
    await openFakeCard(mount, 'Codex');
    el('.usage-meter__add').click();
    await flush();
    await vi.advanceTimersByTimeAsync(2_000);
    const reads = callsTo(fetchMock, 'GET', '/api/account-login/L1').length;

    await vi.advanceTimersByTimeAsync(10_000);

    expect([
      reads,
      callsTo(fetchMock, 'GET', '/api/account-login/L1').length,
      document.querySelector('.usage-meter__login')
    ]).toEqual([2, 2, null]);
    meter.destroy();
  });

  test('stops reading the status when the card closes', async () => {
    vi.useFakeTimers();
    const mount = mountMeter();
    const fetchMock = stubAccountApi({
      codex: TWO_CLAUDE,
      routes: {
        'POST /api/account-login': [{ ok: true, login_id: 'L1' }],
        'GET /api/account-login/L1': [CODEX_AWAITING]
      }
    });
    const meter = createUsageMeter(mount);
    await openFakeCard(mount, 'Codex');
    el('.usage-meter__add').click();
    await flush();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    const reads = callsTo(fetchMock, 'GET', '/api/account-login/L1').length;

    await vi.advanceTimersByTimeAsync(10_000);

    expect(callsTo(fetchMock, 'GET', '/api/account-login/L1').length).toBe(
      reads
    );
    meter.destroy();
  });

  test('resumes the open panel when the card opens on its provider again', async () => {
    vi.useFakeTimers();
    const mount = mountMeter();
    const fetchMock = stubAccountApi({
      claude: TWO_CLAUDE,
      codex: TWO_CLAUDE,
      routes: {
        'POST /api/account-login': [{ ok: true, login_id: 'L1' }],
        'GET /api/account-login/L1': [CODEX_AWAITING]
      }
    });
    const meter = createUsageMeter(mount);
    await openFakeCard(mount, 'Codex');
    el('.usage-meter__add').click();
    await flush();
    /** @type {HTMLButtonElement} */ (toggleButton(mount, 'Claude')).click();
    await vi.advanceTimersByTimeAsync(10_000);
    const reads = callsTo(fetchMock, 'GET', '/api/account-login/L1').length;

    /** @type {HTMLButtonElement} */ (toggleButton(mount, 'Codex')).click();
    await flush();

    expect([
      callsTo(fetchMock, 'GET', '/api/account-login/L1').length - reads,
      text('.usage-meter__login-code')
    ]).toEqual([1, 'ABCD-12345']);
    meter.destroy();
  });

  test('stops reading the status on destroy', async () => {
    vi.useFakeTimers();
    const mount = mountMeter();
    const fetchMock = stubAccountApi({
      codex: TWO_CLAUDE,
      routes: {
        'POST /api/account-login': [{ ok: true, login_id: 'L1' }],
        'GET /api/account-login/L1': [CODEX_AWAITING]
      }
    });
    const meter = createUsageMeter(mount);
    await openFakeCard(mount, 'Codex');
    el('.usage-meter__add').click();
    await flush();
    const reads = callsTo(fetchMock, 'GET', '/api/account-login/L1').length;

    meter.destroy();
    await vi.advanceTimersByTimeAsync(10_000);

    expect(callsTo(fetchMock, 'GET', '/api/account-login/L1').length).toBe(
      reads
    );
  });

  test('reports a finished relogin as 로그인됨 on its row', async () => {
    vi.useFakeTimers();
    const mount = mountMeter();
    stubAccountApi({
      claude: EXPIRED_CLAUDE,
      routes: {
        'POST /api/account-login': [{ ok: true, login_id: 'L1' }],
        'GET /api/account-login/L1': [
          {
            ...CLAUDE_AWAITING,
            state: 'done',
            url: null,
            needs_code: false,
            result: {
              outcome: 'updated',
              key: 'two@example.com',
              email: 'two@example.com',
              number: 2
            }
          }
        ]
      }
    });
    const meter = createUsageMeter(mount);
    await openFakeCard(mount);

    el('.usage-meter__relogin').click();
    await flush();

    const rows = document.querySelectorAll('.usage-meter__account');
    expect(
      rows[1]
        .querySelector('.usage-meter__account-message--ok')
        ?.textContent?.trim()
    ).toBe('로그인됨 — two@example.com');
    expect(document.querySelector('.usage-meter__login')).toBeNull();
    meter.destroy();
  });

  test('reports an added account on its new row after re-reading usage', async () => {
    vi.useFakeTimers();
    const mount = mountMeter();
    let added = false;
    stubAccountApi({
      codex: () =>
        added
          ? {
              available: false,
              accounts: [
                ...TWO_CLAUDE.accounts,
                accountRow({ number: 3, email: 'three@example.com' })
              ]
            }
          : TWO_CLAUDE,
      routes: {
        'POST /api/account-login': [{ ok: true, login_id: 'L1' }],
        'GET /api/account-login/L1': [
          {
            ...CODEX_AWAITING,
            state: 'done',
            url: null,
            user_code: null,
            result: {
              outcome: 'added',
              key: 'three@example.com',
              email: 'three@example.com',
              number: 3
            }
          }
        ]
      }
    });
    const meter = createUsageMeter(mount);
    await openFakeCard(mount, 'Codex');
    added = true;

    el('.usage-meter__add').click();
    await flush();

    const rows = document.querySelectorAll('.usage-meter__account');
    expect(rows).toHaveLength(3);
    expect(
      rows[2]
        .querySelector('.usage-meter__account-message--ok')
        ?.textContent?.trim()
    ).toBe('추가됨 — three@example.com');
    meter.destroy();
  });

  test('clears the first code and shows the session login phase and URL', async () => {
    vi.useFakeTimers();
    const mount = mountMeter();
    stubAccountApi({
      claude: TWO_CLAUDE,
      routes: {
        'POST /api/account-login': [{ ok: true, login_id: 'L1' }],
        'GET /api/account-login/L1': [
          { ...CLAUDE_AWAITING, mode: 'add', phase: 'account', number: null },
          {
            ...CLAUDE_AWAITING,
            mode: 'add',
            phase: 'session',
            number: 5,
            url: 'https://claude.ai/oauth/authorize?second=1'
          }
        ]
      }
    });
    const meter = createUsageMeter(mount);
    await openFakeCard(mount);
    el('.usage-meter__add').click();
    await flush();
    const input = /** @type {HTMLInputElement} */ (
      el('.usage-meter__login-input')
    );
    input.value = 'first-code';
    input.dispatchEvent(new Event('input', { bubbles: true }));

    await vi.advanceTimersByTimeAsync(2_000);

    expect(text('.usage-meter__login-title')).toBe(
      'Claude 계정 추가 · 2/2 세션 로그인'
    );
    expect(el('.usage-meter__login-link').getAttribute('href')).toBe(
      'https://claude.ai/oauth/authorize?second=1'
    );
    expect(
      /** @type {HTMLInputElement} */ (el('.usage-meter__login-input')).value
    ).toBe('');
    meter.destroy();
  });

  test.each(['failed', 'cancelled', 'expired'])(
    'keeps the added row and retry command after session login ends %s',
    async (state) => {
      vi.useFakeTimers();
      const mount = mountMeter();
      stubAccountApi({
        claude: TWO_CLAUDE,
        routes: {
          'POST /api/account-login': [{ ok: true, login_id: 'L1' }],
          'GET /api/account-login/L1': [
            {
              ...CLAUDE_AWAITING,
              mode: 'add',
              phase: 'session',
              state,
              result: {
                outcome: 'added',
                key: 'two@example.com',
                email: 'two@example.com',
                number: 2
              }
            }
          ]
        }
      });
      const meter = createUsageMeter(mount);
      await openFakeCard(mount);

      el('.usage-meter__add').click();
      await flush();

      expect(text('.usage-meter__account-message--warn')).toBe(
        '계정 추가됨 · 세션 로그인 미완료 — cswap session login 2'
      );
      expect(document.querySelector('.usage-meter__login')).toBeNull();
      meter.destroy();
    }
  );

  test('reports both authentications complete on the added row', async () => {
    vi.useFakeTimers();
    const mount = mountMeter();
    stubAccountApi({
      claude: TWO_CLAUDE,
      routes: {
        'POST /api/account-login': [{ ok: true, login_id: 'L1' }],
        'GET /api/account-login/L1': [
          {
            ...CLAUDE_AWAITING,
            mode: 'add',
            phase: 'session',
            state: 'done',
            result: {
              outcome: 'added',
              key: 'two@example.com',
              email: 'two@example.com',
              number: 2
            }
          }
        ]
      }
    });
    const meter = createUsageMeter(mount);
    await openFakeCard(mount);

    el('.usage-meter__add').click();
    await flush();

    expect(text('.usage-meter__account-message--ok')).toBe(
      '추가됨 · 세션 로그인 완료 — two@example.com'
    );
    meter.destroy();
  });

  test('shows the signed-in email when a relogin reaches another account', async () => {
    vi.useFakeTimers();
    const mount = mountMeter();
    stubAccountApi({
      claude: EXPIRED_CLAUDE,
      routes: {
        'POST /api/account-login': [{ ok: true, login_id: 'L1' }],
        'GET /api/account-login/L1': [
          {
            ...CLAUDE_AWAITING,
            state: 'failed',
            url: null,
            needs_code: false,
            error: 'identity_mismatch',
            logged_in_email: 'other@example.com'
          }
        ]
      }
    });
    const meter = createUsageMeter(mount);
    await openFakeCard(mount);

    el('.usage-meter__relogin').click();
    await flush();

    expect(text('.usage-meter__account-message--error')).toBe(
      'other@example.com로 로그인됨 — 다른 계정'
    );
    meter.destroy();
  });

  test('adds the terminal hint to a failed Codex login', () => {
    const body = { error: 'login_failed', message: 'device auth disabled' };

    const sentence = loginFailureText(CODEX, body);

    expect(sentence).toBe(
      '로그인 실패 — device auth disabled · Mac 터미널에서 codex-auth login으로 로그인하세요'
    );
  });

  test('shows an unknown failure code as it is', () => {
    const body = { error: 'brand_new_code' };

    const sentence = loginFailureText(CODEX, body);

    expect(sentence).toBe('로그인 실패 — brand_new_code');
  });

  test('names the provider tools when a login tool is missing', () => {
    const body = { error: 'not_found' };

    const sentence = loginFailureText(CODEX, body);

    expect(sentence).toBe('로그인 실패 — 도구를 찾지 못함 (codex·codex-auth)');
  });

  test('counts the repo policies and leaves out the default note without a usual account', () => {
    const refs = [
      { kind: 'workspace_policy', workspace: 'a' },
      { kind: 'workspace_policy', workspace: 'b' }
    ];

    const sentence = removeConfirmText(refs, 0);

    expect(sentence).toBe('저장소 2곳 한도 정책 — 그래도 삭제할까요?');
  });
});

describe('usage meter agy row (UI-qlxsw)', () => {
  const AGY = {
    key: 'agy',
    label: 'agy',
    endpoint: '/api/agy-usage',
    switch_endpoint: '/api/agy-account/switch',
    remove_endpoint: '/api/agy-account/remove',
    login_tools: 'agy·agy-auth·tmux'
  };

  /**
   * An agy usage payload with an active slot and a stored spare slot.
   *
   * @param {{ save: boolean, switch: boolean, remove: boolean, restore?: boolean }} capabilities
   */
  function agyPayload(capabilities) {
    const reset_at = new Date(Date.now() + 60 * 60_000).toISOString();
    const windows = [
      { key: '5h', pct: 25, resetsAt: reset_at },
      { key: '7d', pct: 60, resetsAt: reset_at },
      { key: 'Claude·GPT 5h', pct: 99, resetsAt: reset_at },
      { key: 'Claude·GPT 7d', pct: 32, resetsAt: reset_at }
    ];
    return {
      available: true,
      provider: 'agy',
      windows,
      fetchedAt: new Date().toISOString(),
      ageSeconds: 30,
      capabilities,
      accounts: [
        accountRow({
          number: 1,
          email: 'main@gmail.test',
          active: true,
          windows
        }),
        accountRow({ number: 2, email: 'spare@gmail.test', windows })
      ]
    };
  }

  /**
   * Serve the agy usage and any scripted account action replies.
   *
   * @param {unknown} agy_payload
   * @param {Record<string, unknown>} [actions]
   */
  function stubAgy(agy_payload, actions = {}) {
    const fetchMock = vi.fn((/** @type {string} */ url) =>
      Promise.resolve({
        ok: true,
        json: () =>
          Promise.resolve(
            url === '/api/agy-usage'
              ? agy_payload
              : (actions[url] ??
                  (url === '/api/agy-usage?fresh=1'
                    ? agy_payload
                    : { available: false, accounts: [] }))
          )
      })
    );
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  }

  /** @param {{ state: string, action: 'wait'|'retry'|'choose'|null, error?: string, running?: boolean, phase?: string, fresh?: unknown }} options */
  async function openAgyPreparation(options) {
    vi.useFakeTimers();
    const mount = mountMeter();
    const usage = agyPayload({ save: true, switch: true, remove: true });
    const authorized = options.state === 'awaiting_user';
    const status = {
      ok: true,
      mode: 'relogin',
      number: 1,
      state: options.state,
      error: options.error,
      url: authorized
        ? 'https://accounts.google.com/o/oauth2/v2/auth?state=shared'
        : null,
      needs_code: authorized,
      preparation_phase: options.phase,
      preparation_elapsed_seconds: 0,
      preparation: {
        slot: 'main',
        email: 'main@gmail.test',
        isolated: 'ready',
        shared: options.action === 'wait' ? 'unverified' : 'ready',
        stage: authorized ? 'shared' : null,
        action: options.action,
        authorization_id: authorized ? 'shared-approval' : null,
        revision: 5,
        running: options.running ?? false
      }
    };
    /** @type {Record<string, unknown>} */
    const actions = {
      '/api/account-login': { ok: true, login_id: 'prep' },
      '/api/account-login/prep': status,
      '/api/agy-usage?fresh=1': options.fresh
    };
    stubAgy(
      {
        ...usage,
        accounts: [
          { ...usage.accounts[0], key: 'main', alias: 'main' },
          usage.accounts[1]
        ]
      },
      actions
    );
    const meter = createUsageMeter(mount);
    await openCard(mount, 'agy');
    toggleAgyManage();
    /** @type {HTMLButtonElement} */ (
      document.querySelector('.usage-meter__relogin')
    ).click();
    await vi.advanceTimersByTimeAsync(1);
    return { meter, status, actions };
  }

  function preparationFollowupRequests() {
    return vi
      .mocked(globalThis.fetch)
      .mock.calls.filter(
        ([url, init]) => url === '/api/account-login' && init?.method === 'POST'
      )
      .slice(1)
      .map(([, init]) => JSON.parse(String(init?.body)));
  }

  test('reads the agy row from its usage endpoint', async () => {
    const mount = mountMeter();
    const fetchMock = stubAgy(
      agyPayload({ save: true, switch: true, remove: true })
    );

    const meter = createUsageMeter(mount);
    await vi.waitFor(() => expect(toggleButton(mount, 'agy')).not.toBeNull());

    expect(fetchMock.mock.calls.map((call) => call[0])).toContain(
      '/api/agy-usage'
    );
    meter.destroy();
  });

  test('keeps the agy Claude·GPT windows in the group tooltip and account card', async () => {
    const mount = mountMeter();
    stubAgy(agyPayload({ save: true, switch: true, remove: true }));

    const meter = createUsageMeter(mount);
    await openCard(mount, 'agy');

    const group = toggleButton(mount, 'agy');
    expect(
      Array.from(
        mount.querySelectorAll('.usage-meter__label'),
        (label) => label.textContent
      )
    ).toEqual(['5h', '7d']);
    expect(group?.title).toBe('Claude·GPT 5h 99% · Claude·GPT 7d 32%');
    expect(
      Array.from(
        document.querySelectorAll(
          '.usage-meter__account--active .usage-meter__account-key'
        ),
        (label) => label.textContent
      )
    ).toEqual(['5h', '7d', 'Claude·GPT 5h', 'Claude·GPT 7d']);
    meter.destroy();
  });

  test('offers add, switch and manage when agy-auth supports them', async () => {
    const mount = mountMeter();
    stubAgy(agyPayload({ save: true, switch: true, remove: true }));
    const meter = createUsageMeter(mount);

    await openCard(mount, 'agy');

    expect([
      document.querySelector('.usage-meter__add') !== null,
      document.querySelectorAll('.usage-meter__switch').length,
      document.querySelector('.usage-meter__manage') !== null
    ]).toEqual([true, 1, true]);
    meter.destroy();
  });

  test('submits an email before adding an isolated agy account', async () => {
    const mount = mountMeter();
    const payload = agyPayload({ save: true, switch: false, remove: false });
    const fetchMock = stubAgy({
      ...payload,
      accounts: [],
      capabilities: { ...payload.capabilities, isolated_login: true }
    });
    const meter = createUsageMeter(mount);
    await openCard(mount, 'agy');
    /** @type {HTMLButtonElement} */ (
      document.querySelector('.usage-meter__add')
    ).click();
    expect(
      fetchMock.mock.calls.find(([url]) => url === '/api/account-login')
    ).toBeUndefined();
    const form = /** @type {HTMLFormElement} */ (
      document.querySelector('form[aria-label="agy 계정 추가"]')
    );
    /** @type {HTMLInputElement} */ (form.elements.namedItem('email')).value =
      'spare@example.test';

    form.dispatchEvent(new Event('submit', { cancelable: true }));

    expect(fetchMock).toHaveBeenCalledWith(
      '/api/account-login',
      expect.objectContaining({
        body: JSON.stringify({
          provider: 'agy',
          mode: 'add',
          email: 'spare@example.test'
        })
      })
    );
    meter.destroy();
  });

  test('keeps one preparation panel through both authorizations and ignores an earlier status', async () => {
    vi.useFakeTimers();
    const mount = mountMeter();
    const base = {
      ok: true,
      mode: 'add',
      state: 'awaiting_user',
      number: null,
      needs_code: true,
      url: 'https://accounts.google.com/o/oauth2/v2/auth?state=isolated',
      preparation: {
        slot: 'new',
        email: 'new@example.test',
        isolated: 'needs_login',
        shared: 'needs_login',
        stage: 'isolated',
        action: null,
        authorization_id: 'first',
        revision: 2,
        running: true
      }
    };
    /** @type {Record<string, unknown>} */
    const actions = {
      '/api/account-login': { ok: true, login_id: 'prep' },
      '/api/account-login/prep': base
    };
    const fetch = stubAgy(
      agyPayload({ save: true, switch: true, remove: true }),
      actions
    );
    const meter = createUsageMeter(mount);
    await openCard(mount, 'agy');
    /** @type {HTMLButtonElement} */ (
      document.querySelector('.usage-meter__add')
    ).click();
    const form = /** @type {HTMLFormElement} */ (
      document.querySelector('form[aria-label="agy 계정 추가"]')
    );
    /** @type {HTMLInputElement} */ (form.elements.namedItem('email')).value =
      'new@example.test';
    form.dispatchEvent(new Event('submit', { cancelable: true }));
    await vi.advanceTimersByTimeAsync(1);
    const field = /** @type {HTMLInputElement} */ (
      document.querySelector('.usage-meter__login-input')
    );
    field.value = 'previous-stage-code';
    field.dispatchEvent(new Event('input'));
    actions['/api/account-login/prep'] = {
      ...base,
      url: 'https://accounts.google.com/o/oauth2/v2/auth?state=shared',
      preparation: {
        ...base.preparation,
        isolated: 'ready',
        stage: 'shared',
        authorization_id: 'second',
        revision: 5
      }
    };

    await vi.advanceTimersByTimeAsync(2_000);
    actions['/api/account-login/prep'] = base;
    await vi.advanceTimersByTimeAsync(2_000);

    expect(
      document.querySelector('[data-preparation-purpose="isolated"]')
        ?.textContent
    ).toContain('준비됨');
    expect(
      document.querySelector('[data-preparation-purpose="shared"]')?.textContent
    ).toContain('로그인 필요');
    expect(
      document.querySelector('.usage-meter__login-link')?.getAttribute('href')
    ).toContain('state=shared');
    expect(
      /** @type {HTMLInputElement} */ (
        document.querySelector('.usage-meter__login-input')
      ).value
    ).toBe('');

    const finished = {
      ...base,
      state: 'done',
      url: null,
      needs_code: false,
      result: {
        outcome: 'added',
        key: 'new',
        email: 'new@example.test',
        number: null
      },
      preparation: {
        ...base.preparation,
        isolated: 'ready',
        stage: null,
        authorization_id: null,
        revision: 6,
        running: false
      }
    };
    actions['/api/account-login/prep'] = finished;
    const reads = fetch.mock.calls.filter(
      ([url]) => url === '/api/agy-usage'
    ).length;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(document.querySelector('.usage-meter__login')).not.toBeNull();
    expect(
      fetch.mock.calls.filter(([url]) => url === '/api/agy-usage')
    ).toHaveLength(reads);

    actions['/api/account-login/prep'] = {
      ...finished,
      preparation: { ...finished.preparation, shared: 'ready', revision: 7 }
    };
    await vi.advanceTimersByTimeAsync(2_000);
    expect(document.querySelector('.usage-meter__login')).toBeNull();
    expect(
      fetch.mock.calls.filter(([url]) => url === '/api/agy-usage').length
    ).toBeGreaterThan(reads);
    expect(
      fetch.mock.calls.some(([url]) => url === '/api/agy-account/switch')
    ).toBe(false);
    meter.destroy();
  });

  test.each(['code', 'cancel'])(
    'keeps the current approval available after losing a %s request',
    async (action) => {
      vi.useFakeTimers();
      const mount = mountMeter();
      const url = 'https://accounts.google.com/o/oauth2/v2/auth?state=shared';
      const fetch = stubAgy(
        agyPayload({ save: true, switch: true, remove: true }),
        {
          '/api/account-login': { ok: true, login_id: 'prep' },
          '/api/account-login/prep': {
            ok: true,
            state: 'awaiting_user',
            url,
            needs_code: true,
            preparation: {
              slot: 'new',
              email: 'new@example.test',
              isolated: 'ready',
              shared: 'needs_login',
              stage: 'shared',
              action: null,
              authorization_id: 'shared-request',
              revision: 2,
              running: true
            }
          }
        }
      );
      const meter = createUsageMeter(mount);
      await openCard(mount, 'agy');
      /** @type {HTMLButtonElement} */ (
        document.querySelector('.usage-meter__add')
      ).click();
      const form = /** @type {HTMLFormElement} */ (
        document.querySelector('form[aria-label="agy 계정 추가"]')
      );
      /** @type {HTMLInputElement} */ (form.elements.namedItem('email')).value =
        'new@example.test';
      form.dispatchEvent(new Event('submit', { cancelable: true }));
      await vi.advanceTimersByTimeAsync(1);
      const input = /** @type {HTMLInputElement} */ (
        document.querySelector('.usage-meter__login-input')
      );

      fetch.mockRejectedValueOnce(new Error('request was lost'));
      if (action === 'code') {
        input.value = 'fake-shared-code';
        input.dispatchEvent(new Event('input'));
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
      } else {
        /** @type {HTMLButtonElement} */ (
          document.querySelector('.usage-meter__login-cancel')
        ).click();
      }
      await vi.advanceTimersByTimeAsync(2_000);

      expect(
        document.querySelector('.usage-meter__login-link')?.getAttribute('href')
      ).toBe(url);
      expect(input.value).toBe('');
      meter.destroy();
    }
  );

  test.each(['code', 'cancel', 'pagehide'])(
    'removes agy authorization from the DOM while %s waits for the server',
    async (action) => {
      const { meter } = await openAgyPreparation({
        state: 'awaiting_user',
        action: null,
        running: true,
        phase: 'awaiting_user'
      });
      const fetch = vi.mocked(globalThis.fetch);
      let confirmRequest = () => {};
      fetch.mockReturnValueOnce(
        new Promise((resolve) => {
          confirmRequest = () =>
            resolve(
              /** @type {Response} */ ({
                ok: true,
                json: async () => ({ ok: true })
              })
            );
        })
      );
      const input = /** @type {HTMLInputElement} */ (
        document.querySelector('.usage-meter__login-input')
      );
      input.value = 'fake-entered-code';
      input.dispatchEvent(new Event('input'));

      if (action === 'code') {
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter' }));
      } else if (action === 'cancel') {
        /** @type {HTMLButtonElement} */ (
          document.querySelector('.usage-meter__login-cancel')
        ).click();
      } else {
        window.dispatchEvent(new Event('pagehide'));
      }

      expect(document.querySelector('.usage-meter__login-link')).toBeNull();
      expect(document.querySelector('.usage-meter__login-input')).toBeNull();
      expect(input.value).toBe('');
      await vi.advanceTimersByTimeAsync(2_000);
      expect(document.querySelector('.usage-meter__login-link')).toBeNull();
      confirmRequest();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(document.querySelector('.usage-meter__login-link')).toBeNull();
      meter.destroy();
    }
  );

  test('waits for a new status after a lost request before restoring authorization', async () => {
    const { meter, status } = await openAgyPreparation({
      state: 'awaiting_user',
      action: null,
      running: true,
      phase: 'awaiting_user'
    });
    const fetch = vi.mocked(globalThis.fetch);
    let completeOldPoll = () => {};
    fetch.mockReturnValueOnce(
      new Promise((resolve) => {
        completeOldPoll = () =>
          resolve(
            /** @type {Response} */ ({ ok: true, json: async () => status })
          );
      })
    );
    await vi.advanceTimersByTimeAsync(2_000);
    fetch.mockRejectedValueOnce(new Error('request was lost'));
    /** @type {HTMLButtonElement} */ (
      document.querySelector('.usage-meter__login-cancel')
    ).click();
    await vi.advanceTimersByTimeAsync(1);

    completeOldPoll();
    await vi.advanceTimersByTimeAsync(1);

    expect(document.querySelector('.usage-meter__login-link')).toBeNull();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(
      document.querySelector('.usage-meter__login-link')?.getAttribute('href')
    ).toBe(status.url);
    expect(document.querySelector('.usage-meter__login-input')).toMatchObject({
      value: ''
    });
    meter.destroy();
  });

  test.each(['cancelled', 'failed'])(
    'refreshes a stale pending active list once when restoration ends as %s',
    async (state) => {
      const { meter, status, actions } = await openAgyPreparation({
        state: 'verifying',
        action: 'wait',
        running: true,
        phase: 'restoring',
        fresh: {
          active_state: 'pending',
          accounts: [],
          capabilities: { save: true }
        }
      });
      const fetch = vi.mocked(globalThis.fetch);
      const refreshes = () =>
        fetch.mock.calls.filter(([url]) => url === '/api/agy-usage?fresh=1')
          .length;
      const initial_reads = refreshes();
      actions['/api/agy-usage?fresh=1'] = {
        active_state: 'signed_out',
        accounts: [],
        capabilities: { save: true }
      };
      actions['/api/account-login/prep'] = {
        ...status,
        state,
        preparation_phase: null,
        preparation: {
          ...status.preparation,
          action: 'retry',
          running: false,
          revision: 6
        }
      };

      await vi.advanceTimersByTimeAsync(6_000);

      expect(
        document.querySelector('.usage-meter__section')?.textContent
      ).toContain('공용 로그인 · 로그아웃');
      expect(refreshes()).toBe(initial_reads + 1);
      meter.destroy();
    }
  );

  test('rechecks restoration using the latest status after recovery stops running', async () => {
    const { meter, status, actions } = await openAgyPreparation({
      state: 'verifying',
      action: 'wait',
      error: 'restore_pending',
      running: true
    });
    expect(
      document.querySelector('.usage-meter__login-wait')?.textContent
    ).toContain('복구나 다른 계정 준비가 끝나면');
    const retry = /** @type {HTMLButtonElement} */ (
      document.querySelector('.usage-meter__login-retry')
    );
    expect(retry.disabled).toBe(true);
    actions['/api/account-login/prep'] = {
      ...status,
      preparation: { ...status.preparation, revision: 6, running: false }
    };
    await vi.advanceTimersByTimeAsync(2_000);

    retry.click();
    await vi.advanceTimersByTimeAsync(1);

    expect(preparationFollowupRequests()).toEqual([
      {
        provider: 'agy',
        login_id: 'prep',
        revision: 6,
        action: 'retry'
      }
    ]);
    meter.destroy();
  });

  test('shows a delayed start on the same revision without opening code input', async () => {
    const { meter, status, actions } = await openAgyPreparation({
      state: 'starting',
      action: null,
      running: true,
      phase: 'starting'
    });
    actions['/api/account-login/prep'] = {
      ...status,
      preparation_elapsed_seconds: 10
    };

    await vi.advanceTimersByTimeAsync(2_000);

    expect(
      document.querySelector('.usage-meter__login-wait')?.textContent
    ).toContain('지연');
    expect(document.querySelector('.usage-meter__login-input')).toBeNull();
    expect(document.querySelector('.usage-meter__login-cancel')).toMatchObject({
      disabled: false
    });
    meter.destroy();
  });

  test.each([
    {
      state: 'failed',
      error: 'account_mismatch',
      hint: '이메일과 로그인한 계정이 다릅니다'
    },
    {
      state: 'failed',
      error: 'login_code_expired',
      hint: '유효 시간이 지났습니다'
    },
    {
      state: 'failed',
      error: 'login_code_rejected',
      hint: '인증 코드를 거절했습니다'
    },
    {
      state: 'failed',
      error: 'login_start_timeout',
      hint: '시간이 초과되었습니다'
    },
    {
      state: 'failed',
      error: 'login_prompt_unsupported',
      hint: '지원 버전을 확인하세요'
    },
    {
      state: 'failed',
      error: 'login_store_mismatch',
      hint: '저장을 다시 시도하세요'
    },
    { state: 'failed', error: 'shared_check_failed', hint: '사본을 다시 확인' },
    {
      state: 'failed',
      error: 'login_unverified',
      hint: '준비 상태를 다시 확인'
    },
    { state: 'cancelled', error: undefined, hint: '인증이 취소되었습니다' },
    { state: 'expired', error: undefined, hint: '인증 시간이 지났습니다' }
  ])(
    'offers a retry while a $state preparation remains open',
    async ({ state, error, hint }) => {
      const { meter } = await openAgyPreparation({
        state,
        error,
        action: 'retry'
      });
      const panel = document.querySelector(`[data-login-state="${state}"]`);
      expect(panel?.textContent).toContain(hint);

      const retry = /** @type {HTMLButtonElement | null | undefined} */ (
        panel?.querySelector('.usage-meter__login-retry')
      );
      retry?.click();
      await vi.advanceTimersByTimeAsync(1);

      expect(preparationFollowupRequests()).toEqual([
        {
          provider: 'agy',
          login_id: 'prep',
          revision: 5,
          action: 'retry'
        }
      ]);
      meter.destroy();
    }
  );

  test.each(['failed', 'cancelled'])(
    'closes a %s preparation without refreshing as a completed login',
    async (state) => {
      const { meter } = await openAgyPreparation({ state, action: 'retry' });
      const close = /** @type {HTMLButtonElement} */ (
        document.querySelector('.usage-meter__login-cancel')
      );
      expect(close.textContent?.trim()).toBe('닫기');
      const fetchMock = vi.mocked(globalThis.fetch);
      const requests = fetchMock.mock.calls.length;

      close.click();
      await vi.advanceTimersByTimeAsync(1);

      expect(document.querySelector('.usage-meter__login')).toBeNull();
      expect(fetchMock.mock.calls).toHaveLength(requests);
      expect(
        document.querySelector('.usage-meter__account-message--ok')
      ).toBeNull();
      meter.destroy();
    }
  );

  test.each([
    { label: '계정 지정 실행 재인증', purpose: 'isolated' },
    { label: '공용 전환 재인증', purpose: 'shared' }
  ])(
    'posts only the selected $purpose reauthorization',
    async ({ label, purpose }) => {
      const { meter } = await openAgyPreparation({
        state: 'starting',
        action: 'choose'
      });
      const buttons = document.querySelectorAll('.usage-meter__login button');
      const choose = /** @type {HTMLButtonElement} */ (
        Array.from(buttons).find(
          (button) => button.textContent?.trim() === label
        )
      );

      choose.click();
      await vi.advanceTimersByTimeAsync(1);

      expect(preparationFollowupRequests()).toEqual([
        {
          provider: 'agy',
          login_id: 'prep',
          revision: 5,
          action: purpose
        }
      ]);
      meter.destroy();
    }
  );

  test('restarts a lost preparation on the same account after its row moves', async () => {
    vi.useFakeTimers();
    const mount = mountMeter();
    const base = agyPayload({ save: true, switch: true, remove: true });
    const target = {
      ...base.accounts[1],
      key: 'spare',
      alias: 'spare',
      email: 'Spare@Gmail.Test'
    };
    const payload = {
      ...base,
      capabilities: { ...base.capabilities, provision: true },
      accounts: [base.accounts[0], target]
    };
    /** @type {Record<string, unknown>} */
    const actions = {
      '/api/account-login': { ok: true, login_id: 'old' },
      '/api/account-login/old': { ok: false, error: 'login_not_found' },
      '/api/account-login/fresh': {
        ok: true,
        state: 'starting',
        preparation: {
          slot: 'spare',
          email: 'spare@gmail.test',
          isolated: 'ready',
          shared: 'unverified',
          stage: null,
          action: null,
          authorization_id: null,
          revision: 1,
          running: true
        }
      }
    };
    const fetchMock = stubAgy(payload, actions);
    const meter = createUsageMeter(mount);
    await openCard(mount, 'agy');
    toggleAgyManage();
    const row = document.querySelector('[title="Spare@Gmail.Test"]');
    const relogin = /** @type {HTMLButtonElement | null | undefined} */ (
      row
        ?.closest('.usage-meter__account')
        ?.querySelector('.usage-meter__relogin')
    );
    relogin?.click();
    await vi.advanceTimersByTimeAsync(1);
    expect(
      document.querySelector('.usage-meter__login')?.textContent
    ).toContain('연결이 끊겼습니다');
    const refreshed_accounts = [
      base.accounts[0],
      { ...target, key: 'other', alias: 'other', email: 'other@gmail.test' },
      { ...target, number: 3, email: 'sPARE@gmail.TEST' }
    ];
    payload.accounts = refreshed_accounts;
    actions['/api/account-login'] = { ok: true, login_id: 'fresh' };
    const before_retry = fetchMock.mock.calls.length;

    /** @type {HTMLButtonElement} */ (
      document.querySelector('.usage-meter__login-retry')
    ).click();
    await vi.advanceTimersByTimeAsync(1);

    const calls = vi.mocked(globalThis.fetch).mock.calls.slice(before_retry);
    expect(
      calls
        .map(([url]) => url)
        .filter((url) =>
          [
            '/api/agy-usage',
            '/api/account-login',
            '/api/account-login/fresh'
          ].includes(String(url))
        )
    ).toEqual([
      '/api/agy-usage',
      '/api/account-login',
      '/api/account-login/fresh'
    ]);
    expect(preparationFollowupRequests()).toEqual([
      {
        provider: 'agy',
        mode: 'relogin',
        number: 3,
        key: 'spare',
        prepare: true,
        email: 'spare@gmail.test'
      }
    ]);
    meter.destroy();
  });

  test('hides add, switch and manage when no agy action is available', async () => {
    const mount = mountMeter();
    const payload = agyPayload({ save: false, switch: false, remove: false });
    stubAgy({ ...payload, accounts: [payload.accounts[1]] });
    const meter = createUsageMeter(mount);

    await openCard(mount, 'agy');

    expect([
      document.querySelector('.usage-meter__add'),
      document.querySelector('.usage-meter__switch'),
      document.querySelector('.usage-meter__manage')
    ]).toEqual([null, null, null]);
    meter.destroy();
  });

  function agyPolicyPayload() {
    const payload = agyPayload({ save: true, switch: true, remove: true });
    return {
      ...payload,
      accounts: [
        {
          ...accountRow({ email: 'legacy', alias: 'legacy' }),
          key: 'legacy'
        },
        {
          ...payload.accounts[0],
          number: 2,
          key: 'main',
          alias: 'main',
          policy_email: 'main@gmail.test'
        },
        {
          ...payload.accounts[1],
          number: 3,
          key: 'spare',
          alias: 'spare',
          email: 'Spare@Gmail.Test',
          policy_email: 'spare@gmail.test'
        }
      ]
    };
  }

  function agyDefaultStore() {
    const store = createLimitPolicySettingsStore();
    const entry = { auto_switch: false, accounts: [], default_account: null };
    store.set({
      revision: 5,
      runners: {
        claude: entry,
        codex: entry,
        agy: {
          ...entry,
          accounts: ['main@gmail.test'],
          default_account: 'spare@gmail.test'
        }
      }
    });
    return store;
  }

  test('orders and names agy defaults by policy email and skips unidentifiable rows', async () => {
    const mount = mountMeter();
    stubAgy(agyPolicyPayload());
    const store = agyDefaultStore();
    const meter = createUsageMeter(mount, {
      limitPolicy: { store, transport: vi.fn() }
    });

    await openCard(mount, 'agy');

    expect(
      Array.from(document.querySelectorAll('.usage-meter__account'), (row) => [
        row.querySelector('.usage-meter__account-label')?.textContent?.trim(),
        row.querySelector('.usage-meter__default')?.textContent?.trim()
      ])
    ).toEqual([
      ['Spare@Gmail.Test (spare)', '★'],
      ['main@gmail.test (main)', '☆'],
      ['legacy (legacy)', undefined]
    ]);
    expect(
      document.querySelector('[data-limit-policy-line="agy"]')?.textContent
    ).toContain('default Spare@Gmail.Test (spare)');
    meter.destroy();
  });

  function isolatedSettings() {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-meter-'));
    onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
    return () =>
      createServerStore({ filePath: () => path.join(dir, 'settings.json') });
  }

  test.each([
    [null, 'spare@gmail.test'],
    ['main@gmail.test', 'spare@gmail.test'],
    ['spare@gmail.test', null]
  ])(
    'persists the agy star change from %s to %s without switching',
    async (previous, next) => {
      const mount = mountMeter();
      const fetchMock = stubAgy(agyPolicyPayload());
      const readSettings = isolatedSettings();
      const settings = readSettings();
      const initial = {
        auto_switch: true,
        accounts: ['main@gmail.test'],
        default_account: previous
      };
      settings.set({ expected_revision: 0, runners: { agy: initial } });
      const store = createLimitPolicySettingsStore();
      store.set(settings.snapshot());
      const transport = vi.fn(async (_type, patch) => settings.set(patch));
      const meter = createUsageMeter(mount, {
        limitPolicy: { store, transport }
      });
      await openCard(mount, 'agy');

      star('spare@gmail.test').click();
      await vi.waitFor(() =>
        expect(star('spare@gmail.test').disabled).toBe(false)
      );

      expect(transport.mock.calls).toEqual([
        [
          'limit-policy-settings-set',
          {
            expected_revision: 1,
            runners: { agy: { default_account: next } }
          }
        ]
      ]);
      expect(store.get()?.runners.agy).toMatchObject({
        ...initial,
        default_account: next
      });
      meter.destroy();
      const reloaded = createLimitPolicySettingsStore();
      reloaded.set(readSettings().snapshot());
      const refreshed = createUsageMeter(mount, {
        limitPolicy: { store: reloaded, transport }
      });
      await openCard(mount, 'agy');
      expect(star('spare@gmail.test').getAttribute('aria-pressed')).toBe(
        String(next !== null)
      );
      expect(star('main@gmail.test').getAttribute('aria-pressed')).toBe(
        'false'
      );
      expect(
        fetchMock.mock.calls.filter(([url]) => url === AGY.switch_endpoint)
      ).toHaveLength(0);
      refreshed.destroy();
    }
  );

  test('restores the latest agy star without resending a conflicted change', async () => {
    const mount = mountMeter();
    const fetchMock = stubAgy(agyPolicyPayload());
    const readSettings = isolatedSettings();
    const settings = readSettings();
    const store = createLimitPolicySettingsStore();
    store.set(settings.snapshot());
    const transport = vi.fn(async (_type, patch) => settings.set(patch));
    const toast = vi.fn();
    const meter = createUsageMeter(mount, {
      limitPolicy: { store, transport, toast }
    });
    await openCard(mount, 'agy');
    settings.set({
      expected_revision: 0,
      runners: { agy: { default_account: 'main@gmail.test' } }
    });

    star('spare@gmail.test').click();
    await vi.waitFor(() => expect(toast).toHaveBeenCalledTimes(1));

    expect(transport).toHaveBeenCalledTimes(1);
    expect(store.get()?.revision).toBe(1);
    expect(star('main@gmail.test').textContent?.trim()).toBe('★');
    expect(star('spare@gmail.test').textContent?.trim()).toBe('☆');
    expect(
      fetchMock.mock.calls.filter(([url]) => url === AGY.switch_endpoint)
    ).toHaveLength(0);
    meter.destroy();
  });

  test('posts the slot key with the original number when switching the reordered agy default', async () => {
    const mount = mountMeter();
    const fetchMock = stubAgy(agyPolicyPayload());
    const meter = createUsageMeter(mount, {
      limitPolicy: { store: agyDefaultStore(), transport: vi.fn() }
    });
    await openCard(mount, 'agy');

    /** @type {HTMLButtonElement} */ (
      document.querySelector('.usage-meter__switch')
    ).click();
    await vi.waitFor(() =>
      expect(
        fetchMock.mock.calls.filter(
          (call) => call[0] === '/api/agy-account/switch'
        )
      ).toHaveLength(1)
    );

    expect(fetchMock).toHaveBeenCalledWith(
      '/api/agy-account/switch',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ number: 3, key: 'spare' })
      })
    );
    meter.destroy();
  });

  test('keeps addition and recovery reachable on an empty pending agy list', async () => {
    const mount = mountMeter();
    const fetchMock = stubAgy({
      available: false,
      active_state: 'pending',
      accounts: [],
      capabilities: { save: true, provision: true }
    });
    const meter = createUsageMeter(mount);
    await openCard(mount, 'agy');

    const recheck = Array.from(document.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === '다시 확인'
    );
    recheck?.click();

    expect(document.querySelector('.usage-meter__add')).not.toBeNull();
    expect(document.querySelector('.usage-meter__account--active')).toBeNull();
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/agy-usage?fresh=1',
      expect.anything()
    );
    meter.destroy();
  });

  test('asks to recheck agy when a successful switch response disagrees with the fresh list', async () => {
    const mount = mountMeter();
    const base = agyPayload({ save: true, switch: true, remove: true });
    const payload = {
      ...base,
      active_state: 'saved',
      accounts: [
        { ...base.accounts[0], key: 'main' },
        { ...base.accounts[1], key: 'spare' }
      ]
    };
    const fetchMock = stubAgy(payload, {
      '/api/agy-account/switch': {
        ok: true,
        active: payload.accounts[1].key,
        account: 'spare@gmail.test'
      }
    });
    const meter = createUsageMeter(mount);
    await openCard(mount, 'agy');

    /** @type {HTMLButtonElement} */ (
      document.querySelector('.usage-meter__switch')
    ).click();

    await vi.waitFor(() =>
      expect(
        document.querySelector('.usage-meter__section-message')?.textContent
      ).toContain('활성 계정을 다시 확인')
    );
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/agy-usage?fresh=1',
      expect.anything()
    );
    meter.destroy();
  });

  test.each([
    ['switch', 'restore_pending', 'agy-auth restore --owner <표지>'],
    ['remove', 'restore_pending', 'agy-auth restore --owner <표지>'],
    ['switch', 'switch_failed', '전환 실패 — switch_failed'],
    ['remove', 'busy', '삭제 실패 — busy']
  ])(
    'shows the agy %s refusal for %s on the account row',
    async (action, error, expected) => {
      const mount = mountMeter();
      stubAgy(agyPayload({ save: true, switch: true, remove: true }), {
        [`/api/agy-account/${action}`]: { ok: false, error }
      });
      const meter = createUsageMeter(mount);

      try {
        await openCard(mount, 'agy');
        if (action === 'remove') {
          /** @type {HTMLButtonElement} */ (
            document.querySelector('.usage-meter__manage')
          ).click();
        }
        /** @type {HTMLButtonElement} */ (
          document.querySelector(`.usage-meter__${action}`)
        ).click();

        await vi.waitFor(() =>
          expect(
            document.querySelector('.usage-meter__account-message--error')
              ?.textContent
          ).toContain(expected)
        );
      } finally {
        meter.destroy();
      }
    }
  );

  function toggleAgyManage() {
    /** @type {HTMLButtonElement} */ (
      document.querySelector('.usage-meter__manage')
    ).click();
  }

  test('keeps agy login notices but offers relogin only during management on mobile', async () => {
    vi.stubGlobal('innerWidth', 390);
    const mount = mountMeter();
    const payload = agyPayload({ save: true, switch: true, remove: true });
    stubAgy({
      ...payload,
      accounts: [
        {
          ...payload.accounts[0],
          key: 'main',
          alias: 'main',
          loginExpiresAt: new Date(Date.now() + 3600_000).toISOString()
        },
        {
          ...payload.accounts[1],
          key: 'spare',
          alias: 'spare',
          isolated: true,
          status: 'token_expired'
        },
        {
          ...accountRow({ number: 3, email: 'third@gmail.test' }),
          key: 'third',
          alias: 'third',
          isolated: false
        }
      ]
    });
    const meter = createUsageMeter(mount);
    await openCard(mount, 'agy');
    function rowState() {
      return Array.from(
        document.querySelectorAll('.usage-meter__account'),
        (row) => [
          row.querySelectorAll('.usage-meter__relogin').length,
          row.querySelector('.usage-meter__account-status')?.textContent?.trim()
        ]
      );
    }

    const before = rowState();
    toggleAgyManage();
    const during = rowState();
    toggleAgyManage();

    const notices = [
      expect.stringContaining('로그인 만료'),
      '토큰 만료',
      '재로그인 필요'
    ];
    expect(before).toEqual(notices.map((notice) => [0, notice]));
    expect(during).toEqual(notices.map((notice) => [1, notice]));
    expect(rowState()).toEqual(before);
    meter.destroy();
  });

  test('allows managed active agy relogin even without remove or restore', async () => {
    const mount = mountMeter();
    const payload = agyPayload({ save: false, switch: false, remove: false });
    const fetchMock = stubAgy(payload);
    const meter = createUsageMeter(mount);
    await openCard(mount, 'agy');

    toggleAgyManage();
    /** @type {HTMLButtonElement} */ (
      document.querySelector('.usage-meter__relogin')
    ).click();

    expect(document.querySelector('.usage-meter__remove')).toBeNull();
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/account-login',
      expect.objectContaining({
        body: expect.stringContaining('"active":true')
      })
    );
    meter.destroy();
  });

  test.each([true, false])(
    'offers a managed inactive agy relogin with restore=%s',
    async (restore) => {
      const mount = mountMeter();
      stubAgy(agyPayload({ save: true, switch: true, remove: true, restore }));
      const meter = createUsageMeter(mount);
      await openCard(mount, 'agy');

      toggleAgyManage();

      const rows = Array.from(
        document.querySelectorAll('.usage-meter__account')
      );
      expect(
        rows.map((row) => row.querySelectorAll('.usage-meter__relogin').length)
      ).toEqual([1, Number(restore)]);
      meter.destroy();
    }
  );

  test('explains why an add stopped before logout', () => {
    expect(
      loginFailureText(AGY, { error: 'active_account_mismatch' })
    ).toContain('활성 슬롯');
  });

  test('says why an agy credential change was refused', () => {
    const body = { error: 'busy' };

    const sentence = loginFailureText(AGY, body);

    expect(sentence).toBe(
      '로그인 실패 — agy 실행·대화 창이 있거나 계정 변경 중 — 끝난 뒤 다시 시도'
    );
  });

  /**
   * Open the agy card at 09:00 on December 22 with one Worker state on the
   * spare slot's row.
   *
   * @param {{ isolated_login?: boolean, worker?: unknown }} [options]
   */
  async function openAgyWorkerCard({ isolated_login = true, worker } = {}) {
    vi.useFakeTimers({
      toFake: ['Date'],
      now: new Date(2026, 11, 22, 9, 0)
    });
    const mount = mountMeter();
    const payload = agyPayload({ save: true, switch: true, remove: true });
    stubAgy({
      ...payload,
      capabilities: { ...payload.capabilities, isolated_login },
      accounts: [payload.accounts[0], { ...payload.accounts[1], worker }]
    });
    const meter = createUsageMeter(mount);
    await openCard(mount, 'agy');
    return meter;
  }

  /** The status lines under each account row, in row order. */
  function accountLines() {
    return Array.from(document.querySelectorAll('.usage-meter__account')).map(
      (row) =>
        Array.from(row.querySelectorAll('.usage-meter__account-message')).map(
          (line) => line.textContent?.trim()
        )
    );
  }

  test('draws each Worker hold of an agy account with its next check', async () => {
    const model = 'gemini-4-neon-high';
    const meter = await openAgyWorkerCard({
      worker: {
        holds: [
          {
            kind: 'usage_limit',
            model,
            resets_at: new Date(2026, 11, 22, 14, 5).getTime(),
            next_probe_at: new Date(2026, 11, 22, 9, 30).getTime()
          },
          {
            kind: 'outage',
            model,
            resets_at: new Date(2026, 11, 13, 1, 44).getTime(),
            next_probe_at: new Date(2026, 11, 23, 1, 30).getTime()
          },
          { kind: 'credential', model, resets_at: null, next_probe_at: null }
        ],
        pinned_runs: 0
      }
    });

    expect(accountLines()).toEqual([
      [],
      [
        'Worker 보류 · gemini-4-neon-high · 14:05 이후 확인',
        'Worker 보류(장애) · gemini-4-neon-high · Dec 23 01:30 이후 확인',
        'Worker 보류(로그인) · gemini-4-neon-high · 확인 대기'
      ]
    ]);
    meter.destroy();
  });

  test('draws how many Worker runs use an agy account', async () => {
    const meter = await openAgyWorkerCard({
      worker: { holds: [], pinned_runs: 2 }
    });

    expect(accountLines()).toEqual([[], ['Worker 실행 2건이 이 계정 사용 중']]);
    meter.destroy();
  });

  test.each([undefined, { holds: [], pinned_runs: 0 }, { holds: 'none' }])(
    'draws no Worker line for a Worker state of %j',
    async (worker) => {
      const meter = await openAgyWorkerCard({ worker });

      expect(accountLines()).toEqual([[], []]);
      meter.destroy();
    }
  );

  test.each([
    [true, '머신 로그인'],
    [false, 'active']
  ])(
    'tags the agy machine login with isolated runs %s as %s',
    async (isolated_login, tag) => {
      const meter = await openAgyWorkerCard({ isolated_login });

      expect(
        Array.from(
          document.querySelectorAll('.usage-meter__account-tag'),
          (node) => node.textContent
        )
      ).toEqual([tag]);
      meter.destroy();
    }
  );

  test.each([
    [
      true,
      '전환은 머신 로그인만 바꿉니다. 저장소에서 계정을 지정한 Worker 실행은 그 계정에 고정됩니다.'
    ],
    [false, '전환은 새로 시작하는 세션부터 적용됩니다.']
  ])(
    'says what an agy switch changes with isolated runs %s',
    async (isolated_login, note) => {
      const meter = await openAgyWorkerCard({ isolated_login });

      expect(document.querySelector('.usage-meter__note')?.textContent).toBe(
        note
      );
      meter.destroy();
    }
  );
});

test.each(['Claude', 'Codex'])(
  'keeps the %s active tag and switch note beside isolated agy logins',
  async (label) => {
    const mount = mountMeter();
    const payload = {
      available: false,
      accounts: [
        {
          ...accountRow({ active: true }),
          worker: { holds: [], pinned_runs: 3 }
        }
      ]
    };
    stubProviders(payload, payload);
    const meter = createUsageMeter(mount);

    await openCard(mount, label);

    expect(
      document.querySelector('.usage-meter__account-tag--active')?.textContent
    ).toBe('active');
    expect(document.querySelector('.usage-meter__note')?.textContent).toBe(
      '전환은 새로 시작하는 세션부터 적용됩니다.'
    );
    expect(document.querySelector('.usage-meter__account-message')).toBeNull();
    meter.destroy();
  }
);

test('shows a fast provider while agy hangs, then aborts agy at its deadline', async () => {
  vi.useFakeTimers();
  const mount = document.createElement('div');
  document.body.append(mount);
  const stalled = new Promise(() => {});
  /** @type {AbortSignal|undefined} */
  let signal;
  vi.stubGlobal(
    'fetch',
    vi.fn((/** @type {string} */ url, /** @type {RequestInit} */ options) => {
      if (url === '/api/agy-usage') {
        signal = options.signal ?? undefined;
        return stalled;
      }
      return Promise.resolve({
        ok: true,
        json: () =>
          Promise.resolve(
            url === '/api/claude-usage'
              ? usageResponse([
                  {
                    key: '5h',
                    pct: 23,
                    resetsAt: new Date(Date.now() + 60_000).toISOString()
                  }
                ])
              : { available: false, accounts: [] }
          )
      });
    })
  );

  const meter = createUsageMeter(mount);
  try {
    await vi.advanceTimersByTimeAsync(1);
    expect(mount.querySelector('.usage-meter__window')).not.toBeNull();
    expect(mount.textContent).toContain('불러오는 중');

    await vi.advanceTimersByTimeAsync(11_999);
    expect(/** @type {AbortSignal|undefined} */ (signal)?.aborted).toBe(true);
    expect(mount.textContent).toContain('조회 실패 · 재시도 중');
  } finally {
    meter.destroy();
  }
});

test('retries just Claude after a first error and displays its recovery', async () => {
  vi.useFakeTimers();
  const mount = document.createElement('div');
  document.body.append(mount);
  const fetch_mock = vi.fn(
    /** @type {(url: string) => Promise<{ ok: boolean, json: () => Promise<unknown> }>} */
    (
      (url) =>
        Promise.resolve({
          ok: true,
          json: () => Promise.resolve({ available: false, accounts: [], url })
        })
    )
  );
  fetch_mock.mockRejectedValueOnce(new Error('temporary'));
  fetch_mock.mockImplementationOnce(async () => ({
    ok: true,
    json: async () => ({ available: false, accounts: [] })
  }));
  vi.stubGlobal('fetch', fetch_mock);
  const meter = createUsageMeter(mount);

  try {
    await vi.advanceTimersByTimeAsync(1);
    expect(mount.textContent).toContain('조회 실패 · 재시도 중');
    await vi.advanceTimersByTimeAsync(4_999);

    expect(fetch_mock.mock.calls.map(([url]) => url)).toEqual([
      '/api/claude-usage',
      '/api/codex-usage',
      '/api/agy-usage',
      '/api/claude-usage'
    ]);
    expect(mount.hidden).toBe(true);
  } finally {
    meter.destroy();
  }
});

test('returns to the normal poll after two failed retries', async () => {
  vi.useFakeTimers();
  const mount = document.createElement('div');
  document.body.append(mount);
  const fetch_mock = vi.fn((/** @type {string} */ url) =>
    url === '/api/claude-usage'
      ? Promise.reject(new Error('offline'))
      : Promise.resolve({
          ok: true,
          json: async () => ({ available: false, accounts: [] })
        })
  );
  vi.stubGlobal('fetch', fetch_mock);
  const meter = createUsageMeter(mount);

  try {
    await vi.advanceTimersByTimeAsync(15_001);
    expect(mount.textContent).toContain('조회 실패');
    expect(mount.textContent).not.toContain('재시도 중');
    await vi.advanceTimersByTimeAsync(44_998);

    expect(
      fetch_mock.mock.calls.filter(([url]) => url === '/api/claude-usage')
    ).toHaveLength(3);
  } finally {
    meter.destroy();
  }
});
