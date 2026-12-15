import { createRequire } from 'node:module';
import path from 'node:path';
import { Script } from 'node:vm';
import { expect, onTestFinished, test, vi } from 'vitest';
import { buildPreview } from '../server/app-preview.js';

const { JSDOM } = createRequire(import.meta.url)('jsdom');
const assets = buildPreview(path.resolve('app'), false).then(
  ({ html, script }) => ({
    html,
    script: new Script(script.toString())
  })
);
const roots = ['/work/one', '/work/two'];
const rows = roots.map((root_dir, index) => ({
  root_dir,
  name: root_dir.slice(6),
  revision: 7,
  auto_advance: index === 0,
  auto_merge: index === 1,
  slots: 3 + index,
  serial_lane_count: 1 + index,
  applied_exec_preset: index ? null : { id: 'standard' },
  session_defaults_state: 'ready',
  session_defaults: { impl_runtime: index ? 'codex' : 'claude' },
  workspace_accounts: {
    state: 'usable',
    values: { codex_account: index ? 'account-b' : 'account-a' }
  }
}));

/** @param {string} hash */
async function openPreview(hash) {
  const { html, script } = await assets;
  const dom = new JSDOM(html, {
    runScripts: 'outside-only',
    pretendToBeVisual: true,
    url: 'https://board.test/next/?layout=detail#/' + hash
  });
  const win = /** @type {Window & typeof globalThis} */ (dom.window);
  onTestFinished(() => win.close());
  const doc = win.document;
  doc.documentElement.style.setProperty('--preview-ready', '1');
  /** @type {string[]} */
  const requests = [];
  /** @type {string[]} */
  const http = [];
  let connected = roots[0];
  let version_owner = connected;
  /** @type {number|null} */
  let queue_revision = 7;
  let finishResume = () => {};
  let closed = false;
  /** @type {unknown[]} */
  const resumed = [];
  let disconnect = () => {};
  class Socket extends win.EventTarget {
    OPEN = 1;
    readyState = 1;
    constructor() {
      super();
      disconnect = () => this.dispatchEvent(new win.Event('close'));
      win.queueMicrotask(() => this.dispatchEvent(new win.Event('open')));
    }
    /** @param {string} raw */
    send(raw) {
      const { type, id, payload } = JSON.parse(raw);
      requests.push(type);
      const root_dir = payload?.root_dir || connected;
      const row = rows[roots.indexOf(root_dir)];
      /** @param {object} envelope */
      const reply = (envelope) =>
        this.dispatchEvent(
          new win.MessageEvent('message', { data: JSON.stringify(envelope) })
        );
      /** @type {Record<string,unknown>} */
      let result = {};
      if (type === 'worker-attempt-resume') {
        resumed.push(payload);
        finishResume = () =>
          reply({ type, id, ok: true, payload: { resumed: true } });
        return;
      }
      if (type === 'list-workspaces') {
        result = {
          workspaces: roots.map((path) => ({ path, database: path })),
          current: { root_dir: connected, db_path: connected }
        };
      } else if (type === 'set-workspace') {
        connected = payload.path;
        result = {
          changed: true,
          workspace: { root_dir: connected, db_path: connected }
        };
      } else if (type === 'get-session-defaults') {
        result = {
          root_dir: payload.with_queue ? version_owner : root_dir,
          ...(payload.with_queue && queue_revision !== null
            ? { queue_settings: { revision: queue_revision } }
            : {}),
          revision: 's1',
          values: row.session_defaults,
          worker_url: {}
        };
      } else if (type === 'get-workspace-accounts') {
        result = { root_dir, revision: 'a1', ...row.workspace_accounts };
      } else if (type === 'get-compare') {
        const issue = {
          root_dir: roots[1],
          bead_id: 'UI-1',
          title: '비교 대상',
          outcome: { kind: 'landed' }
        };
        result = {
          workspaces: rows,
          groups: [
            {
              key: 'g',
              name: 'codex',
              n: 1,
              task_keys: ['t'],
              first_review: { sample: 0, unknown: 1 }
            }
          ],
          tasks: [
            {
              ...issue,
              key: 't',
              reviewer: 'neon',
              reviewer_source: 'historical_evidence',
              sessions: [issue]
            }
          ]
        };
      }
      win.queueMicrotask(() => {
        reply({ type, id, ok: true, payload: result });
        /**
         * @param {string} name
         * @param {object} body
         */
        const push = (name, body) =>
          reply({
            type: name,
            id: 'event',
            payload: { type: name, id: payload.id, seq: 1, ...body }
          });
        if (type === 'subscribe-monitor-pipeline') {
          push('monitor-pipeline-snapshot', {
            workspaces: [
              {
                ...rows[0],
                attempts: {
                  paused: {
                    attempt_id: 'paused',
                    bead_id: 'UI-1',
                    status: 'paused',
                    started_at: Date.now() - 1000,
                    session_id: 'session'
                  }
                }
              }
            ],
            workspaces_state: rows
          });
        } else if (type === 'subscribe-worker-queue') {
          push('worker-queue-snapshot', { root_dir, queue: row });
        } else if (type === 'subscribe-impl-presets') {
          push('impl-presets-snapshot', {
            revision: 2,
            presets: [{ id: 'standard', name: '기본 조합', settings: {} }]
          });
        } else if (type === 'subscribe-adr') {
          push('adr-snapshot', {
            workspaces: rows.map(({ root_dir, name }) => ({
              root_dir,
              name,
              current: [
                {
                  id: 12,
                  file: 'decision.md',
                  title: name,
                  summary: name,
                  date: '2026-12-12',
                  bead: 'UI-1'
                }
              ]
            }))
          });
        } else if (
          type === 'subscribe-list' &&
          payload.type === 'issue-detail'
        ) {
          push('snapshot', {
            revision: 1,
            issues: [
              { id: payload.params.id, title: '이슈 ' + row.name, metadata: {} }
            ]
          });
        }
      });
    }
    close() {
      closed = true;
    }
  }
  Object.assign(win, {
    TextEncoder: globalThis.TextEncoder,
    WebSocket: Socket,
    /**
     * @param {string} url
     * @param {RequestInit} init
     */
    fetch(url, init) {
      const { pathname } = new win.URL(url);
      http.push(init.method + ' ' + pathname);
      if (pathname === '/api/maintenance/report') {
        return Promise.resolve(globalThis.Response.error());
      }
      if (pathname === '/api/maintenance/schedule-settings') {
        return Promise.resolve(
          globalThis.Response.json({
            scheduled: 'on',
            auto: 'off',
            interval_days: 17
          })
        );
      }
      return Promise.resolve(
        globalThis.Response.json({
          ok: true,
          content: '참조 문서',
          accounts: []
        })
      );
    }
  });
  script.runInContext(dom.getInternalVMContext());
  /** @param {string} selector */
  const find = (selector) => {
    const node = doc.querySelector(selector);
    if (!(node instanceof win.HTMLElement)) {
      throw new Error('Missing ' + selector);
    }
    return node;
  };
  await vi.waitFor(() => expect(requests).toContain('list-workspaces'));
  return {
    doc,
    win,
    requests,
    http,
    find,
    owner: () => connected,
    resumed,
    finishResume: () => finishResume(),
    closed: () => closed,
    /** @param {number|null} revision */
    version(revision) {
      queue_revision = revision;
    },
    disconnect: () => disconnect(),
    /** @param {string} path */
    versionOwner(path) {
      version_owner = path;
    }
  };
}

