import { Router } from 'express';
import os from 'node:os';
import path from 'node:path';
import { runShell } from '../bd.js';
import {
  cachedIssuePrefixFor,
  prefixOfBeadId,
  prewarmIssuePrefix,
  visibleWorkspaceRoots
} from '../worker/foreign-blocker-status.js';

const REPORT_FRESH_MS = 300_000;
const COMMAND_TIMEOUT_MS = 300_000;

/**
 * Resolve visible owners using only prefixes already in memory.
 *
 * @param {string[]} ids
 * @returns {Record<string,string>}
 */
function maintenanceOwners(ids) {
  /** @type {Map<string,string>} */
  const by_prefix = new Map();
  for (const root of visibleWorkspaceRoots()) {
    const prefix = cachedIssuePrefixFor(root);
    if (prefix === null) {
      prewarmIssuePrefix(root);
    } else if (!by_prefix.has(prefix)) {
      by_prefix.set(prefix, root);
    }
  }
  /** @type {Record<string,string>} */
  const result = {};
  for (const id of ids) {
    if (typeof id === 'string') {
      const owner = by_prefix.get(prefixOfBeadId(id));
      if (owner) {
        result[id] = owner;
      }
    }
  }
  return result;
}

/**
 * Invoke the installed provider with the launchd path fallback.
 *
 * @param {string[]} args */
async function runCommand(args) {
  const name = 'self-improvement-sync';
  const options = { timeout_ms: COMMAND_TIMEOUT_MS };
  const first = await runShell(name, args, options);
  return first.code === 127
    ? runShell(path.join(os.homedir(), '.local', 'bin', name), args, options)
    : first;
}

/**
 * Share report reads and serialize provider mutations across clients.
 *
 * @param {typeof runCommand} run
 * @param {typeof maintenanceOwners} owners */
