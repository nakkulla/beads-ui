/**
 * `worker-force` over the WebSocket (worker-force-api §1): a person's click
 * and its change check.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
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
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  removeTempDir(tmp_state);
});

/**
 * @param {(ws: any, req: any) => unknown} handler
 * @param {string} type
 * @param {Record<string, unknown>} payload
 */
async function ask(handler, type, payload) {
  const sent = /** @type {string[]} */ ([]);
  const socket = /** @type {any} */ ({
    readyState: 1,
    OPEN: 1,
    send: (/** @type {string} */ message) => sent.push(String(message))
  });
  setConnWorkspace(socket, /** @type {any} */ ({ root_dir: WS, db_path: '' }));
  await handler(socket, { id: 'request-1', type, payload });
  return JSON.parse(sent[0]);
}

/** @param {Record<string, unknown>} payload */
const click = (payload) =>
  ask(handlers.handleWorkerForce, 'worker-force', {
    actor: { kind: 'click' },
    ...payload
  });

/** @param {Record<string, unknown>} payload */
const list = (payload) =>
  ask(
    handlers.handleListWorkerForceTargets,
    'list-worker-force-targets',
    payload
  );

/**
 * The operation the window offers for a row, as a person's click sends it.
 *
 * @param {Record<string, unknown>} subject
 * @param {string} kind
 * @param {string} action
 */
async function chosen(subject, kind, action) {
  const { payload } = await list({ subject });
  const option = payload.options.find(
    (/** @type {any} */ item) =>
      item.target.kind === kind && item.action === action
  );
  return {
    request_id: `request-${kind}`,
    target: option.target,
    action,
    seen: option.seen,
    expected_revision: payload.revision
  };
}

/**
 * @param {string} bead_id
 * @param {number} [launched_at]
 */
