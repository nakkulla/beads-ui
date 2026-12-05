import { describe, expect, test, vi } from 'vitest';
import { bootstrap } from './main.js';

/** Every ws op the shell sent, in order. */
const sent = /** @type {string[]} */ ([]);

vi.mock('./ws.js', () => ({
  createWsClient: () => ({
    /**
     * @param {string} type
     */
    async send(type) {
      sent.push(type);
      return null;
    },
    on() {
      return () => {};
    },
    onConnection() {},
    close() {},
    getState() {
      return 'open';
    }
  })
}));

/** Let pending microtasks and timer-0 callbacks run. */
function settle() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

describe('ADR channel lifecycle (UI-8uz7 §7)', () => {
  test('subscribes on tab entry and unsubscribes on leaving', async () => {
    window.location.hash = '#/worker';
    document.body.innerHTML = '<main id="app"></main>';
    const root = /** @type {HTMLElement} */ (document.getElementById('app'));
    bootstrap(root);
    await settle();
    sent.length = 0;

    window.location.hash = '#/adr';
    window.dispatchEvent(new HashChangeEvent('hashchange'));
    await settle();
    const after_entry = sent.slice();
    window.location.hash = '#/worker';
    window.dispatchEvent(new HashChangeEvent('hashchange'));
    await settle();

    expect(after_entry).toContain('subscribe-adr');
    expect(after_entry).not.toContain('unsubscribe-adr');
    expect(sent).toContain('unsubscribe-adr');
  });

  test('shows the ADR route only on the adr view', async () => {
    window.location.hash = '#/adr';
    document.body.innerHTML = '<main id="app"></main>';
    const root = /** @type {HTMLElement} */ (document.getElementById('app'));

    bootstrap(root);
    await settle();

    const adr_root = /** @type {HTMLElement} */ (
      document.getElementById('adr-root')
    );
    const worker_root = /** @type {HTMLElement} */ (
      document.getElementById('worker-root')
    );
    expect(adr_root.hidden).toBe(false);
    expect(worker_root.hidden).toBe(true);
  });
});

test('opens the maintenance deep link and leaves ADR hidden', async () => {
  window.location.hash = '#/maintenance';
  document.body.innerHTML = '<main id="app"></main>';
  vi.stubGlobal(
    'fetch',
    vi.fn(async () =>
      Response.json({ state: 'ok', report: { schema_version: 1 } })
    )
  );
  try {
    bootstrap(/** @type {HTMLElement} */ (document.getElementById('app')));
    await settle();

    expect(document.getElementById('maintenance-root')?.hidden).toBe(false);
    expect(document.getElementById('maintenance-root')?.textContent).toContain(
      '승인 대기'
    );
    expect(document.getElementById('adr-root')?.hidden).toBe(true);
  } finally {
    window.location.hash = '#/worker';
    window.dispatchEvent(new HashChangeEvent('hashchange'));
    vi.unstubAllGlobals();
  }
});
