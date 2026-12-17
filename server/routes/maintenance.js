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
const TIDY_COUNTS = ['before', 'after', 'merged', 'moved', 'rule_candidates'];
const SAVE_SCHEDULE = '--set-schedule-settings';

/**
 * @param {unknown} item
 * @param {unknown} revision
 */
function validItem(item, revision) {
  return (
    typeof item === 'string' &&
    /^[A-Za-z0-9._-]+#\d+$/.test(item) &&
    typeof revision === 'string' &&
    /^[0-9a-f]{12}$/.test(revision)
  );
}

/** @param {any} value */
function validTidySource(value) {
  return (
    Number.isInteger(value?.lines) &&
    value.lines >= 0 &&
    (value.last_tidy === null ||
      (typeof value.last_tidy === 'string' &&
        Number.isFinite(Date.parse(value.last_tidy))))
  );
}

/** @param {any} value */
function validSettings(value) {
  return (
    (value?.auto === 'on' || value?.auto === 'off') &&
    Number.isInteger(value.interval_days) &&
    value.interval_days >= 1 &&
    value.interval_days <= 90
  );
}

/** @param {any} value */
function validSchedule(value) {
  return (
    validSettings(value) &&
    (value.scheduled === 'on' || value.scheduled === 'off') &&
    Object.keys(value).length === 3
  );
}

/**
 * @param {any} left
 * @param {any} right
 */
function sameSettings(left, right) {
  return left.auto === right.auto && left.interval_days === right.interval_days;
}

/** @param {any} result */
function validTidyResult(result) {
  return Boolean(
    result &&
    TIDY_COUNTS.every(
      (key) => Number.isInteger(result[key]) && result[key] >= 0
    ) &&
    (result.archive === null ||
      (typeof result.archive === 'string' && result.archive.length > 0))
  );
}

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
 * @param {string[]} args
 * @param {string} [input]
 */
