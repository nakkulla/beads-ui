import fs from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { Script } from 'node:vm';
import { gzipSync } from 'node:zlib';
import { afterEach, expect, test, vi } from 'vitest';
import { removeTempDir } from '../test/remove-temp-dir.js';
import { buildPreview } from './app-preview.js';
import { createApp } from './app.js';

const { JSDOM } = createRequire(import.meta.url)('jsdom');
const assets = buildPreview(path.resolve('app'), false).then(
  ({ html, script }) => ({
    html,
    script: new Script(script.toString())
  })
);
/** @type {Array<() => void | Promise<void>>} */
const teardown = [];
afterEach(async () => {
  for (const close of teardown.splice(0).reverse()) {
    await close();
  }
});

/**
 * @param {string} app_dir
 * @param {'live'|'static'} frontend_mode
 */
async function serve(app_dir, frontend_mode) {
  const host = '127.0.0.1';
  const server = createServer(
    createApp({
      app_dir,
      root_dir: app_dir,
      host,
      port: 0,
      frontend_mode
    })
  );
  await new Promise((resolve) =>
    server.listen(0, host, () => resolve(undefined))
  );
  teardown.push(() => new Promise((resolve) => server.close(() => resolve())));
  const address = /** @type {import('node:net').AddressInfo} */ (
    server.address()
  );
  return 'http://' + host + ':' + address.port;
}

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bdui-preview-'));
  teardown.push(() => removeTempDir(dir));
  fs.writeFileSync(path.join(dir, 'index.html'), '<head></head>original');
  fs.writeFileSync(path.join(dir, 'main.bundle.js'), 'original');
  return dir;
}

test.each(['live', 'static'])(
  'keeps the original entry online if the %s preview is missing',
  async (mode) => {
    const base = await serve(fixture(), /** @type {'live'|'static'} */ (mode));

    const response = await fetch(base + '/next/?layout=detail#/worker');
    const original = await fetch(base + '/');

    expect(response.status).toBe(503);
    expect(await response.text()).toContain('href="/"');
    expect(await original.text()).toContain('original');
  }
);

test('serves a reloadable live board with separate scripts and styles', async () => {
  const base = await serve(path.resolve('app'), 'live');

  for (const link of [
    '/next/?layout=compact#/monitor',
    '/next/?layout=detail#/worker?issue=A-1'
  ]) {
    const response = await fetch(base + link);
    const page = await response.text();

    expect(response.status).toBe(200);
    expect(page).toContain('href="/"');
    expect(page).toContain('/next/main.bundle.js');
    expect(page).toContain('/next/main.bundle.css');
    for (const [, asset] of page.matchAll(
      /(?:href|src)="(\/next\/main\.bundle\.[^"]+)"/g
    )) {
      const served = await fetch(base + asset);
      expect(served.status).toBe(200);
      expect((await served.arrayBuffer()).byteLength).toBeGreaterThan(0);
    }
  }
});

test('refuses mixed static preview assets without breaking the root bundle', async () => {
  const dir = fixture();
  const { writePreview } = await import('./app-preview.js');
  await writePreview(path.resolve('app'), dir);
  const base = await serve(dir, 'static');
  const path_css = path.join(dir, 'next/main.bundle.css.gz');

  const valid = await fetch(base + '/next/');
  const page = await valid.text();
  const response = await fetch(base + '/next/main.bundle.css', {
    headers: { 'Accept-Encoding': 'identity' }
  });
  fs.writeFileSync(path_css, gzipSync(':root{--preview-ready:1}'));
  const mixed = await fetch(base + '/next/');

  expect(valid.status).toBe(200);
  expect(page).toContain('integrity="sha384-');
  expect(await response.text()).toContain('--preview-ready');
  expect(mixed.status).toBe(503);
  expect(await mixed.text()).toContain('href="/"');
  expect(await (await fetch(base + '/main.bundle.js')).text()).toBe('original');
});

