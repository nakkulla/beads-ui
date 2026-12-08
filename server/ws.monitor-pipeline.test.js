import fs from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { MESSAGE_TYPES } from '../app/protocol.js';
import { removeTempDir } from '../test/remove-temp-dir.js';
import * as registry from './registry-watcher.js';
import { sharedVisibleWorkspacesStore } from './visible-workspaces-store.js';
import { __resetWorkerAttachmentsForTest } from './worker/attach.js';
import { getWorkerRuntime } from './worker/runtime.js';
import {
  __resetRegistriesForTest,
  __resetWorkerQueueForTest,
  attachWsServer,
  handleMessage
} from './ws.js';
import { setConnWorkspace } from './ws/context.js';
import {
  __resetMonitorPipelineForTest,
  buildMonitorPipeline,
  buildMonitorWorkspacesState
} from './ws/monitor-handlers.js';
import { decorateQueue, detachWorkerQueue } from './ws/worker-handlers.js';

/** @type {string} */
let tmp_state;

/**
 * A minimal fake socket that records everything the server sends.
 */
function fakeSocket() {
  return {
    sent: /** @type {string[]} */ ([]),
    readyState: 1,
    OPEN: 1,
    /** @param {string} msg */
    send(msg) {
      this.sent.push(String(msg));
    }
  };
}

/**
 * @param {{ sent: string[] }} sock
 * @param {string} id
 * @param {string} type
 * @param {Record<string, unknown>} [payload]
 * @returns {Promise<void>}
 */
async function send(sock, id, type, payload) {
  await handleMessage(
    /** @type {any} */ (sock),
    Buffer.from(JSON.stringify({ id, type, payload }))
  );
}

/**
 * @param {{ sent: string[] }} sock
 * @param {string} id
 * @returns {any}
 */
function replyFor(sock, id) {
  for (const raw of sock.sent) {
    const m = JSON.parse(raw);
    if (m.id === id) {
      return m;
    }
  }
  return null;
}

/**
 * @param {{ sent: string[] }} sock
 * @returns {any[]}
 */
function pipelineSnapshots(sock) {
  return sock.sent
    .map((m) => JSON.parse(m))
    .filter((m) => m.type === 'monitor-pipeline-snapshot')
    .map((m) => m.payload);
}

beforeEach(() => {
  tmp_state = fs.mkdtempSync(path.join(os.tmpdir(), 'bdui-mon-'));
  process.env.XDG_STATE_HOME = tmp_state;
  __resetRegistriesForTest();
  __resetWorkerQueueForTest();
  __resetMonitorPipelineForTest();
  attachWsServer(createServer(), { path: '/ws' });
});

afterEach(() => {
  delete process.env.XDG_STATE_HOME;
  __resetRegistriesForTest();
  __resetWorkerQueueForTest();
  __resetMonitorPipelineForTest();
  __resetWorkerAttachmentsForTest();
  try {
    removeTempDir(tmp_state);
  } catch {
    /* ignore */
  }
});

describe('ws monitor-pipeline channel (UI-nprg)', () => {
  test('carries the three message types in the protocol vocabulary', () => {
    expect(MESSAGE_TYPES).toContain('subscribe-monitor-pipeline');
    expect(MESSAGE_TYPES).toContain('unsubscribe-monitor-pipeline');
    expect(MESSAGE_TYPES).toContain('monitor-pipeline-snapshot');
  });

  test('subscribe emits an initial aggregated snapshot', async () => {
    const sock = fakeSocket();

    await send(sock, 's1', 'subscribe-monitor-pipeline', { id: 'mon' });

    expect(replyFor(sock, 's1').ok).toBe(true);
    const snaps = pipelineSnapshots(sock);
    expect(snaps).toHaveLength(1);
    expect(snaps[0].id).toBe('mon');
    expect(Array.isArray(snaps[0].workspaces)).toBe(true);
  });

  test('unsubscribe reports the subscription it removed', async () => {
    const sock = fakeSocket();
    await send(sock, 's1', 'subscribe-monitor-pipeline', { id: 'mon' });

    await send(sock, 'u1', 'unsubscribe-monitor-pipeline', { id: 'mon' });

    expect(replyFor(sock, 'u1').payload).toEqual({
      id: 'mon',
      unsubscribed: true
    });
  });

  // 승인된 프로토콜의 구독 요청은 payload가 없다.
  test('accepts a payload-less subscribe', async () => {
    const sock = fakeSocket();

    await send(sock, 's1', 'subscribe-monitor-pipeline');

    expect(replyFor(sock, 's1').ok).toBe(true);
    const snaps = pipelineSnapshots(sock);
    expect(snaps).toHaveLength(1);
    expect(snaps[0].id).toBe('monitor:pipeline');
  });
});

