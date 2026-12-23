// One-shot registration for UI-rkhm. The relay, hub and Worker alone own
// delivery and cutover. This job only writes a new, explicitly approved list.
import { execFile, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual, promisify } from 'node:util';
import { WebSocket } from 'ws';
import { validateRuntimeIdentity } from '../runtime-identity.js';
import { observeProcessIdentity } from './process-controller.js';
import {
  noticeOwnerPath,
  stateHome,
  visibleWorkspacesFilePath,
  workspaceSlug,
  workspaceStateDir
} from './state-paths.js';
import {
  privateDirectory,
  privateRecord,
  savePrivate
} from './verification-queue.js';
import { probeWorker, workerHub } from './worker-delivery.js';

const run = promisify(execFile);
const ROOT = path.join(os.homedir(), '.hermes');
const DEV = path.join(ROOT, 'profiles/dev');
const HISTORY = 'worker-history.json';
const TOPICS = 'worker-topics.json';
const BEAD = 'UI-rkhm';
const REVIEW = 'self@7d25cc1b5ee45dae520088ac243a651a15e2ece1';
const KEYS = ['workspace_id', 'epoch', 'hub_seq', 'history_seq'];
// Worker checks a transition once a minute, so a run sees several chances.
const OBSERVE_MS = 240_000;
// Leaves the last deployment read and report room under the job's 600 seconds.
const JOB_MS = 550_000;

/** @typedef {{root_dir:string,origin:string,identity:string,path?:string,cutover?:any}} Target */
/** @typedef {string|{unconfirmed:string}} ActiveRoot */
/** @typedef {{dir:string, relay_dir:string, approved:Target[], active:()=>Promise<ActiveRoot[]>, verify:(target:Target)=>Promise<boolean>, now:()=>number}} Registration */

/** @param {unknown} ok
 * @param {string} reason
 */
function requireEvidence(ok, reason) {
  if (!ok) {
    throw new Error(reason);
  }
}

