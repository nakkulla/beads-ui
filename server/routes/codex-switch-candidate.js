/**
 * POST /api/codex/switch-candidate — the session-facing Codex switch lookup
 * (UI-9y1k §4.4).
 *
 * A Claude session whose Codex run (review, consult, implementation leaf)
 * ended on an account limit asks here which account to continue on. The answer
 * comes from the SAME rule the Worker's reactive switch uses
 * (`selectCodexSwitchCandidate`) over the workspace's own Codex limit
 * policy (UI-32oq §4.1: no global override), the
 * server-global credit settings, and one fresh `codex-auth list --json --api`
 * read — the 180-second usage cache is bypassed, because the caller has just
 * hit a limit the cache may not show yet.
 *
 * On a choice the account's `CODEX_HOME` mirror is prepared, so the caller can
 * relaunch with it at once. It is a POST because preparing the mirror creates
 * directories and links, like the other state-changing calls; the server's
 * rules apply unchanged (tailnet binding, no token, JSON body, no CORS). The
 * response names the account by its codex-auth NUMBER only — never an email or
 * an account key.
 *
 * @import { Request, RequestHandler, Response } from 'express'
 * @typedef {import('../worker/account-catalog.js').Account} Account
 * @typedef {import('../worker/codex-switch-candidate.js').CreditLedger} CreditLedger
 */
import os from 'node:os';
import path from 'node:path';
import { codexCreditStore } from '../codex-credit-store.js';
import { normalizeProviderLimitPolicyEntry } from '../limit-policy-settings.js';
import {
  codexAccountAuthFile,
  prepareCodexAccountHome
} from '../worker/codex-account-home.js';
import {
  selectCodexSwitchCandidate,
  workspaceIdOf
} from '../worker/codex-switch-candidate.js';
import { modelRunner } from '../worker/runner-catalog.js';
import { runtimeCatalog } from '../worker/runner/index.js';
import { getWorkerRuntime } from '../worker/runtime.js';
import { codexAccountHomeDir } from '../worker/state-paths.js';
import { listAccountsFresh } from './codex-usage.js';
import { workspaceKeyOf } from './worker-queue.js';

/** The two limit kinds a caller may report. */
const LIMIT_KINDS = ['account', 'workspace_credits'];

/**
 * @typedef {Object} SwitchCandidateDeps
 * @property {(root_dir: unknown) => string|null} [workspaceKeyOf]
 * @property {(workspace: string) => any} [queueSnapshot] - The workspace queue
 * (its `provider_limit_policy` and `provider_hold`).
 * @property {() => Promise<{ ok: true, accounts: Account[], active_key: string|null }|{ ok: false, error?: string }>} [listAccounts]
 * - A fresh Codex account read.
 * @property {CreditLedger} [credit]
 * @property {typeof prepareCodexAccountHome} [prepareCodexAccountHome]
 * @property {(key: string) => string} [codexAccountHomeDir]
 * @property {() => string} [codexRoot]
 */

/**
 * The account key a bdui mirror `CODEX_HOME` belongs to, or null when the path
 * is not one of `codexAccountHomeDir`'s mirrors.
 *
 * @param {string} home
 * @param {(key: string) => string} homeDirOf
 * @returns {string|null}
 */
export function mirrorAccountKey(home, homeDirOf) {
  const mirrors_root = path.dirname(path.resolve(homeDirOf('probe')));
  const resolved = path.resolve(home);
  if (path.dirname(resolved) !== mirrors_root) {
    return null;
  }
  const encoded = path.basename(resolved);
  if (!/^[A-Za-z0-9_-]+$/.test(encoded)) {
    return null;
  }
  const key = Buffer.from(encoded, 'base64url').toString('utf8');
  return key.length > 0 &&
    Buffer.from(key, 'utf8').toString('base64url') === encoded
    ? key
    : null;
}

/**
 * The validated request body, or null for a bad request.
 *
 * @param {unknown} raw
 * @param {'claude'|'codex'} provider
 * @returns {{ root_dir: unknown, current_home: string, tried: number[], limit_kind: 'account'|'workspace_credits', failed: number|null }|null}
 */
