import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, expect, test, vi } from 'vitest';
import {
  __registerWorkerAttachmentForTest,
  __resetWorkerAttachmentsForTest
} from '../worker/attach.js';
import { createHistoryFeed } from '../worker/history-feed.js';
import { createNoticeOwner } from '../worker/notice-owner.js';
import { createQueueStore } from '../worker/queue-store.js';
import {
  noticeOwnerPath,
  queueFilePath,
  workspaceSlug
} from '../worker/state-paths.js';
import { createWorkerDelivery } from '../worker/worker-delivery.js';
import { registerNoticeOwnerRoutes } from './worker-notice-owner.js';

const ROOT = '/registered/workspace';
const KEY = 'notice:UI-1:0123456789abcdef';
const BASE = '/api/worker/notice-owner';

beforeEach(() => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'notice-route-'));
  vi.stubEnv('XDG_STATE_HOME', home);
  vi.useFakeTimers({ now: 100 });
  return () => {
    __resetWorkerAttachmentsForTest();
    vi.useRealTimers();
    vi.unstubAllEnvs();
    fs.rmSync(home, { recursive: true, force: true });
  };
});

function routes() {
  const feed = createHistoryFeed({ workspace_root: ROOT });
  const hold = vi.fn().mockResolvedValue(undefined);
  const owner = createNoticeOwner({
    workspace_root: ROOT,
    feed,
    notifier: /** @type {any} */ ({ hold })
  });
  const app = { get: vi.fn(), post: vi.fn() };
  const service = vi.fn().mockReturnValue(owner);
  registerNoticeOwnerRoutes(/** @type {any} */ (app), {
    workspaceKey: (raw) => (raw === ROOT ? ROOT : null),
    service
  });
  /**
   * @param {'get'|'post'} method
   * @param {string} suffix
   * @param {Object} params
   * @param {number} [status]
   */
  function call(method, suffix, params, status = 200) {
    const response = {
      set: vi.fn(),
      status: vi.fn().mockReturnThis(),
      json: vi.fn()
    };
    const handler = app[method].mock.calls.find(
      ([url]) => url === BASE + suffix
    )?.[1];
    const data = { root_dir: ROOT, ...params };
    handler(method === 'get' ? { query: data } : { body: data }, response);
    expect(response.set).toHaveBeenCalledWith('Cache-Control', 'no-store');
    expect(response.status.mock.calls[0]?.[0] ?? 200).toBe(status);
    return response.json.mock.calls[0][0];
  }
  return { service, call, feed, owner, hold, app };
}

function windowRoute() {
  const { app, feed, owner } = routes();
  const hub = vi.fn();
  const workerDelivery = createWorkerDelivery({
    root_dir: ROOT,
    store: createQueueStore(),
    feed,
    owner,
    hub
  });
  __registerWorkerAttachmentForTest(
    ROOT,
    /** @type {any} */ ({ workerDelivery })
  );
  /**
   * @param {string} op
   * @param {any} [body]
   * @param {string} [peer]
   * @param {any} [headers]
   */
  async function post(op, body = {}, peer = '127.0.0.1', headers = {}) {
    const res = {
      set: vi.fn(),
      status: vi.fn().mockReturnThis(),
      json: vi.fn()
    };
    const handler = app.post.mock.calls.find(
      ([url]) => url === '/api/worker/session-window/' + op
    )?.[1];
    await handler(
      {
        method: 'POST',
        socket: { remoteAddress: peer, localAddress: '127.0.0.1' },
        headers,
        body: { root_dir: ROOT, ...body }
      },
      res
    );
    expect(res.set).toHaveBeenCalledWith('Cache-Control', 'no-store');
    return {
      status: res.status.mock.calls[0]?.[0] ?? 200,
      body: res.json.mock.calls[0][0]
    };
  }
  return { post, hub };
}

