/**
 * @import { Express, NextFunction, Request, Response } from 'express'
 */
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { registerPreview } from './app-preview.js';
import { checkHealth } from './health.js';
import { registerWorkspace } from './registry-watcher.js';
import {
  accountLoginCancelHandler,
  accountLoginCodeHandler,
  accountLoginStartHandler,
  accountLoginStatusHandler
} from './routes/account-login.js';
import {
  claudeAccountRemoveHandler,
  codexAccountRemoveHandler
} from './routes/account-remove.js';
import {
  claudeAccountSwitchHandler,
  codexAccountSwitchHandler
} from './routes/account-switch.js';
import {
  agyAccountRemoveHandler,
  agyAccountSwitchHandler
} from './routes/agy-account.js';
import { agyUsageHandler } from './routes/agy-usage.js';
import { autoPoolHandler } from './routes/auto-pool.js';
import { claudeSwitchCandidateHandler } from './routes/claude-switch-candidate.js';
import { claudeUsageHandler } from './routes/claude-usage.js';
import { registerCodexActiveLimit } from './routes/codex-active-limit.js';
import { codexSwitchCandidateHandler } from './routes/codex-switch-candidate.js';
import { codexUsageHandler } from './routes/codex-usage.js';
import { docHandler } from './routes/doc.js';
import { createMaintenanceRoutes } from './routes/maintenance.js';
import { repoOpsLogHandler } from './routes/repo-ops-log.js';
import { repoOpsScriptHandler } from './routes/repo-ops-script.js';
import { registerHistoryFeedRoutes } from './routes/worker-history-feed.js';
import { registerHumanWaitRoutes } from './routes/worker-human-wait.js';
import { registerNoticeOwnerRoutes } from './routes/worker-notice-owner.js';
import {
  externalWaitCheckHandler,
  externalWaitGetHandler,
  externalWaitHoldHandler,
  externalWaitRegisterHandler,
  externalWaitResumeHandler,
  externalWaitStopHandler,
  sessionInquiryErrorHandler,
  sessionInquiryRegisterHandler,
  sessionInquiryStateHandler,
  workerAuthoringOpeningHandler,
  workerDirectPrerequisiteHandler,
  workerForceHandler,
  workerQueueGetHandler,
  workerQueuePlaceBundleHandler,
  workerQueuePlaceHandler,
  workerQueueRecommendHandler,
  workerQueueRelocateHandler,
  workerQueueRemoveHandler,
  workerRepoOperationCancelHandler,
  workerRepoOperationSkipHandler,
  workerResolveOpeningHandler
} from './routes/worker-queue.js';
import { workerIncidentsHandler } from './worker/incidents.js';
import {
  receivedAt,
  submitResponse,
  traceRequest
} from './ws/request-timing.js';

/**
 * Bootstrap config handed to the client in the served HTML. Label visibility is
 * NOT part of it: that policy is per-workspace, editable at runtime, and
 * delivered over the `display-policy` subscription instead.
 *
 * @param {{ workspace_config?: { default_workspace: string | null } }} config
 * @returns {{ workspace_config: { default_workspace: string | null } }}
 */
function toBootstrapPayload(config) {
  return {
    workspace_config: {
      default_workspace:
        typeof config.workspace_config?.default_workspace === 'string' &&
        config.workspace_config.default_workspace.length > 0
          ? config.workspace_config.default_workspace
          : null
    }
  };
}

/**
 * @param {string} json
 * @returns {string}
 */
function escapeBootstrapJson(json) {
  return json
    .replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

/**
 * Whether the request accepts a gzip response body.
 *
 * @param {Request} req
 * @returns {boolean}
 */
function acceptsGzip(req) {
  // Content negotiation honours `gzip;q=0`, which a substring test would not.
  return req.acceptsEncodings('gzip') === 'gzip';
}

/**
 * Resolve the `.gz` sibling of a requested `.js`/`.css` asset, relative to
 * `app_dir`, when the request accepts gzip and the `.gz` is at least as new
 * as the original; `null` otherwise.
 *
 * @param {string} app_dir
 * @param {Request} req
 * @returns {string | null}
 */
function freshGzipSibling(app_dir, req) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return null;
  }
  if (!/\.(?:js|css)$/.test(req.path) || !acceptsGzip(req)) {
    return null;
  }
  /** @type {string} */
  let relative;
  try {
    relative = decodeURIComponent(req.path);
  } catch {
    return null;
  }
  const root = path.resolve(app_dir);
  const original = path.resolve(root, `.${relative}`);
  if (!original.startsWith(root + path.sep)) {
    return null;
  }
  const original_stat = fs.statSync(original, { throwIfNoEntry: false });
  const gz_stat = fs.statSync(`${original}.gz`, { throwIfNoEntry: false });
  if (!original_stat?.isFile() || !gz_stat?.isFile()) {
    return null;
  }
  if (gz_stat.mtimeMs < original_stat.mtimeMs) {
    return null;
  }
  return `${path.relative(root, original)}.gz`;
}

