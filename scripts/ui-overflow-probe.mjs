#!/usr/bin/env node
/**
 * Width-overflow probe against a running beads-ui server (UI-kqta §3.5).
 * URL mode only reads. --isolated exercises both built entries offline.
 *
 * Usage:
 *   node scripts/ui-overflow-probe.mjs <url> [hash …]
 *   node scripts/ui-overflow-probe.mjs http://127.0.0.1:3917
 *   node scripts/ui-overflow-probe.mjs http://127.0.0.1:3917 '#/worker?issue=UI-1'
 *
 * Without a hash it probes `#/worker`, `#/monitor`, `#/compare` and `#/adr`;
 * any `#/worker?issue=<id>` probes the issue detail panel. Every hash is
 * measured at 390×844 (mobile touch: `isMobile` + `hasTouch`, so
 * `any-pointer: coarse` applies) and at 1280×900:
 *   (1) document overflow — `scrollWidth - innerWidth`;
 *   (2) descendant boxes and text runs leaving a visible container of that
 *       tab or of the shared header (`scripts/lib/ui-overflow.js` owns the
 *       containers and the rules);
 *   (3) on `#/worker` the rendered heights of the toolbar's part controls,
 *       on `#/monitor` those of the deck — reported, not judged.
 *
 * Exit: 0 = no overflow on any hash at either width, 1 = overflow, 2 = the
 * browser (the installed Google Chrome via `playwright-core`) or a page is
 * unavailable. Point it at an isolated 127.0.0.1 dev server
 * (docs/design-system.md), never at a shared port.
 */
/* global document, getComputedStyle, NodeFilter, window, process */
import assert from 'node:assert/strict';
import {
  distinctHeights,
  documentOverflowPx,
  overflowFailures,
  parseProbeArgs,
  probeExitCode,
  probeTarget
} from './lib/ui-overflow.js';

const VIEWPORTS = [
  { name: '390', width: 390, height: 844, mobile: true },
  { name: '1280', width: 1280, height: 900, mobile: false }
];

/**
 * In-page measurement. Returns plain data for `overflowFailures`.
 *
 * @param {{ containers: string, toolbar: string }} selectors
 */
function measure(selectors) {
  /** @param {Element} node */
  const name = (node) => {
    const cls = String(/** @type {HTMLElement} */ (node).className || '')
      .split(/\s+/)
      .filter((c) => c && !/^(is-|ui-|op-btn)/.test(c))
      .slice(0, 2)
      .join('.');
    const id = /** @type {HTMLElement} */ (node).dataset?.beadId;
    return `${node.tagName.toLowerCase()}${cls ? `.${cls}` : ''}${id ? `[${id}]` : ''}`;
  };
  /** @param {Element} node */
  const styleOf = (node) => {
    const cs = getComputedStyle(node);
    return {
      tag: node.tagName,
      position: cs.position,
      overflow_x: cs.overflowX,
      text_overflow: cs.textOverflow
    };
  };
  /** @param {DOMRect} r */
  const plain = (r) => ({
    left: r.left,
    right: r.right,
    width: r.width,
    height: r.height
  });
  /**
   * @param {Element|null} from
   * @param {Element} root
   */
  const chainOf = (from, root) => {
    const chain = [];
    for (let node = from; node && node !== root; node = node.parentElement) {
      chain.push(styleOf(node));
    }
    return chain;
  };
  const range = document.createRange();
  const containers = [];
  for (const root of Array.from(
    document.querySelectorAll(selectors.containers)
  )) {
    const items = [];
    for (const el of Array.from(root.querySelectorAll('*'))) {
      items.push({
        kind: 'box',
        name: name(el),
        rects: [plain(el.getBoundingClientRect())],
        chain: chainOf(el, root)
      });
    }
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let text = walker.nextNode(); text; text = walker.nextNode()) {
      const value = (text.textContent || '').trim();
      if (!value || !text.parentElement) {
        continue;
      }
      range.selectNodeContents(text);
      items.push({
        kind: 'text',
        name: name(text.parentElement),
        text: value.slice(0, 24),
        rects: Array.from(range.getClientRects()).map(plain),
        chain: chainOf(text.parentElement, root)
      });
    }
    containers.push({
      name: name(root),
      box: plain(root.getBoundingClientRect()),
      hidden: getComputedStyle(root).visibility === 'hidden',
      style: styleOf(root),
      items
    });
  }
  const toolbar = selectors.toolbar
    ? Array.from(document.querySelectorAll(selectors.toolbar))
        .map((el) => ({
          name: name(el),
          height: el.getBoundingClientRect().height
        }))
        .filter((c) => c.height > 0)
    : [];
  return {
    scroll_width: document.documentElement.scrollWidth,
    inner_width: window.innerWidth,
    containers,
    toolbar
  };
}

