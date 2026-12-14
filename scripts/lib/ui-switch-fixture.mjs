import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { URL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { gunzipSync } from 'node:zlib';
import { isReadRequest } from '../../app/data/channel-recovery.js';
import { loadExecutionDefaults } from '../../server/worker/execution-defaults.js';

export const ORIGIN = 'https://board.invalid';
const root_dir = '/fixture/alpha';
const issue = 'UI-' + 'long-id-'.repeat(4) + '1';
const title = '긴 제목과 여러 상태를 함께 표시합니다 '.repeat(9);

/** @param {import('playwright-core').BrowserContext} context */
export async function isolate(context) {
  const assets = new Map();
  for (const file of [
    'index.html',
    'main.bundle.js',
    'styles.css',
    'styles/base.css',
    'styles/components.css',
    'styles/tokens.css',
    'next/index.html',
    'next/main.bundle.js',
    'next/main.bundle.css'
  ]) {
    const packed = file.startsWith('next/');
    const data = await readFile(
      new URL('../../app/' + file + (packed ? '.gz' : ''), import.meta.url)
    );
    assets.set(
      '/' + file.replace('index.html', ''),
      packed ? gunzipSync(data) : data
    );
  }
  const now = Date.now();
  const board = {
    root_dir,
    name: 'alpha',
    revision: 7,
    slots: 3,
    serial_lane_count: 1,
    auto_advance: false,
    auto_merge: false,
    queue: [{ bead_id: 'UI-wait', added_at: now }],
    serial_lanes: [],
    done: [],
    bead_blocked_by: { 'UI-wait': ['UI-run', 'UI-2', 'UI-3', 'UI-4', 'UI-5'] },
    bead_titles: { 'UI-wait': title, 'UI-run': title, 'UI-pr': 'PR 확인' },
    attempts: {
      one: {
        attempt_id: 'one',
        bead_id: 'UI-run',
        status: 'running',
        runtime: 'codex',
        session_id: 'session-1',
        started_at: now - 60000,
        last_event_at: now
      }
    },
    runnable: [
      {
        bead_id: issue,
        priority: 1,
        title,
        route: 'spec_backed',
        labels: ['complex', 'frontend', 'backend', 'session-preferred']
      }
    ],
    pr_wait: [{ bead_id: 'UI-pr', added_at: now }],
    pr_observations: {
      'UI-pr': {
        pr: {
          state: 'OPEN',
          number: 42,
          url: 'https://example.invalid/pull/42'
        }
      }
    },
    session_defaults_state: 'ready',
    session_defaults: { impl_runtime: 'claude' },
    runner_catalog: {
      runners: {
        claude: { models: { opus: { id: 'opus', efforts: ['high'] } } },
        codex: { models: { sol: { id: 'sol', efforts: ['medium'] } } }
      },
      model_index: { opus: 'claude', sol: 'codex' }
    },
    execution_defaults: loadExecutionDefaults()
  };
  const schedule = { scheduled: 'on', auto: 'off', interval_days: 17 };
  const state = {
    reads: 0,
    writes: [],
    errors: [],
    schedule,
    board,
    afterSave: 0
  };
  await context.route('**/*', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const name = url.pathname;
    if (url.origin !== ORIGIN) {
      state.errors.push('external request');
      return route.abort();
    }
    if (request.method() !== 'GET') {
      state.writes.push(name);
      if (
        name === '/api/maintenance/schedule-settings' &&
        request.method() === 'POST'
      ) {
        const body = request.postDataJSON();
        if (!isDeepStrictEqual(body.original, schedule)) {
          return route.fulfill({
            status: 409,
            json: { ok: false, stale: true }
          });
        }
        Object.assign(schedule, body.settings);
        return route.fulfill({ json: { ok: true, result: schedule } });
      }
      return route.abort();
    }
    if (assets.has(name)) {
      return route.fulfill({
        body: assets.get(name),
        contentType: name.endsWith('.js')
          ? 'text/javascript'
          : name.endsWith('.css')
            ? 'text/css'
            : 'text/html'
      });
    }
    if (name === '/api/maintenance/schedule-settings') {
      return route.fulfill({ json: schedule });
    }
    return route.fulfill({ json: { accounts: [], ok: true } });
  });
  await context.routeWebSocket('**/*', (socket) => {
    assert.equal(socket.url(), 'wss://board.invalid/ws');
    socket.onMessage((raw) => {
      const { type, id, payload: p = {} } = JSON.parse(raw);
      const send = (body) => socket.send(JSON.stringify(body));
      const push = (name, fields) =>
        send({
          type: name,
          id: 'event',
          payload: { type: name, id: p.id, seq: 1, ...fields }
        });
      let result = {};
      if (!isReadRequest(type)) {
        state.writes.push(type);
        if (
          type === 'worker-automation-toggle' ||
          type === 'worker-merge-auto-toggle'
        ) {
          assert.equal(p.root_dir, root_dir);
          assert.equal(p.expected_revision, board.revision);
          assert.equal(p.on, true);
          board[
            type === 'worker-automation-toggle' ? 'auto_advance' : 'auto_merge'
          ] = p.on;
          board.revision++;
          return send({
            type,
            id,
            ok: true,
            payload: { applied: true, queue: board }
          });
        }
        if (
          type !== 'set-session-defaults' ||
          p.root_dir !== root_dir ||
          p.expected_revision !== 's1'
        ) {
          state.errors.push('unexpected write');
          return send({ type, id, ok: false, error: { code: 'bad_request' } });
        }
        Object.assign(board.session_defaults, p.values);
        // The write reached storage but the caller needs to re-read it.
        return send({
          type,
          id,
          ok: false,
          error: { code: 'timeout', message: 'timeout' }
        });
      }
      state.reads++;
      if (type === 'list-workspaces') {
        result = {
          workspaces: [{ path: root_dir, database: root_dir }],
          hidden: [],
          current: { root_dir, db_path: root_dir }
        };
      } else if (type === 'get-session-defaults') {
        if (board.session_defaults.impl_runtime === 'codex') {
          state.afterSave++;
        }
        result = {
          root_dir,
          revision:
            board.session_defaults.impl_runtime === 'claude' ? 's1' : 's2',
          values: board.session_defaults,
          worker_url: { status: 'ok' },
          queue_settings: {
            revision: board.revision,
            slots: 3,
            serial_lane_count: 1
          }
        };
      } else if (type === 'get-workspace-accounts') {
        result = { root_dir, revision: 'a1', state: 'usable', values: {} };
      }
      send({ type, id, ok: true, payload: result });
      if (type === 'subscribe-monitor-pipeline') {
        push('monitor-pipeline-snapshot', {
          workspaces: [board],
          workspaces_state: [board]
        });
      } else if (type === 'subscribe-worker-queue') {
        push('worker-queue-snapshot', { root_dir, queue: board });
      } else if (type === 'subscribe-list') {
        push('snapshot', {
          revision: 1,
          issues:
            p.type === 'issue-detail'
              ? [{ id: p.params.id, title, metadata: {}, status: 'open' }]
              : []
        });
      } else if (type === 'subscribe-session-log') {
        push('session-log-snapshot', {
          attempt_id: p.attempt_id,
          lines: [],
          last_event_at: now
        });
      }
    });
  });
  return state;
}