/**
 * Create and configure the Express application.
 *
 * @param {{ host: string, port: number, app_dir: string, root_dir: string, frontend_mode: 'live' | 'static', workspace_config?: { default_workspace: string | null }, health_probes?: { bd_probe?: () => boolean | Promise<boolean>, db_probe?: () => boolean | Promise<boolean>, bd_capability_probe?: (root_dir: string) => Promise<{ ok: boolean, diagnostics: Record<string, unknown> }> }, health_diagnostics?: () => import('./health-diagnostics/index.js').HealthDiagnostics | undefined, runtime_identity?: () => any, recoverCodexLimit?: import('./codex-active-limit.js').RecoverLimit }} config - Server configuration.
 * @returns {Express} Configured Express app instance.
 */
export function createApp(config) {
  const app = express();

  // Basic hardening and config
  app.disable('x-powered-by');

  // No token auth (spec §8). REST mutations still require an
  // `application/json` body (express.json) to block cross-origin form CSRF, and
  // no CORS headers are added, so cross-origin reads stay blocked.

  // Health endpoint (unauthenticated readiness probe). Overall ok=false → 503.
  /**
   * @param {Request} req
   * @param {Response} res
   */
  app.get('/healthz', (req, res) =>
    traceRequest(
      'healthz',
      receivedAt(),
      async () => {
        const result = await checkHealth({
          root_dir: config.root_dir,
          bd_probe: config.health_probes?.bd_probe,
          db_probe: config.health_probes?.db_probe,
          bd_capability_probe: config.health_probes?.bd_capability_probe,
          runtime_identity: config.runtime_identity
        });
        submitResponse(result.ok, () => {
          res.type('application/json');
          res.status(result.ok ? 200 : 503).send(result);
        });
      },
      config.health_diagnostics?.()?.health(req, res)
    )
  );

  if (config.health_diagnostics) {
    app.use((_req, res, next) => {
      config.health_diagnostics?.()?.http(res);
      next();
    });
  }

  /**
   * @param {{ type?: string }} err
   * @param {Request} _req
   * @param {Response} res
   * @param {NextFunction} next
   */
  function queueJsonError(err, _req, res, next) {
    if (err.type === 'entity.parse.failed') {
      res.status(400).json({ ok: false, error: 'bad_request' });
      return;
    }
    next(err);
  }
  app.post(
    '/api/worker/queue/recommend',
    express.json(),
    queueJsonError,
    workerQueueRecommendHandler
  );
  app.post(
    '/api/worker/queue/relocate',
    express.json(),
    queueJsonError,
    workerQueueRelocateHandler
  );

  // Enable JSON body parsing for API endpoints
  registerCodexActiveLimit(app, config.recoverCodexLimit);
  app.use(express.json());

  // `/api/worker/merge-lock` is retired with the merge axis (worker-phase2 §2):
  // sessions never merge, so there is no lock to acquire and no endpoint to
  // mount — the path is a plain 404.

  // Serve a markdown document from a registered workspace's docs/ directory.
  app.get('/api/doc', docHandler);

  // Serve one resolver-verified repository-operation script from a pinned blob.
  app.get('/api/repo-ops-script', repoOpsScriptHandler);

  // Read one repository-operation log, split into attempts, from the path the
  // server's own record stores (UI-i8cy §5.3).
  app.get('/api/repo-ops-log', repoOpsLogHandler);

  // Fail-quiet Claude Code usage snapshot for the header meter.
  app.get('/api/claude-usage', claudeUsageHandler);

  // Fail-quiet Codex usage snapshot from the versioned codex-auth contract.
  app.get('/api/codex-usage', codexUsageHandler);

  // Global self-improvement report, sessions and pending decisions.
  app.use('/api/maintenance', createMaintenanceRoutes());

  // Fail-quiet agy usage snapshot: the active account's `/usage` read and the
  // saved agy-auth slots (agy-runtime §3.4).
  app.get('/api/agy-usage', agyUsageHandler);

  // Read the Worker waiting lanes, and place a bead into one, from a session
  // that has no browser (UI-1gpj §3).
  app.get('/api/worker/queue', workerQueueGetHandler);
  app.post(
    '/api/worker/queue/direct-prerequisite',
    workerDirectPrerequisiteHandler
  );
  app.get('/api/worker/authoring-opening', (req, res) =>
    workerAuthoringOpeningHandler(
      req,
      res,
      config.runtime_identity?.()?.source_sha ?? null
    )
  );
  app.get('/api/worker/resolve-opening', (req, res) =>
    workerResolveOpeningHandler(
      req,
      res,
      config.runtime_identity?.()?.source_sha ?? null
    )
  );
  app.get('/api/worker/incidents', workerIncidentsHandler);
  app.post('/api/worker/queue/place', workerQueuePlaceHandler);
  app.post('/api/worker/queue/place-bundle', workerQueuePlaceBundleHandler);
  app.post('/api/worker/queue/remove', workerQueueRemoveHandler);
  // One entry for everything a person forces on the Worker's state
  // (worker-force-api §1). Sessions only: a click comes over the WebSocket.
  app.post('/api/worker/force', workerForceHandler);
  app.post(
    '/api/worker/repo-operations/cancel',
    workerRepoOperationCancelHandler
  );
  app.post(
    '/api/worker/repo-operations/skip-deploy',
    workerRepoOperationSkipHandler
  );
  registerHumanWaitRoutes(app);
  registerHistoryFeedRoutes(app);
  registerNoticeOwnerRoutes(app);
  app.post('/api/worker/external-wait', externalWaitRegisterHandler);
  app.post('/api/worker/external-wait/:id/hold', externalWaitHoldHandler);
  app.get('/api/worker/external-wait/:id', externalWaitGetHandler);
  app.post('/api/worker/external-wait/:id/check', externalWaitCheckHandler);
  app.post('/api/worker/external-wait/:id/stop', externalWaitStopHandler);
  app.post('/api/worker/external-wait/:id/resume', externalWaitResumeHandler);
  // The base-sync resolution session's human-needed row (UI-gske §3.1).
  app.post('/api/worker/session-inquiry', sessionInquiryRegisterHandler);
  app.post('/api/worker/session-inquiry/:id/state', sessionInquiryStateHandler);
  app.use('/api/worker/session-inquiry', sessionInquiryErrorHandler);

  // Switch the active account of one provider from the usage card.
  app.post('/api/claude-account/switch', claudeAccountSwitchHandler);
  app.post('/api/codex-account/switch', codexAccountSwitchHandler);
  app.post('/api/agy-account/switch', agyAccountSwitchHandler);

  // Remove an account, and log one in again or add one, from the usage card
  // without moving the active login (UI-xm29 §4.1-§4.4).
  app.post('/api/claude-account/remove', claudeAccountRemoveHandler);
  app.post('/api/codex-account/remove', codexAccountRemoveHandler);
  app.post('/api/agy-account/remove', agyAccountRemoveHandler);
  app.post('/api/account-login', accountLoginStartHandler);
  app.get('/api/account-login/:id', accountLoginStatusHandler);
  app.post('/api/account-login/:id/code', accountLoginCodeHandler);
  app.post('/api/account-login/:id/cancel', accountLoginCancelHandler);

  // Which Codex account a session continues on after an account limit
  // (UI-9y1k §4.4). POST only: a choice prepares that account's CODEX_HOME.
  app.post('/api/codex/switch-candidate', codexSwitchCandidateHandler);
  app.post('/api/claude/switch-candidate', claudeSwitchCandidateHandler);

  // The auto-pool candidates dotfiles reads for an `auto` implementation unit
  // (UI-y7h1 §3.3). Read-only; the settings window edits it over WebSocket.
  app.get('/api/auto-pool', autoPoolHandler);

  // Register workspace endpoint - allows CLI to register workspaces dynamically
  // when the server is already running
  /**
   * @param {Request} req
   * @param {Response} res
   */
  app.post('/api/register-workspace', (req, res) => {
    const { path: workspace_path, database } = req.body || {};
    if (!workspace_path || typeof workspace_path !== 'string') {
      res.status(400).json({ ok: false, error: 'Missing or invalid path' });
      return;
    }
    if (!database || typeof database !== 'string') {
      res.status(400).json({ ok: false, error: 'Missing or invalid database' });
      return;
    }
    registerWorkspace({ path: workspace_path, database });
    res.status(200).json({ ok: true, registered: workspace_path });
  });

  /**
   * @param {Request} _req
   * @param {Response} res
   */
  app.get('/api/config', (_req, res) => {
    res.set('Cache-Control', 'no-store');
    res.type('application/json');
    res.status(200).send(toBootstrapPayload(config));
  });

  const use_live_bundle = config.frontend_mode === 'live';
  // The bundle is an untracked build output (UI-47y7), so static mode refuses
  // to start rather than spawning a build from inside the server process.
  if (
    !use_live_bundle &&
    !fs.statSync(path.resolve(config.app_dir, 'main.bundle.js'), {
      throwIfNoEntry: false
    })
  ) {
    throw new Error(
      'frontend bundle missing: app/main.bundle.js — run `npm run build` first or start with BDUI_FRONTEND_MODE=live'
    );
  }

  if (use_live_bundle) {
    /**
     * On-demand bundle for the browser using esbuild.
     *
     * @param {Request} req
     * @param {Response} res
     */
    app.get('/main.bundle.js', async (req, res) => {
      try {
        const esbuild = await import('esbuild');
        const entry = path.join(config.app_dir, 'main.js');
        const result = await esbuild.build({
          entryPoints: [entry],
          bundle: true,
          format: 'esm',
          platform: 'browser',
          target: 'es2020',
          sourcemap: 'inline',
          minify: false,
          write: false
        });
        const out = result.outputFiles && result.outputFiles[0];
        if (!out) {
          res.status(500).type('text/plain').send('Bundle failed: no output');
          return;
        }
        res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Vary', 'Accept-Encoding');
        if (acceptsGzip(req)) {
          res.setHeader('Content-Encoding', 'gzip');
          res.send(zlib.gzipSync(out.text));
          return;
        }
        res.send(out.text);
      } catch (err) {
        res
          .status(500)
          .type('text/plain')
          .send('Bundle error: ' + (err && /** @type {any} */ (err).message));
      }
    });
  }

  registerPreview(app, config.app_dir, use_live_bundle);

  // Pre-compressed `.js`/`.css` built by `npm run build` (UI-j2h3 §4.5). A
  // missing or older `.gz` falls through to the plain static file.
  app.use((req, res, next) => {
    const gz_path = freshGzipSibling(config.app_dir, req);
    if (gz_path === null) {
      next();
      return;
    }
    res.setHeader('Vary', 'Accept-Encoding');
    res.setHeader('Content-Encoding', 'gzip');
    res.type(path.extname(req.path));
    // Without `root`, send refuses every dot segment of the absolute path,
    // including the deploy runtime's own `.worktrees/.repo-ops-deploy`.
    res.sendFile(gz_path, { root: config.app_dir }, (err) => {
      if (err) {
        next(err);
      }
    });
  });

  // Root serves bootstrapped index.html explicitly before static middleware.
  /**
   * @param {Request} _req
   * @param {Response} res
   */
  app.get('/', (_req, res) => {
    const index_path = path.join(config.app_dir, 'index.html');
    const index_html = fs.readFileSync(index_path, 'utf8');
    const payload = escapeBootstrapJson(
      JSON.stringify(toBootstrapPayload(config))
    );

    res
      .set('Cache-Control', 'no-store')
      .status(200)
      .type('html')
      .send(
        index_html.replace(
          '</head>',
          `<script>window.__BDUI_BOOTSTRAP__=${payload};</script></head>`
        )
      );
  });

  // Static assets from /app
  app.use(express.static(config.app_dir, { index: false }));

  return app;
}
