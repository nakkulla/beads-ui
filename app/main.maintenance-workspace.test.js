import { afterEach, expect, test, vi } from 'vitest';
import { bootstrap } from './main.js';
import { parseView } from './router.js';

vi.mock('./ws.js', () => ({
  createWsClient: () => ({
    /**
     * @param {string} type
     * @param {{path:string}} payload
     */
    async send(type, payload) {
      if (type === 'list-workspaces') {
        return {
          workspaces: ['/repo-a', '/repo-b'].map((path) => ({
            path,
            database: path + '/.beads/ui.db'
          })),
          current: { root_dir: '/repo-a', db_path: '/repo-a/.beads/ui.db' }
        };
      }
      if (type === 'set-workspace') {
        return {
          changed: true,
          workspace: {
            root_dir: payload.path,
            db_path: payload.path + '/.beads/ui.db'
          }
        };
      }
      return null;
    },
    on() {
      return () => {};
    },
    close() {},
    getState() {
      return 'open';
    }
  })
}));

afterEach(() => {
  window.location.hash = '#/worker';
  window.dispatchEvent(new HashChangeEvent('hashchange'));
  window.localStorage.clear();
  vi.unstubAllGlobals();
});

test('keeps the global maintenance report when the header switches workspaces', async () => {
  window.location.hash = '#/maintenance';
  document.body.innerHTML =
    '<header><div id="workspace-picker"></div></header><main id="app"></main>';
  const report_url = '/api/maintenance/report';
  const fetcher = vi.fn(async (/** @type {string} */ url) =>
    Response.json(
      url === report_url
        ? {
            state: 'ok',
            report: {
              schema_version: 1,
              pending_approvals: [
                {
                  item: 'dotfiles-example#2',
                  kind: '권한 변경',
                  plain: '권한 확인',
                  days: 1
                }
              ]
            }
          }
        : {}
    )
  );
  vi.stubGlobal('fetch', fetcher);
  bootstrap(/** @type {HTMLElement} */ (document.getElementById('app')));
  const maintenance_root = /** @type {HTMLElement} */ (
    document.getElementById('maintenance-root')
  );
  await vi.waitFor(() =>
    expect(maintenance_root.textContent).toContain('dotfiles-example#2')
  );
  const picker = /** @type {HTMLSelectElement} */ (
    document.querySelector('#workspace-picker select')
  );
  expect(picker.value).toBe('/repo-a');
  fetcher.mockClear();

  picker.value = '/repo-b';
  picker.dispatchEvent(new Event('change'));
  await vi.waitFor(() =>
    expect(window.localStorage.getItem('beads-ui.workspace')).toBe('/repo-b')
  );
  document.dispatchEvent(new Event('visibilitychange'));

  expect(maintenance_root.hidden).toBe(false);
  expect(parseView(window.location.hash)).toBe('maintenance');
  expect(maintenance_root.textContent).toContain('dotfiles-example#2');
  expect(fetcher).toHaveBeenCalledWith(report_url);
});
