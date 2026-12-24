/**
 * agy usage route and the agy credential-change coordination (agy-runtime
 * §3.4-§3.5).
 *
 * `GET /api/agy-usage` answers the shared usage frame (`available`, `windows`,
 * `accounts[]`). The active account's windows come from the pre-run quota read
 * the agy model list owns (`agy -p /usage`); every other saved slot shows the
 * observation `agy-auth list --json` stored for it. The answer is cached for
 * 180 seconds, a failure too; once expired it still answers while the next
 * read runs, until the account or the slot list changes.
 *
 * Every credential change (login, switch, remove) runs through
 * {@link runAgyCredentialChange}: one at a time, never while an agy run or an
 * agy conversation window is live, and on success the model list and this
 * route's cache are dropped. The flag itself lives in `agy-model-list.js`,
 * which the scheduler gate reads.
 *
 * @import { Request, RequestHandler, Response } from 'express'
 */
import os from 'node:os';
import path from 'node:path';
import { runShell } from '../bd.js';
import { getAvailableWorkspaces } from '../registry-watcher.js';
import {
  agyCredentialGeneration,
  agyEmail,
  agyModelList,
  agySlotKey,
  agyUsageBuckets,
  agyUsageWindows,
  beginAgyCredentialChange,
  endAgyCredentialChange,
  invalidateAgyModelList
} from '../worker/agy-model-list.js';
import { getWorkerRuntime } from '../worker/runtime.js';
import { hubPane } from '../worker/tmux-launcher.js';

/**
 * @typedef {import('../worker/agy-model-list.js').AgyUsageWindow} AgyUsageWindow
 * @typedef {import('../worker/agy-model-list.js').AgyQuota} AgyQuota
 * @typedef {'saved'|'unsaved'|'signed_out'|'pending'|'unknown'} AgyActiveState
 * @typedef {{ save: boolean, switch: boolean, remove: boolean, restore: boolean, isolated_login?: boolean, provision?: boolean, provision_progress?: boolean }} AgyCapabilities
 * @typedef {{ name: string, account: string|null, active: boolean, saved_at: string|null, usage: unknown[]|null, usage_at: string|null, isolated?: boolean }} AgyAuthSlot
 * @typedef {{ slot: string, account: string, owner: string, created_at: string }} AgyAuthCheckpoint
 * @typedef {{ ok: true, capabilities: AgyCapabilities, active: string|null, active_state?: AgyActiveState, slots: AgyAuthSlot[] }} AgyAuthSlots
 * @typedef {AgyAuthSlots | { ok: false }} AgyAuthList
 * @typedef {(AgyAuthSlots & { checkpoint: AgyAuthCheckpoint|null }) | { ok: false }} AgyAuthListWithCheckpoint
 * @typedef {{ quota: AgyQuota, groups: unknown, read_at: number, identity?:string|null }} AgyUsageRead
 * @typedef {{ kind: 'usage_limit'|'outage'|'credential', model: string, resets_at: number|null, next_probe_at: number|null }} AgyWorkerHold
 * @typedef {{ holds: AgyWorkerHold[], pinned_runs: number }} AgyWorkerState
 * @typedef {{ key: string, number: number, email: string, policy_email?:string, isolated?:boolean, alias: string|null, plan: null, active: boolean, status: string, windows: AgyUsageWindow[], fetchedAt: string|null, ageSeconds: number|null, worker?: AgyWorkerState }} AgyUsageAccount
 * @typedef {{ active_state:AgyActiveState, list_available:boolean, capabilities: AgyCapabilities, accounts: AgyUsageAccount[] } & (
 *   { available: false } | { available: true, provider: 'agy', windows: AgyUsageWindow[], fetchedAt: string, ageSeconds: number })} AgyUsagePayload
 * @typedef {(args: string[], options?: { timeout_ms?: number }) => Promise<{ code: number, stdout: string, stderr: string }>} RunAgyAuth
 */