test.each(['inspect', 'reserve', 'status', 'finish'])(
  'restricts window %s to the registered local connection',
  async (op) => {
    const { post, hub } = windowRoute();

    const replies = await Promise.all([
      post(op, {}, '192.0.2.4'),
      post(op, {}, undefined, { 'x-forwarded-for': '127.0.0.1' }),
      post(op, {}, undefined, { origin: 'https://example.org' }),
      post(op, { root_dir: '/other' })
    ]);

    expect(replies.map((r) => r.status)).toEqual([403, 403, 403, 403]);
    expect(hub).not.toHaveBeenCalled();
  }
);

test.each(['inspect', 'reserve', 'status', 'finish'])(
  'refuses malformed window %s without trusting caller approval',
  async (op) => {
    const { post, hub } = windowRoute();
    const ids = {
      attempt_id: 'a',
      binding: 'b'.repeat(64),
      request_id: 'c'.repeat(64)
    };

    const reply = await post(op, { ...ids, version: 1, approved: true });

    expect(reply).toEqual({
      status: 200,
      body: { ...ids, version: 1, state: 'refused' }
    });
    expect(hub).not.toHaveBeenCalled();
  }
);

test('distinguishes a forged finish from a hub lookup that never answered', async () => {
  const { post, hub } = windowRoute();
  const data = {
    version: 1,
    attempt_id: 'a',
    bead_id: 'UI-1',
    session_id: 's',
    workspace_id: workspaceSlug(ROOT),
    operation: 'close-pane',
    binding: 'b'.repeat(64),
    control: 'a'.repeat(64),
    request_id: 'c'.repeat(64),
    fingerprint: 'd'.repeat(64),
    source: 'notice',
    receipt: 'button',
    revision: 'step',
    expires: 10,
    inactive: false,
    owner: [12, 34],
    target: {
      socket: 'socket',
      run_id: 'run',
      workspace: 'w',
      tab: 't',
      pane: 'p',
      terminal: 'tty',
      pgid: 12,
      start: '34',
      generation: '1',
      input_gen: '1'
    }
  };
  const body = { ...data, reservation: null, result: { status: 'refused' } };
  hub
    .mockResolvedValueOnce({
      ok: true,
      version: 1,
      window_request: {
        stage: 'finishing',
        request: { ...data, source: 'user' },
        result: body.result
      }
    })
    .mockRejectedValueOnce(new Error('private hub path'));

  const forged = await post('finish', body);
  const unknown = await post('finish', body);
  const status = await post('status', data);

  expect(forged).toMatchObject({ status: 200, body: { state: 'refused' } });
  expect(unknown).toEqual({
    status: 503,
    body: { error: 'worker_session_unavailable' }
  });
  expect(status.body.state).toBe('refused');
});

test('W1 advertises only shared thread operations and preserves cutover on probe failure', async () => {
  const { app, owner, feed } = routes();
  const hub = vi
    .fn()
    .mockResolvedValueOnce({
      ok: true,
      protocol: 1,
      worker_thread_text: {
        version: 1,
        agents: ['codex', 'codex', 'other'],
        kinds: ['answer', 'unknown']
      },
      worker_dialog_decision: {
        version: 1,
        agents: {
          agy: ['plan', 'plan', 'bogus'],
          codex: ['other'],
          other: ['trust']
        }
      }
    })
    .mockResolvedValueOnce({
      ok: true,
      protocol: 1,
      worker_dialog_decision: { version: 1, agents: { claude: ['trust'] } }
    })
    .mockRejectedValueOnce(new Error('offline'));
  const workerDelivery = createWorkerDelivery({
    root_dir: ROOT,
    store: createQueueStore(),
    feed,
    owner,
    hub
  });
  __registerWorkerAttachmentForTest(
    ROOT,
    /** @type {any} */ ({ workerDelivery })
  );
  const get = app.get.mock.calls.find(
    ([url]) => url === BASE + '/cutover'
  )?.[1];
  const res = { set: vi.fn(), json: vi.fn() };

  await get({ query: { root_dir: ROOT } }, res);
  await get({ query: { root_dir: ROOT } }, res);
  await get({ query: { root_dir: ROOT } }, res);

  expect(res.json.mock.calls).toEqual([
    [
      {
        ...owner.getCutover(),
        worker_dialog_decision: { version: 1, agents: { agy: ['plan'] } },
        worker_thread_text: { version: 1, agents: ['codex'], kinds: ['answer'] }
      }
    ],
    [
      {
        ...owner.getCutover(),
        worker_dialog_decision: { version: 1, agents: { claude: ['trust'] } }
      }
    ],
    [owner.getCutover()]
  ]);
});