function readBody(raw, provider) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  const body = /** @type {any} */ (raw);
  const legacy =
    provider === 'codex' &&
    !['provider', 'model', 'failed_account_number'].some((key) =>
      Object.hasOwn(body, key)
    );
  const current_home = body.current_home ?? '';
  const tried = body.tried ?? [];
  const limit_kind = body.limit_kind ?? 'account';
  if (
    typeof current_home !== 'string' ||
    !Array.isArray(tried) ||
    !tried.every(
      (/** @type {unknown} */ value) =>
        typeof value === 'number' && Number.isInteger(value) && value > 0
    ) ||
    !LIMIT_KINDS.includes(limit_kind) ||
    (!legacy &&
      (body.provider !== provider ||
        typeof body.model !== 'string' ||
        !body.model.trim() ||
        !LIMIT_KINDS.includes(body.limit_kind) ||
        (provider === 'claude' && limit_kind !== 'account') ||
        !Number.isSafeInteger(body.failed_account_number) ||
        !tried.includes(body.failed_account_number) ||
        new Set(tried).size !== tried.length))
  ) {
    return null;
  }
  return {
    failed: legacy ? null : body.failed_account_number,
    root_dir: body.root_dir,
    current_home,
    tried,
    limit_kind
  };
}

/**
 * The workspace's own Codex limit policy's answer before any selection — no
 * server-global setting overrides it (UI-32oq §4.1): `policy_wait` while it
 * waits, `unconfigured` for an empty allow list, else the allow list in the
 * user's order.
 *
 * @param {any} queue
 * @param {'claude'|'codex'} provider
 * @returns {{ reason: 'policy_wait'|'unconfigured' }|{ allowed: string[], policy: import('../limit-policy-settings.js').ProviderLimitPolicy }}
 */
function policyOf(queue, provider) {
  const policy = normalizeProviderLimitPolicyEntry(
    queue?.provider_limit_policy?.[provider]
  );
  if (policy.mode === 'wait') {
    return { reason: 'policy_wait' };
  }
  const allowed = policy.accounts;
  return allowed.length === 0
    ? { reason: 'unconfigured' }
    : { allowed, policy };
}

/**
 * Accounts a usage hold of this workspace's queue names.
 *
 * @param {any} queue
 * @returns {Set<string>}
 */
function heldAccountsOf(queue) {
  /** @type {Set<string>} */
  const held = new Set();
  for (const hold of Object.values(queue?.provider_hold || {})) {
    for (const target of /** @type {any} */ (hold)?.targets || []) {
      if (typeof target?.account === 'string') {
        held.add(target.account);
      }
    }
  }
  return held;
}

/**
 * Create the handler with injectable dependencies.
 *
 * @param {SwitchCandidateDeps} [deps]
 * @returns {RequestHandler}
 */
export function createCodexSwitchCandidateHandler(deps = {}) {
  return createSwitchCandidateHandler('codex', deps);
}

/** @param {'claude'|'codex'} provider
 * @param {SwitchCandidateDeps} deps
 * @returns {RequestHandler} */
