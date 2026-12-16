/**
 * @import { Express, NextFunction, Request, Response } from 'express'
 * @import { RecoverLimit, CodexLimit } from '../codex-active-limit.js'
 */
import express from 'express';

const HASH = /^[a-f0-9]{64}$/;

/**
 * @param {any} body
 * @returns {body is CodexLimit}
 */
function validLimit(body) {
  return (
    !!body &&
    typeof body === 'object' &&
    Object.keys(body).every((key) =>
      ['request_id', 'failed_account_id', 'limit_kind', 'resets_at'].includes(
        key
      )
    ) &&
    typeof body.request_id === 'string' &&
    HASH.test(body.request_id) &&
    typeof body.failed_account_id === 'string' &&
    HASH.test(body.failed_account_id) &&
    ['usage_limit_reached', 'workspace_credits'].includes(body.limit_kind) &&
    (body.resets_at === undefined ||
      (Number.isSafeInteger(body.resets_at) &&
        body.resets_at > 0 &&
        body.resets_at < 1e11))
  );
}

/**
 * The shared service may listen on its own tailnet address. Compare the
 * socket endpoints directly, never client-supplied proxy headers.
 *
 * @param {Request} req
 */
function localSender(req) {
  const { remoteAddress: remote_address, localAddress: local_address } =
    req.socket;
  return (
    !!remote_address &&
    remote_address === local_address &&
    !Object.keys(req.headers).some((key) =>
      /^(?:origin$|referer$|forwarded$|via$|x-real-ip$|x-forwarded-|sec-fetch-|sec-ch-ua)/.test(
        key
      )
    )
  );
}

/**
 * @param {Express} app
 * @param {RecoverLimit} [recover]
 */
export function registerCodexActiveLimit(app, recover) {
  const invalid = { status: 'blocked', reason: 'invalid_request' };
  app.post(
    '/api/codex/active-limit',
    /**
     * @param {Request} req
     * @param {Response} res
     * @param {NextFunction} next
     */
    (req, res, next) => {
      res.set('Cache-Control', 'no-store');
      if (!localSender(req)) {
        res.status(403).json({ status: 'blocked', reason: 'local_only' });
        return;
      }
      if (!req.is('application/json') || req.originalUrl.includes('?')) {
        res.status(400).json(invalid);
        return;
      }
      next();
    },
    express.json({ limit: 1024 }),
    /**
     * @param {unknown} err
     * @param {Request} _req
     * @param {Response} res
     * @param {NextFunction} next
     */
    (err, _req, res, next) => {
      if (err) {
        res.status(400).json(invalid);
        return;
      }
      next();
    },
    /**
     * @param {Request} req
     * @param {Response} res
     */
    async (req, res) => {
      if (!validLimit(req.body)) {
        res.status(400).json(invalid);
        return;
      }
      try {
        if (recover) {
          res.json(await recover(req.body));
          return;
        }
      } catch {
        // A recovery failure never exposes raw account-tool diagnostics.
      }
      res.json({ status: 'unknown', reason: 'recovery_unavailable' });
    }
  );
}
