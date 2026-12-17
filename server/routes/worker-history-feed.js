import { getHistoryFeed } from '../worker/attach.js';
import { workspaceKeyOf } from './worker-queue.js';

/** @import { Express } from 'express' */

/**
 * @param {unknown} raw
 * @param {number} fallback
 */
function integer(raw, fallback) {
  if (raw === undefined) {
    return fallback;
  }
  return typeof raw === 'string' &&
    /^\d+$/.test(raw) &&
    Number.isSafeInteger(Number(raw))
    ? Number(raw)
    : -1;
}

/**
 * @param {Pick<Express,'get'>} app
 * @param {{workspaceKey?:typeof workspaceKeyOf,service?:typeof getHistoryFeed}} [deps]
 */
export function registerHistoryFeedRoutes(app, deps = {}) {
  const workspaceKey = deps.workspaceKey || workspaceKeyOf;
  const getService = deps.service || getHistoryFeed;
  app.get('/api/worker/history-feed', (req, res) => {
    res.set('Cache-Control', 'no-store');
    const root = workspaceKey(req.query.root_dir);
    const after = integer(req.query.after, 0);
    const limit = integer(req.query.limit, 100);
    if (root === null || after < 0 || limit < 1 || limit > 500) {
      res.status(400).json({ error: 'bad_request' });
      return;
    }
    try {
      const feed = getService(root);
      if (feed) {
        res.json(feed.read({ after, limit }));
        return;
      }
    } catch {
      // Keep private paths and I/O errors out of the response.
    }
    res.status(503).json({ error: 'history_unavailable' });
  });
}
