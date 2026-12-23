/**
 * `POST /api/worker/force` (worker-force-api §1, §6): the session's entry.
 */
import fs from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { removeTempDir } from '../../test/remove-temp-dir.js';

const WS = path.join(os.tmpdir(), 'bdui-force-route-ws');

vi.mock('../registry-watcher.js', async (importOriginal) => ({
  .../** @type {any} */ (await importOriginal()),
  getAvailableWorkspaces: () => [{ path: WS }]
}));

const { createApp } = await import('../app.js');
const { __resetWorkerAttachmentsForTest } = await import('../worker/attach.js');
const { __resetWorkerRuntimeForTest, getWorkerRuntime } =
  await import('../worker/runtime.js');
const { __resetWorkerQueueForTest } = await import('../ws/worker-handlers.js');

/** @type {string} */
let tmp_state;
/** @type {import('node:http').Server} */
let server;
/** @type {string} */
let url;

beforeEach(async () => {
  tmp_state = fs.mkdtempSync(path.join(os.tmpdir(), 'bdui-force-route-'));
  vi.stubEnv('XDG_STATE_HOME', tmp_state);
  __resetWorkerRuntimeForTest();
  __resetWorkerQueueForTest();
  server = createServer(
    createApp({
      host: '127.0.0.1',
      port: 0,
      app_dir: path.resolve('app'),
      root_dir: WS,
      frontend_mode: 'live'
    })
  );
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(undefined));
  });
  const address = /** @type {import('node:net').AddressInfo} */ (
    server.address()
  );
  url = `http://127.0.0.1:${address.port}/api/worker/force`;
});

afterEach(async () => {
  await new Promise((resolve) => server.close(() => resolve(undefined)));
  __resetWorkerAttachmentsForTest();
  vi.unstubAllEnvs();
  removeTempDir(tmp_state);
});

/** @param {Record<string, unknown>} body */
async function post(body) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body)
  });
  return {
    status: response.status,
    body: /** @type {any} */ (await response.json())
  };
}

/** One open conversation record on the live store. */
function openConversation() {
  getWorkerRuntime().queueStore.recordInteractiveSession(
    WS,
    /** @type {any} */ ({
      bead_id: 'UI-1',
      kind: 'resolve',
      provider: 'claude',
      session_id: 'conversation-session',
      session_id_source: 'launch',
      mode: 'fork',
      source: 'attempt',
      attempt_id: null,
      tmux_session: 'main',
      tmux_window: 'resolve',
      pane_id: '%1',
      cwd: WS,
      launched_at: 100,
      settled_at: null,
      settled_by: null,
      state: 'live'
    })
  );
}

const REQUEST = {
  request_id: 'request-route',
  root_dir: WS,
  target: { kind: 'conversation', conversation_key: 'UI-1:resolve' },
  action: 'settle',
  actor: { kind: 'session', session_ref: 'claude:person-session@host' },
  reason: '창이 이미 닫혔다'
};

test('applies a session request and answers with the queue it left', async () => {
  openConversation();

  const reply = await post(REQUEST);

  expect(reply.status).toBe(200);
  expect(reply.body).toMatchObject({
    ok: true,
    outcome: 'applied',
    steps: [{ step: 'settle:conversation UI-1:resolve', result: 'ok' }],
    skipped_checks: ['conversation_open'],
    queue: {
      revision: getWorkerRuntime().queueStore.snapshot(WS).revision,
      lanes: [{ id: 'parallel', entries: [] }, { id: 's1' }]
    }
  });
});

test('answers 400 with a code for a click', async () => {
  openConversation();

  const reply = await post({ ...REQUEST, actor: { kind: 'click' } });

  expect(reply).toMatchObject({
    status: 400,
    body: { ok: false, error: 'bad_request', code: 'click_over_rest' }
  });
});

test('answers 400 for a directory nobody registered', async () => {
  const reply = await post({ ...REQUEST, root_dir: '/tmp/elsewhere' });

  expect(reply).toMatchObject({
    status: 400,
    body: { error: 'bad_request', code: 'workspace_unknown' }
  });
});
