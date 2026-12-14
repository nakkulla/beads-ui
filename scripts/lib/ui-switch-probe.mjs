/* global performance, requestAnimationFrame, document, window */
import assert from 'node:assert/strict';
import console from 'node:console';
import { documentOverflowPx, overflowFailures } from './ui-overflow.js';
import { ORIGIN, isolate } from './ui-switch-fixture.mjs';

const WIDTHS = [320, 390, 640, 641, 768, 1280, 1440, 2560];
const RUNTIME = 'select[data-key="impl_runtime"]';

/**
 * @param {import('playwright-core').Page} page
 * @param {Function} measure
 * @param {string} selectors
 * @param {boolean} touch
 * @param {string} control
 */
async function inspect(page, measure, selectors, touch, control) {
  const sizes = touch
    ? WIDTHS.slice(0, 3).map((w) => [w, 844])
    : WIDTHS.slice(3).map((w) => [w, 900]);
  if (touch) {
    sizes.push([844, 390]);
  } else {
    // 1280 x 900 at 200% browser zoom has a 640 x 450 CSS viewport.
    sizes.push([640, 450]);
  }
  for (const [width, height] of sizes) {
    await page.setViewportSize({ width, height });
    const zoom =
      height === 450 ? await page.context().newCDPSession(page) : null;
    if (zoom) {
      await zoom.send('Emulation.setDeviceMetricsOverride', {
        width,
        height,
        deviceScaleFactor: 2,
        mobile: false
      });
      assert.equal(await page.evaluate(() => window.devicePixelRatio), 2);
    }
    await page.evaluate(
      () =>
        new Promise((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(resolve))
        )
    );
    const snapshot = await page.evaluate(measure, {
      containers: selectors,
      toolbar: ''
    });
    const result = overflowFailures(snapshot.containers);
    const label = [page.url(), width, height, selectors].join(' ');
    assert.ok(result.containers > 0, label);
    assert.equal(documentOverflowPx(snapshot), 0, label);
    assert.equal(result.count, 0, label + ' ' + result.failures.join(', '));
    if (control) {
      await page.locator(control).click({ trial: true });
    }
    if (zoom) {
      await zoom.send('Emulation.clearDeviceMetricsOverride');
      await zoom.detach();
    }
  }
}

/**
 * @param {import('playwright-core').BrowserContext} context
 * @param {Function} measure
 * @param {boolean} touch
 * @param {string} layout
 */
async function visit(context, measure, touch, layout) {
  const page = await context.newPage();
  const tabs = context.pages().length;
  const path = layout === 'original' ? '/' : '/next/?layout=' + layout;
  const target = ORIGIN + path;
  const check = (selectors, control = '') =>
    inspect(page, measure, selectors, touch, control);
  let actions = 0;
  const act = async (selector) => {
    const control = page.locator(selector);
    if (touch) {
      await control.tap();
    } else {
      await control.focus();
      await control.press('Enter');
    }
    actions++;
  };
  const lane = async (name) => {
    const tab = '[data-preview-lane="' + name + '"]';
    if (await page.locator(tab).isVisible()) {
      await act(tab);
    }
  };
  await page.goto(target + '#/monitor');
  await page.locator('#monitor-root .rtile[data-bead-id="UI-run"]').waitFor();
  const first = await page.evaluate(() => performance.now());
  await check(
    '.app-header,.rtile',
    '#monitor-root .rtile[data-bead-id="UI-run"] .rtile__session'
  );
  await lane('running');
  await act('#monitor-root .rtile[data-bead-id="UI-run"] .rtile__session');
  await page.locator('.sv__close').waitFor();
  await check('.sv__bar', '.sv__close');
  await act('.sv__close');
  await lane('queue');
  await page
    .locator('.worker-mini[data-bead-id="UI-wait"]')
    .getByText(/UI-run/)
    .first()
    .waitFor();
  await check('.worker-mini[data-bead-id="UI-wait"]');
  await lane('pr_wait');
  await page.locator('.worker-mini[data-bead-id="UI-pr"]').waitFor();
  await check('.worker-mini[data-bead-id="UI-pr"]');
  await lane('candidate');
  await page.locator('.worker-card').first().waitFor();
  await check('.worker-card');
  await act('#display-settings-btn');
  if (layout === 'original') {
    await act('[data-target-mode="single"]');
  }
  await page.locator('[data-target-repo]').waitFor();
  assert.equal(
    await page.locator('[data-target-repo]').inputValue(),
    '/fixture/alpha'
  );
  await check('.settings-dialog__container', '.settings-dialog__close');
  await act('.settings-dialog__close');
  await page.goto(target + '#/worker?issue=UI-run');
  await page.locator('.detail-overlay__close').waitFor();
  await check('.detail-overlay__panel', '.detail-overlay__close');
  await act('.detail-overlay__close');
  await page.goto(target + '#/maintenance');
  await page.locator('#maintenance-interval-saved').waitFor();
  await check(
    '.maintenance-schedule',
    layout === 'original' ? '#display-settings-btn' : '#preview-work'
  );
  console.log({
    layout,
    touch,
    tabs,
    first_card_ms: Math.round(first),
    actions
  });
  return page;
}

/**
 * @param {import('playwright-core').Page} page
 * @param {import('playwright-core').Page} original
 * @param {Awaited<ReturnType<typeof isolate>>} state
 * @param {Function} measure
 * @param {boolean} touch
 */
