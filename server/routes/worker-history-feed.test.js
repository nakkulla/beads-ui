import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, expect, test, vi } from 'vitest';
import { createHistoryFeed } from '../worker/history-feed.js';
import { registerHistoryFeedRoutes } from './worker-history-feed.js';

const ROOT = '/registered/workspace';

beforeEach(() => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'feed-route-'));
  vi.stubEnv('XDG_STATE_HOME', home);
  return () => {
    vi.unstubAllEnvs();
    fs.rmSync(home, { recursive: true, force: true });
  };
});

/** @param {any} [queue] */
function routes(queue) {
  const feed = createHistoryFeed({
    workspace_root: ROOT,
    now: () => 100,
    snapshot: () =>
      queue && {
        cleanup_failed: {},
        completion_intents: {},
        pr_wait: [],
        attempts: {},
        ...queue
      }
  });
  const get = vi.fn();
  registerHistoryFeedRoutes(/** @type {any} */ ({ get }), {
    workspaceKey: (raw) => (raw === ROOT ? ROOT : null),
    service: () => feed
  });
  /**
   * @param {Object} query
   * @param {string} [suffix]
   * @param {Object} [request]
   */
  function read(query, suffix = '', request = {}) {
    const response = {
      status: vi.fn().mockReturnThis(),
      set: vi.fn().mockReturnThis(),
      json: vi.fn()
    };
    const handler = get.mock.calls.find(
      ([url]) => url === '/api/worker/history-feed' + suffix
    )?.[1];
    handler(
      {
        query,
        socket: { remoteAddress: '127.0.0.1' },
        headers: {},
        ...request
      },
      response
    );
    return response;
  }
  return { feed, read };
}

test.each(['attempt_failed', 'operation_failed'])(
  'returns just the masked first line of the exact %s event',
  (kind) => {
    const summary =
      'failed token=ghp_' +
      'x'.repeat(30) +
      ' ' +
      '가'.repeat(300) +
      '\nprivate';
    const { feed, read } = routes({
      attempts: {
        first: { status: 'failed', cause: 'failed', cause_detail: { summary } },
        last: { status: 'failed', cause_detail: { summary: 'later' } }
      },
      repo_operations: { run: { failure: { code: 'failed', summary } } }
    });
    const source_event_id = kind + ':first';
    feed.record({
      kind,
      source_event_id,
      bead_id: 'UI-1',
      ...(kind === 'attempt_failed'
        ? { attempt_id: 'first' }
        : { refs: { operation_id: 'run' } })
    });

    const response = read({ root_dir: ROOT, source_event_id }, '/cause');

    const prefix = 'failed [redacted] ';
    expect(response.json).toHaveBeenCalledWith({
      version: 1,
      source_event_id,
      cause: prefix + '가'.repeat(199 - prefix.length) + '…'
    });
    expect(feed.lastSeq()).toBe(1);
    expect(JSON.stringify(feed.read().events)).not.toContain('가');
  }
);

test('returns null when the failed run has no usable line', () => {
  const { feed, read } = routes({
    repo_operations: {
      run: { failure: { code: 'script_failed', summary: 'script_failed' } }
    }
  });
  const source_event_id = 'operation_failed:manual:run';
  feed.record({
    kind: 'operation_failed',
    source_event_id,
    operation: 'run',
    refs: { operation_id: 'run' }
  });

  const response = read({ root_dir: ROOT, source_event_id }, '/cause');

  expect(response.json).toHaveBeenCalledWith({
    version: 1,
    source_event_id,
    cause: null
  });
});

test.each(['missing', 'other'])(
  'rejects the %s event as an unknown failure',
  (source_event_id) => {
    const { feed, read } = routes();
    feed.record({
      kind: 'dispatched',
      source_event_id: 'other',
      bead_id: 'UI-1'
    });

    const response = read({ root_dir: ROOT, source_event_id }, '/cause');

    expect(response.status).toHaveBeenCalledWith(404);
    expect(response.json).toHaveBeenCalledWith({ error: 'unknown_event' });
  }
);

test.each([
  { socket: { remoteAddress: '100.64.0.1', localAddress: '100.64.0.2' } },
  { headers: { forwarded: 'for=remote' } },
  { headers: { origin: 'https://example.org' } },
  { headers: { 'x-forwarded-for': '127.0.0.1' } }
])('blocks an unverified cause lookup from %j', (request) => {
  const { read } = routes();

  const response = read(
    { root_dir: ROOT, source_event_id: 'missing' },
    '/cause',
    request
  );

  expect(response.status).toHaveBeenCalledWith(403);
  expect(response.json).toHaveBeenCalledWith({ error: 'unverified_worker' });
});

test('serves the next bounded page without caching', () => {
  const { feed, read } = routes();
  for (const seq of [1, 2, 3]) {
    feed.timeline.append({
      bead_id: 'UI-1',
      kind: 'queue_hold',
      seq,
      summary: 'hold'
    });
  }

  const response = read({ root_dir: ROOT, after: '1', limit: '1' });

  expect(response.set).toHaveBeenCalledWith('Cache-Control', 'no-store');
  expect(response.json).toHaveBeenCalledWith(
    expect.objectContaining({
      version: 1,
      events: [expect.objectContaining({ seq: 2 })],
      next_cursor: 2,
      has_more: true,
      gaps: []
    })
  );
});

test.each([
  { root_dir: '/unknown' },
  { limit: '501' },
  { limit: '0' },
  { after: '-1' },
  { after: '1.1' },
  { after: ['2', '3'] }
])('rejects an invalid history query %j', (invalid) => {
  const { read } = routes();

  const response = read({ root_dir: ROOT, ...invalid });

  expect(response.status).toHaveBeenCalledWith(400);
});
