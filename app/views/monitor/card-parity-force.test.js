/** @vitest-environment node */
/**
 * The 강제 조작 버튼과 창 on both tabs (worker-force-api §4), over the server's
 * own lists: the queue the cards are drawn from is the one the server reads.
 */
import fs from 'node:fs';
import path from 'node:path';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { queueFilePath } from '../../../server/worker/state-paths.js';
import {
  HOUR,
  NOW,
  WS,
  drawBothTabs,
  makeAttempt,
  monitorTransport,
  overTheWire,
  rawQueue,
  teardown,
  workerRepoId,
  workerTransport
} from './card-parity-fixture.js';

const { forceWindowOf, forceWorker, workerAttached } =
  await import('../../../server/worker/attach.js');

const DEPLOY = 'deploy-1';

/** @param {string} state */
const deployment = (state) => ({
  [DEPLOY]: {
    schema: 1,
    repo_id: WS,
    kind: 'deploy',
    subjects: [{ bead_id: 'W-1', merged_sha: 'c'.repeat(40) }],
    effective_base_sha: 'c'.repeat(40),
    target_base: 'main',
    target_sha: 'c'.repeat(40),
    script_path: 'repo-ops/script/deploy',
    script_mode: '100755',
    script_blob_sha: 'd'.repeat(40),
    state,
    attempt_id: 'run-1',
    requested_at: NOW - HOUR,
    started_at: NOW - HOUR,
    finished_at: state === 'failed' ? NOW : null,
    ...(state === 'failed'
      ? {
          exit_code: 1,
          failure: {
            code: 'script_failed',
            fingerprint: 'f',
            detail: '',
            interrupted: false
          }
        }
      : {}),
    source: 'automatic'
  }
});

/**
 * Draw both tabs over a queue the server's store holds too, and answer the
 * window from that store.
 *
 * @param {Record<string, any>} [patch]
 */
async function drawWithServer(patch = {}) {
  vi.mocked(workerRepoId).mockReturnValue(WS);
  teardown.push(() => vi.mocked(workerRepoId).mockReset());
  const file = queueFilePath(WS);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ ...rawQueue(), ...patch }));
  for (const send of [workerTransport, monitorTransport]) {
    const before = send.getMockImplementation();
    teardown.push(() => send.mockImplementation(/** @type {any} */ (before)));
    send.mockImplementation(
      /** @type {any} */ (
        async (/** @type {string} */ type, /** @type {any} */ payload) =>
          type === 'list-worker-force-targets'
            ? overTheWire(forceWindowOf(WS, payload.subject ?? null))
            : type === 'worker-force'
              ? overTheWire(await forceWorker(WS, payload, 'ws'))
              : null
      )
    );
  }
  return drawBothTabs(undefined, patch);
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

/** @returns {HTMLElement} */
const dialog = () =>
  /** @type {HTMLElement} */ (document.querySelector('dialog.force-window'));

/** @param {string} text */
function press(text) {
  const button = Array.from(dialog().querySelectorAll('button')).find(
    (item) => item.textContent?.trim() === text
  );
  /** @type {HTMLElement} */ (button).click();
}

/**
 * Open the window from one button and read the operations it lists.
 *
 * @param {HTMLElement} mount
 * @param {string} selector
 */
async function listedFrom(mount, selector) {
  /** @type {HTMLElement} */ (mount.querySelector(selector)).click();
  await settle();
  const listed = Array.from(
    dialog().querySelectorAll('[role=radiogroup] label')
  ).map((label) => label.textContent?.replace(/\s+/g, ' ').trim());
  press('취소');
  return listed;
}

beforeEach(() => {
  vi.mocked(workerAttached).mockReturnValue(true);
  teardown.push(() =>
    vi.mocked(workerAttached).mockImplementation(() => false)
  );
});

