import { getHumanWaitService } from '../worker/human-wait-live.js';
import {
  HUMAN_WAIT_ID_RE,
  HUMAN_WAIT_KINDS,
  parseHumanWait
} from '../worker/human-wait.js';
import { workspaceKeyOf } from './worker-queue.js';

/** @import { Express } from 'express' */

/**
 * @param {Pick<Express, 'get'|'post'>} app
 * @param {{workspaceKey?: typeof workspaceKeyOf, service?: typeof getHumanWaitService}} [deps]
 */
export function registerHumanWaitRoutes(app, deps = {}) {
  const workspaceKey = deps.workspaceKey || workspaceKeyOf;
  const getService = deps.service || getHumanWaitService;
  const base = '/api/worker/human-wait';
  app.get(`${base}/capabilities`, (_req, res) => {
    res
      .set('Cache-Control', 'no-store')
      .json({ version: 1, wait_kinds: HUMAN_WAIT_KINDS });
  });

  app.post(base, async (req, res) => {
    const root = workspaceKey(req.body?.root_dir);
    let error = 'bad_request';
    const input =
      root === null
        ? null
        : parseHumanWait(req.body, root, (reason) => {
            error = reason;
          });
    if (input === null) {
      res.status(400).json({ error });
      return;
    }
    const service = getService();
    try {
      const result = await service.submit(input);
      res.status(result.status).json(
        result.record || {
          error: result.error,
          request_id: result.request_id
        }
      );
      if (result.record?.stage === 'accepted') {
        void service.schedule(result.record);
      }
    } catch {
      res.status(503).json({ error: 'human_wait_unavailable' });
    }
  });

  app.get(`${base}/:request_id`, (req, res) => {
    res.set('Cache-Control', 'no-store');
    const root = workspaceKey(req.query.root_dir);
    const id = req.params.request_id;
    if (root === null || !HUMAN_WAIT_ID_RE.test(id)) {
      res.status(400).json({ error: 'bad_request' });
      return;
    }
    try {
      const service = getService();
      const row = service.get(root, id);
      if (!row) {
        res.status(404).json({ error: 'request_not_found' });
        return;
      }
      res.json(row);
      if (row.stage === 'accepted') {
        void service.schedule(row);
      }
    } catch {
      res.status(503).json({ error: 'human_wait_unavailable' });
    }
  });

  app.post(`${base}/:request_id/revive`, async (req, res) => {
    const root = workspaceKey(req.body?.root_dir);
    const id = req.params.request_id;
    if (root === null || !HUMAN_WAIT_ID_RE.test(id)) {
      res.status(400).json({ error: 'bad_request' });
      return;
    }
    try {
      const result = await getService().revive(root, id);
      res.status(result.status).json(result.record || { error: result.error });
    } catch {
      res.status(503).json({ error: 'human_wait_unavailable' });
    }
  });
}