const CACHE_TTL_MS = 180_000;
const AGY_AUTH_LIST_TIMEOUT_MS = 10_000;
// `agy-auth switch` reads the new account's usage itself (its own bound is
// 120 seconds) before it answers.
const AGY_AUTH_CHANGE_TIMEOUT_MS = 150_000;
const HUB_TIMEOUT_MS = 10_000;
/** The active row when the signed-in account is in no saved slot. */
const SIGNED_IN_KEY = 'active';
const SIGNED_IN_LABEL = '현재 로그인';

/** @type {AgyCapabilities} */
const NO_CAPABILITIES = Object.freeze({
  save: false,
  switch: false,
  remove: false,
  restore: false
});

/** @type {AgyUsagePayload|null} */
let cached_payload = null;
let cache_expires_at = 0;
/** @type {Promise<AgyUsagePayload>|null} */
let in_flight = null;
// Bumped by `invalidateCache()`; a read started under an older generation
// never lands, so a post-switch answer cannot show the old account.
let cache_generation = 0;
/** @type {{list:AgyAuthListWithCheckpoint, expires_at:number}|null} */
let observed_slots = null;
/** @type {string|null} */
let cache_identity = null;
let catalog_signature = '';
// The slot list each payload was built from. A row carries no slot identity,
// and only the Worker overlay needs one.
/** @type {WeakMap<AgyUsagePayload, AgyAuthList>} */
const payload_lists = new WeakMap();

/** @type {Set<symbol>} */
const pending_machine_launches = new Set();

export function reserveAgyMachineLaunch() {
  const token = Symbol();
  pending_machine_launches.add(token);
  return () => pending_machine_launches.delete(token);
}

/**
 * Run `agy-auth` without a shell; a missing PATH entry falls back to
 * `~/.local/bin/agy-auth` (launchd PATH).
 *
 * @type {RunAgyAuth}
 */
export async function runAgyAuth(args, options = {}) {
  const timeout_ms = options.timeout_ms ?? AGY_AUTH_LIST_TIMEOUT_MS;
  const from_path = await runShell('agy-auth', args, { timeout_ms });
  if (from_path.code !== 127) {
    return from_path;
  }
  return runShell(path.join(os.homedir(), '.local', 'bin', 'agy-auth'), args, {
    timeout_ms
  });
}

/** @param {RunAgyAuth} [run] */
export async function agyAccountIsolation(run = runAgyAuth) {
  try {
    const result = await run(['state', '--json']);
    return (
      result.code === 0 &&
      JSON.parse(result.stdout)?.isolation === 'per_account'
    );
  } catch {
    return false;
  }
}

/**
 * @param {'usage'|'models'} command
 * @param {string} name
 * @param {RunAgyAuth} [run]
 */
export async function queryAgySlot(command, name, run = runAgyAuth) {
  try {
    const result = await run([command, name, '--json'], {
      timeout_ms: AGY_AUTH_CHANGE_TIMEOUT_MS
    });
    const value = JSON.parse(result.stdout);
    return result.code === 0 && value?.ok === true
      ? value
      : { ok: false, error: value?.error };
  } catch {
    return { ok: false };
  }
}

/**
 * @param {unknown} value
 * @returns {string|null}
 */