test('blocks unknown requests and writes before either preview transport', async () => {
  const { previewFetch, previewSend } =
    await import('../app/next/transport.js');
  const fetcher = vi.fn(async () => new Response('ok'));
  const sender = vi.fn(async () => ({}));
  const get = previewFetch(fetcher, 'https://board.test');
  const send = previewSend(sender);

  await get('/api/doc?path=docs/intro.md');
  await send('set-workspace', { path: '/work/a' });
  await send('subscribe-list', { id: 'a', type: 'ready-issues' });
  for (const url of [
    '/api/unknown',
    '//elsewhere.test/api/doc',
    'http://board.test/api/doc'
  ]) {
    await expect(get(url)).rejects.toThrow();
  }
  await expect(get('/api/doc', { method: 'POST' })).rejects.toThrow();
  await expect(
    get('/api/worker/queue/place', { method: 'POST' })
  ).rejects.toThrow();
  for (const type of [
    'worker-automation-toggle',
    'worker-merge-queue-add',
    'set-workspace-visibility',
    'subscribe-unknown',
    'get-invented'
  ]) {
    await expect(send(type, {})).rejects.toThrow();
  }
  await expect(
    send('set-workspace', { path: '/work/a', persist: true })
  ).rejects.toThrow();
  await expect(
    send('subscribe-list', { id: 'a', type: 'unknown' })
  ).rejects.toThrow();

  expect(fetcher).toHaveBeenCalledExactlyOnceWith(
    'https://board.test/api/doc?path=docs/intro.md',
    expect.objectContaining({ method: 'GET', redirect: 'error' })
  );
  expect(sender.mock.calls).toHaveLength(2);
});

const NOW = 1_730_000_000_000;
const row = {
  name: 'a',
  root_dir: '/work/a',
  revision: 1,
  slots: 2,
  queue: [{ bead_id: 'A-2', added_at: NOW }],
  runnable: [
    {
      bead_id: 'A-1',
      title: '대상',
      priority: 1,
      labels: ['frontend'],
      blocked_by: [],
      route: 'spec_backed'
    }
  ],
  pr_wait: [{ bead_id: 'A-4', pr_url: 'https://github.com/example/a/pull/12' }],
  done: [{ bead_id: 'A-5', added_at: NOW }],
  deferred: [{ bead_id: 'A-6', title: '보류 제목', status: 'deferred' }],
  attempts: {
    one: {
      attempt_id: 'one',
      bead_id: 'A-3',
      status: 'running',
      runner: 'claude',
      session_id: 'session-1',
      started_at: NOW - 1000,
      last_event_at: NOW
    }
  },
  bead_titles: { 'A-2': '대기 제목', 'A-3': '실행 제목' },
  pr_observations: {}
};

/**
 * Each tab executes the real bundle and receives the same server events.
 *
 * @param {string} html
 * @param {Script} script
 * @param {string} [layout]
 * @param {string[]} [roots]
 */
