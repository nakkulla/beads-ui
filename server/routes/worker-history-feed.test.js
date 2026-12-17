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

function routes() {
  const feed = createHistoryFeed({ workspace_root: ROOT, now: () => 100 });
  const get = vi.fn();
  registerHistoryFeedRoutes(/** @type {any} */ ({ get }), {
    workspaceKey: (raw) => (raw === ROOT ? ROOT : null),
    service: () => feed
  });
  /** @param {Object} query */
  function read(query) {
    const response = {
      status: vi.fn().mockReturnThis(),
      set: vi.fn().mockReturnThis(),
      json: vi.fn()
    };
    const handler = get.mock.calls.find(
      ([url]) => url === '/api/worker/history-feed'
    )?.[1];
    handler({ query, socket: { remoteAddress: '100.64.0.1' } }, response);
    return response;
  }
  return { feed, read };
}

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