test('admits a confirmed schedule change only for the tab and connection with a freshly verified owner', async () => {
  const tab = await openPreview('maintenance');
  const other = await openPreview('maintenance');
  const { win, find, http } = tab;
  const selector = '[aria-label="정기 작업"]';
  await vi.waitFor(() => find(selector));
  const work = /** @type {HTMLButtonElement} */ (find('#preview-work'));
  const toggle = /** @type {HTMLInputElement} */ (find(selector));
  const confirm = vi.fn(() => false);
  win.confirm = confirm;

  tab.versionOwner(roots[1]);
  work.click();
  await vi.waitFor(() => expect(work.disabled).toBe(false));
  expect(toggle.disabled).toBe(true);
  tab.versionOwner(roots[0]);
  work.click();
  await vi.waitFor(() => expect(toggle.disabled).toBe(false));
  toggle.click();
  find('#preview-back').click();
  expect(confirm).toHaveBeenCalledOnce();
  find('.maintenance-schedule .maintenance-report__actions button').click();
  const submit = find('.maintenance-schedule__confirm button');
  submit.click();
  submit.click();
  tab.disconnect();

  await vi.waitFor(() =>
    expect(find(selector).matches(':disabled')).toBe(true)
  );
  expect(other.find(selector).matches(':disabled')).toBe(true);
  expect(http.filter((op) => op.startsWith('POST'))).toEqual([
    'POST /api/maintenance/schedule-settings'
  ]);
});

test('returns after one confirmed resume and revokes work on page exit', async () => {
  const tab = await openPreview('monitor');
  const { find, win, doc } = tab;
  const work = /** @type {HTMLButtonElement} */ (find('#preview-work'));
  const resume = await vi.waitFor(() => find('.rtile__resume'));
  const back = find('#preview-back');
  const attemptReturn = () =>
    back.dispatchEvent(
      new win.MouseEvent('click', { bubbles: true, cancelable: true })
    );

  for (const version of [null, 8]) {
    tab.version(version);
    work.click();
    await vi.waitFor(() => expect(work.disabled).toBe(false));
    resume.click();
    expect(doc.querySelector('.resume-instructions-dialog')).toBeNull();
  }
  tab.version(7);
  work.click();
  await vi.waitFor(() => expect(work.hidden).toBe(true));
  resume.click();
  find('.resume-instructions-dialog button').click();
  await vi.waitFor(() => expect(tab.resumed).toHaveLength(1));
  expect(attemptReturn()).toBe(false);
  tab.finishResume();
  await vi.waitFor(() => expect(attemptReturn()).toBe(true));
  win.dispatchEvent(new win.Event('pagehide'));

  expect(tab.closed()).toBe(true);
  expect(tab.resumed).toEqual([
    {
      attempt_id: 'paused',
      root_dir: roots[0],
      expected_revision: 7
    }
  ]);
  expect(doc.documentElement.hasAttribute('data-working')).toBe(false);
});

