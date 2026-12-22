import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { expect, test, vi } from 'vitest';
import { createMonitorPlacementPanel } from '../../app/views/monitor/placement-panel.js';
import { removeTempDir } from '../../test/remove-temp-dir.js';
import * as registry from '../registry-watcher.js';
import * as attach from '../worker/attach.js';
import { createQueueStore } from '../worker/queue-store.js';
import {
  __resetWorkerRuntimeForTest,
  getWorkerRuntime
} from '../worker/runtime.js';
import * as handlers from './worker-handlers.js';

const sample_count = process.env.BDUI_TIMING_FIVE === '1' ? 5 : 1;
test.each(Array.from({ length: sample_count }, (_, i) => i + 1))(
  '다섯 저장소의 접수와 완료 시간을 분리한다 %i',
  async (sample) => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'monitor-timing-'));
    const repos = Array.from({ length: 5 }, (_, i) => ({
      root_dir: path.join(base, 'root-' + i),
      name: 'repo-' + i
    }));
    const filePathFor = (/** @type {string} */ root) =>
      path.join(root, 'queue.json');
    const store = createQueueStore({ filePathFor });
    getWorkerRuntime().queueStore = store;
    vi.spyOn(registry, 'getAvailableWorkspaces').mockReturnValue(
      repos.map(({ root_dir }) => ({
        path: root_dir,
        database: 'test',
        pid: 0,
        version: '1'
      }))
    );
    const ids = ['UI-1', 'UI-2', 'UI-3'];
    /** @type {Array<[number,string,number,string]>} */
    const events = [];
    let start = performance.now();
    /** @param {string} event
     * @param {string} [root]
     * @param {string} [id] */
    function mark(event, root = '', id = '') {
      events.push([
        Math.round(performance.now() - start),
        event,
        repos.findIndex((repo) => repo.root_dir === root),
        id
      ]);
    }
    vi.spyOn(attach, 'checkWorkerQueueAdmission').mockImplementation(
      async (root, id) => {
        mark('check', root, id);
        if (root === repos[0].root_dir && id === ids[0]) {
          await delay(2000);
          mark('released', root, id);
        }
        return { ok: true, issue: { id, status: 'open' } };
      }
    );
    vi.spyOn(attach, 'tickWorkerQueue').mockImplementation(async (root) => {
      mark('queue', root);
    });
    const latest = new Map(
      repos.map(({ root_dir }) => [
        root_dir,
        { ...store.snapshot(root_dir), auto_position: true, placement_batch: 1 }
      ])
    );
    const panel = createMonitorPlacementPanel({
      repos: () => repos,
      queueOf: (root) => latest.get(root),
      candidatesOf: () => ids.map((id) => ({ id })),
      adopt: (root, queue) => latest.set(root, queue),
      requestRender: () => {
        mark('render');
      },
      showToast: () => {},
      transport: async (type, payload) => {
        const { root_dir } = /** @type {any} */ (payload);
        const handler = /** @type {any} */ (handlers)[
          {
            'worker-queue-place': 'handleWorkerQueuePlace',
            'worker-placement-batch': 'handleWorkerPlacementBatch',
            'worker-placement-batch-status': 'handleWorkerPlacementBatchStatus'
          }[type] || ''
        ];
        if (!handler) {
          return null;
        }
        await delay(50);
        mark('receive', root_dir, type);
        let reply;
        await handler(
          {
            send: (/** @type {string} */ raw) => {
              reply = JSON.parse(raw).payload;
              if (type === 'worker-placement-batch') {
                mark('accepted', root_dir);
              }
            }
          },
          { type, payload, id: 'timing' }
        );
        await delay(50);
        mark('reply', root_dir, type);
        return reply;
      }
    });
    /** @param {string} selector */
    function click(selector) {
      panel.handleClick(
        /** @type {any} */ ({
          closest: (/** @type {string} */ selectors) =>
            selectors.split(', ').includes(selector)
              ? { classList: { contains: () => false } }
              : null
        })
      );
    }
    try {
      click('.mon-plan__open');
      await delay(150);
      events.length = 0;
      start = performance.now();
      mark('click');
      click('.mon-plan__apply-all');
      await vi.waitFor(
        () => expect(events.filter(([, e]) => e === 'queue')).toHaveLength(15),
        { timeout: 7000, interval: 25 }
      );
      await vi.waitFor(
        () => {
          const summary = /** @type {any} */ (panel.summaryTemplate());
          expect(summary.values.join(' ')).toMatch(
            /5개 처리 완료|0건 · 0개 레포/
          );
        },
        { timeout: 2500, interval: 25 }
      );
      mark('visible');
      const fresh = createQueueStore({ filePathFor });
      for (const { root_dir } of repos) {
        expect(
          fresh.snapshot(root_dir).queue.map((row) => row.bead_id)
        ).toEqual(ids);
      }
      const writes = events.filter(
        ([, e, , type]) => e === 'receive' && !type.endsWith('status')
      );
      const early = events.slice(
        0,
        events.findIndex(([, e]) => e === 'released')
      );
      console.info(
        'placement timing',
        JSON.stringify({ sample, writes: writes.length, events })
      );
      if (process.env.BDUI_TIMING_BASELINE === '1') {
        expect(writes).toHaveLength(15);
        expect(early.filter(([, e]) => e === 'queue')).toHaveLength(0);
        return;
      }
      expect(writes).toHaveLength(5);
      expect(early.filter(([, e]) => e === 'accepted')).toHaveLength(5);
      expect(early.filter(([, e, r]) => e === 'queue' && r !== 0)).toHaveLength(
        12
      );
    } finally {
      panel.handleEscape();
      vi.restoreAllMocks();
      __resetWorkerRuntimeForTest();
      removeTempDir(base);
    }
  },
  11000
);
