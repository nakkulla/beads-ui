import { getNoticeOwner, getWorkerDelivery } from '../worker/attach.js';
import { isNoticeKey } from '../worker/notice-owner.js';
import { workspaceKeyOf } from './worker-queue.js';

/** @import { Express, Request, RequestHandler } from 'express' */

const BASE = '/api/worker/notice-owner';

/**
 * Whether a program on this machine connected directly. The registered hub can
 * use the machine's own Tailscale address.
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
 * @param {Pick<Express,'get'|'post'>} app
 * @param {{workspaceKey?:typeof workspaceKeyOf,service?:typeof getNoticeOwner}} [deps]
 */
export function registerNoticeOwnerRoutes(app, deps = {}) {
  const workspaceKey = deps.workspaceKey || workspaceKeyOf;
  const getService = deps.service || getNoticeOwner;

  /**
   * @param {'get'|'claim'|'handoffFailed'|'getCutover'|'setCutover'} action
   * @returns {RequestHandler}
   */
  function handler(action) {
    return async (req, res) => {
      res.set('Cache-Control', 'no-store');
      try {
        const data =
          action === 'get' || action === 'getCutover' ? req.query : req.body;
        const root = workspaceKey(data?.root_dir);
        const keyed = action !== 'getCutover' && action !== 'setCutover';
        if (
          root === null ||
          (keyed && !isNoticeKey(data?.key)) ||
          (action === 'claim' && data?.claimant !== 'bridge') ||
          (action === 'setCutover' && typeof data?.enabled !== 'boolean')
        ) {
          res.status(400).json({ error: 'bad_request' });
          return;
        }
        const service = getService(root);
        if (service) {
          if (action === 'getCutover') {
            const delivery = getWorkerDelivery(root);
            if (delivery) {
              const extensions = await delivery.features().catch(() => ({}));
              res.json({ ...service.getCutover(), ...extensions });
              return;
            }
          }
          const result =
            action === 'getCutover'
              ? service.getCutover()
              : action === 'setCutover'
                ? service.setCutover(data.enabled)
                : service[action](data.key);
          if (result === null) {
            res.status(404).json({ error: 'unknown_notice' });
          } else {
            res.json(result);
          }
          return;
        }
      } catch {
        // Keep workspace paths and storage errors local.
      }
      res.status(503).json({ error: 'notice_owner_unavailable' });
    };
  }

  app.get(BASE, handler('get'));
  app.post(BASE + '/claim', handler('claim'));
  app.post(BASE + '/handoff-failed', handler('handoffFailed'));
  app.get(BASE + '/cutover', handler('getCutover'));
  app.post(BASE + '/cutover', handler('setCutover'));
  // The answer names the cause of a failure, so it takes the caller check of a
  // reply and not only a known key.
  app.get(BASE + '/actions', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      const { root_dir, key } = req.query;
      const root = workspaceKey(root_dir);
      if (root === null || !fromThisHost(req) || root !== root_dir) {
        res.status(403).json({ error: 'unverified_worker' });
        return;
      }
      if (!isNoticeKey(key)) {
        res.status(400).json({ error: 'bad_request' });
        return;
      }
      const service = getService(root);
      if (service) {
        const result = await service.actions(key);
        if (result === null) {
          res.status(404).json({ error: 'unknown_notice' });
        } else {
          res.json(result);
        }
        return;
      }
    } catch {
      // Keep workspace paths and storage errors local.
    }
    res.status(503).json({ error: 'notice_owner_unavailable' });
  });

  /**
   * @param {'question'|'reply'|'receiptStatus'|'freeze'|'prepare'|'inspect'|'reserve'|'status'|'finish'} action
   * @returns {RequestHandler}
   */
  function sessionHandler(action) {
    return async (req, res) => {
      res.set('Cache-Control', 'no-store');
      try {
        const data = req.method === 'GET' ? req.query : req.body;
        const root = workspaceKey(data?.root_dir);
        const service = root && getWorkerDelivery(root);
        if (!service || !fromThisHost(req) || root !== data.root_dir) {
          res.status(403).json({ error: 'unverified_worker' });
          return;
        }
        const result =
          action === 'prepare'
            ? { active: await service.prepare() }
            : action === 'freeze'
              ? { frozen: await service.freeze() }
              : action === 'reply' ||
                  action === 'receiptStatus' ||
                  action === 'question'
                ? await service[action](data)
                : await service.windows.handle(action, data);
        if (result === null) {
          res.status(404).json({ error: 'unknown_request' });
          return;
        }
        res.json(result);
      } catch {
        res.status(503).json({ error: 'worker_session_unavailable' });
      }
    };
  }
  app.get('/api/worker/session-question', sessionHandler('question'));
  app.post('/api/worker/session-reply', sessionHandler('reply'));
  for (const action of /** @type {const} */ ([
    'inspect',
    'reserve',
    'status',
    'finish'
  ])) {
    app.post('/api/worker/session-window/' + action, sessionHandler(action));
  }
  app.get('/api/worker/session-reply/status', sessionHandler('receiptStatus'));
  app.post(BASE + '/rollback', sessionHandler('freeze'));
  app.post(BASE + '/prepare', sessionHandler('prepare'));
}