/**
 * Measure one hash at one viewport.
 *
 * @param {any} browser
 * @param {string} url
 * @param {string} hash
 * @param {(typeof VIEWPORTS)[number]} vp
 * @returns {Promise<'pass'|'overflow'|'unavailable'>}
 */
async function probeOne(browser, url, hash, vp) {
  const target = probeTarget(hash);
  const label = `${hash} ${vp.name}×${vp.height}${vp.mobile ? ' touch' : ''}`;
  const context = await browser.newContext({
    viewport: { width: vp.width, height: vp.height },
    isMobile: vp.mobile,
    hasTouch: vp.mobile,
    deviceScaleFactor: 1
  });
  try {
    const page = await context.newPage();
    try {
      await page.goto(`${url}/${hash}`, { waitUntil: 'load', timeout: 30000 });
      await page.waitForSelector(target.ready, { timeout: 30000 });
      await page
        .waitForLoadState('networkidle', { timeout: 10000 })
        .catch(() => {});
      await page.waitForTimeout(1000);
    } catch (error) {
      process.stderr.write(
        `page unavailable at ${label}: ${String(error).split('\n')[0]}\n`
      );
      return 'unavailable';
    }
    const snapshot = await page.evaluate(measure, {
      containers: target.containers,
      toolbar: target.toolbar
    });
    const doc_px = documentOverflowPx(snapshot);
    const result = overflowFailures(snapshot.containers);
    const ok = doc_px === 0 && result.count === 0;
    process.stdout.write(
      `${ok ? 'PASS' : 'FAIL'} ${label} — document +${doc_px}px (scrollWidth ${snapshot.scroll_width} / innerWidth ${snapshot.inner_width}), containers ${result.containers}, overflow ${result.count}\n`
    );
    for (const line of result.failures) {
      process.stdout.write(`  ${line}\n`);
    }
    if (snapshot.toolbar.length > 0) {
      const heights = distinctHeights(snapshot.toolbar);
      process.stdout.write(
        `  ${target.toolbar_label} ${snapshot.toolbar.length}: ${heights.map((h) => `${h}px`).join(', ')}${heights.length === 1 ? ' (uniform)' : ' (mixed)'} — ${snapshot.toolbar.map((/** @type {{ name: string, height: number }} */ c) => `${c.name} ${c.height.toFixed(1)}`).join(' · ')}\n`
      );
    }
    return ok ? 'pass' : 'overflow';
  } finally {
    await context.close();
  }
}

/**
 * Hold just the launch response and first log snapshot, leaving the original
 * isolated fixture in charge of all other messages and authority checks.
 *
 * @param {import('playwright-core').Browser} browser
 * @param {string} layout
 * @param {boolean} touch
 */