function openConversation(bead_id, launched_at = 100) {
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
      launched_at,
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
const ROW = { kind: 'bead', bead_id: 'UI-1' };
/** The click of REQUEST on the conversation that stands now. */
const settleClick = () => chosen(ROW, 'conversation', 'settle');

test('applies a click made on the current target', async () => {
  openConversation('UI-1');

  const reply = await click(await settleClick());

  expect(reply).toMatchObject({
    ok: true,
    payload: { outcome: 'applied', queue: { revision: expect.any(Number) } }
  });
});

test('asks for a new choice when the target changed before the click arrived', async () => {
  openConversation('UI-1');
  const late = await settleClick();
  const store = getWorkerRuntime().queueStore;
  store.place(WS, {
    bead_id: 'UI-1',
    expected_revision: store.snapshot(WS).revision
  });

  const reply = await click(late);

  expect(reply.payload).toMatchObject({
    applied: false,
    conflict: true,
    reason: 'selection_changed'
  });
  expect(
    store.snapshot(WS).interactive_sessions['UI-1:resolve'].settled_at
  ).toBeNull();
});

describe('a late click on a record that was replaced under the same name', () => {
  const HOLD = {
    runner: /** @type {const} */ ('claude'),
    origin: '/elsewhere',
    target: {
      kind: /** @type {const} */ ('outage'),
      model: 'opus',
      account: null
    }
  };
  const WAIT_ID = 'w-0123456789ab';

  test('leaves the conversation opened again alone', async () => {
    openConversation('UI-1');
    const late = await settleClick();
    const store = getWorkerRuntime().queueStore;
    store.forceSettleConversations(WS, ['UI-1:resolve']);
    openConversation('UI-1', 200);

    const reply = await click(late);

    expect(reply.payload).toMatchObject({ conflict: true });
    expect(
      store.snapshot(WS).interactive_sessions['UI-1:resolve'].settled_at
    ).toBeNull();
  });

  test('leaves the provider hold that stands now alone', async () => {
    const { providerHolds, queueStore } = getWorkerRuntime();
    providerHolds.enter(HOLD);
    const [{ subject }] = (await list({})).payload.leftovers;
    const late = await chosen(subject, 'provider_hold', 'release');
    providerHolds.remove(subject.target_id);
    providerHolds.enter(HOLD);

    const reply = await click(late);

    expect(reply.payload).toMatchObject({ conflict: true });
    expect(Object.keys(queueStore.snapshot(WS).provider_hold)).toEqual([
      'claude'
    ]);
  });

  test('leaves an external wait that went on alone', async () => {
    const { externalWaitStore, externalWait } = getWorkerRuntime();
    const record = {
      wait_id: WAIT_ID,
      bead_id: 'UI-1',
      stage: 'hold',
      owner: { kind: 'worker', attempt_id: 'UI-1-1' },
      jobs: []
    };
    vi.spyOn(externalWaitStore, 'list').mockImplementation(
      () => /** @type {any} */ ([record])
    );
    vi.spyOn(externalWaitStore, 'get').mockImplementation(
      () => /** @type {any} */ (record)
    );
    const stop = vi.spyOn(externalWait, 'stop');
    const late = await chosen(ROW, 'external_wait', 'end');
    record.stage = 'completing';

    const reply = await click(late);

    expect(reply.payload).toMatchObject({ conflict: true });
    expect(stop).not.toHaveBeenCalled();
  });

  test('leaves a deployment request someone took back alone', async () => {
    const store = getWorkerRuntime().queueStore;
    store.admitManualDeploy(WS, {
      repo_id: WS,
      operation_id: 'manual-1',
      request_id: 'settings-request-1',
      placement: 'normal'
    });
    const late = await chosen(
      { kind: 'repo_operation', operation_id: 'manual-1' },
      'repo_operation',
      'run'
    );
    store.cancelRepoOperation(WS, {
      operation_id: 'manual-1',
      repo_id: WS,
      expected_revision: store.snapshot(WS).revision,
      canCancel: () => false
    });

    const reply = await click(late);

    expect(reply.payload).toMatchObject({ conflict: true });
    expect(store.snapshot(WS).force_requests).toEqual({});
  });

  test('takes no click that cannot be compared', async () => {
    openConversation('UI-1');
    const request = await settleClick();

    const reply = await click({ ...request, seen: undefined });

    expect(reply.payload).toMatchObject({
      conflict: true,
      reason: 'selection_changed'
    });
  });
});

test('gives a resent click its saved answer after the revision moved', async () => {
  openConversation('UI-1');
  const request = await settleClick();
  const first = await click(request);
  const store = getWorkerRuntime().queueStore;
  store.place(WS, {
    bead_id: 'UI-1',
    expected_revision: store.snapshot(WS).revision
  });

  const second = await click(request);

  expect(second.payload.steps).toEqual(first.payload.steps);
  expect(second.payload.outcome).toBe('applied');
});

test('lists a row and takes the line a person chose as it is', async () => {
  openConversation('UI-1');
  const shown = await list({ subject: { kind: 'bead', bead_id: 'UI-1' } });
  const [{ target, action, seen }] = shown.payload.options;

  const reply = await click({
    request_id: 'request-window',
    target,
    action,
    seen,
    expected_revision: shown.payload.revision
  });

  expect([target.kind, action]).toEqual(['conversation', 'settle']);
  expect(reply.payload).toMatchObject({
    outcome: 'applied',
    line: '대화 기록을 정산했습니다'
  });
});

test('lists what has no card when no row is named', async () => {
  openConversation('UI-1');

  const reply = await list({});

  expect(reply.payload).toMatchObject({
    options: [],
    leftovers: [
      {
        subject: { kind: 'bead', bead_id: 'UI-1' },
        title: 'UI-1',
        detail: '해결 대화'
      }
    ]
  });
});

test.each([
  ['a row of no known kind', { subject: { kind: 'planet' } }],
  ['a repository nobody registered', { root_dir: '/tmp/example/other' }]
])('answers bad_request for %s', async (_name, payload) => {
  const reply = await list(payload);

  expect(reply).toMatchObject({ ok: false, error: { code: 'bad_request' } });
});

test('names the requests that still wait in the queue it sends', () => {
  const store = getWorkerRuntime().queueStore;
  for (const request_id of ['request-waits', 'request-runs']) {
    store.openForceRequest(
      WS,
      /** @type {any} */ ({
        request_id,
        digest: 'd',
        target: { kind: 'bead', bead_id: 'UI-1' },
        action: 'clear',
        actor: { kind: 'click' },
        reason: null,
        pin: null,
        skipped_checks: []
      })
    );
  }
  store.updateForceRequest(WS, 'request-waits', {
    state: 'queued',
    outcome: 'queued'
  });

  const sent = handlers.decorateQueue(WS, store.snapshot(WS));

  expect(sent).toMatchObject({ force_waiting: ['request-waits'] });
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