export function createMaintenanceRoutes(
  run = runCommand,
  owners = maintenanceOwners
) {
  const router = Router();
  /** @type {any} */
  let cached = {};
  let expires = 0;
  /** @type {Promise<any>|null} */
  let flight = null;
  let invalidated = false;
  /** @type {Map<string,{status:string,bead_id?:string,revision:string,at:string,bead_roots:Record<string,string>}>} */
  const decisions = new Map();
  /** @type {Map<string, ReturnType<typeof open>>} */
  const opening = new Map();
  /** @type {Set<string>} */
  const deciding = new Set();
  /** Replace the cached report and retire decisions the provider has consumed. */
  async function read() {
    // Identity protects decisions recorded or replaced while this command runs.
    const before_read = new Map(decisions);
    let reason = 'command_failed';
    try {
      const { code, stdout, stderr } = await run(['--report', '--json']);
      if (code !== 0) {
        reason = code === 124 ? 'timeout' : 'command_failed';
        throw new Error(stderr.trim() || reason);
      }
      reason = 'parse_failed';
      const report = JSON.parse(stdout);
      if (report?.schema_version !== 1) {
        reason = 'unsupported_version';
        throw new Error('지원하지 않는 보고 버전');
      }
      const ids = [
        ...(report.effect?.fixes ?? []),
        ...(report.open_investigations ?? [])
      ].map((row) => row.bead_id);
      cached = {
        report,
        fetched_at: new Date().toISOString(),
        bead_roots: owners(ids)
      };
      if (Array.isArray(report.pending_approvals)) {
        const pending_items = new Set(
          report.pending_approvals.map(
            (/** @type {{item:string}} */ row) => row.item
          )
        );
        for (const [item, record] of before_read) {
          if (!pending_items.has(item) && decisions.get(item) === record) {
            decisions.delete(item);
          }
        }
      }
      expires = Date.now() + REPORT_FRESH_MS;
      return {
        ...cached,
        state: 'ok',
        decisions: Object.fromEntries(decisions)
      };
    } catch (err) {
      return {
        ...cached,
        state: 'error',
        decisions: Object.fromEntries(decisions),
        error: {
          reason,
          message: err instanceof Error ? err.message : String(err)
        }
      };
    }
  }
  /** Join the active report command or start a fresh one. */
  function refresh() {
    if (!flight) {
      flight = read().finally(() => {
        flight = null;
        if (invalidated) {
          invalidated = false;
          void refresh();
        }
      });
    }
    return flight;
  }
  /** Schedule a read that starts after the provider mutation. */
  function invalidate() {
    expires = 0;
    if (flight) {
      invalidated = true;
    } else {
      void refresh();
    }
  }
  router.get('/report', async (req, res) => {
    if (invalidated && flight) {
      await flight;
    }
    const result =
      flight || req.query.refresh === '1' || Date.now() >= expires
        ? await refresh()
        : { ...cached, state: 'ok' };
    const overlay = { ...result.decisions, ...Object.fromEntries(decisions) };
    const report = result.report;
    if (Array.isArray(report?.pending_approvals)) {
      result.report = {
        ...report,
        pending_approvals: report.pending_approvals.map(
          (/** @type {any} */ row) => {
            const record = overlay[row.item];
            return record
              ? { ...row, revision: undefined, decision_result: record }
              : row;
          }
        )
      };
    }
    res.json({
      ...result,
      refreshing: Boolean(flight),
      decisions: overlay
    });
  });
  router.use((req, res, next) => {
    if (!req.is('application/json')) {
      res.sendStatus(415);
      return;
    }
    const origin = req.get('Origin');
    const site = req.get('Sec-Fetch-Site');
    try {
      if (
        (origin !== undefined && new URL(origin).host !== req.get('Host')) ||
        (site !== undefined && site !== 'same-origin')
      ) {
        res.sendStatus(403);
        return;
      }
    } catch {
      res.sendStatus(403);
      return;
    }
    next();
  });
  /**
   * Ask the provider for the requested session and resolve its workspace.
   *
   * @param {string} kind */
  async function open(kind) {
    const { code, stdout, stderr } = await run(['--open', kind]);
    if (code !== 0) {
      throw new Error(stderr.trim() || '세션 열기 실패');
    }
    const { bead_id, result } = JSON.parse(stdout);
    if (!bead_id || !result) {
      throw new Error('세션 결과 확인 실패');
    }
    return { ok: true, bead_id, result, bead_roots: owners([bead_id]) };
  }
  router.post('/open', async (req, res) => {
    const kind = req.body?.kind;
    if (!['calibration', 'budget-cleanup'].includes(kind)) {
      res.sendStatus(400);
      return;
    }
    if (!opening.has(kind)) {
      opening.set(
        kind,
        open(kind).finally(() => opening.delete(kind))
      );
    }
    try {
      res.json(await opening.get(kind));
    } catch (err) {
      res.status(502).json({ ok: false, error: String(err) });
    }
  });
  router.post('/decide', async (req, res) => {
    const { item, revision, decision } = req.body ?? {};
    if (
      typeof item !== 'string' ||
      !/^[A-Za-z0-9._-]+#\d+$/.test(item) ||
      typeof revision !== 'string' ||
      !/^[0-9a-f]{12}$/.test(revision) ||
      !['approve', 'decline'].includes(decision)
    ) {
      res.sendStatus(400);
      return;
    }
    if (deciding.has(item)) {
      res.status(409).json({ ok: false, conflict: true, reason: '처리 중' });
      return;
    }
    deciding.add(item);
    try {
      const { code, stdout, stderr } = await run([
        '--decide',
        decision,
        '--item',
        item,
        '--revision',
        revision,
        '--json'
      ]);
      if (code !== 0 && !stdout.trim() && code !== 124 && stderr.trim()) {
        res.status(502).json({ ok: false, error: stderr.trim() });
        return;
      }
      const data = JSON.parse(stdout);
      if (code !== 0 && code !== 124 && data.status === 'conflict') {
        invalidate();
        res
          .status(409)
          .json({ ok: false, conflict: true, reason: data.reason });
        return;
      }
      if (
        code !== 0 ||
        data.item !== item ||
        data.status !== (decision === 'approve' ? 'approved' : 'declined')
      ) {
        throw new Error();
      }
      const record = {
        status: data.status,
        bead_id: data.bead_id,
        revision,
        at: new Date().toISOString(),
        bead_roots: data.bead_id ? owners([data.bead_id]) : {}
      };
      decisions.set(item, record);
      invalidate();
      res.json({ ok: true, ...record, item });
    } catch {
      res.status(502).json({ ok: false, unknown: true });
    } finally {
      deciding.delete(item);
    }
  });
  return router;
}