describe.each(['unsubscribe', 'disconnect'])(
  'historical usage retention on worker %s (UI-4gth)',
  (operation) => {
    /** @param {ReturnType<typeof fakeSocket>} sock */
    async function leaveWorker(sock) {
      if (operation === 'disconnect') {
        detachWorkerQueue(/** @type {any} */ (sock));
      } else {
        await send(sock, 'worker-off', 'unsubscribe-worker-queue', {
          id: 'worker'
        });
      }
    }

    beforeEach(() => {
      vi.spyOn(registry, 'getAvailableWorkspaces').mockReturnValue([
        {
          path: tmp_state,
          database: path.join(tmp_state, '.beads'),
          pid: process.pid,
          version: 'test'
        }
      ]);
      vi.spyOn(sharedVisibleWorkspacesStore(), 'listHidden').mockReturnValue(
        []
      );
    });

    test.each([
      { monitor: true, hidden: false, retained: true },
      { monitor: true, hidden: true, retained: false },
      { monitor: false, hidden: false, retained: false }
    ])(
      'retains=$retained with monitor=$monitor and hidden=$hidden',
      async ({ monitor, hidden, retained }) => {
        const worker = fakeSocket();
        setConnWorkspace(/** @type {any} */ (worker), {
          root_dir: tmp_state,
          db_path: path.join(tmp_state, '.beads')
        });
        vi.mocked(sharedVisibleWorkspacesStore().listHidden).mockReturnValue(
          hidden ? [tmp_state] : []
        );
        const release = vi.spyOn(
          getWorkerRuntime().workerSessionObservations,
          'releaseHistorical'
        );
        await send(worker, 'worker-on', 'subscribe-worker-queue', {
          id: 'worker'
        });
        if (monitor) {
          await send(fakeSocket(), 'monitor-on', 'subscribe-monitor-pipeline');
        }
        release.mockClear();

        await leaveWorker(worker);

        if (retained) {
          expect(release).not.toHaveBeenCalled();
        } else {
          expect(release).toHaveBeenCalledWith(tmp_state);
        }
      }
    );
  }
);

describe('monitor pipeline done retention (UI-qbbg §4.6)', () => {
  const DAY_MS = 86_400_000;
  const WS_RETENTION = '/tmp/mon-retention';

  /**
   * @param {number} added_at
   * @returns {Record<string, any>}
   */
  function repoWithOneDoneRow(added_at) {
    return {
      revision: 3,
      queue: [],
      pr_wait: [],
      done: [{ bead_id: 'UI-old', added_at }],
      attempts: {}
    };
  }

  /**
   * @param {Record<string, any>} raw
   * @returns {{ workspaces: Array<Record<string, any>>, state: Array<Record<string, any>> }}
   */
  function buildBoth(raw) {
    const seams = {
      listWorkspaces: () => [{ path: WS_RETENTION }],
      listHidden: () => [],
      issuePrefixFor: () => null,
      runnableFor: () => [],
      sessionActiveFor: () => []
    };
    return {
      workspaces: buildMonitorPipeline({
        ...seams,
        snapshotFor: (key) => decorateQueue(key, raw)
      }),
      state: buildMonitorWorkspacesState({
        ...seams,
        snapshotFor: () => raw,
        sessionDefaultsFor: () => ({ values: {}, warnings: [] })
      })
    };
  }

  test('drops a repo whose only done row aged out but keeps its control state', () => {
    const raw = repoWithOneDoneRow(Date.now() - 8 * DAY_MS);

    const { workspaces, state } = buildBoth(raw);

    expect(workspaces).toEqual([]);
    expect(state.map((entry) => entry.root_dir)).toEqual([WS_RETENTION]);
  });

  test('keeps a repo whose done row is still inside the window', () => {
    const raw = repoWithOneDoneRow(Date.now() - 1 * DAY_MS);

    const { workspaces } = buildBoth(raw);

    expect(workspaces.map((entry) => entry.root_dir)).toEqual([WS_RETENTION]);
  });
});