async function roundTrip(page, original, state, measure, touch) {
  const schedule = page.locator('[aria-label="정기 작업"]');
  const save = page.getByRole('button', { name: '설정 저장', exact: true });
  const count = state.writes.length;
  await page.locator('#preview-work').click();
  await page.locator('html[data-working]').waitFor();
  assert.equal(await original.locator('html[data-working]').count(), 0);
  assert.equal(await schedule.isChecked(), true);
  await schedule.uncheck();
  await save.click();
  await page
    .locator('.maintenance-schedule__confirm')
    .getByText('취소')
    .click();
  assert.equal(await schedule.isChecked(), true);
  assert.equal(state.writes.length, count);
  // Change a different field in the other tab after this one read its baseline.
  await original.locator('.maintenance-schedule input[type=number]').fill('18');
  await original
    .getByRole('button', { name: '설정 저장', exact: true })
    .click();
  await original.getByRole('button', { name: '설정 저장 확정' }).click();
  await original
    .locator('#maintenance-interval-saved')
    .filter({ hasText: '18일' })
    .waitFor();
  await schedule.uncheck();
  await save.click();
  await page.getByRole('button', { name: '설정 저장 확정' }).click();
  await page
    .locator('.maintenance-schedule__status')
    .filter({ hasText: '충돌' })
    .waitFor();
  await page
    .locator('#maintenance-interval-saved')
    .filter({ hasText: '18일' })
    .waitFor();
  assert.equal(state.schedule.scheduled, 'on');
  await schedule.uncheck();
  await save.click();
  await inspect(
    page,
    measure,
    '.maintenance-schedule',
    touch,
    '.maintenance-schedule__confirm button[aria-describedby]'
  );
  await page.getByRole('button', { name: '설정 저장 확정' }).click();
  await page
    .locator('#maintenance-scheduled-saved')
    .filter({ hasText: /꺼짐/ })
    .waitFor();
  assert.equal(state.schedule.scheduled, 'off');
  await page.locator('[data-preview-view="monitor"]').click();
  const running = page.locator('[data-preview-lane="running"]');
  if (await running.isVisible()) {
    await running.click();
  }
  await page.locator('#monitor-root .rtile[data-bead-id="UI-run"]').waitFor();
  await inspect(page, measure, '.app-header', touch, '#preview-back');
  await page.locator('#display-settings-btn').click();
  const advance = '[data-quick-toggle="auto_advance"]';
  const merge = '[data-quick-toggle="auto_merge"]';
  await page.locator(advance).click();
  await page.locator(advance + '[aria-pressed="true"]').waitFor();
  assert.equal(await page.locator(merge).getAttribute('aria-pressed'), 'false');
  await page.locator(merge).click();
  await page.locator(merge + '[aria-pressed="true"]').waitFor();
  assert.equal(
    await page.locator(advance).getAttribute('aria-pressed'),
    'true'
  );
  await page.locator('[data-tab="execution"]').click();
  await page.waitForFunction(
    (selector) => document.querySelector(selector)?.value === 'claude',
    RUNTIME
  );
  await page.locator(RUNTIME).selectOption('codex');
  await page.locator('[data-save-state="verified"]').waitFor();
  assert.ok(state.afterSave, 'lost reply requires reading back the target');
  assert.equal(state.board.session_defaults.impl_runtime, 'codex');
  await page.locator('html[data-working]').waitFor({ state: 'detached' });
  page.on('dialog', (dialog) => dialog.accept());
  await page.locator('.settings-dialog__close').click();
  await page.locator('#preview-back').click();
  await page.waitForURL(ORIGIN + '/#/monitor');
  await page.locator('#monitor-root .rtile[data-bead-id="UI-run"]').waitFor();
  await page.locator('#display-settings-btn').click();
  await page.locator('[data-target-mode="single"]').click();
  await page.waitForFunction(
    (selector) => document.querySelector(selector)?.value === 'codex',
    RUNTIME
  );
  assert.deepEqual(state.writes.slice(count), [
    '/api/maintenance/schedule-settings',
    '/api/maintenance/schedule-settings',
    '/api/maintenance/schedule-settings',
    'worker-automation-toggle',
    'worker-merge-auto-toggle',
    'set-session-defaults'
  ]);
}

/**
 * @param {import('playwright-core').Browser} browser
 * @param {Function} measure
 */
export async function probeSwitch(browser, measure) {
  for (const touch of [true, false]) {
    for (const color_scheme of ['light', 'dark']) {
      const context = await browser.newContext({
        hasTouch: touch,
        isMobile: touch,
        colorScheme: color_scheme,
        serviceWorkers: 'block',
        viewport: { width: touch ? 390 : 1280, height: 844 }
      });
      context.setDefaultTimeout(4500);
      try {
        const state = await isolate(context);
        context.on('weberror', (event) =>
          state.errors.push(event.error().message)
        );
        const original = await visit(context, measure, touch, 'original');
        let before = state.reads;
        const layouts =
          color_scheme === 'light'
            ? ['compact', 'detail']
            : ['detail', 'compact'];
        for (const layout of layouts) {
          const page = await visit(context, measure, touch, layout);
          assert.deepEqual(state.writes, []);
          assert.ok(
            await page.locator('[aria-label="정기 작업"]').isDisabled()
          );
          console.log({ layout, additional_reads: state.reads - before });
          before = state.reads;
          if (layout === layouts.at(-1)) {
            await roundTrip(page, original, state, measure, touch);
          }
          await page.close();
        }
        assert.deepEqual(state.errors, []);
        await original.close();
        console.log({
          color_scheme,
          reads: state.reads,
          writes: state.writes.length
        });
      } finally {
        await context.close();
      }
    }
  }
}