test('shows the selected repository values in quick order without applying a change', async () => {
  const { doc, win, find, requests } = await openPreview('monitor');

  find('#display-settings-btn').click();
  const quick = () =>
    Array.from(doc.querySelectorAll('[data-quick-setting]'), (node) =>
      node.textContent?.trim()
    );
  await vi.waitFor(() =>
    expect(quick()).toEqual([
      expect.stringMatching(/자동 진행.*켜짐/s),
      expect.stringMatching(/자동 머지.*꺼짐/s),
      expect.stringMatching(/실행 프리셋.*기본 조합/s),
      expect.stringMatching(/기본 계정.*account-a/s),
      expect.stringMatching(/동시 실행 수.*3/s),
      expect.stringMatching(/직렬 레인 수.*1/s)
    ])
  );
  const picker = /** @type {HTMLSelectElement} */ (find('[data-target-repo]'));
  picker.value = roots[1];
  picker.dispatchEvent(new win.Event('change', { bubbles: true }));

  await vi.waitFor(() => expect(quick()[3]).toContain('account-b'));
  expect(quick()[0]).toContain('꺼짐');
  expect(quick()[1]).toContain('켜짐');
  expect(quick()[4]).toContain('4');
  expect(quick().join('')).not.toContain('account-a');
  find('[data-tab="display"]').click();
  expect(find('[data-target-notice]').textContent).toContain('one');
  find('[data-tab="account"]').click();
  find('[data-target-mode="multi"]').click();
  const all = /** @type {HTMLInputElement} */ (find('[data-bulk-all]'));
  if (!all.checked) {
    all.click();
  }
  expect(find('[data-bulk-observation="mixed"]').textContent).toContain('갈림');
  find('[data-bulk-apply]').click();
  find('[data-tab="session"]').click();
  await vi.waitFor(() =>
    expect(requests).toContain('conversation-settings-get')
  );
  expect(requests).toContain('relay-defaults-get');
  expect(
    requests.every((type) =>
      /^(subscribe-|unsubscribe-|get-|list-)|-get$/.test(type)
    )
  ).toBe(true);
});

test('keeps schedule values readable and locked when the preview report fails', async () => {
  const { http, find } = await openPreview('maintenance');

  await vi.waitFor(() => find('#maintenance-interval-saved'));
  const setting = /** @type {HTMLInputElement} */ (
    find('[aria-label="정기 작업"]')
  );
  setting.click();

  expect(http).toContain('GET /api/maintenance/report');
  expect(find('.maintenance-report__status').textContent).toContain('재시도');
  expect(find('#maintenance-interval-saved').textContent).toContain('17일');
  expect(setting.checked).toBe(true);
  expect(setting.disabled).toBe(true);
  expect(http.every((entry) => entry.startsWith('GET '))).toBe(true);
});

test('opens a compared session from its own repository and returns to the review evidence', async () => {
  const { find, win, owner } = await openPreview('monitor');

  find('[data-preview-view="compare"]').click();
  await vi.waitFor(() => find('.cmp-expand'));
  find('.cmp-expand').click();
  find('.cmp-task__head').click();
  find('.cmp-session').click();

  await vi.waitFor(() =>
    expect(find('#detail-panel').textContent).toContain('이슈 two')
  );
  expect(owner()).toBe(roots[1]);
  find('.detail-overlay__close').click();
  await vi.waitFor(() => expect(win.location.hash).toBe('#/compare'));
  expect(find('.cmp-task__reviewer').textContent).toContain('neon · 원본 확인');
});

test('searches decisions through More and keeps the referenced document and issue in their repository', async () => {
  const { win, doc, find, owner } = await openPreview('monitor');

  find('details [data-preview-view="adr"]').click();
  await vi.waitFor(() => find('.adr-filter[data-repo="/work/two"]'));
  find('.adr-filter').click();
  const search = /** @type {HTMLInputElement} */ (find('.adr-search'));
  search.value = 'two';
  search.dispatchEvent(new win.Event('input', { bubbles: true }));

  expect(doc.querySelectorAll('[data-adr]')).toHaveLength(1);
  find('.adr-doc--link').click();
  await vi.waitFor(() =>
    expect(find('.mv').textContent).toContain('참조 문서')
  );
  find('.mv__close').click();
  find('.adr-bead').click();
  await vi.waitFor(() =>
    expect(find('#detail-panel').textContent).toContain('이슈 two')
  );
  expect(owner()).toBe(roots[1]);
  win.history.back();
  await vi.waitFor(() => expect(win.location.hash).toBe('#/adr'));
  expect(search.value).toBe('two');
});