export function createSwitchCandidateHandler(provider, deps) {
  const resolveWorkspace = deps.workspaceKeyOf ?? workspaceKeyOf;
  const queueSnapshot =
    deps.queueSnapshot ??
    ((/** @type {string} */ workspace) =>
      getWorkerRuntime().queueStore.snapshot(workspace));
  const listAccounts = deps.listAccounts ?? (() => listAccountsFresh());
  const homeDirOf = deps.codexAccountHomeDir ?? codexAccountHomeDir;
  const prepareHome = deps.prepareCodexAccountHome ?? prepareCodexAccountHome;
  const codexRoot =
    deps.codexRoot ??
    (() => {
      const configured = process.env.CODEX_HOME;
      return typeof configured === 'string' && configured.length > 0
        ? configured
        : path.join(os.homedir(), '.codex');
    });

  /**
   * @param {Request} req
   * @param {Response} res
   */
  async function handler(req, res) {
    res.set('Cache-Control', 'no-store');
    const body = readBody(req.body, provider);
    const workspace = body ? resolveWorkspace(body.root_dir) : null;
    if (!body || workspace === null) {
      res.status(400).json({ ok: false, error: 'bad_request' });
      return;
    }
    const before = policyOf(queueSnapshot(workspace), provider);
    if ('reason' in before) {
      res
        .status(200)
        .json({ ok: true, decision: 'none', reason: before.reason });
      return;
    }
    /** @type {any} */
    let listed;
    try {
      listed = await listAccounts();
    } catch {
      listed = null;
    }
    if (!listed?.ok || !Array.isArray(listed.accounts)) {
      res
        .status(200)
        .json({ ok: true, decision: 'none', reason: 'catalog_unavailable' });
      return;
    }
    /** @type {Account[]} */
    const accounts = listed.accounts;
    const failed = accounts.filter((account) => account.number === body.failed);
    if (body.failed !== null && failed.length !== 1) {
      res
        .status(200)
        .json({ ok: true, decision: 'none', reason: 'catalog_unavailable' });
      return;
    }
    if (body.failed !== null) {
      const catalog = runtimeCatalog();
      const runner = modelRunner(catalog, req.body.model);
      if (
        runner !== provider &&
        !Object.values(catalog.runners[provider]?.models || {}).some(
          (model) => model.id === req.body.model
        )
      ) {
        res
          .status(200)
          .json({ ok: true, decision: 'none', reason: 'no_candidate' });
        return;
      }
    }
    const mirror_key =
      body.current_home.length > 0
        ? mirrorAccountKey(body.current_home, homeDirOf)
        : null;
    // An empty or non-mirror home runs on the machine's active login.
    const current_account =
      failed[0]?.key ??
      mirror_key ??
      (typeof listed.active_key === 'string' ? listed.active_key : null);
    const excluded_accounts = accounts
      .filter(
        (account) =>
          typeof account.number === 'number' &&
          body.tried.includes(account.number)
      )
      .map((account) => account.key);
    // The codex-auth read takes seconds, so the policy and the holds are read
    // again from ONE fresh snapshot: a switch to `wait`, a removed account or
    // a hold written meanwhile decides this answer, not the pre-read state.
    const fresh = queueSnapshot(workspace);
    const after = policyOf(fresh, provider);
    if ('reason' in after) {
      res
        .status(200)
        .json({ ok: true, decision: 'none', reason: after.reason });
      return;
    }
    const shared_limit =
      body.failed !== null && body.limit_kind === 'workspace_credits';
    const decision = selectCodexSwitchCandidate({
      accounts: accounts.filter(
        (row) =>
          typeof row.number === 'number' &&
          row.number > 0 &&
          Number.isSafeInteger(row.number) &&
          accounts.filter(
            (item) => item.number === row.number || item.key === row.key
          ).length === 1 &&
          (!shared_limit ||
            (workspaceIdOf(row.key) !== null &&
              workspaceIdOf(current_account) !== null &&
              workspaceIdOf(row.key) !== workspaceIdOf(current_account)))
      ),
      allowed: after.allowed,
      policy: after.policy,
      current_account,
      held_accounts: heldAccountsOf(fresh),
      excluded_accounts,
      // The workspace shares one credit balance, not the per-account windows.
      exclude_same_workspace: body.limit_kind === 'workspace_credits',
      kind: 'reactive',
      credit: provider === 'codex' ? (deps.credit ?? codexCreditStore()) : null
    });
    if (decision.decision === 'none') {
      res
        .status(200)
        .json({ ok: true, decision: 'none', reason: decision.reason });
      return;
    }
    if (provider === 'claude') {
      res.status(200).json({
        ok: true,
        decision: 'switch',
        account_number: decision.number,
        credit_mode: false,
        reason: decision.reason
      });
      return;
    }
    const root = codexRoot();
    const prepared = await prepareHome({
      key: decision.key,
      auth_file: codexAccountAuthFile(root, decision.key),
      codex_root: root,
      home_dir: homeDirOf(decision.key)
    }).catch(() => null);
    if (!prepared?.ok || prepared.home_dir !== homeDirOf(decision.key)) {
      res
        .status(200)
        .json({ ok: true, decision: 'none', reason: 'home_prepare_failed' });
      return;
    }
    const final = queueSnapshot(workspace);
    const policy = policyOf(final, provider);
    if (
      'reason' in policy ||
      !policy.allowed.includes(decision.key) ||
      heldAccountsOf(final).has(decision.key)
    ) {
      res.status(200).json({
        ok: true,
        decision: 'none',
        reason: 'reason' in policy ? policy.reason : 'no_candidate'
      });
      return;
    }
    res.status(200).json({
      ok: true,
      decision: 'switch',
      account_number: decision.number,
      codex_home: prepared.home_dir,
      credit_mode: decision.credit_mode,
      reason: decision.reason
    });
  }

  return handler;
}

export const codexSwitchCandidateHandler = createCodexSwitchCandidateHandler();