test('pins the cutover to the latest feed sequence on a real change only', async () => {
  const { call, feed, owner } = routes();
  feed.record({
    source_event_id: 'start',
    kind: 'dispatched',
    bead_id: 'UI-1'
  });

  const result = call('post', '/cutover', { enabled: true });
  await owner.notifier.hold({ bead_id: 'UI-1', failure_class: 'hold' });
  vi.advanceTimersByTime(100);

  expect(result).toEqual({ enabled: true, at: 100, seq: 1 });
  expect(call('post', '/cutover', { enabled: true })).toEqual(result);
  expect(call('get', '/cutover', {})).toEqual(result);
});

test.each(['/claim', '/handoff-failed'])(
  'reads without sending and awards %s once',
  async (suffix) => {
    const { call, owner, hold, feed } = routes();
    owner.setCutover(true);
    await owner.notifier.hold({
      bead_id: 'UI-1',
      failure_class: 'hold',
      title: 'private'
    });
    const key = feed.read().events[0].refs.notice_key;
    const body = suffix === '/claim' ? { key, claimant: 'bridge' } : { key };
    const claimant = suffix === '/claim' ? 'bridge' : 'worker';

    const result = call('get', '', { key });
    expect(hold).not.toHaveBeenCalled();
    const claimed = call('post', suffix, body);

    expect(result).toEqual({
      key,
      owner: null,
      state: 'pending',
      first_requested_at: 100,
      deadline_at: 10100
    });
    expect(claimed).toEqual({ key, owner: claimant, claimed: true });
    expect(call('post', suffix, body)).toEqual({ ...claimed, claimed: false });
    expect(hold).toHaveBeenCalledTimes(claimant === 'bridge' ? 0 : 1);
  }
);

test.each([
  { suffix: '/cutover', body: { root_dir: '/other', enabled: true } },
  { suffix: '/cutover', body: { enabled: 'true' } },
  { suffix: '/claim', body: { key: KEY, claimant: 'worker' } },
  {
    suffix: '/handoff-failed',
    body: { key: 'notice:../UI-1:0123456789abcdef' }
  }
])('rejects invalid notice requests %j', ({ suffix, body }) => {
  const { call, service } = routes();

  const result = call('post', suffix, body, 400);

  expect(result).toEqual({ error: 'bad_request' });
  expect(service).not.toHaveBeenCalled();
});

test('reports absent notices without a send', () => {
  const { call, hold } = routes();

  const result = call('post', '/handoff-failed', { key: KEY }, 404);

  expect(result).toEqual({ error: 'unknown_notice' });
  expect(hold).not.toHaveBeenCalled();
});

/**
 * One notice of a failed deployment, and the route that says what it offers.
 *
 * @param {string} summary - What the script left.
 */
