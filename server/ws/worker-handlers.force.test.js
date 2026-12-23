/**
 * `worker-force` over the WebSocket (worker-force-api §1): a person's click
 * and its change check.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { removeTempDir } from '../../test/remove-temp-dir.js';

const WS = '/tmp/example/force-ws';

vi.mock('../registry-watcher.js', async (importOriginal) => ({
  .../** @type {any} */ (await importOriginal()),
  getAvailableWorkspaces: () => [{ path: WS }]
}));

const { setConnWorkspace } = await import('./context.js');
const { __resetWorkerRuntimeForTest, getWorkerRuntime } =
  await import('../worker/runtime.js');
const { __resetWorkerAttachmentsForTest } = await import('../worker/attach.js');
const handlers = await import('./worker-handlers.js');

/** @type {string} */
let tmp_state;

beforeEach(() => {
  tmp_state = fs.mkdtempSync(path.join(os.tmpdir(), 'bdui-force-ws-'));
  vi.stubEnv('XDG_STATE_HOME', tmp_state);
  __resetWorkerRuntimeForTest();
  handlers.__resetWorkerQueueForTest();
});

afterEach(() => {
  __resetWorkerAttachmentsForTest();
  handlers.__resetWorkerQueueForTest();
  vi.unstubAllEnvs();
  removeTempDir(tmp_state);
});

/** @param {Record<string, unknown>} payload */
async function click(payload) {
  const sent = /** @type {string[]} */ ([]);
  const socket = /** @type {any} */ ({
    readyState: 1,
    OPEN: 1,
    send: (/** @type {string} */ message) => sent.push(String(message))
  });
  setConnWorkspace(socket, /** @type {any} */ ({ root_dir: WS, db_path: '' }));
  await handlers.handleWorkerForce(
    socket,
    /** @type {any} */ ({
      id: 'request-1',
      type: 'worker-force',
      payload: { actor: { kind: 'click' }, ...payload }
    })
  );
  return JSON.parse(sent[0]);
}

/** @param {string} bead_id */
function openConversation(bead_id) {
  const store = getWorkerRuntime().queueStore;
  store.recordInteractiveSession(
    WS,
    /** @type {any} */ ({
      bead_id,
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
  return store.snapshot(WS).revision;
}

const REQUEST = {
  request_id: 'request-click',
  target: { kind: 'conversation', conversation_key: 'UI-1:resolve' },
  action: 'settle'
};

test('applies a click made on the current target', async () => {
  const expected_revision = openConversation('UI-1');

  const reply = await click({ ...REQUEST, expected_revision });

  expect(reply).toMatchObject({
    ok: true,
    payload: { outcome: 'applied', queue: { revision: expect.any(Number) } }
  });
});

test('asks for a new choice when the target changed before the click arrived', async () => {
  const expected_revision = openConversation('UI-1');
  const store = getWorkerRuntime().queueStore;
  store.place(WS, {
    bead_id: 'UI-1',
    expected_revision: store.snapshot(WS).revision
  });

  const reply = await click({ ...REQUEST, expected_revision });

  expect(reply.payload).toMatchObject({
    applied: false,
    conflict: true,
    reason: 'selection_changed'
  });
  expect(
    store.snapshot(WS).interactive_sessions['UI-1:resolve'].settled_at
  ).toBeNull();
});

test('gives a resent click its saved answer after the revision moved', async () => {
  const expected_revision = openConversation('UI-1');
  const first = await click({ ...REQUEST, expected_revision });
  const store = getWorkerRuntime().queueStore;
  store.place(WS, {
    bead_id: 'UI-1',
    expected_revision: store.snapshot(WS).revision
  });

  const second = await click({ ...REQUEST, expected_revision });

  expect(second.payload.steps).toEqual(first.payload.steps);
  expect(second.payload.outcome).toBe('applied');
});

test('answers bad_request with the reason code', async () => {
  const reply = await click({
    ...REQUEST,
    target: { kind: 'planet' },
    expected_revision: 0
  });

  expect(reply).toMatchObject({
    ok: false,
    error: { code: 'bad_request', details: { code: 'target_invalid' } }
  });
});