async function openTab(html, script, layout, roots = [row.root_dir]) {
  const dom = new JSDOM(html, {
    runScripts: 'outside-only',
    url:
      'https://board.test/' +
      (layout ? 'next/?layout=' + layout : '') +
      '#/monitor',
    pretendToBeVisual: true
  });
  const win = /** @type {Window & typeof globalThis} */ (dom.window);
  teardown.push(() => win.close());
  win.Date.now = () => NOW;
  win.document.documentElement.style.setProperty('--preview-ready', '1');
  if (layout) {
    win.localStorage.setItem(
      'beads-ui.monitor.candidate-filter',
      JSON.stringify({ priorities: [4] })
    );
  }
  win.localStorage.setItem('beads-ui.view', 'worker');
  /** @type {Array<{type:string,payload:any}>} */
  const requests = [];
  const http = vi.fn(async () => new Response('{}'));
  class Socket extends win.EventTarget {
    OPEN = 1;
    readyState = 1;
    /** @param {string} url */
    constructor(url) {
      super();
      expect(url).toBe('wss://board.test/ws');
      queueMicrotask(() => this.dispatchEvent(new win.Event('open')));
    }
    /** @param {string} data */
    send(data) {
      const request = JSON.parse(data);
      requests.push(request);
      const { type, id } = request;
      const payload =
        type === 'list-workspaces'
          ? {
              workspaces: roots.map((path) => ({ path, database: 'sample' })),
              current: { root_dir: row.root_dir, db_path: 'sample' }
            }
          : {};
      /** @param {any} envelope */
      const reply = (envelope) =>
        this.dispatchEvent(
          new win.MessageEvent('message', { data: JSON.stringify(envelope) })
        );
      queueMicrotask(() => {
        reply({ type, id, ok: true, payload });
        if (type === 'subscribe-monitor-pipeline') {
          reply({
            type: 'monitor-pipeline-snapshot',
            id: 'event',
            payload: {
              type: 'monitor-pipeline-snapshot',
              id: request.payload.id,
              seq: 1,
              workspaces: [row],
              workspaces_state: [
                {
                  name: row.name,
                  root_dir: row.root_dir,
                  revision: 1,
                  slots: 2
                }
              ]
            }
          });
        }
        if (type === 'subscribe-worker-queue') {
          reply({
            type: 'worker-queue-snapshot',
            id: 'event',
            payload: {
              type: 'worker-queue-snapshot',
              id: request.payload.id,
              seq: 1,
              root_dir: row.root_dir,
              queue: row
            }
          });
        }
        if (type === 'subscribe-session-log') {
          reply({
            type: 'session-log-snapshot',
            id: 'event',
            payload: {
              type: 'session-log-snapshot',
              id: request.payload.id,
              attempt_id: request.payload.attempt_id,
              last_event_at: NOW,
              lines: [
                {
                  type: 'assistant',
                  message: { content: [{ type: 'text', text: '진행 기록' }] }
                }
              ]
            }
          });
        }
      });
    }
    close() {}
  }
  Object.assign(win, { WebSocket: Socket, fetch: http });
  script.runInContext(dom.getInternalVMContext());
  const settle = () => new Promise((resolve) => setTimeout(resolve, 10));
  await settle();
  const doc = win.document;
  /** @param {string} selector */
  function click(selector) {
    const target = doc.querySelector(selector);
    if (!(target instanceof win.HTMLElement)) {
      throw new Error('missing ' + selector);
    }
    target.click();
  }
  function cards() {
    if (
      doc.querySelector(
        '#monitor-done .worker-pane__toggle[aria-expanded="false"]'
      )
    ) {
      click('#monitor-done .worker-pane__toggle');
    }
    return Array.from(
      doc.querySelectorAll(
        '#monitor-root :is(.worker-card,.rtile,.worker-mini)[data-bead-id]'
      ),
      (card) => ({
        id: card.getAttribute('data-bead-id'),
        lane: card
          .closest('.worker-lanes > .worker-pane')
          ?.getAttribute('data-lane'),
        title: card.querySelector(
          '.worker-card__title,.worker-mini__title,.rtile__title'
        )?.textContent,
        controls: Array.from(card.querySelectorAll('button'), (button) => [
          button.className,
          button.disabled
        ]),
        chips: Array.from(
          card.querySelectorAll('.worker-attrs .judgement-chip'),
          (chip) => [chip.textContent, chip.getAttribute('title')]
        )
      })
    );
  }
  return { win, doc, requests, click, settle, http, cards };
}

test('requires a workspace before reading a pasted issue hash but remembers the owner of a card', async () => {
  const { html, script } = await assets;
  const { win, doc, click, requests, settle } = await openTab(
    html,
    script,
    'compact',
    [row.root_dir, '/work/b']
  );
  const pending = /** @type {HTMLElement} */ (
    doc.getElementById('preview-pending')
  );
  /** @param {string} id */
  const detailReads = (id) =>
    requests
      .filter(
        ({ payload }) =>
          payload?.bead_id === id ||
          payload?.id === id ||
          payload?.params?.id === id
      )
      .map(({ type }) => type);
  // jsdom traverses history across several tasks, even for a hash-only change.
  async function goBack() {
    const changed = new Promise((resolve) => {
      win.addEventListener('hashchange', resolve, { once: true });
    });
    win.history.back();
    await changed;
    await settle();
  }

  win.location.hash = '#/worker?issue=UI-13';
  await settle();

  expect(detailReads('UI-13')).toEqual([]);
  expect(pending.hidden).toBe(false);
  expect(win.location.hash).toBe('#/worker');
  click('#preview-confirm');
  await settle();
  expect(detailReads('UI-13')).toContain('get-comments');
  expect(pending.hidden).toBe(true);

  await goBack();
  click('#worker-pane-queue .worker-mini__title');
  await settle();
  expect(detailReads('A-2')).toContain('get-comments');
  expect(pending.hidden).toBe(true);
  win.location.hash = '#/monitor';
  await settle();
  await goBack();
  expect(win.location.hash).toBe('#/worker?issue=A-2');
  expect(pending.hidden).toBe(true);
});