function runCommand(args, input) {
  const command_path = [
    process.env.PATH ?? '/usr/bin:/bin',
    path.join(os.homedir(), '.local', 'bin')
  ].join(path.delimiter);
  return runShell('self-improvement-sync', args, {
    timeout_ms: COMMAND_TIMEOUT_MS,
    input,
    env: { ...process.env, PATH: command_path }
  });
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
  let mutating = '';
  let epoch = 0;
  /** @type {Map<string,{status:string,bead_id?:string,revision:string,at:string,bead_roots:Record<string,string>}>} */
  const decisions = new Map();
  /** @type {Map<string, Promise<{code:number,data:object}>>} */
  const opening = new Map();
  /** @type {Set<string>} */
  const deciding = new Set();
  /** Replace the cached report and retire decisions the provider has consumed. */
  async function read() {
    const started = epoch;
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
      if (started !== epoch) {
        return { ...cached, state: 'busy' };
      }
      cached = {
        report,
        fetched_at: new Date().toISOString(),
        bead_roots: owners(ids)
      };
      if (Array.isArray(report.pending_approvals)) {
        const pending_items = new Map(
          report.pending_approvals.map(
            (/** @type {{item:string,revision?:string}} */ row) => [
              row.item,
              row.revision
            ]
          )
        );
        for (const [item, record] of before_read) {
          if (
            pending_items.get(item) !== record.revision &&
            decisions.get(item) === record
          ) {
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
      if (started === epoch) {
        expires = 0;
      }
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
    if (mutating) {
      return Promise.resolve({ ...cached, state: 'busy' });
    }
    if (!flight) {
      const current = read().finally(() => {
        if (flight !== current) {
          return;
        }
        flight = null;
        if (invalidated) {
          invalidated = false;
          void refresh();
        }
      });
      flight = current;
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
    if (!mutating && invalidated && flight) {
      await flight;
    }
    let started = epoch;
    let result =
      mutating || flight || req.query.refresh === '1' || Date.now() >= expires
        ? await refresh()
        : { ...cached, state: 'ok' };
    while (started !== epoch) {
      started = epoch;
      result =
        mutating || flight || Date.now() >= expires
          ? await refresh()
          : { ...cached, state: 'ok' };
    }
    const overlay = { ...result.decisions, ...Object.fromEntries(decisions) };
    const report = result.report;
    if (Array.isArray(report?.pending_approvals)) {
      result.report = {
        ...report,
        pending_approvals: report.pending_approvals.map(
          (/** @type {any} */ row) => {
            const record = overlay[row.item];
            return record && record.revision === row.revision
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
  router.get('/schedule-settings', async (_req, res) => {
    if (mutating === SAVE_SCHEDULE || mutating === '--set-cleanup') {
      res.status(409).json({ ok: false, busy: true });
      return;
    }
    const started = epoch;
    try {
      const { code, stdout, stderr } = await run([
        '--schedule-settings',
        '--json'
      ]);
      if (started !== epoch) {
        res.status(409).json({ ok: false, busy: true });
        return;
      }
      if (
        code === 2 &&
        /unrecognized arguments:\s*--schedule-settings\b/.test(stderr)
      ) {
        res.status(501).json({ ok: false, unsupported: true });
        return;
      }
      const settings = code === 0 ? JSON.parse(stdout) : null;
      if (validSchedule(settings)) {
        res.json(settings);
        return;
      }
    } catch {
      // A failed read is not evidence that the legacy writer is appropriate.
    }
    res.status(502).json({ ok: false, unknown: true });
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
    if (mutating === SAVE_SCHEDULE) {
      res
        .status(409)
        .json({ ok: false, busy: true, error: '설정을 저장하고 있습니다.' });
      return;
    }
    next();
  });
  /**
   * Check the shared snapshot and retire pre-mutation reads after the command.
   *
   * @param {import('express').Response} res
   * @param {string[]} args
   * @param {(()=>boolean)|null} matches
   * @param {(result:any)=>boolean} validResult
   * @param {string} [input]
   */
  async function mutate(res, args, matches, validResult, input) {
    const schedule = args[0] === SAVE_SCHEDULE;
    if (mutating || (schedule && (opening.size || deciding.size))) {
      res.status(409).json({ ok: false, busy: true });
      return;
    }
    if (matches && (Date.now() >= expires || !matches())) {
      res.status(409).json({ ok: false, stale: true });
      return;
    }
    mutating = args[0];
    epoch++;
    try {
      const { code, stdout } = await (input === undefined
        ? run(args)
        : run(args, input));
      if (schedule && code === 3 && JSON.parse(stdout)?.stale === true) {
        res.status(409).json({ ok: false, stale: true });
        return;
      }
      const result = code === 0 ? JSON.parse(stdout) : null;
      if (!validResult(result)) {
        res.status(502).json({ ok: false, unknown: true });
        return;
      }
      res.json({ ok: true, result });
    } catch {
      res.status(502).json({ ok: false, unknown: true });
    } finally {
      epoch++;
      mutating = '';
      flight = null;
      invalidated = false;
      if (schedule) {
        // Even an unreadable response may have committed. Retire the old
        // cleanup snapshot before serving any legacy client or report.
        cached = {};
        expires = 0;
      } else {
        invalidate();
      }
    }
  }
  router.post('/schedule-settings', async (req, res) => {
    const { original, settings } = req.body ?? {};
    if (
      !validSchedule(original) ||
      !validSchedule(settings) ||
      Object.keys(req.body).length !== 2
    ) {
      res.sendStatus(400);
      return;
    }
    await mutate(
      res,
      [SAVE_SCHEDULE, '--json'],
      null,
      (result) =>
        validSchedule(result) &&
        result.scheduled === settings.scheduled &&
        sameSettings(result, settings),
      JSON.stringify({ original, settings })
    );
  });
  router.post('/tidy-learnings', async (req, res) => {
    const original = req.body;
    if (!validTidySource(original)) {
      res.sendStatus(400);
      return;
    }
    await mutate(
      res,
      ['--tidy-learnings', '--json'],
      () => {
        const current = cached.report?.learnings;
        return (
          validTidySource(current) &&
          current.lines === original.lines &&
          current.last_tidy === original.last_tidy
        );
      },
      validTidyResult
    );
  });
  router.post('/cleanup-settings', async (req, res) => {
    const settings = req.body;
    const original = settings?.original;
    if (!validSettings(settings) || !validSettings(original)) {
      res.sendStatus(400);
      return;
    }
    await mutate(
      res,
      [
        '--set-cleanup',
        `auto=${settings.auto}`,
        `interval_days=${settings.interval_days}`
      ],
      () =>
        validSettings(cached.report?.cleanup) &&
        sameSettings(cached.report.cleanup, original),
      (result) => validSettings(result) && sameSettings(result, settings)
    );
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
    return {
      code: 200,
      data: { ok: true, bead_id, result, bead_roots: owners([bead_id]) }
    };
  }
  /**
   * @param {string} item
   * @param {string} revision
   */
  async function openAmendment(item, revision) {
    try {
      const { code, stdout } = await run([
        '--open',
        'amendment',
        '--item',
        item,
        '--revision',
        revision,
        '--json'
      ]);
      const data = JSON.parse(stdout);
      const { status, session_ref, reason } = data;
      if (code === 1 && status === 'conflict') {
        invalidate();
        return { code: 409, data: { ok: false, conflict: true, reason } };
      }
      if (
        code === 0 &&
        (status === 'opened' || status === 'existing') &&
        data.item === item &&
        data.revision === revision &&
        typeof session_ref === 'string' &&
        session_ref.trim()
      ) {
        invalidate();
        return {
          code: 200,
          data: { ok: true, status, session_ref, item, revision }
        };
      }
      if (typeof reason === 'string' && reason) {
        return { code: 502, data: { ok: false, error: reason } };
      }
    } catch {
      // The provider may have opened a session before losing its response.
    }
    return { code: 502, data: { ok: false, unknown: true } };
  }
  router.post('/open', async (req, res) => {
    const { kind, item, revision } = req.body ?? {};
    const amendment = kind === 'amendment';
    if (amendment) {
      if (!validItem(item, revision) || Object.keys(req.body).length !== 3) {
        res.sendStatus(400);
        return;
      }
      if (cached.report?.amendment_version !== 1) {
        res.status(501).json({ ok: false, unsupported: true });
        return;
      }
    } else if (!['calibration', 'budget-cleanup'].includes(kind)) {
      res.sendStatus(400);
      return;
    }
    const key = amendment ? `amendment:${item}@${revision}` : kind;
    let operation = opening.get(key);
    if (!operation) {
      operation = (
        amendment ? openAmendment(item, revision) : open(kind)
      ).finally(() => opening.delete(key));
      opening.set(key, operation);
    }
    try {
      const { code, data } = await operation;
      res.status(code).json(data);
    } catch {
      // A failed command may still have opened the session. Keep stderr local.
      res.status(502).json({ ok: false, unknown: true });
    }
  });
  router.post('/decide', async (req, res) => {
    const { item, revision, decision, evidence } = req.body ?? {};
    const stale = decision === 'stale';
    if (
      !validItem(item, revision) ||
      !['approve', 'decline', 'stale'].includes(decision) ||
      Object.keys(req.body).length !== (stale ? 4 : 3) ||
      (stale &&
        (typeof evidence !== 'string' || !/^[0-9a-f]{64}$/.test(evidence)))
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
        ...(stale ? ['--evidence', evidence] : []),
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
        (stale
          ? data.status !== 'stale' ||
            data.revision !== revision ||
            data.evidence_digest !== evidence
          : data.status !== (decision === 'approve' ? 'approved' : 'declined'))
      ) {
        throw new Error();
      }
      const record = {
        status: data.status,
        bead_id: stale ? undefined : data.bead_id,
        revision,
        at: new Date().toISOString(),
        bead_roots: !stale && data.bead_id ? owners([data.bead_id]) : {}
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