async function probeFeedback(browser, layout, touch) {
  const { ORIGIN, isolate } = await import('./lib/ui-switch-fixture.mjs');
  const context = await browser.newContext({
    viewport: touch ? { width: 390, height: 844 } : { width: 640, height: 450 },
    deviceScaleFactor: touch ? 1 : 2,
    hasTouch: touch,
    isMobile: touch,
    serviceWorkers: 'block',
    colorScheme: touch ? 'dark' : 'light',
    reducedMotion: 'reduce'
  });
  context.setDefaultTimeout(5000);
  const starts = [];
  const snapshots = [];
  try {
    const fixture = await isolate({
      route: context.route.bind(context),
      routeWebSocket: (pattern, register) =>
        context.routeWebSocket(pattern, (socket) => {
          register({
            url: () => socket.url(),
            send: (raw) => {
              const frame = JSON.parse(raw);
              if (frame.type === 'session-log-snapshot') {
                snapshots.push((extra) =>
                  socket.send(
                    JSON.stringify({
                      ...frame,
                      payload: { ...frame.payload, ...extra }
                    })
                  )
                );
              } else {
                socket.send(raw);
              }
            },
            onMessage: (receive) =>
              socket.onMessage((raw) => {
                const request = JSON.parse(String(raw));
                if (request.type === 'worker-queue-start-now') {
                  assert.equal(request.payload.bead_id, 'UI-wait');
                  starts.push((payload) =>
                    socket.send(
                      JSON.stringify({
                        id: request.id,
                        type: request.type,
                        ok: true,
                        payload
                      })
                    )
                  );
                } else {
                  receive(raw);
                }
              })
          });
        })
    });
    fixture.board.auto_advance = true;
    context.on('weberror', (event) =>
      fixture.errors.push(event.error().message)
    );
    const page = await context.newPage();
    const path = layout === 'original' ? '/' : '/next/?layout=' + layout;
    await page.goto(ORIGIN + path + '#/monitor');
    const act = async (locator) => {
      if (touch) {
        await locator.tap();
      } else {
        await locator.focus();
        await locator.press('Enter');
      }
    };
    const lane = async (name) => {
      const tab = page.locator('[data-preview-lane="' + name + '"]');
      if (await tab.isVisible()) {
        await act(tab);
      }
    };
    const inspect = async (containers) => {
      const result = await page.evaluate(measure, { containers, toolbar: '' });
      const errors = overflowFailures(result.containers);
      assert.ok(errors.containers > 0, containers);
      assert.equal(documentOverflowPx(result), 0, layout);
      assert.equal(errors.count, 0, errors.failures.join(', '));
    };
    await page
      .locator('#monitor-root .rtile[data-bead-id="UI-run"]')
      .waitFor({ state: 'attached' });
    await lane('running');
    await act(
      page.locator(
        '#monitor-root .rtile[data-bead-id="UI-run"] .rtile__session'
      )
    );
    const log = page.locator('.sv__log-status');
    await log.filter({ hasText: '세션 로그 불러오는 중' }).waitFor();
    await inspect('.sv__bar,.sv__log-status');
    assert.equal(snapshots.length, 1);
    snapshots[0]({ read_error: 'unreadable' });
    await act(page.locator('.sv__reload'));
    await log.filter({ hasText: '갱신 중' }).waitFor();
    assert.equal(snapshots.length, 2);
    snapshots[1]({});
    await log.filter({ hasText: '첫 기록' }).waitFor();
    await act(page.locator('.sv__close'));
    await lane('queue');
    const selector = '#monitor-root .worker-mini[data-bead-id="UI-wait"]';
    const card = page.locator(selector);
    const start = card.locator('.worker-mini__start-now');
    await start.waitFor();
    if (layout !== 'original') {
      await start.dispatchEvent('click');
      assert.equal(starts.length, 0);
      await act(page.locator('#preview-work'));
      await page.locator('html[data-working]').waitFor();
      await lane('queue');
    }
    await act(start);
    await card.getByText('시작 요청 중', { exact: true }).waitFor();
    assert.equal(await start.getAttribute('aria-busy'), 'true');
    if (!touch) {
      assert.equal(
        await start.evaluate((el) => document.activeElement === el),
        true
      );
    }
    await act(start);
    await inspect(selector);
    assert.equal(starts.length, 1);
    starts[0]({ ok: false, reason: 'not_waiting' });
    await card.getByText('시작 거절', { exact: true }).waitFor();
    await inspect(selector);
    await act(start);
    await card.getByText('시작 요청 중', { exact: true }).waitFor();
    await inspect(selector);
    assert.equal(starts.length, 2);
    starts[1]({ ok: true });
    await card.getByText('시작 요청 접수', { exact: true }).waitFor();
    await inspect(selector);
    assert.deepEqual(fixture.writes, []);
    assert.deepEqual(fixture.errors, []);
    process.stdout.write(
      `PASS async feedback ${layout} ${touch ? 'dark touch' : 'light keyboard 200%'}\n`
    );
  } finally {
    await context.close();
  }
}

async function main() {
  const isolated = process.argv[2] === '--isolated';
  const args = parseProbeArgs(process.argv.slice(2));
  if (!args || (isolated && process.argv.length !== 3)) {
    process.stderr.write(
      'usage: node scripts/ui-overflow-probe.mjs --isolated | <url> [hash …]\n'
    );
    return 2;
  }
  /** @type {any} */
  let chromium;
  try {
    ({ chromium } = await import('playwright-core'));
  } catch (error) {
    process.stderr.write(
      `browser unavailable: playwright-core not installed (${String(error)})\n`
    );
    return 2;
  }
  /** @type {any} */
  let browser;
  try {
    browser = await chromium.launch({ channel: 'chrome', headless: true });
  } catch (error) {
    process.stderr.write(
      `browser unavailable: ${String(error).split('\n')[0]}\n`
    );
    return 2;
  }
  /** @type {Array<'pass'|'overflow'|'unavailable'>} */
  const outcomes = [];
  try {
    if (isolated) {
      const { probeSwitch } = await import('./lib/ui-switch-probe.mjs');
      for (const layout of ['original', 'compact', 'detail']) {
        for (const touch of [true, false]) {
          await probeFeedback(browser, layout, touch);
        }
      }
      await probeSwitch(browser, measure);
      return 0;
    }
    for (const hash of args.hashes) {
      for (const vp of VIEWPORTS) {
        outcomes.push(await probeOne(browser, args.url, hash, vp));
      }
    }
  } finally {
    await browser.close();
  }
  return probeExitCode(outcomes);
}

process.exitCode = await main();