function stringOrNull(value) {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/**
 * @param {unknown} value
 * @returns {AgyAuthCheckpoint|null}
 */
function parseCheckpoint(value) {
  if (value === null || typeof value !== 'object') {
    return null;
  }
  const { slot, account, owner, created_at } =
    /** @type {Record<string, unknown>} */ (value);
  if (
    typeof slot !== 'string' ||
    typeof account !== 'string' ||
    typeof owner !== 'string' ||
    typeof created_at !== 'string'
  ) {
    return null;
  }
  return { slot, account, owner, created_at };
}

/**
 * Parse one `agy-auth list --json` answer. A capability it does not name is
 * off; anything that is not a list answer is `{ ok: false }`.
 *
 * @param {string} text
 * @returns {AgyAuthListWithCheckpoint}
 */
export function parseAgyAuthList(text) {
  /** @type {any} */
  let root;
  try {
    root = JSON.parse(text);
  } catch {
    return { ok: false };
  }
  if (
    typeof root !== 'object' ||
    root === null ||
    root.ok !== true ||
    !Array.isArray(root.slots)
  ) {
    return { ok: false };
  }
  const raw_capabilities =
    typeof root.capabilities === 'object' && root.capabilities !== null
      ? root.capabilities
      : {};
  /** @type {AgyAuthSlot[]} */
  const slots = [];
  for (const slot of root.slots) {
    const name = stringOrNull(slot?.name);
    if (name === null) {
      continue;
    }
    slots.push({
      name,
      account: stringOrNull(slot.account),
      active: slot.active === true,
      saved_at: stringOrNull(slot.saved_at),
      usage: Array.isArray(slot.usage) ? slot.usage : null,
      usage_at: stringOrNull(slot.usage_at),
      ...(typeof slot.isolated === 'boolean' ? { isolated: slot.isolated } : {})
    });
  }
  return {
    ok: true,
    capabilities: {
      save: raw_capabilities.save === true,
      switch: raw_capabilities.switch === true,
      remove: raw_capabilities.remove === true,
      restore: raw_capabilities.restore === true,
      ...(raw_capabilities.provision === true ? { provision: true } : {}),
      ...(raw_capabilities.provision_progress === true
        ? { provision_progress: true }
        : {})
    },
    active: stringOrNull(root.active),
    ...(root.active_state === undefined
      ? {}
      : {
          active_state:
            (root.active === null || typeof root.active === 'string') &&
            ['saved', 'unsaved', 'signed_out', 'pending', 'unknown'].includes(
              root.active_state
            )
              ? root.active_state
              : 'unknown'
        }),
    slots,
    checkpoint: parseCheckpoint(root.checkpoint)
  };
}

/**
 * @param {AgyAuthList} list
 * @returns {{ state: 'saved', slot: AgyAuthSlot } | { state: Exclude<AgyActiveState, 'saved'>, slot?: undefined }}
 */
export function agyActiveOf(list) {
  if (!list.ok) {
    return { state: 'unknown' };
  }
  const marked = list.slots.filter((slot) => slot.active);
  if (list.active_state === undefined || list.active_state === 'saved') {
    const slot = marked[0];
    if (
      marked.length === 1 &&
      slot.name === list.active &&
      agyEmail(slot.account) &&
      list.slots.filter((item) => item.name === list.active).length === 1
    ) {
      return { state: 'saved', slot };
    }
  }
  if (
    list.active === null &&
    marked.length === 0 &&
    (list.active_state === 'signed_out' ||
      list.active_state === 'pending' ||
      list.active_state === 'unsaved')
  ) {
    return { state: list.active_state };
  }
  return { state: 'unknown' };
}

/**
 * Read the saved agy slots. Any failure is `{ ok: false }`.
 *
 * @param {{ run?: RunAgyAuth }} [options]
 * @returns {Promise<AgyAuthListWithCheckpoint>}
 */
export async function listAgyAccounts(options = {}) {
  const run = options.run || runAgyAuth;
  const generation = agyCredentialGeneration();
  const usage_generation = cache_generation;
  let list = /** @type {AgyAuthListWithCheckpoint} */ ({ ok: false });
  try {
    const result = await run(['list', '--json'], {
      timeout_ms: AGY_AUTH_LIST_TIMEOUT_MS
    });
    if (result.code === 0) {
      list = parseAgyAuthList(result.stdout);
    }
  } catch {
    // A failed read invalidates the observed slot list for this generation.
  }
  if (
    !options.run &&
    generation === agyCredentialGeneration() &&
    usage_generation === cache_generation
  ) {
    observed_slots = list.ok
      ? { list, expires_at: Date.now() + CACHE_TTL_MS }
      : null;
  }
  return list;
}

export function peekAgySlots() {
  return observed_slots && Date.now() < observed_slots.expires_at
    ? observed_slots.list
    : { ok: /** @type {const} */ (false) };
}

/**
 * The active account's `/usage` read through the shared agy model list, or
 * null when it failed.
 *
 * @returns {Promise<AgyUsageRead|null>}
 */
async function defaultReadUsage() {
  const list = agyModelList();
  const quota = await list.quota();
  if (!list.ready() && quota.state !== 'unknown') {
    void list.refresh();
  }
  return quota.state === 'unknown' ? null : list.usage();
}

/**
 * @param {string} fetched_at
 * @param {() => number} now
 * @returns {number}
 */
function snapshotAge(fetched_at, now) {
  return Math.max(0, Math.floor((now() - Date.parse(fetched_at)) / 1000));
}

/**
 * Build the route payload from the live read and the slot list.
 *
 * @param {AgyUsageRead|null} usage
 * @param {AgyAuthList} list
 * @param {() => number} now
 * @returns {AgyUsagePayload}
 */
export function normalizeAgyUsage(usage, list, now) {
  const active = agyActiveOf(list);
  const live =
    usage === null || (active.state !== 'saved' && active.state !== 'unsaved')
      ? null
      : {
          windows: agyUsageWindows(agyUsageBuckets(usage.groups)),
          fetchedAt: new Date(usage.read_at).toISOString()
        };
  /**
   * The active row carries the live read, or no windows when it failed.
   *
   * @param {{ key: string, number: number, email: string, alias: string|null }} identity
   * @returns {AgyUsageAccount}
   */
  function activeRow(identity) {
    return {
      ...identity,
      plan: null,
      active: true,
      status: live ? 'ok' : 'unavailable',
      windows: live ? live.windows : [],
      fetchedAt: live ? live.fetchedAt : null,
      ageSeconds: live ? snapshotAge(live.fetchedAt, now) : null
    };
  }
  /** @type {AgyUsageAccount[]} */
  const accounts = [];
  if (list.ok) {
    list.slots.forEach((slot, index) => {
      const identity = {
        ...(agyEmail(slot.account)
          ? { policy_email: /** @type {string} */ (agyEmail(slot.account)) }
          : {}),
        key: slot.name,
        number: index + 1,
        email: slot.account ?? slot.name,
        alias: slot.name,
        ...(slot.isolated === undefined ? {} : { isolated: slot.isolated })
      };
      if (slot === active.slot && slot.isolated !== true) {
        accounts.push(activeRow(identity));
        return;
      }
      const windows = agyUsageWindows(slot.usage ?? []);
      const observed = windows.length > 0 && slot.usage_at !== null;
      accounts.push({
        ...identity,
        plan: null,
        active: slot === active.slot,
        status: observed ? 'ok' : 'no_usage',
        windows: observed ? windows : [],
        fetchedAt: observed ? slot.usage_at : null,
        ageSeconds:
          observed && slot.usage_at !== null
            ? snapshotAge(slot.usage_at, now)
            : null
      });
    });
  }
  if (active.state === 'unsaved') {
    accounts.push(
      activeRow({
        key: SIGNED_IN_KEY,
        number: accounts.length + 1,
        email: SIGNED_IN_LABEL,
        alias: null
      })
    );
  }
  const details = {
    active_state: active.state,
    list_available: list.ok,
    capabilities: list.ok ? list.capabilities : { ...NO_CAPABILITIES },
    accounts
  };
  /** @type {AgyUsagePayload} */
  const payload = live
    ? {
        available: true,
        provider: 'agy',
        ...details,
        windows: live.windows,
        fetchedAt: live.fetchedAt,
        ageSeconds: snapshotAge(live.fetchedAt, now)
      }
    : { available: false, ...details };
  payload_lists.set(payload, list);
  return payload;
}

/** @param {AgyUsagePayload} payload */
function markIsolatedLogin(payload) {
  payload.capabilities = {
    ...(payload.capabilities ?? NO_CAPABILITIES),
    isolated_login: true
  };
}

/**
 * When a stored payload goes stale: 180 seconds after the active read was
 * observed, which a reused model-list read puts earlier than now; a payload
 * without a live read counts from now.
 *
 * @param {AgyUsagePayload} payload
 * @param {() => number} now
 * @returns {number}
 */
function cacheExpiry(payload, now) {
  const from_now = now() + CACHE_TTL_MS;
  if (!payload.available) {
    return from_now;
  }
  const observed_at = Date.parse(payload.fetchedAt);
  if (!Number.isFinite(observed_at)) {
    return from_now;
  }
  return Math.min(from_now, observed_at + CACHE_TTL_MS);
}

/**
 * Read through the module-level positive/negative TTL cache.
 *
 * @param {() => Promise<AgyUsageRead|null>} readUsage
 * @param {() => Promise<AgyAuthList>} listAccounts
 * @param {() => number} now
 * @param {boolean} [isolated]
 * @returns {Promise<AgyUsagePayload>}
 */
async function getAgyUsage(readUsage, listAccounts, now, isolated = false) {
  const initial_generation = cache_generation;
  const before = await listAccounts().catch(
    () => /** @type {const} */ ({ ok: false })
  );
  if (initial_generation !== cache_generation) {
    return normalizeAgyUsage(null, { ok: false }, now);
  }
  const active = agyActiveOf(before);
  const identity = agySlotKey(active.slot);
  const signature = JSON.stringify([isolated, before]);
  if (signature !== catalog_signature || identity !== cache_identity) {
    invalidateCache();
    cache_identity = identity;
    catalog_signature = signature;
  }
  if (cached_payload && now() < cache_expires_at) {
    return cached_payload;
  }
  // An expired payload for the same account and slot list answers at once;
  // `agy -p /usage` takes seconds, so the new read lands for the next request.
  const expired = cached_payload;
  if (in_flight) {
    return expired ?? in_flight;
  }
  const generation = cache_generation;
  const pending = Promise.all([
    active.state === 'saved' || active.state === 'unsaved'
      ? readUsage().catch(() => null)
      : Promise.resolve(null),
    isolated && before.ok && active.state !== 'pending'
      ? Promise.all(
          before.slots
            .filter((slot) => slot.isolated === true)
            .map((slot) => queryAgySlot('usage', slot.name))
        )
      : Promise.resolve([])
  ]).then(async ([usage]) => {
    const after = await listAccounts().catch(
      () => /** @type {const} */ ({ ok: false })
    );
    if (generation !== cache_generation) {
      return normalizeAgyUsage(null, { ok: false }, now);
    }
    const latest = agyActiveOf(after);
    const same_active =
      latest.state === active.state &&
      latest.slot?.name === active.slot?.name &&
      latest.slot?.account === active.slot?.account &&
      agySlotKey(latest.slot) === identity;
    const verified_usage =
      same_active &&
      (usage?.identity === undefined || usage.identity === identity);
    const payload = normalizeAgyUsage(
      verified_usage ? usage : null,
      after,
      now
    );
    if (isolated) {
      markIsolatedLogin(payload);
    }
    if (!verified_usage) {
      invalidateCache();
    } else {
      catalog_signature = JSON.stringify([isolated, after]);
      cached_payload = payload;
      cache_expires_at = cacheExpiry(payload, now);
    }
    return payload;
  });
  in_flight = pending;
  void pending.finally(() => {
    if (in_flight === pending) {
      in_flight = null;
    }
  });
  return expired ?? pending;
}

/**
 * Recalculate every age for this response without reading again.
 *
 * @param {AgyUsagePayload} payload
 * @param {() => number} now
 * @returns {AgyUsagePayload}
 */
function withCurrentAge(payload, now) {
  const accounts = payload.accounts?.map((account) =>
    account.fetchedAt === null
      ? account
      : { ...account, ageSeconds: snapshotAge(account.fetchedAt, now) }
  );
  if (!payload.available) {
    return accounts ? { ...payload, accounts } : { ...payload };
  }
  return {
    ...payload,
    ageSeconds: snapshotAge(payload.fetchedAt, now),
    accounts: accounts ?? []
  };
}

/**
 * The agy holds and every attempt the Worker keeps for the registered
 * workspaces. An unreadable registry or queue throws, so a partial run count
 * is never shown as the whole.
 *
 * @returns {{ targets: import('../worker/provider-holds.js').GlobalProviderTarget[], attempts: import('../worker/queue-store.js').Attempt[] }}
 */
export function readAgyWorker() {
  const { queueStore } = getWorkerRuntime();
  const workspaces = new Set(
    getAvailableWorkspaces({ strict: true }).map((entry) =>
      path.resolve(entry.path)
    )
  );
  return {
    targets: queueStore.providerHolds.holds().agy?.targets ?? [],
    attempts: [...workspaces].flatMap((workspace) =>
      Object.values(queueStore.snapshot(workspace, { strict: true }).attempts)
    )
  };
}

/**
 * Overlay the live Worker state on the saved slots' rows without putting it in
 * the usage cache (UI-3drb §5). A failed read leaves the answer as it was.
 *
 * @param {AgyUsagePayload} payload
 * @param {AgyAuthList|undefined} list - What `payload` was built from.
 * @param {typeof readAgyWorker} readWorker
 * @returns {Promise<AgyUsagePayload>}
 */
async function withWorkerState(payload, list, readWorker) {
  if (!list?.ok) {
    return payload;
  }
  try {
    // The account policy module itself imports this route.
    const { agySlotDigest } = await import('../worker/agy-active-account.js');
    const { targets, attempts } = readWorker();
    const digests = list.slots.map(agySlotDigest);
    /** @type {AgyWorkerState[]} */
    const states = list.slots.map(({ account }) => ({
      holds: [],
      pinned_runs: attempts.filter(
        (attempt) =>
          attempt.status === 'running' &&
          attempt.agy_isolated === true &&
          attempt.agy_account === agyEmail(account)
      ).length
    }));
    for (const target of targets) {
      const index = digests.indexOf(target.account);
      if (
        target.account === null ||
        index < 0 ||
        index !== digests.lastIndexOf(target.account)
      ) {
        continue;
      }
      states[index].holds.push({
        kind: target.detail === 'credential' ? 'credential' : target.kind,
        model: target.model,
        resets_at: target.resets_at,
        next_probe_at: target.next_probe_at
      });
    }
    return {
      ...payload,
      // The slots' rows come first, in list order; an unsaved login follows.
      accounts: payload.accounts.map((row, index) =>
        states[index] ? { ...row, worker: states[index] } : row
      )
    };
  } catch {
    return payload;
  }
}

/** Drop the cached answer and disown any read in flight. */
export function invalidateCache() {
  cache_generation += 1;
  cached_payload = null;
  cache_expires_at = 0;
  in_flight = null;
  observed_slots = null;
}

/**
 * Create the fail-quiet agy usage route handler.
 *
 * A caller that names its own account list also names the isolation and Worker
 * reads that belong to it; neither falls back to this machine's.
 *
 * @param {{ readUsage?: () => Promise<AgyUsageRead|null>, listAccounts?: () => Promise<AgyAuthList>, now?: () => number, isolation?: () => Promise<boolean>, readWorker?: typeof readAgyWorker }} [options]
 * @returns {RequestHandler}
 */
export function createAgyUsageHandler(options = {}) {
  const readUsage = options.readUsage || defaultReadUsage;
  const listAccounts = options.listAccounts || (() => listAgyAccounts());
  const now = options.now || (() => Date.now());
  const isolation =
    options.isolation ??
    (options.listAccounts ? async () => false : agyAccountIsolation);
  const readWorker =
    options.readWorker ?? (options.listAccounts ? null : readAgyWorker);

  /**
   * @param {Request} req
   * @param {Response} res
   */
  async function handler(req, res) {
    /** @type {AgyUsagePayload} */
    let data;
    if (req.query?.fresh === '1') {
      const generation = cache_generation;
      const [list, isolated] = await Promise.all([
        listAccounts().catch(() => /** @type {const} */ ({ ok: false })),
        isolation()
      ]);
      data = normalizeAgyUsage(
        null,
        generation === cache_generation ? list : { ok: false },
        now
      );
      // The card's machine login tag and note must not flip back between a
      // list check and the next poll.
      if (isolated) {
        markIsolatedLogin(data);
      }
    } else {
      data = await getAgyUsage(readUsage, listAccounts, now, await isolation());
    }
    const current = withCurrentAge(data, now);
    res.set('Cache-Control', 'no-store');
    res.type('application/json');
    res
      .status(200)
      .send(
        readWorker
          ? await withWorkerState(current, payload_lists.get(data), readWorker)
          : current
      );
  }

  return handler;
}

export const agyUsageHandler = createAgyUsageHandler();

/**
 * Re-read the agy usage now and fill the cache (login success path).
 *
 * @returns {Promise<void>}
 */
export async function rereadAgyUsage() {
  invalidateCache();
  const now = () => Date.now();
  await getAgyUsage(
    defaultReadUsage,
    () => listAgyAccounts(),
    now,
    await agyAccountIsolation()
  );
}

/** Reset module state between cache tests. */
export function __resetCacheForTest() {
  cache_identity = null;
  catalog_signature = '';
  invalidateCache();
}

/**
 * Whether an agy conversation window is alive on any multiplexer: either a
 * live pane the session hub's `windows --marker @agent_runtime` lists with the
 * `agy` runtime (found before its conversation id is registered), or a live
 * row of `list --all` (state not `ended`, with a pane) whose agent is agy. Such
 * a window holds the agy lock as long as it lives. An unreadable or unparseable
 * answer from one source counts as no window from that source; agy-auth's own
 * lock still refuses.
 *
 * @param {{ runSessionHub?: (args: string[]) => Promise<{ code: number, stdout: string, stderr: string }> }} [options]
 * @returns {Promise<boolean>}
 */
export async function agyConversationOpen(options = {}) {
  const runSessionHub =
    options.runSessionHub ||
    ((/** @type {string[]} */ args) =>
      runShell(path.join(os.homedir(), 'bin', 'session-hub'), args, {
        timeout_ms: HUB_TIMEOUT_MS
      }));
  /**
   * @param {string[]} args
   * @param {string} field
   * @returns {Promise<any[]>}
   */
  async function hubRows(args, field) {
    try {
      const result = await runSessionHub(args);
      if (result.code !== 0) {
        return [];
      }
      const rows = JSON.parse(result.stdout)?.[field];
      return Array.isArray(rows) ? rows : [];
    } catch {
      return [];
    }
  }
  const [windows, sessions] = await Promise.all([
    hubRows(['windows', '--marker', '@agent_runtime'], 'windows'),
    hubRows(['list', '--all'], 'sessions')
  ]);
  return (
    windows.some(
      (row) =>
        (row?.markers?.['@agent_runtime'] === 'agy' || row?.value === 'agy') &&
        row.dead !== true
    ) ||
    sessions.some(
      (row) =>
        row?.agent === 'agy' && row.state !== 'ended' && hubPane(row) !== null
    )
  );
}

/**
 * Whether any registered workspace has a running agy attempt.
 *
 * @returns {boolean}
 */
export function agyRunLive() {
  try {
    const { queueStore } = getWorkerRuntime();
    for (const workspace of getAvailableWorkspaces()) {
      const queue = queueStore.snapshot(path.resolve(workspace.path));
      for (const attempt of Object.values(queue.attempts || {})) {
        if (
          attempt.status === 'running' &&
          attempt.agy_isolated !== true &&
          (attempt.runner === 'agy' ||
            attempt.agy_isolated === false ||
            attempt.delegation_sessions.some(
              (child) =>
                child.status === 'running' && child.forwarded?.runtime === 'agy'
            ))
        ) {
          return true;
        }
      }
    }
  } catch {
    // An unreadable queue is no evidence; agy-auth's own lock still refuses.
  }
  return false;
}

/**
 * Whether an agy run or an agy conversation window is live.
 *
 * @returns {Promise<boolean>}
 */
export async function agyActivityBusy() {
  if (pending_machine_launches.size > 0 || agyRunLive()) {
    return true;
  }
  return agyConversationOpen();
}

/**
 * @typedef {Object} AgyCredentialChangeDeps
 * @property {() => boolean} begin - Take the change flag; false when held.
 * @property {() => void} end
 * @property {() => Promise<boolean>} busy - An agy run or window is live.
 * @property {() => Promise<void>} settle - Let reads in flight finish.
 * @property {() => void} invalidateModels
 * @property {() => void} invalidateUsage
 */

/** @type {AgyCredentialChangeDeps} */
export const DEFAULT_AGY_CHANGE_DEPS = {
  begin: beginAgyCredentialChange,
  end: endAgyCredentialChange,
  busy: agyActivityBusy,
  settle: async () => {
    await agyModelList().settle();
  },
  invalidateModels: invalidateAgyModelList,
  invalidateUsage: invalidateCache
};

/**
 * Run one agy credential change under the coordination rules: one at a time,
 * never next to a live agy run or window, reads settled first, and both caches
 * dropped after a success (after the flag is released, so the new reads run).
 *
 * @template {{ ok: boolean }} T
 * @param {() => Promise<T>} action
 * @param {AgyCredentialChangeDeps} [deps]
 * @returns {Promise<T|{ ok: false, error: 'busy' }>}
 */
export async function runAgyCredentialChange(
  action,
  deps = DEFAULT_AGY_CHANGE_DEPS
) {
  if (!deps.begin()) {
    return { ok: false, error: 'busy' };
  }
  /** @type {T} */
  let result;
  try {
    if (await deps.busy()) {
      return { ok: false, error: 'busy' };
    }
    await deps.settle();
    result = await action();
  } finally {
    deps.end();
  }
  if (result.ok) {
    observed_slots = null;
    deps.invalidateModels();
    deps.invalidateUsage();
  }
  return result;
}

/**
 * @param {{ code: number, stdout: string }} result
 * @param {string} fallback
 * @returns {{ ok: true, [key: string]: unknown } | { ok: false, error: string }}
 */
function changeResultOf(result, fallback) {
  /** @type {any} */
  let parsed = null;
  try {
    parsed = JSON.parse(result.stdout);
  } catch {
    parsed = null;
  }
  if (result.code === 0 && parsed?.ok === true) {
    return parsed;
  }
  if (result.code === 75) {
    return { ok: false, error: 'busy' };
  }
  if (result.code === 3) {
    return { ok: false, error: 'not_supported' };
  }
  return {
    ok: false,
    error: typeof parsed?.error === 'string' ? parsed.error : fallback
  };
}

/**
 * `agy-auth switch <name> --json`, without the coordination around it.
 *
 * @param {string} name
 * @param {{ run?: RunAgyAuth }} [options]
 */
export async function runAgySwitch(name, options = {}) {
  const run = options.run || runAgyAuth;
  return changeResultOf(
    await run(['switch', name, '--json'], {
      timeout_ms: AGY_AUTH_CHANGE_TIMEOUT_MS
    }),
    'switch_failed'
  );
}

/**
 * `agy-auth remove <name> --json`, without the coordination around it.
 *
 * @param {string} name
 * @param {{ run?: RunAgyAuth }} [options]
 */
export async function runAgyRemove(name, options = {}) {
  const run = options.run || runAgyAuth;
  return changeResultOf(
    await run(['remove', name, '--json'], {
      timeout_ms: AGY_AUTH_CHANGE_TIMEOUT_MS
    }),
    'remove_failed'
  );
}

/**
 * Switch the agy account under the coordination rules (the scheduler's
 * auto-switch path).
 *
 * @param {string} name
 */
export function switchAgyAccount(name) {
  return runAgyCredentialChange(() => runAgySwitch(name));
}