test('replays one pipeline per tab and keeps the live session through layout and lane changes', async () => {
  const { build } = await import('esbuild');
  const original = await build({
    entryPoints: [path.resolve('app/main.js')],
    platform: 'browser',
    // jsdom evaluates the original entry as a script, without its ESM exports.
    format: 'iife',
    bundle: true,
    write: false
  });
  const baseline = await openTab(
    '<main id="app"></main>',
    new Script(original.outputFiles[0].text)
  );
  const expected = baseline.cards();
  const { html, script } = await assets;
  const first = await openTab(html, script, 'other');
  const second = await openTab(html, script, 'detail');

  expect(expected.map((card) => card.id).sort()).toEqual([
    'A-1',
    'A-2',
    'A-3',
    'A-4',
    'A-5',
    'A-6'
  ]);
  for (const tab of [first, second]) {
    const { doc, requests, click, settle, win } = tab;
    expect(tab.cards()).toEqual(expected);
    const layout = tab === first ? 'compact' : 'detail';
    expect(doc.documentElement.dataset.layout).toBe(layout);
    expect(
      doc.querySelector(
        '#monitor-runnable [data-bead-id="A-1"] .worker-card__title'
      )?.textContent
    ).toBe('대상');
    expect(
      doc.querySelector('#monitor-queue .worker-mini__title')?.textContent
    ).toBe('대기 제목');
    expect(doc.querySelector('#monitor-pr_wait .worker-mini')).not.toBeNull();
    const chip = '#monitor-runnable .worker-card__head .judgement-chip';
    expect(doc.querySelector(chip)?.getAttribute('title')).toBeTruthy();
    click(chip);
    expect(doc.querySelector('#monitor-runnable .chip-popover')).not.toBeNull();
    click('#monitor-running .rtile__withdraw');
    click('#monitor-running .rtile__session');
    await settle();
    expect(doc.querySelector('.sv')?.textContent).toContain('진행 기록');
    const before = requests.length;
    click(
      '[data-preview-layout="' +
        (layout === 'compact' ? 'detail' : 'compact') +
        '"]'
    );
    click('[data-preview-lane="queue"]');
    await settle();

    expect(requests).toHaveLength(before);
    expect(
      doc.querySelector('#monitor-queue')?.hasAttribute('data-selected')
    ).toBe(true);
    expect(doc.querySelector('#preview-back')?.getAttribute('href')).toBe(
      '/#/monitor'
    );
    expect(doc.querySelector('.sv')?.textContent).toContain('진행 기록');
    expect(win.localStorage.getItem('beads-ui.view')).toBe('worker');
    expect(win.location.href).not.toContain('session-1');
    expect(
      requests.some((request) => request.type === 'worker-attempt-withdraw')
    ).toBe(false);
    expect(tab.http).not.toHaveBeenCalled();
    click('.sv__close');
    win.location.hash = '#/worker';
    await settle();
    expect(
      doc.querySelector('#worker-pane-queue .worker-mini__title')?.textContent
    ).toBe('대기 제목');
    expect(doc.querySelector('#preview-back')?.getAttribute('href')).toBe(
      '/#/worker'
    );
  }
  const count = (/** @type {typeof first} */ tab) =>
    tab.requests.filter(({ type }) => type === 'subscribe-monitor-pipeline')
      .length;
  expect([count(baseline), count(first), count(second)]).toEqual([1, 1, 1]);
  expect(first.requests.map(({ type }) => type)).toEqual(
    second.requests.map(({ type }) => type)
  );
});