/** @param {string} dir */
function readRegistration(dir) {
  const history = privateRecord(path.join(dir, HISTORY));
  const config = history || privateRecord(path.join(dir, TOPICS));
  if (!config) {
    return null;
  }
  requireEvidence(
    config.profile === 'dev' &&
      Array.isArray(config.workspaces) &&
      (!history || config.version === 1),
    'invalid_registration'
  );
  /** @type {Map<string,string|null>} */
  const origins = new Map();
  for (const row of config.workspaces) {
    try {
      const root = fs.realpathSync(
        row.root_dir.replace(/^~\//, os.homedir() + '/')
      );
      if (
        origins.has(root) ||
        (!history &&
          ![row.seq, row.cut].every((n) => Number.isSafeInteger(n) && n >= 0))
      ) {
        origins.set(root, null);
      } else {
        origins.set(root, row.origin);
      }
    } catch {
      // An unrelated registration that cannot be resolved proves nothing.
    }
  }
  return origins;
}

/**
 * Reserve before linking. An absent file after this point can mean withdrawal,
 * even if the process never saw the link succeed.
 *
 * @param {Registration} options
 */
export async function registerHistory(options) {
  const { dir, relay_dir, approved, active, verify, now } = options;
  const receipt = path.join(dir, 'registration.json');
  const prior = privateRecord(receipt);
  if (prior) {
    requireEvidence(
      Number.isSafeInteger(prior.at) && prior.deadline === prior.at + 120_000,
      'invalid_receipt'
    );
  }
  const initial = readRegistration(relay_dir);
  const candidates = [
    ...new Map(approved.map((item) => [item.root_dir, item])).values()
  ];
  /** @type {Set<Target>} */
  const removed = new Set();
  /** @param {Target[]} items */
  async function recheck(items) {
    const observed = await active();
    const visible = new Set(observed);
    const failed = new Set(
      observed.flatMap((entry) =>
        typeof entry === 'string' ? [] : [entry.unconfirmed]
      )
    );
    const ok = await Promise.all(
      items.map(async (item) => {
        if (failed.has(item.path || item.root_dir)) {
          return false;
        }
        if (!visible.has(item.root_dir)) {
          removed.add(item);
          return false;
        }
        if (!(await verify(item).catch(() => false))) {
          return false;
        }
        return true;
      })
    );
    return items.filter((_, i) => ok[i]);
  }
  const roots = await recheck(await recheck(candidates));
  const excluded = candidates.filter((item) => removed.has(item));
  if (!prior && roots.length) {
    const workspaces = roots.map(({ root_dir, origin }) => ({
      root_dir,
      origin
    }));
    const created = !initial && !readRegistration(relay_dir);
    if (created) {
      fs.accessSync(relay_dir, fs.constants.W_OK);
      privateDirectory(relay_dir);
    }
    const at = now();
    const permission = savePrivate(
      receipt,
      {
        at,
        deadline: at + 120_000,
        created,
        workspaces,
        excluded: excluded.map((item) => item.root_dir)
      },
      true
    );
    if (permission && created && !readRegistration(relay_dir)) {
      savePrivate(
        path.join(relay_dir, HISTORY),
        { version: 1, profile: 'dev', workspaces },
        true
      );
    }
  }
  const saved = privateRecord(receipt);
  const origins = readRegistration(relay_dir);
  const registered = roots.filter(
    ({ root_dir, origin }) =>
      origins?.get(root_dir) === origin &&
      saved?.workspaces?.some(
        (/** @type {any} */ original) =>
          original.root_dir === root_dir && original.origin === origin
      )
  );
  return {
    registered,
    excluded: excluded.filter(
      (item) => !prior || prior.excluded?.includes(item.root_dir)
    ),
    deadline: saved?.deadline || 0
  };
}

/** @param {string} dir
 * @param {Target[]} registered
 * @param {Record<string,any>} results
 */
export function confirmedRoots(dir, registered, results) {
  const origins = readRegistration(dir);
  return registered.filter(({ root_dir, origin }) => {
    if (origins?.get(root_dir) !== origin) {
      results[root_dir] = { ...results[root_dir], reason: 'withdrawn' };
    }
    return results[root_dir]?.reason === null;
  }).length;
}

/** @param {string} executable
 * @param {string[]} args
 */
async function read(executable, args) {
  const { stdout } = await run(executable, args, {
    timeout: 6000,
    encoding: 'utf8'
  });
  return stdout.trim();
}

/** @param {string} cwd
 * @param {string[]} args
 */
function git(cwd, ...args) {
  return read('git', ['-C', cwd, ...args]);
}

/** @param {string} cwd */
async function checkout(cwd) {
  const common = await git(
    cwd,
    'rev-parse',
    '--path-format=absolute',
    '--git-common-dir'
  );
  return fs.realpathSync(path.dirname(common));
}

/** @param {string} url */
async function get(url) {
  const res = await fetch(url, {
    redirect: 'error',
    signal: AbortSignal.timeout(5000)
  });
  requireEvidence(res.ok, 'http');
  return res.json();
}

/** @param {string} origin
 * @param {string} sha
 */
async function deployed(origin, sha) {
  const cwd = fs.realpathSync(process.cwd());
  const service = new URL(origin);
  requireEvidence(
    service.origin === origin &&
      service.port === '3000' &&
      Object.values(os.networkInterfaces())
        .flat()
        .some((row) => row?.address === service.hostname),
    'unexpected_service'
  );
  const { runtime } = await get(origin + '/healthz');
  requireEvidence(
    validateRuntimeIdentity(runtime) &&
      runtime.port === Number(service.port) &&
      runtime.source_sha === sha &&
      fs.realpathSync(runtime.source_repo) === cwd &&
      cwd ===
        path.join(await checkout(cwd), '.worktrees', '.repo-ops-deploy') &&
      fs.realpathSync(String(process.env.REPO_OPS_REPO_ROOT)) === cwd &&
      (await git(cwd, 'rev-parse', 'HEAD')) === sha,
    'deployment_mismatch'
  );
  const observed = observeProcessIdentity(runtime.pid);
  requireEvidence(
    observed.ok &&
      observed.identity.process_started_at === runtime.process_started_at,
    'process_mismatch'
  );
  return runtime.instance_id;
}

/** @param {string} origin
 * @returns {Promise<ActiveRoot[]>}
 */
async function activeRoots(origin) {
  const payload = await new Promise((resolve, reject) => {
    const id = randomUUID();
    const socket = new WebSocket(origin.replace(/^http/, 'ws') + '/ws');
    const timer = setTimeout(() => socket.terminate(), 6000);
    socket.once('open', () =>
      socket.send(JSON.stringify({ type: 'list-workspaces', id, payload: {} }))
    );
    socket.on('message', (message) => {
      try {
        const row = JSON.parse(message.toString());
        if (row.id === id) {
          requireEvidence(row.ok, 'workspace_list');
          resolve(row.payload);
          socket.close();
        }
      } catch (error) {
        reject(error);
        socket.terminate();
      }
    });
    socket.once('close', () => {
      clearTimeout(timer);
      reject(new Error('workspace_list'));
    });
    socket.once('error', reject);
  });
  const { hidden } = JSON.parse(
    fs.readFileSync(visibleWorkspacesFilePath(), 'utf8')
  );
  requireEvidence(
    Array.isArray(hidden) &&
      Array.isArray(payload.hidden) &&
      isDeepStrictEqual(new Set(hidden), new Set(payload.hidden)) &&
      Array.isArray(payload.workspaces) &&
      payload.workspaces.length,
    'workspace_list'
  );
  const visible = payload.workspaces.filter(
    (/** @type {any} */ row) => !hidden.includes(row.path)
  );
  return Promise.all(
    visible.map((/** @type {any} */ row) =>
      checkout(row.path).catch(() => ({ unconfirmed: row.path }))
    )
  );
}

/** @param {number} at */
function recent(at) {
  const age = Date.now() / 1000 - at;
  return Number.isFinite(at) && age >= 0 && age < 30;
}

async function relayStatus() {
  const status = JSON.parse(
    await read('python3', [
      '-B',
      path.join(DEV, 'plugins/relay-watch/delivery.py'),
      'status',
      '--root',
      ROOT
    ])
  );
  const gateway = JSON.parse(
    fs.readFileSync(path.join(ROOT, 'relay-watch/delivery-dev.json'), 'utf8')
  );
  const relay = status.worker_continuity;
  requireEvidence(
    status.profiles?.dev &&
      recent(gateway.at) &&
      relay?.version === 1 &&
      Number.isSafeInteger(gateway.pid) &&
      gateway.pid > 1,
    'dev_gateway'
  );
  return { relay, pid: gateway.pid };
}

/** @param {string} value */
function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

/** @param {Target} item */
async function identity(item) {
  const { root_dir, origin } = item;
  const [root, url, resolution] = await Promise.all([
    checkout(item.path || root_dir),
    git(root_dir, 'remote', 'get-url', '--push', 'origin'),
    read(path.join(os.homedir(), 'bin', 'worker-url'), [
      'resolve',
      '--root',
      root_dir,
      '--json'
    ])
  ]);
  const address = JSON.parse(resolution);
  return (
    root === root_dir &&
    item.identity === sha256(url) &&
    (!address.root || address.root === root_dir) &&
    address.effective_url.replace(/\/+$/, '') === origin
  );
}

/** @param {Target} item
 * @param {any} [last]
 */
async function inspectTarget(item, last) {
  const { root_dir, origin } = item;
  const query = '?root_dir=' + encodeURIComponent(root_dir);
  const [cut, hub] = await Promise.all([
    get(origin + '/api/worker/notice-owner/cutover' + query),
    workerHub('delivery-status', { root_dir }).catch(() => ({}))
  ]);
  requireEvidence(
    typeof cut.enabled === 'boolean' &&
      Number.isSafeInteger(cut.seq) &&
      cut.enabled === item.cutover.enabled &&
      cut.seq === item.cutover.seq &&
      cut.at === item.cutover.at,
    'cutover_changed'
  );
  const boundary = cut.continuity;
  const ledger = privateRecord(noticeOwnerPath(root_dir));
  const receipts = /** @type {any[]} */ (Object.values(ledger?.records || {}));
  const pending = receipts.filter(
    (row) => !row.owner || ['sending', 'unknown'].includes(row.state)
  );
  const position = privateRecord(
    path.join(workspaceStateDir(root_dir), 'worker-delivery/history.json')
  );
  const after = position?.after ?? boundary?.history_seq ?? cut.seq;
  const page = await get(
    origin + '/api/worker/history-feed' + query + '&limit=1&after=' + after
  ).catch(() => ({}));
  const clean =
    page.version === 1 &&
    !page.reset &&
    !page.loss &&
    !page.gaps.length &&
    !page.recovery_pending;
  const valid =
    hub.ok &&
    hub.version === 1 &&
    hub.bridge_connected &&
    hub.epoch &&
    Number.isSafeInteger(hub.cursor) &&
    hub.cursor >= 0 &&
    (!last?.epoch || last.epoch === hub.epoch);
  const known =
    ((!ledger && !boundary) ||
      (ledger?.version === 1 &&
        ledger.records &&
        isDeepStrictEqual(ledger.continuity, boundary))) &&
    !pending.length &&
    !hub.events?.some((/** @type {any} */ event) =>
      [event.discord, event.mention, event.reply].includes('unknown')
    );
  const reason = !valid
    ? 'hub'
    : !known
      ? 'pending'
      : !clean
        ? 'history'
        : null;
  return {
    boundary,
    epoch: hub.epoch,
    cursor: hub.cursor,
    mode: hub.mode,
    reason,
    after,
    hub: {
      ok: hub.ok,
      mode: hub.mode,
      epoch: hub.epoch,
      cursor: hub.cursor,
      bridge_connected: hub.bridge_connected,
      workspace_id: hub.workspace_id,
      history_seq: hub.history_seq,
      hub_seq: hub.hub_seq
    },
    pending: pending.map((row) => ({ key: row.key, state: row.state })),
    previous: receipts.map((row) => ({
      key: row.key,
      owner: row.owner,
      state: row.state
    }))
  };
}

/** @param {Target} item
 * @param {any} last
 * @param {any} status
 */
async function checkTarget(item, last, status) {
  const { root_dir } = item;
  const state = await inspectTarget(item, last);
  const { boundary } = state;
  const { hub } = state;
  const relay = status.relay.workspaces.find(
    (/** @type {any} */ row) => row.root_dir === root_dir
  );
  if (!boundary || state.reason || !relay) {
    return {
      ...state,
      reason: state.reason || 'awaiting_cutover',
      next_cursor: last?.next_cursor
    };
  }
  // The relay uses Python json.dumps([root, 1]), with ASCII escapes.
  const root = JSON.stringify(root_dir).replace(
    /[^ -~]/g,
    (char) => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0')
  );
  const file = 'worker-history-' + sha256('[' + root + ', 1]') + '.json';
  const saved = privateRecord(path.join(DEV, 'relay-watch', file));
  const rows = [
    hub,
    relay,
    saved?.boundary,
    ...(last?.boundary ? [last.boundary] : [])
  ];
  const ok =
    boundary.root_dir === root_dir &&
    boundary.workspace_id === workspaceSlug(root_dir) &&
    boundary.state === 'active' &&
    boundary.relay_connected &&
    boundary.reconciled &&
    hub.ok &&
    hub.bridge_connected &&
    hub.mode === 'discord_only' &&
    hub.cursor >= boundary.hub_seq &&
    relay.mode === hub.mode &&
    status.relay.pid === status.pid &&
    recent(status.relay.at) &&
    recent(relay.at) &&
    rows.every((row) => KEYS.every((key) => boundary[key] === row?.[key])) &&
    Number.isSafeInteger(saved?.next_cursor) &&
    saved.next_cursor >= boundary.history_seq &&
    Number.isSafeInteger(relay.next_cursor) &&
    saved.next_cursor >= relay.next_cursor &&
    relay.next_cursor >= boundary.history_seq &&
    relay.next_cursor >= (last?.next_cursor || 0) &&
    last?.previous?.every(
      (/** @type {any} */ old) =>
        !old.owner ||
        state.previous.some(
          (row) => old.key === row.key && old.owner === row.owner
        )
    );
  return {
    ...state,
    reason: ok ? null : 'boundary',
    next_cursor: ok ? relay.next_cursor : last?.next_cursor
  };
}

/**
 * The allocator needs the original HOME. Only Vitest's children switch to
 * disposable homes, before loading test modules or service adapters.
 *
 * @param {string} temp
 */
export function isolatedHome(temp) {
  const setup = path.join(temp, 'home.mjs');
  fs.writeFileSync(
    setup,
    'import {mkdirSync} from "node:fs"\n' +
      'import {fileURLToPath} from "node:url"\n' +
      'if (process.env.VITEST === "true") {\n' +
      'const home = fileURLToPath(new URL("./home-" + process.pid, import.meta.url))\n' +
      'mkdirSync(home,{recursive:true,mode:0o700})\n' +
      'Object.assign(process.env,{HOME:home,XDG_STATE_HOME:home+"/state",CODEX_HOME:home+"/codex"})\n' +
      'delete process.env.NODE_OPTIONS\n}\n',
    { flag: 'wx', mode: 0o600 }
  );
  return '--import=' + pathToFileURL(setup).href;
}

/**
 * Once per deployed commit. Earlier receipts, including the first run's
 * isolation.json, stay as they were.
 *
 * @param {string} dir
 * @param {string} sha
 * @param {string} attempt_id
 * @param {typeof spawnSync} [execute]
 */
export function isolatedCheck(dir, sha, attempt_id, execute = spawnSync) {
  const file = path.join(dir, `isolation-${sha}.json`);
  const previous = privateRecord(file);
  if (previous) {
    return previous.sha === sha && previous.exit === 0 && previous.passed > 0;
  }
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'worker-hold-'));
  try {
    const setup = isolatedHome(temp);
    const request = path.join(dir, `isolation-request-${sha}.json`);
    const receipt = { sha, at: Date.now(), request_id: randomUUID() };
    if (!savePrivate(file, receipt, true)) {
      return false;
    }
    savePrivate(request, {
      version: 1,
      route: 'check',
      workspace: 'beads-ui',
      scope: 'short',
      kind: 'test',
      stage: 'deployed-hold-reentry',
      obligation: 'independent',
      worktree: process.cwd(),
      owner_pid: process.pid,
      bead_id: BEAD,
      owner: attempt_id,
      attempt_id,
      request_id: receipt.request_id,
      candidate: sha,
      deadline_ms: receipt.at + 300_000,
      handoff: false
    });
    const report = path.join(temp, 'results.json');
    const result = execute(
      'npm',
      [
        'test',
        '--',
        'server/worker/scheduler.test.js',
        'server/worker/direction-inquiry.test.js',
        'server/worker/worker-continuity.test.js',
        'server/ws/worker-handlers.resolve-session.test.js',
        'server/ws/worker-handlers.conversation-handoff.test.js',
        '-t',
        'hold-reentry|fences legacy delivery|applies only the original Codex choice|process and consumes each handoff',
        '--reporter=json',
        '--outputFile=' + report
      ],
      {
        env: {
          ...process.env,
          NODE_OPTIONS: setup,
          VERIFICATION_QUEUE_FILE: request,
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_CONFIG_SYSTEM: '/dev/null'
        },
        timeout: 310_000,
        stdio: ['ignore', 'pipe', 'pipe'],
        maxBuffer: 8 * 1024 * 1024
      }
    );
    const data =
      result.status === 0 ? JSON.parse(fs.readFileSync(report, 'utf8')) : null;
    const checks =
      data?.testResults
        .flatMap((/** @type {any} */ suite) => suite.assertionResults)
        .filter((/** @type {any} */ test) => test.status === 'passed')
        .map((/** @type {any} */ test) => test.title) || [];
    const ok =
      !!data?.success &&
      fs.readdirSync(temp).some((name) => name.startsWith('home-')) &&
      [
        'same inquiry',
        'fresh Codex',
        'asks once',
        'interrupted enter',
        'fences legacy delivery',
        'same issue across two',
        'process and consumes each handoff'
      ].every((tag) =>
        checks.some((/** @type {string} */ name) => name.includes(tag))
      );
    savePrivate(file, {
      ...receipt,
      exit: result.status,
      passed: ok ? checks.length : 0,
      checks
    });
    return ok;
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

/**
 * Work that misses the limit resolves to null and can no longer count.
 *
 * @template T
 * @param {number} ms
 * @param {Promise<T>} work
 * @returns {Promise<T|null>}
 */
async function within(ms, work) {
  /** @type {NodeJS.Timeout|undefined} */
  let timer;
  const limit = new Promise((resolve) => {
    timer = setTimeout(resolve, ms, null);
  });
  try {
    return await Promise.race([work.catch(() => null), limit]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Read only. The registration deadline forbids registering again. It says
 * nothing about the current state, so every run observes for its own window.
 *
 * @param {{relay_dir:string, registered:Target[], results:Record<string,any>, window_ms:number, status:()=>Promise<any>, check:(item:Target,last:any,status:any)=>Promise<any>, save:()=>void}} options
 */
export async function observeTargets(options) {
  const { relay_dir, registered, results, window_ms, check, save } = options;
  const deadline = Date.now() + window_ms;
  const left = () => Math.max(0, deadline - Date.now());
  let success = 0;
  while (left() > 0 && success < registered.length) {
    const status = await within(left(), options.status());
    const origins = readRegistration(relay_dir);
    if (!origins) {
      break;
    }
    await Promise.all(
      registered.map(async (item) => {
        const key = item.root_dir;
        const prior = results[key];
        if (origins.get(key) !== item.origin) {
          results[key] = { ...prior, reason: 'withdrawn' };
          return;
        }
        if (status) {
          const update = await within(left(), check(item, prior, status));
          results[key] = update
            ? {
                ...update,
                previous: prior.previous,
                epoch: prior.epoch || update.epoch,
                boundary: prior.boundary || update.boundary,
                next_cursor: Math.max(
                  prior.next_cursor || 0,
                  update.next_cursor || 0
                )
              }
            : { ...prior, reason: 'unconfirmed' };
        }
      })
    );
    save();
    if (status) {
      success = registered.filter(
        (item) => !results[item.root_dir]?.reason
      ).length;
    }
    if (success < registered.length && left() > 0) {
      const pause = Math.min(3000, left());
      await new Promise((resolve) => setTimeout(resolve, pause));
    }
  }
  return success;
}

export async function rollout() {
  const begun = Date.now();
  const dir = privateDirectory(path.join(stateHome(), 'bdui', BEAD));
  const saved = privateRecord(path.join(dir, 'targets.json'));
  const sha = String(process.env.REPO_OPS_TARGET_SHA);
  requireEvidence(
    /^[a-f0-9]{40}$/.test(sha) &&
      saved?.version === 1 &&
      saved.bead_id === BEAD &&
      saved.spec_review === REVIEW &&
      saved.approval &&
      saved.lane &&
      saved.attempt_id &&
      /^[a-f0-9]{40}$/.test(saved.base) &&
      Number.isSafeInteger(saved.at) &&
      saved.at <= Date.now() &&
      saved.registration?.[HISTORY] === false &&
      saved.registration[TOPICS] === false &&
      Array.isArray(saved.targets) &&
      saved.targets.length > 0,
    'approval'
  );
  const approved = /** @type {Target[]} */ (saved.targets);
  const origin = approved[0].origin;
  const instance = await deployed(origin, sha);
  await git(process.cwd(), 'merge-base', '--is-ancestor', saved.base, sha);
  requireEvidence(isolatedCheck(dir, sha, saved.attempt_id), 'isolation');
  requireEvidence(
    (await probeWorker(workerHub))?.length === 3,
    'hub_capabilities'
  );
  const relay_dir = path.join(DEV, 'relay-watch');
  const journal = path.join(dir, 'results.json');
  const results = privateRecord(journal) || {};
  const registration = await registerHistory({
    dir,
    relay_dir,
    approved,
    now: Date.now,
    async active() {
      requireEvidence(
        (await deployed(origin, sha)) === instance,
        'instance_changed'
      );
      await relayStatus();
      return activeRoots(origin);
    },
    async verify(item) {
      const key = item.root_dir;
      const prior = results[key];
      if (
        item.origin !== origin ||
        !(await identity(item).catch(() => false))
      ) {
        results[key] = { ...prior, reason: 'identity' };
        savePrivate(journal, results);
        return false;
      }
      const check = await inspectTarget(item, prior).catch(() => null);
      if (!check) {
        results[key] = { ...prior, reason: 'unconfirmed' };
        savePrivate(journal, results);
        return false;
      }
      results[key] = {
        ...check,
        epoch: prior?.epoch || check.epoch,
        boundary: prior?.boundary || check.boundary,
        previous: prior?.previous || check.previous,
        next_cursor: prior?.next_cursor
      };
      savePrivate(journal, results);
      // An offline bridge may recover within the same window. Only Worker
      // decides readiness, using its own ledger and history at transition.
      return true;
    }
  });
  const { registered, excluded } = registration;
  for (const item of approved) {
    const key = item.root_dir;
    if (!registered.includes(item)) {
      results[key] = {
        ...results[key],
        reason: excluded.includes(item)
          ? 'excluded'
          : results[key]?.reason || 'unregistered'
      };
    }
  }
  savePrivate(journal, results);
  let success = await observeTargets({
    relay_dir,
    registered,
    results,
    window_ms: Math.min(OBSERVE_MS, begun + JOB_MS - Date.now()),
    status: relayStatus,
    check: checkTarget,
    save: () => savePrivate(journal, results)
  });
  if (success) {
    success =
      (await deployed(origin, sha)) === instance
        ? Math.min(success, confirmedRoots(relay_dir, registered, results))
        : 0;
    savePrivate(journal, results);
  }
  const counts = {
    sha,
    deploy: 'ok',
    isolation: 'ok',
    target: approved.length,
    success,
    unconfirmed: approved.length - success - excluded.length,
    excluded: excluded.length
  };
  console.log(JSON.stringify(counts));
  return success > 0 && counts.unconfirmed === 0;
}
