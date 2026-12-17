import { getNoticeOwner } from '../worker/attach.js';
import { isNoticeKey } from '../worker/notice-owner.js';
import { workspaceKeyOf } from './worker-queue.js';

/** @import { Express, RequestHandler } from 'express' */

const BASE = '/api/worker/notice-owner';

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
    return (req, res) => {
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
}