describe('강제 조작 on both tabs', () => {
  test('stands at the end of the five action groups', async () => {
    const { worker, monitor } = await drawWithServer({
      repo_operations: deployment('failed')
    });
    /** @type {HTMLElement} */ (
      worker.querySelector('.worker-repo-strip')
    ).click();
    /** @type {HTMLElement} */ (
      monitor.querySelector('[data-act="repo-ops"]')
    ).click();

    for (const [mount, head] of /** @type {[HTMLElement, string][]} */ ([
      [worker, '#worker-pane-queue'],
      [monitor, '#monitor-queue']
    ])) {
      const last = [
        '.rtile[data-bead-id="R-1"] .rtile__hd-actions',
        '.worker-mini[data-bead-id="Q-1"] .worker-mini__rowops',
        '.worker-mini[data-bead-id="W-1"] .worker-mini__actions',
        `.worker-ev[data-operation-id="${DEPLOY}"] .worker-ev__acts`,
        `${head} .worker-pane__hd`
      ].map((group) => {
        const button = /** @type {HTMLElement|null|undefined} */ (
          mount.querySelector(group)?.lastElementChild
        );
        return [
          button?.className,
          button?.getAttribute('aria-label'),
          button?.dataset.forceKind,
          button?.dataset.forceId
        ];
      });

      expect(last).toEqual(
        [
          ['bead', 'R-1'],
          ['bead', 'Q-1'],
          ['bead', 'W-1'],
          ['repo_operation', DEPLOY],
          ['', '']
        ].map(([kind, id]) => [
          'op-btn op-btn--icon worker-force__open',
          '강제 조작',
          kind,
          id
        ])
      );
    }
  });

  test.each([
    [{ kind: 'bead', bead_id: 'R-1' }, '.rtile[data-bead-id="R-1"]'],
    [{ kind: 'bead', bead_id: 'Q-1' }, '.worker-mini[data-bead-id="Q-1"]'],
    [{ kind: 'bead', bead_id: 'W-2' }, '.worker-mini[data-bead-id="W-2"]']
  ])('lists what the server lists for %j', async (subject, card) => {
    const { worker, monitor } = await drawWithServer();
    const server = forceWindowOf(WS, /** @type {any} */ (subject)).options.map(
      ({ label, about }) => `${label} ${about}`
    );

    const on_worker = await listedFrom(worker, `${card} .worker-force__open`);
    const on_monitor = await listedFrom(monitor, `${card} .worker-force__open`);

    expect(server.length).toBeGreaterThan(1);
    expect(on_worker).toEqual(server);
    expect(on_monitor).toEqual(server);
  });

  test.each(['worker', 'monitor'])(
    'clears a Bead with no card from the lane head of the %s tab',
    async (tab) => {
      const drawn = await drawWithServer({
        queue: [],
        pr_wait: [],
        merge_shelved: {},
        cleanup_failed: {},
        attempts: {
          'att-left': {
            ...makeAttempt({
              attempt_id: 'att-left',
              bead_id: 'Z-9',
              status: 'paused',
              started_at: NOW - HOUR
            }),
            withdrawn: { at: NOW, from_status: 'running', from_cause: null }
          }
        }
      });
      const mount = tab === 'worker' ? drawn.worker : drawn.monitor;
      const head = tab === 'worker' ? '#worker-pane-queue' : '#monitor-queue';
      /** @type {HTMLElement} */ (
        mount.querySelector(`${head} .worker-pane__hd .worker-force__open`)
      ).click();
      await settle();

      press('Z-9');
      await settle();
      const clear = /** @type {HTMLElement} */ (
        Array.from(dialog().querySelectorAll('label')).find((label) =>
          label.textContent?.includes('Worker 기록 모두 치우기')
        )
      );
      clear.querySelector('input')?.click();
      const interrupt = dialog().querySelector('.force-window__interrupt');
      press('확인');

      await vi.waitFor(() =>
        expect(forceWindowOf(WS, null).leftovers).toEqual([])
      );
      expect(interrupt).toBeNull();
    }
  );
});
