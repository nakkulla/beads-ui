import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, expect, test, vi } from 'vitest';
import { createHistoryFeed } from '../worker/history-feed.js';
import { createNoticeOwner } from '../worker/notice-owner.js';
import { registerNoticeOwnerRoutes } from './worker-notice-owner.js';

const ROOT = '/registered/workspace';
const KEY = 'notice:UI-1:0123456789abcdef';
const BASE = '/api/worker/notice-owner';

beforeEach(() => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'notice-route-'));
  vi.stubEnv('XDG_STATE_HOME', home);
  vi.useFakeTimers({ now: 100 });
  return () => {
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
  return { service, call, feed, owner, hold };
}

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