describe('monitor pipeline external PR facts (UI-kyky §6.1)', () => {
  const WS_FOREIGN = '/tmp/mon-foreign';

  test('carries the same overlay fields the worker snapshot gets', () => {
    getWorkerRuntime().externalPrs.replace(
      WS_FOREIGN,
      [
        {
          bead_id: 'UI-ext',
          pr_url: 'https://github.com/other/repo/pull/12',
          pr_number: 12
        }
      ],
      { origin_slug: 'o/r' }
    );
    const raw = { revision: 1, queue: [], pr_wait: [], done: [], attempts: {} };

    const workspaces = buildMonitorPipeline({
      listWorkspaces: () => [{ path: WS_FOREIGN }],
      listHidden: () => [],
      runnableFor: () => [],
      sessionActiveFor: () => [],
      snapshotFor: (/** @type {string} */ key) => decorateQueue(key, raw)
    });

    expect(/** @type {any} */ (workspaces[0]).pr_wait[0]).toMatchObject({
      bead_id: 'UI-ext',
      external: true,
      foreign: true,
      repo_slug: 'other/repo',
      pr_url: 'https://github.com/other/repo/pull/12',
      pr_number: 12
    });
  });
});

describe('monitor pipeline external waits', () => {
  test('counts live records and reuses projected wait verdicts', () => {
    const root_dir = '/tmp/mon-external';
    const rows = ['hold', 'detached', 'completing', 'stopped'].map(
      (stage, i) => ({
        root_dir,
        bead_id: `A-${i}`,
        wait_id: `w-${i}`,
        stage
      })
    );
    const seams = {
      listWorkspaces: () => [{ path: root_dir }],
      listHidden: () => [],
      runnableFor: () => [],
      sessionActiveFor: () => [],
      snapshotFor: () => ({
        revision: 1,
        queue: [],
        pr_wait: [],
        done: [],
        attempts: {},
        external_waits: rows,
        wait_reasons: [
          {
            kind: 'external_job',
            subject: { bead_id: 'A-1', root_dir },
            verdict: 'overdue'
          }
        ]
      })
    };

    const workspaces = buildMonitorPipeline(seams);
    const state = buildMonitorWorkspacesState({
      ...seams,
      issuePrefixFor: () => null,
      sessionDefaultsFor: () => ({ values: {}, warnings: [] })
    });

    expect(workspaces[0].external_waits).toEqual(rows);
    expect(state[0]).toMatchObject({
      external_wait_count: 3,
      external_wait_attention_count: 1
    });
  });
});

describe('monitor pipeline implementation actor (UI-ys18 §5.1)', () => {
  const WS_ACTOR = '/tmp/mon-impl-actor';

  test('carries the same decorated impl_actor the worker snapshot gets', () => {
    const now = Date.now();
    const raw = {
      revision: 1,
      queue: [],
      pr_wait: [],
      done: [{ bead_id: 'UI-done', added_at: now }],
      attempts: {
        'att-1': {
          attempt_id: 'att-1',
          bead_id: 'UI-done',
          status: 'done',
          finished_at: now,
          receipt_check: {
            checks: {
              exec_receipt: `delegated:gpt-5-codex:high@${'a'.repeat(40)}`
            }
          }
        }
      }
    };

    const workspaces = buildMonitorPipeline({
      listWorkspaces: () => [{ path: WS_ACTOR }],
      listHidden: () => [],
      runnableFor: () => [],
      sessionActiveFor: () => [],
      snapshotFor: (key) => decorateQueue(key, raw)
    });

    const attempts = /** @type {any} */ (workspaces[0]).attempts;
    expect(attempts['att-1'].impl_actor.label).toBe('gpt-5-codex/high');
    expect(attempts['att-1']).not.toHaveProperty('receipt_check');
  });
});
