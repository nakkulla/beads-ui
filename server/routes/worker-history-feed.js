import { getHistoryFeed } from '../worker/attach.js';
import { workspaceKeyOf } from './worker-queue.js';

/** @import { Express, Request } from 'express' */

/**
 * Match the direct caller check of worker-notice-owner/actions.
 *
 * @param {Request} req
 */
function fromThisHost({ socket, headers }) {
  const peer = socket.remoteAddress;
  return (
    !!peer &&
    (peer === socket.localAddress ||
      ['::1', '127.0.0.1', '::ffff:127.0.0.1'].includes(peer)) &&
    !headers.origin &&
    !headers.forwarded &&
    !headers['x-forwarded-for']
  );
}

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
  app.get('/api/worker/history-feed/cause', (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      const { root_dir, source_event_id } = req.query;
      const root = workspaceKey(root_dir);
      if (root === null || root !== root_dir || !fromThisHost(req)) {
        res.status(403).json({ error: 'unverified_worker' });
        return;
      }
      if (typeof source_event_id !== 'string' || !source_event_id) {
        res.status(400).json({ error: 'bad_request' });
        return;
      }
      const feed = getService(root);
      if (feed) {
        const result = feed.cause(source_event_id);
        if (result === null) {
          res.status(404).json({ error: 'unknown_event' });
        } else {
          res.json(result);
        }
        return;
      }
    } catch {
      // Keep workspace paths and storage errors local.
    }
    res.status(503).json({ error: 'history_unavailable' });
  });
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