async function actionsRoute(summary) {
  const merged = '1'.repeat(40);
  const file = queueFilePath(ROOT);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    JSON.stringify({
      pr_wait: [{ bead_id: 'UI-1', added_at: 1, merge_sha: merged }],
      repo_operations: {
        run: {
          schema: 1,
          kind: 'deploy',
          repo_id: ROOT,
          attempt_id: 'run-1',
          state: 'failed',
          subjects: [{ bead_id: 'UI-1', merged_sha: merged }],
          effective_base_sha: 'b'.repeat(40),
          target_base: 'main',
          target_sha: merged,
          source: 'automatic',
          script_mode: '100755',
          script_blob_sha: 'c'.repeat(40),
          failure: { code: 'script_failed', fingerprint: 'f', summary }
        }
      },
      cleanup_failed: {
        'UI-1': {
          step: 'repo_operations',
          reason: 'script_failed',
          at: 10,
          deploy_operation_id: 'run'
        }
      }
    })
  );
  const owner = createNoticeOwner({
    workspace_root: ROOT,
    feed: createHistoryFeed({ workspace_root: ROOT }),
    notifier: /** @type {any} */ ({
      needsHuman: vi.fn().mockResolvedValue(undefined)
    }),
    queue: () => createQueueStore().snapshot(ROOT)
  });
  owner.setCutover(true);
  await owner.notifier.needsHuman({
    bead_id: 'UI-1',
    failure_class: '배포 실패'
  });
  const [key] = Object.keys(
    JSON.parse(fs.readFileSync(noticeOwnerPath(ROOT), 'utf8')).records
  );
  const app = { get: vi.fn(), post: vi.fn() };
  registerNoticeOwnerRoutes(/** @type {any} */ (app), {
    workspaceKey: (raw) => (raw === ROOT ? ROOT : null),
    service: /** @type {any} */ (() => owner)
  });
  const handler = app.get.mock.calls.find(
    ([url]) => url === BASE + '/actions'
  )?.[1];
  /**
   * @param {Record<string, any>} [query]
   * @param {{ peer?: string, headers?: Record<string, string> }} [from]
   */
  async function ask(query = {}, { peer = '127.0.0.1', headers = {} } = {}) {
    const response = {
      set: vi.fn(),
      status: vi.fn().mockReturnThis(),
      json: vi.fn()
    };
    await handler(
      {
        method: 'GET',
        query: { root_dir: ROOT, key, ...query },
        headers,
        socket: { remoteAddress: peer, localAddress: '100.64.0.1' }
      },
      response
    );
    return {
      status: response.status.mock.calls[0]?.[0] ?? 200,
      body: response.json.mock.calls[0][0]
    };
  }
  return { key, ask };
}

test('gives the cause of a notice as a public line, with its actions', async () => {
  const { key, ask } = await actionsRoute(
    'deploy failed: token=abcdef0123 in /Users/someone/private/repo-ops.log\nsecond line'
  );

  const { status, body } = await ask();

  expect(status).toBe(200);
  expect(body).toMatchObject({ version: 1, key, state: 'open', next: null });
  expect(body.cause).toBe('deploy failed: [redacted] in repo-ops.log');
  expect(body.actions.map((/** @type {any} */ action) => action.id)).toEqual([
    'retry',
    'session'
  ]);
});

test.each([
  ['another device', { peer: '100.64.0.9' }],
  ['a web page', { headers: { origin: 'https://example.com' } }],
  ['a proxy', { headers: { 'x-forwarded-for': '100.64.0.9' } }]
])('keeps the cause of a notice from %s', async (_name, from) => {
  const { ask } = await actionsRoute('private cause');

  const answer = await ask({}, from);

  expect(answer).toEqual({
    status: 403,
    body: { error: 'unverified_worker' }
  });
});

test.each([
  ['a notice nobody made', { key: KEY }, 404, 'unknown_notice'],
  ['a key that is none', { key: 'notice:../UI-1' }, 400, 'bad_request'],
  ['another workspace', { root_dir: '/other' }, 403, 'unverified_worker']
])('has no actions for %s', async (_name, query, status, error) => {
  const { ask } = await actionsRoute('cause');

  const answer = await ask(query);

  expect(answer).toEqual({ status, body: { error } });
});

test.each([false, true])('hides attachment failures (throws=%s)', (throws) => {
  const { call, service } = routes();
  service.mockImplementation(() => {
    if (throws) {
      throw new Error('/private/path');
    }
    return undefined;
  });

  const result = call('get', '', { key: KEY }, 503);

  expect(result).toEqual({ error: 'notice_owner_unavailable' });
});
