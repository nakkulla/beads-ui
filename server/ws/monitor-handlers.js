/**
 * WebSocket handlers for the monitor-pipeline channel (UI-nprg).
 *
 * The monitor tab answers ONE question — "worker 탭에 올린 이슈들이 전체 활성
 * 레포에서 어떻게 진행되고 있는가" — so unlike every other channel here this
 * subscription is SERVER-GLOBAL: it is not scoped to the connection's current
 * workspace and survives `set-workspace`. The first push carries a full snapshot;
 * subsequent pushes carry only changed keys across visible worker pipelines.
 *
 * The per-workspace payload is built by the worker channel's own
 * {@link decorateQueue}, not by a second assembly path, so both channels ship
 * the identical decorated contract and a decoration added there appears here
 * for free.
 *
 * @import { WebSocket } from 'ws'
 * @import { RequestEnvelope } from '../../app/protocol.js'
 * @import { KeyedSubscriber } from './push-patch.js'
 * @import { KvGetResult } from '../bd.js'
 */
import path from 'node:path';
import { prCounts } from '../../app/data/pr-counts.js';
import { makeOk } from '../../app/protocol.js';
import {
  activeBeadIds,
  isImplementationAttempt
} from '../../app/utils/active-attempts.js';
import { entryFor } from '../bd.js';
import {
  beadOriginFor,
  createDecorationContext,
  planGroupIndexFor
} from '../list-adapters.js';
import { createPoller } from '../poller.js';
import {
  SESSION_DEFAULTS_KV_KEY,
  normalizeSessionDefaults
} from '../session-defaults.js';
import { onTimingSettingsChanged, timingSeconds } from '../timing-settings.js';
import { sharedVisibleWorkspacesStore } from '../visible-workspaces-store.js';
import { refreshWorkerExternalPrs } from '../worker/attach.js';
import { projectExecutionDefaults } from '../worker/execution-defaults.js';
import {
  __resetForeignBlockerCachesForTest,
  cachedIssuePrefixFor,
  onForeignBlockerResolved,
  prewarmIssuePrefix,
  visibleWorkspaceRoots
} from '../worker/foreign-blocker-status.js';
import { recommendDemand } from '../worker/placement-recommend.js';
import { onQueueChanged } from '../worker/queue-events.js';
import { runtimeCatalog } from '../worker/runner/index.js';
import { getWorkerRuntime } from '../worker/runtime.js';
import { scopeCache } from '../worker/scope-cache.js';
import {
  WORKSPACE_ACCOUNTS_KV_KEY,
  normalizeWorkspaceAccounts
} from '../workspace-accounts.js';
import { peekWorkspaceSnapshot } from '../workspace-snapshot-runtime.js';
import { kvListJsonAtRoot, log } from './context.js';
import {
  doneAtByBead,
  laneBeadIds,
  lanedBeadIds,
  serialLaneBeadIds,
  sessionExcludedBeadIds,
  sessionOwnershipOf
} from './lane-membership.js';
import { pushQueueFrames, pushResources } from './push-patch.js';
import { settingsRevision } from './settings-revision.js';
import {
  decorateQueue,
  fanout,
  onWorkerSnapshotRefresh,
  releaseUnobservedQueueHistory,
  setHistoricalUsageRetainer,
  setPlacementMonitorObserver,
  workerQueueSubscribedWorkspaces,
  workerQueueSubscriberCount,
  workerQueueSubscriberTotal
} from './worker-handlers.js';
import {
  DIRECT_CAPABILITIES,
  SESSION_FINISH_SENT
} from './worker-handlers.session-finish.js';
import { mergeSessionRows } from './worker-handlers.session-handoff.js';

/** @typedef {{ include_unadmitted?: boolean }} RunnableReadOptions */

/**
 * Coalescing window for recomputation. Every workspace's queue events land on
 * this one aggregation, so a burst — a dispatch that touches two repos, a
 * registry rewrite, a fill fanout — must collapse into a single rebuild rather
 * than one full cross-repo scan per event.
 */
// push-channel-keyed-patch-design §4.3: user-selected one-second latency budget.
const PUSH_DEBOUNCE_MS = 1000;
/**
 * Server-global subscriber set. No workspace key: a monitor subscription is one
 * per connection for the whole server.
 *
 * @type {Set<KeyedSubscriber>}
 */
const SUBSCRIBERS = new Set();

export function pushMonitorResources() {
  pushResources(SUBSCRIBERS, 'monitor-pipeline');
}

/** @type {ReturnType<typeof setTimeout> | null} */
let push_timer = null;

/** @type {(() => void) | null} */
let refresh_unsubscribe = null;

/** @type {(() => void) | null} */
let queue_changed_unsubscribe = null;

/** @type {(() => void) | null} */
let foreign_resolved_unsubscribe = null;

/** @type {{ start: () => void, stop: () => void } | null} */
let refresh_driver = null;

/**
 * Last queue `revision` observed per workspace, for {@link queueRevisionMoved}.
 * Process-local bookkeeping only — never persisted, and cleared with the rest of
 * the channel's wiring.
 *
 * @type {Map<string, number>}
 */
const last_seen_revision = new Map();

/**
 * How long a SUCCESSFUL per-repo session-defaults read stays fresh.
 *
 * The kv layer changes only on an explicit edit, and both editing paths
 * (`set-session-defaults`, `apply-impl-preset-global`) invalidate the repo they
 * wrote, so the TTL is only the backstop for an edit made outside this process.
 */
const SESSION_DEFAULTS_TTL_MS = 5 * 60_000;

/** How long a FAILED read is remembered before another `bd kv get` is allowed. */
const SESSION_DEFAULTS_RETRY_MS = 60_000;

/**
 * Process-local session-defaults projection per workspace (UI-eey2 §9.4).
 *
 * Same shape as the extracted prefix cache and for the same reason: the read is
 * ASYNC (`bd kv get`) while `workspaces_state` is built SYNCHRONOUSLY, so a
 * cold or expired entry ships the empty default and the fill's completion
 * schedules the push that carries the real one.
 *
 * A FAILED read is cached too, so the retry window is honoured, but it carries
 * `ok: false`: an unread layer must never project as a confirmed absence, which
 * the bulk window would send as a deletion request (UI-e1ta §3, §9).
 *
 * @type {Map<string, { ok: boolean, values: Record<string, string|boolean>, warnings: string[], expires_at: number, in_flight: boolean }>}
 */
const session_defaults_cache = new Map();

/**
 * Synchronous cache-hit projection used by `buildMonitorWorkspacesState()`.
 * A miss is the empty layer, which is exactly what an absent kv key means.
 *
 * `state` tells the two apart for a client that READS this layer: only `ready`
 * says the empty layer is a confirmed absence rather than a cold or expired
 * cache still on its way (UI-e1ta §8).
 *
 * @param {string} root_dir
 * @returns {{ values: Record<string, string|boolean>, warnings: string[], state: 'ready'|'pending' }}
 */
export function cachedSessionDefaultsFor(root_dir) {
  const hit = session_defaults_cache.get(path.resolve(root_dir));
  // An EXPIRED entry is as good as a cold one (spec §9.4): shipping the value it
  // is about to replace would show execution settings the repo no longer has,
  // and the empty layer is exactly what an absent kv key means anyway.
  // A cached FAILURE is likewise not a reading: it keeps its retry window so the
  // read is not hammered, but it projects `pending`. Only a read that SUCCEEDED
  // is `ready`, warnings and all — a warning means some keys were dropped, not
  // that the layer went unread (§9).
  return hit && hit.ok === true && hit.expires_at > Date.now()
    ? { values: hit.values, warnings: hit.warnings, state: 'ready' }
    : {
        values: {},
        warnings: hit && hit.expires_at > Date.now() ? hit.warnings : [],
        state: 'pending'
      };
}

/**
 * Warm the session-defaults layer through the shared workspace kv read.
 *
 * @param {string} root_dir
 * @param {{ kvList?: typeof kvListJsonAtRoot }} [prewarm_options] - Test seam
 * for the kv list read; the live reader by default.
 * @returns {Promise<void>}
 */
export function prewarmSessionDefaults(root_dir, prewarm_options = {}) {
  return prewarmWorkspaceKv(root_dir, prewarm_options);
}

/**
 * Fill the session-defaults cache from one kv read.
 *
 * @param {string} key - Resolved workspace root.
 * @param {KvGetResult} read
 */
function fillSessionDefaults(key, read) {
  if (!read.ok) {
    session_defaults_cache.set(key, {
      ok: false,
      values: {},
      warnings: [read.error || 'bd kv list failed'],
      expires_at: Date.now() + SESSION_DEFAULTS_RETRY_MS,
      in_flight: false
    });
    return;
  }
  const normalized = normalizeSessionDefaults(read.value);
  session_defaults_cache.set(key, {
    ok: true,
    values: normalized.values,
    warnings: read.warning
      ? [read.warning, ...normalized.warnings]
      : normalized.warnings,
    expires_at: Date.now() + SESSION_DEFAULTS_TTL_MS,
    in_flight: false
  });
}

/**
 * Drop every cached session-defaults layer. Test-only, like the prefix cache
 * reset.
 */
export function __resetSessionDefaultsCacheForTest() {
  session_defaults_cache.clear();
  workspace_kv_in_flight.clear();
}

/**
 * Process-local workspace execution-account layer per workspace (UI-e1ta §8).
 *
 * Same async-prewarm boundary as {@link prewarmSessionDefaults}: the read is
 * `bd kv get` while `workspaces_state` is built synchronously, so a repo that
 * has not been read yet carries NO field at all and the fill schedules the push
 * that carries the real one. An absent field and a read `absent` layer are
 * different facts, which is why a cold entry is an omission rather than an
 * empty layer.
 *
 * @type {Map<string, { layer: { state: 'absent'|'usable'|'unusable', values: Record<string, string>, warnings: string[] }|null, expires_at: number, in_flight: boolean }>}
 */
const workspace_accounts_cache = new Map();

/**
 * Synchronous cache-hit projection used by `buildMonitorWorkspacesState()`.
 * A miss is `null`, which the row omits rather than ships as an empty layer.
 *
 * @param {string} root_dir
 * @returns {{ state: 'absent'|'usable'|'unusable', values: Record<string, string>, warnings: string[] }|null}
 */
function cachedWorkspaceAccountsFor(root_dir) {
  const hit = workspace_accounts_cache.get(path.resolve(root_dir));
  return hit && hit.expires_at > Date.now() ? hit.layer : null;
}

/**
 * Warm the workspace-account layer through the shared workspace kv read.
 *
 * @param {string} root_dir
 * @param {{ kvList?: typeof kvListJsonAtRoot }} [prewarm_options] - Test seam
 * for the kv list read; the live reader by default.
 * @returns {Promise<void>}
 */
export function prewarmWorkspaceAccounts(root_dir, prewarm_options = {}) {
  return prewarmWorkspaceKv(root_dir, prewarm_options);
}

/**
 * Fill the workspace-account cache from one kv read.
 *
 * @param {string} key - Resolved workspace root.
 * @param {KvGetResult} read
 */
function fillWorkspaceAccounts(key, read) {
  // A bd FAILURE is the only thing that is not a read: `normalizeWorkspaceAccounts`
  // turns it into the `unusable` layer, which is what `get-workspace-accounts`
  // would report to the one user who can fix it.
  workspace_accounts_cache.set(key, {
    layer: normalizeWorkspaceAccounts(read),
    expires_at:
      Date.now() +
      (read.ok ? SESSION_DEFAULTS_TTL_MS : SESSION_DEFAULTS_RETRY_MS),
    in_flight: false
  });
}

/**
 * Drop one workspace's cached account layer and re-push (UI-e1ta §8, §9).
 *
 * Called by `set-workspace-accounts` on success: the writer already knows the
 * value moved, so waiting out the TTL would leave the bulk window observing the
 * account the user just replaced. The next build omits the field until the
 * refill lands, which the client reads as `pending`, never as an absence.
 *
 * @param {string} root_dir
 */
export function invalidateWorkspaceAccounts(root_dir) {
  if (typeof root_dir !== 'string' || root_dir.length === 0) {
    return;
  }
  workspace_accounts_cache.delete(path.resolve(root_dir));
  schedulePush();
}

/**
 * Drop every cached workspace-account layer. Test-only, like the prefix cache
 * reset.
 */
export function __resetWorkspaceAccountsCacheForTest() {
  workspace_accounts_cache.clear();
  workspace_kv_in_flight.clear();
}

/**
 * In-flight `bd kv list` read per resolved workspace root.
 *
 * @type {Map<string, Promise<void>>}
 */
const workspace_kv_in_flight = new Map();

/**
 * Whether a cache entry is neither fresh nor already being read.
 *
 * @param {{ expires_at: number, in_flight: boolean }|undefined} entry
 * @returns {boolean}
 */
function needsKvRead(entry) {
  return !entry || (entry.in_flight !== true && entry.expires_at <= Date.now());
}

/**
 * Warm the session-defaults and workspace-account caches of one workspace with
 * a single `bd kv list` (UI-j2h3 §4.3).
 *
 * At most one read runs per workspace. When either cache is cold or expired,
 * one list read fills both with the same per-key KvGetResult a
 * single `bd kv get` would have returned, so each cache keeps its own TTL,
 * retry window and failure projection. One push is scheduled after the fill.
 *
 * @param {string} root_dir
 * @param {{ kvList?: typeof kvListJsonAtRoot }} [prewarm_options] - Test seam
 * for the kv list read; the live reader by default.
 * @returns {Promise<void>}
 */
export function prewarmWorkspaceKv(root_dir, prewarm_options = {}) {
  const key = path.resolve(root_dir);
  const running = workspace_kv_in_flight.get(key);
  if (running) {
    return running;
  }
  if (
    !needsKvRead(session_defaults_cache.get(key)) &&
    !needsKvRead(workspace_accounts_cache.get(key))
  ) {
    return Promise.resolve();
  }
  const kvList = prewarm_options.kvList || kvListJsonAtRoot;
  markKvInFlight(key);
  const read = (async () => {
    try {
      const listed = await kvList(key);
      /**
       * @param {string} kv_key
       * @returns {KvGetResult}
       */
      const readFor = (kv_key) =>
        listed.ok
          ? entryFor(listed.entries, kv_key)
          : { ok: false, error: listed.error };
      fillSessionDefaults(key, readFor(SESSION_DEFAULTS_KV_KEY));
      fillWorkspaceAccounts(key, readFor(WORKSPACE_ACCOUNTS_KV_KEY));
    } catch (err) {
      session_defaults_cache.set(key, {
        ok: false,
        values: {},
        warnings: ['kv_read_failed'],
        expires_at: Date.now() + SESSION_DEFAULTS_RETRY_MS,
        in_flight: false
      });
      workspace_accounts_cache.set(key, {
        layer: { state: 'unusable', values: {}, warnings: ['kv_read_failed'] },
        expires_at: Date.now() + SESSION_DEFAULTS_RETRY_MS,
        in_flight: false
      });
      log('monitor: workspace kv lookup failed for %s: %o', key, err);
    } finally {
      workspace_kv_in_flight.delete(key);
    }
    schedulePush();
  })();
  workspace_kv_in_flight.set(key, read);
  return read;
}

/**
 * Mark the two kv-backed caches of a workspace as being read, keeping the
 * values they already hold.
 *
 * @param {string} key - Resolved workspace root.
 */
function markKvInFlight(key) {
  const session = session_defaults_cache.get(key);
  session_defaults_cache.set(key, {
    ok: session?.ok === true,
    values: session?.values || {},
    warnings: session?.warnings || [],
    expires_at: session?.expires_at || 0,
    in_flight: true
  });
  const accounts = workspace_accounts_cache.get(key);
  workspace_accounts_cache.set(key, {
    layer: accounts?.layer ?? null,
    expires_at: accounts?.expires_at || 0,
    in_flight: true
  });
}

/**
 * Drop one repo's cached session defaults and re-push (UI-eey2 §9.5).
 *
 * Called by `set-session-defaults` and `apply-impl-preset-global` on success:
 * the writer already knows the value moved, so waiting out the TTL would leave
 * every repo panel showing the value the user just replaced.
 *
 * @param {string} root_dir
 */
export function invalidateSessionDefaults(root_dir) {
  if (typeof root_dir !== 'string' || root_dir.length === 0) {
    return;
  }
  session_defaults_cache.delete(path.resolve(root_dir));
  schedulePush();
}

/**
 * Warm every visible workspace without delaying the current snapshot.
 */
function prewarmVisibleIssuePrefixes() {
  for (const root_dir of visibleWorkspaceRoots()) {
    prewarmIssuePrefix(root_dir);
    void prewarmWorkspaceKv(root_dir);
  }
}

/**
 * Whether a workspace still has anything worth a monitor row.
 *
 * `runnable` counts (UI-qrfo §4): a repo whose only content is a spec-reviewed
 * candidate — i.e. exactly the repo the user is about to dispatch — has empty
 * queue/PR/done lanes and no running attempt, so leaving it out here would drop
 * it from the aggregation entirely and the 실행가능 lane could never show it.
 *
 * `session_active` counts for the same reason (UI-yrzu §4.2): a repo whose only
 * activity is an interactive session's `in_progress` bead has no worker state at
 * all.
 *
 * `repo_operations` and `cleanup_failed` count as well (UI-f2sy §7): a repo
 * whose only remaining content is a failed repo operation or a stopped cleanup
 * still owes the monitor its `⚠ N` badge and the timeline drawer, and neither
 * can be drawn without an entry that carries those two keys.
 *
 * @param {Record<string, any>} snapshot - Decorated snapshot plus `runnable` and
 * `session_active`.
 * @returns {boolean}
 */
function hasPipeline(snapshot) {
  const lanes = [
    'queue',
    'pr_wait',
    'done',
    'session_done',
    'runnable',
    'deferred',
    'session_active',
    'external_waits',
    'manual_deploy_requests',
    'repo_operations'
  ];
  for (const lane of lanes) {
    if (Array.isArray(snapshot[lane]) && snapshot[lane].length > 0) {
      return true;
    }
  }
  const cleanup_failed = snapshot.cleanup_failed;
  if (
    cleanup_failed &&
    typeof cleanup_failed === 'object' &&
    Object.keys(cleanup_failed).length > 0
  ) {
    return true;
  }
  if (serialLaneBeadIds(snapshot).size > 0) {
    return true;
  }
  const attempts = snapshot.attempts || {};
  for (const attempt of Object.values(attempts)) {
    // Only an implementation run means "this repo has a pipeline" (UI-hk74 §7):
    // a head review runs against a PR that is already open, so a repo whose
    // lanes are all empty except for one review attempt has nothing to show.
    if (
      attempt &&
      /** @type {any} */ (attempt).status === 'running' &&
      isImplementationAttempt(attempt)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * One runnable row minus the two fields that exist only so the server can pick
 * its scope source (UI-f1qy §4.4). The wire carries the resolved `scope` alone,
 * so every copy that leaves this module drops them — including the degraded
 * copy the pipeline ships when the scope attach itself throws.
 *
 * @param {Record<string, unknown>} item
 * @returns {Record<string, unknown>}
 */
function withoutScopeSourceFields(item) {
  const row = { ...item };
  delete row.description_scope;
  delete row.scope_spec_id;
  return row;
}

/**
 * Attach each runnable candidate's declared scope (UI-qm12 §4.4, widened to the
 * description source by UI-f1qy §4.4). One bead has exactly ONE source, chosen
 * by the row itself: `scope_spec_id` — never the admission `spec_id` — names
 * the artifact, and only a row without one carries `description_scope`.
 *
 * The artifact branch peeks the same process-wide cache the queue decoration
 * reads, over the same artifact set (`[scope_spec_id, plan_path?]`) — loading a
 * bead into a lane must not change its overlap verdict. The description branch
 * needs no cache: the declaration is already on the row.
 *
 * ADDITIVE and SYNCHRONOUS: a read source gets a `scope` field on a COPY of the
 * row — the cache owns the original — and a miss, a read failure or no
 * declaration at all gets no field, which §5.2 reads as 판정 불가. Every copy
 * drops the two INTERNAL source fields, so the wire carries `scope` alone. The
 * fill a miss schedules delivers its value through the next push, never by
 * blocking this one.
 *
 * @param {Array<Record<string, unknown>>} runnable
 * @param {string} root_dir
 * @returns {Array<Record<string, unknown>>}
 */
function withRunnableScope(root_dir, runnable) {
  const cache = scopeCache();
  return runnable.map((item) => {
    const row = withoutScopeSourceFields(item);
    const spec_id =
      typeof item.scope_spec_id === 'string' ? item.scope_spec_id : '';
    if (spec_id.length > 0) {
      if (!cache) {
        return row;
      }
      const plan_path =
        typeof item.plan_path === 'string' ? item.plan_path : '';
      const artifacts = plan_path.length > 0 ? [spec_id, plan_path] : [spec_id];
      const peeked = cache.peek(root_dir, artifacts);
      return peeked.state === 'hit' ? { ...row, scope: peeked.scope } : row;
    }
    if (Array.isArray(item.description_scope)) {
      return { ...row, scope: item.description_scope };
    }
    return row;
  });
}

/**
 * The process-wide bead cache this aggregation reads its execution material
 * from, or null when the runtime cannot be reached — which the overlay treats
 * as "ship nothing", exactly like a cold cache.
 *
 * The refill fanout is NOT wired here: `decorateQueue`, which this same loop
 * calls for every workspace, already owns that wiring for the one shared
 * instance, and a second registration would only duplicate the fanout.
 *
 * @returns {ReturnType<typeof import('../worker/title-cache.js').createTitleCache>|null}
 */
function titleCacheHandle() {
  try {
    return getWorkerRuntime().titleCache || null;
  } catch {
    return null;
  }
}

/**
 * The bead ids a LANE of this snapshot draws — `queue` ∪ the serial lanes ∪ the
 * running attempts. `pr_wait` and `done` are added by the caller where it
 * needs them (UI-q1tg §3.1, UI-refs §3.3).
 *
 * @param {Record<string, any>} snapshot
 * @returns {Set<string>}
 */
function laneMemberIds(snapshot) {
  const ids = laneBeadIds(snapshot, ['queue']);
  for (const bead_id of serialLaneBeadIds(snapshot)) {
    ids.add(bead_id);
  }
  for (const bead_id of activeBeadIds(
    snapshot.attempts || {},
    doneAtByBead(snapshot),
    sessionOwnershipOf(snapshot)
  )) {
    ids.add(bead_id);
  }
  return ids;
}

/**
 * The Bead attribute keys of one bead's overlay issue fields (UI-refs §3.3), in
 * metadata shape — the keys the client's shared attribute judgment reads beside
 * the pin — or `null` when the bead has none, so its metadata stays the pin
 * object itself (acceptance 7).
 *
 * @param {{ complex_reason?: string, session_preferred_reason?: string, exec_lane?: string }|undefined} fields
 * @returns {Record<string, string>|null}
 */
function attributeMetadataOf(fields) {
  if (!fields) {
    return null;
  }
  /** @type {Record<string, string>} */
  const out = {};
  for (const key of /** @type {const} */ ([
    'complex_reason',
    'session_preferred_reason',
    'exec_lane'
  ])) {
    const value = fields[key];
    if (typeof value === 'string' && value.length > 0) {
      out[key] = value;
    }
  }
  return Object.keys(out).length > 0 ? out : null;
}

/**
 * One workspace's bead execution material, in the SAME shape the Worker tab's
 * client adapter produces (UI-q1tg §3.1):
 * `{ [bead_id]: { route?: string, metadata?: Record<string, string> } }`.
 *
 * `route` covers lane members and `done`; execution pins and the Bead
 * attribute fields cover every lane member — queue, serial, running, `pr_wait`,
 * `done` and `session_active` (UI-refs §3.3). `runnable` rows carry their own
 * workflow values and pins, but join this projection for the independently
 * confirmed source workspace.
 *
 * Reads the warm cache alone, so this projection spawns no synchronous child
 * process (ADR 0043), and is partial on the cache's existing contract: a bead
 * whose record has not landed is absent and arrives on the snapshot the fill
 * callback triggers.
 *
 * @param {string} root_dir
 * @param {Record<string, any>} snapshot
 * @param {ReturnType<typeof import('../worker/title-cache.js').createTitleCache>|null} cache
 * @param {string[]} [workspace_roots]
 * @returns {Record<string, { route?: string, priority?: number, issue_type?: string, from_id?: string, metadata?: Record<string, string>, worker_created_from?: string, worker_created_from_root_dir?: string }>}
 */
function beadOverlayFor(root_dir, snapshot, cache, workspace_roots = []) {
  /** @type {Record<string, { route?: string, priority?: number, issue_type?: string, from_id?: string, metadata?: Record<string, string>, worker_created_from?: string, worker_created_from_root_dir?: string }>} */
  const overlay = {};
  const done_ids = [...laneBeadIds(snapshot, ['done'])];
  if (!cache) {
    return overlay;
  }
  const lane_ids = [...laneMemberIds(snapshot)];
  const runnable_ids = [...laneBeadIds(snapshot, ['runnable'])];
  const provenance_only_ids = [
    ...laneBeadIds(snapshot, ['pr_wait', 'session_active'])
  ];
  // 실행 핀과 속성 필드는 모든 레인 구성원이 싣는다 (UI-refs §3.3): 슬롯 1
  // `복잡`·area 칩의 바인딩 상태(`applied_exec_preset`·`chip_preset_source`)가
  // 핀에 있으므로, 핀이 없는 PR 대기·완료·세션 활성 행은 같은 칩의 상태를 잃는다.
  // 후보(`runnable`) 행은 자기 `exec_pins`를 싣고 온다.
  const pin_ids = [
    ...new Set([...lane_ids, ...done_ids, ...provenance_only_ids])
  ];
  const ids = [
    ...new Set([
      ...lane_ids,
      ...done_ids,
      ...runnable_ids,
      ...provenance_only_ids
    ])
  ];
  if (ids.length === 0) {
    return overlay;
  }
  for (const [bead_id, workflow] of Object.entries(
    cache.workflowFor(root_dir, ids)
  )) {
    const route = workflow ? workflow.route : null;
    if (typeof route === 'string' && route.length > 0) {
      const entry = overlay[bead_id] || (overlay[bead_id] = {});
      entry.route = route;
    }
    const worker_created_from = workflow?.worker_created_from;
    if (typeof worker_created_from === 'string') {
      const entry = overlay[bead_id] || (overlay[bead_id] = {});
      entry.worker_created_from = worker_created_from;
      const owner_root =
        typeof cache.sourceOwnerFor === 'function'
          ? cache.sourceOwnerFor(workspace_roots, worker_created_from)
          : null;
      if (owner_root !== null) {
        entry.worker_created_from_root_dir = owner_root;
      }
    }
  }
  // `priority`·`issue_type`·`from_id`·판정된 `complex_reason`은 같은 `bd show` 기록에서 온다
  // — Worker 탭이 보드 스토어에서 읽는 값과 같은 사실이라 두 탭의 칩이 같다.
  const issue_fields =
    typeof cache.overlayFieldsFor === 'function'
      ? cache.overlayFieldsFor(root_dir, ids)
      : {};
  for (const [bead_id, fields] of Object.entries(issue_fields)) {
    const entry = overlay[bead_id] || (overlay[bead_id] = {});
    if (typeof fields.priority === 'number') {
      entry.priority = fields.priority;
    }
    if (typeof fields.issue_type === 'string') {
      entry.issue_type = fields.issue_type;
    }
    if (typeof fields.from_id === 'string') {
      entry.from_id = fields.from_id;
    }
  }
  if (pin_ids.length === 0) {
    return overlay;
  }
  for (const [bead_id, pin] of Object.entries(
    cache.execPinFor(root_dir, pin_ids)
  )) {
    const entry = overlay[bead_id] || (overlay[bead_id] = {});
    // 속성 필드는 핀 키가 아니라 issue field로 와서 metadata 옆에 놓인다 — 핀 키
    // 집합(`EXEC_PIN_KEYS`)은 runnable-cache와 같아야 한다. 속성 키가 없는
    // 이슈의 metadata는 핀 객체 그대로다.
    const attributes = attributeMetadataOf(issue_fields[bead_id]);
    entry.metadata = attributes ? { ...pin, ...attributes } : pin;
  }
  return overlay;
}

/**
 * Build the cross-workspace pipeline payload.
 *
 * Fail-quiet per workspace (UI-nprg §에러 처리): one repo whose snapshot,
 * decoration or runnable lookup throws is dropped with a log line, never
 * propagated — a single broken checkout must not blank the whole monitor.
 *
 * The `done` lane ships in FULL (UI-qrfo §7): the period selector moved to the
 * client, and a client can only narrow a period it was given data for.
 *
 * The closed-foreign-blocker cleanup is NOT here (UI-u6zf §3.2). It runs where
 * the projection is built — `decorateQueue` — so every consumer gets it, and
 * this aggregation simply receives an already-clean snapshot.
 *
 * @param {{
 *   listWorkspaces?: () => Array<{ path: string }>,
 *   listHidden?: () => string[],
 *   snapshotFor?: (workspace_key: string) => Record<string, unknown>,
 *   runnableFor?: (workspace_key: string, exclude_ids: Set<string>, options?: RunnableReadOptions) => Array<Record<string, unknown>>,
 *   sessionActiveFor?: (workspace_key: string, exclude_ids: Set<string>) => Array<Record<string, unknown>>,
 *   deferredFor?: (workspace_key: string) => Array<Record<string, unknown>>,
 *   titleCache?: () => ReturnType<typeof import('../worker/title-cache.js').createTitleCache>|null,
 * }} [options] - Test seams; each defaults to the live server source. The
 * @returns {Array<Record<string, unknown>>}
 */
export function buildMonitorPipeline(options = {}) {
  const snapshotFor =
    options.snapshotFor ||
    ((/** @type {string} */ key) =>
      decorateQueue(key, getWorkerRuntime().queueStore.snapshot(key)));
  const runnableFor =
    options.runnableFor ||
    ((
      /** @type {string} */ key,
      /** @type {Set<string>} */ exclude_ids,
      /** @type {RunnableReadOptions} */ query = {}
    ) => getWorkerRuntime().runnableCache.runnableFor(key, exclude_ids, query));
  const sessionActiveFor =
    options.sessionActiveFor ||
    ((/** @type {string} */ key, /** @type {Set<string>} */ exclude_ids) =>
      getWorkerRuntime().runnableCache.sessionActiveFor(key, exclude_ids));
  const titleCache = options.titleCache || titleCacheHandle;
  const deferredFor =
    options.deferredFor ||
    ((/** @type {string} */ key) => {
      const { runnableCache, externalPrs } = getWorkerRuntime();
      return runnableCache.deferredPeek(key).filter((row) => {
        const status = externalPrs.statusOf(key, row.bead_id);
        return status === null || status === 'deferred';
      });
    });

  /** @type {Array<Record<string, unknown>>} */
  const out = [];
  const cache = titleCache();

  const workspace_roots = visibleWorkspaceRoots(options);
  for (const root_dir of workspace_roots) {
    /** @type {Record<string, any>} */
    let decorated;
    try {
      decorated = /** @type {Record<string, any>} */ (snapshotFor(root_dir));
    } catch (err) {
      log('monitor: snapshot failed for %s: %o', root_dir, err);
      continue;
    }
    if (!decorated) {
      continue;
    }
    const done = Array.isArray(decorated.done) ? decorated.done : [];
    /** @type {Record<string, any>} */
    const projected = { ...decorated, done };
    try {
      const snapshot = peekWorkspaceSnapshot(root_dir);
      if (snapshot) {
        const worker_ids = laneBeadIds(projected, ['done']);
        const groups = planGroupIndexFor(snapshot);
        const closed = snapshot.all.filter(
          (row) =>
            row.status === 'closed' &&
            row.issue_type !== 'gate' &&
            row.closed_at !== null &&
            !worker_ids.has(row.id)
        );
        if (closed.length) {
          const context = createDecorationContext(snapshot, root_dir);
          projected.session_done = closed.map((row) => {
            const bead_origin = beadOriginFor(row.id, context);
            const route = /** @type {{ route?: unknown } | undefined} */ (
              row.metadata
            )?.route;
            return {
              id: row.id,
              title: row.title,
              done_at: row.closed_at,
              created_at: row.created_at,
              updated_at: row.updated_at,
              labels: row.labels,
              priority: row.priority,
              issue_type: row.issue_type,
              plan_group: groups.get(row.id),
              ...(bead_origin ? { bead_origin } : {}),
              ...(typeof route === 'string' ? { route } : {})
            };
          });
        }
      }
    } catch (err) {
      log('monitor: closed lookup failed for %s: %o', root_dir, err);
    }
    /** @type {Array<Record<string, unknown>>} */
    let runnable = [];
    try {
      runnable =
        runnableFor(root_dir, lanedBeadIds(projected), {
          include_unadmitted: true
        }) || [];
    } catch (err) {
      log('monitor: runnable lookup failed for %s: %o', root_dir, err);
      runnable = [];
    }
    try {
      projected.runnable = withRunnableScope(root_dir, runnable);
    } catch (err) {
      log('monitor: runnable scope attach failed for %s: %o', root_dir, err);
      projected.runnable = runnable.map(withoutScopeSourceFields);
    }
    /** @type {Array<Record<string, unknown>>} */
    let session_active = [];
    try {
      session_active = SESSION_FINISH_SENT.decorate(
        root_dir,
        sessionActiveFor(root_dir, sessionExcludedBeadIds(projected)) || []
      );
    } catch (err) {
      log('monitor: session_active lookup failed for %s: %o', root_dir, err);
      session_active = [];
    }
    projected.session_active = mergeSessionRows(
      session_active,
      (decorated.session_active || []).filter(
        (/** @type {any} */ row) => row.handoff_pending
      )
    );
    try {
      const deferred = deferredFor(root_dir);
      if (deferred.length > 0) {
        projected.deferred = deferred;
      }
    } catch (err) {
      log('monitor: deferred lookup failed for %s: %o', root_dir, err);
    }
    projected.external_waits = Array.isArray(decorated.external_waits)
      ? decorated.external_waits.filter((row) => row.root_dir === root_dir)
      : [];
    try {
      projected.bead_overlay = beadOverlayFor(
        root_dir,
        projected,
        cache,
        workspace_roots
      );
    } catch (err) {
      log('monitor: bead overlay failed for %s: %o', root_dir, err);
      projected.bead_overlay = {};
    }
    if (!hasPipeline(projected)) {
      continue;
    }
    out.push({
      ...projected,
      root_dir,
      name: path.basename(root_dir)
    });
  }
  return out;
}

/**
 * The four lane counts for one repo, on the client's EXCLUSIVE lane priority
 * (UI-eey2 §9.4): `running` > `pr_wait` > `queue` ∪ serial > `runnable`.
 *
 * One bead lands in exactly one bucket, which is what makes the deck's
 * `실행 n · 대기 n` agree with the lanes it summarizes — counting a running
 * bead in both its attempt and its queue entry is precisely the double count
 * `buildLanes()` exists to prevent.
 *
 * @param {string} root_dir
 * @param {Record<string, any>} queue - RAW queue snapshot.
 * @param {(workspace_key: string, exclude_ids: Set<string>, options?: RunnableReadOptions) => Array<Record<string, unknown>>} runnableFor
 * @param {(workspace_key: string, exclude_ids: Set<string>) => Array<Record<string, unknown>>} sessionActiveFor
 * @returns {{ running: number, pr_wait: number, queue: number, runnable: number, session_active: number }}
 */
function laneCountsFor(root_dir, queue, runnableFor, sessionActiveFor) {
  // The 실행중 레인 is per BEAD and admits leaf paused / unhandled failures, not
  // just `status === 'running'` — so the count uses the CLIENT'S OWN classifier
  // (`app/utils/active-attempts.js`) rather than a second predicate that would
  // drift from the lane it summarizes.
  // A failure a session took over yields its seat (UI-68r5 §3.4): the same
  // ownership material the lanes read keeps it out of `running` and lets its
  // session row count below.
  /** @type {Set<string>} */
  const claimed = activeBeadIds(
    queue.attempts || {},
    doneAtByBead(queue),
    sessionOwnershipOf(queue)
  );
  // Match buildLanes when an older attempt or session still names a direct seat.
  /** @type {Set<string>} */
  const direct_waits = new Set();
  if (Array.isArray(queue.direct_prerequisites)) {
    for (const wait of queue.direct_prerequisites) {
      direct_waits.add(wait.bead_id);
      claimed.delete(wait.bead_id);
    }
  }
  const running = claimed.size;
  // Sessions rank immediately after `running` (UI-yrzu §4.2). The exclusion set
  // is what keeps that priority honest, so the count reads exactly the rows the
  // pipeline's session lane will draw.
  let session_active = 0;
  try {
    const rows = mergeSessionRows(
      sessionActiveFor(root_dir, sessionExcludedBeadIds(queue)) || [],
      (queue.session_active || []).filter(
        (/** @type {any} */ row) => row.handoff_pending
      )
    );
    for (const row of rows) {
      const bead_id = /** @type {any} */ (row)?.bead_id;
      if (typeof bead_id !== 'string' || bead_id.length === 0) {
        continue;
      }
      if (claimed.has(bead_id) || direct_waits.has(bead_id)) {
        continue;
      }
      claimed.add(bead_id);
      session_active += 1;
    }
  } catch (err) {
    log('monitor: session_active count failed for %s: %o', root_dir, err);
  }
  let pr_wait = 0;
  for (const entry of Array.isArray(queue.pr_wait) ? queue.pr_wait : []) {
    const bead_id = entry && entry.bead_id;
    if (typeof bead_id !== 'string' || bead_id.length === 0) {
      continue;
    }
    if (claimed.has(bead_id) || direct_waits.has(bead_id)) {
      continue;
    }
    claimed.add(bead_id);
    pr_wait += 1;
  }
  let waiting = 0;
  const waiting_lanes = [
    Array.isArray(queue.queue) ? queue.queue : [],
    ...(Array.isArray(queue.serial_lanes)
      ? queue.serial_lanes.map((/** @type {any} */ lane) =>
          Array.isArray(lane?.entries) ? lane.entries : []
        )
      : [])
  ];
  for (const entries of waiting_lanes) {
    for (const entry of entries) {
      const bead_id = entry && entry.bead_id;
      if (typeof bead_id !== 'string' || bead_id.length === 0) {
        continue;
      }
      if (claimed.has(bead_id)) {
        continue;
      }
      claimed.add(bead_id);
      waiting += 1;
    }
  }
  // The runnable cache applies the same exclusion the aggregation uses, so the
  // remaining rows are exactly the candidates no earlier lane already drew.
  let runnable = 0;
  try {
    const rows =
      runnableFor(root_dir, lanedBeadIds(queue), {
        include_unadmitted: true
      }) || [];
    for (const row of rows) {
      const bead_id = /** @type {any} */ (row)?.bead_id;
      if (typeof bead_id !== 'string' || bead_id.length === 0) {
        continue;
      }
      if (claimed.has(bead_id)) {
        continue;
      }
      claimed.add(bead_id);
      runnable += 1;
    }
  } catch (err) {
    log('monitor: runnable count failed for %s: %o', root_dir, err);
  }
  return { running, pr_wait, queue: waiting, runnable, session_active };
}

/**
 * Build the per-workspace CONTROL state that rides beside the heavy pipeline
 * array (UI-qrfo §4 집계 payload 구조).
 *
 * Covers EVERY visible workspace, pipeline-empty ones included, because two
 * things need a repo that has nothing in flight: the waiting lane's group header
 * for an empty queue, and that header's CAS controls — which cannot send
 * `expected_revision` for a workspace the payload never mentions.
 *
 * Reads the RAW queue snapshot, not the decorated one: the seven fields here are
 * all plain `Queue` state, and the decoration is the expensive part.
 *
 * @param {{
 *   listWorkspaces?: () => Array<{ path: string }>,
 *   listHidden?: () => string[],
 *   snapshotFor?: (workspace_key: string) => Record<string, unknown>,
 *   runnerCatalog?: () => Record<string, unknown>,
 *   issuePrefixFor?: (workspace_key: string) => string|null,
 *   sessionDefaultsFor?: (workspace_key: string) => { values: Record<string, string|boolean>, warnings: string[], state?: 'ready'|'pending' },
 *   workspaceAccountsFor?: (workspace_key: string) => { state: 'absent'|'usable'|'unusable', values: Record<string, string>, warnings: string[] }|null,
 *   runnableFor?: (workspace_key: string, exclude_ids: Set<string>, options?: RunnableReadOptions) => Array<Record<string, unknown>>,
 *   sessionActiveFor?: (workspace_key: string, exclude_ids: Set<string>) => Array<Record<string, unknown>>,
 * }} [options] - Test seams; each defaults to the live server source.
 * @param {Set<unknown>} [detailed]
 * @returns {Array<Record<string, unknown>>}
 */
export function buildMonitorWorkspacesState(
  options = {},
  detailed = new Set()
) {
  const snapshotFor =
    options.snapshotFor ||
    ((/** @type {string} */ key) =>
      decorateQueue(key, getWorkerRuntime().queueStore.snapshot(key)));
  const issuePrefixFor = options.issuePrefixFor || cachedIssuePrefixFor;
  const sessionDefaultsFor =
    options.sessionDefaultsFor || cachedSessionDefaultsFor;
  const workspaceAccountsFor =
    options.workspaceAccountsFor || cachedWorkspaceAccountsFor;
  const runnableFor =
    options.runnableFor ||
    ((
      /** @type {string} */ key,
      /** @type {Set<string>} */ exclude_ids,
      /** @type {RunnableReadOptions} */ query = {}
    ) => getWorkerRuntime().runnableCache.runnableFor(key, exclude_ids, query));
  const sessionActiveFor =
    options.sessionActiveFor ||
    ((/** @type {string} */ key, /** @type {Set<string>} */ exclude_ids) =>
      getWorkerRuntime().runnableCache.sessionActiveFor(key, exclude_ids));
  /** @type {Record<string, unknown>|null} */
  let runner_catalog = null;
  try {
    runner_catalog = (options.runnerCatalog || runtimeCatalog)();
  } catch {
    runner_catalog = null;
  }
  /** @type {Record<string, unknown>} */
  let execution_defaults;
  try {
    execution_defaults = projectExecutionDefaults(
      /** @type {any} */ (runner_catalog)
    );
  } catch {
    execution_defaults = {
      schema_version: null,
      supported: false,
      source_commit: null,
      digest: null,
      session: null,
      orchestration: null
    };
  }

  /** @type {Array<Record<string, unknown>>} */
  const out = [];
  for (const root_dir of visibleWorkspaceRoots(options)) {
    /** @type {Record<string, any>} */
    let queue;
    try {
      queue = /** @type {Record<string, any>} */ (snapshotFor(root_dir));
    } catch (err) {
      log('monitor: workspace state unreadable for %s: %o', root_dir, err);
      continue;
    }
    if (!queue) {
      continue;
    }
    /** @type {string|null} */
    let issue_prefix = null;
    try {
      const value = issuePrefixFor(root_dir);
      issue_prefix =
        typeof value === 'string' && value.length > 0 ? value : null;
    } catch {
      issue_prefix = null;
    }
    /** @type {{ values: Record<string, string|boolean>, warnings: string[], state: 'ready'|'pending' }} */
    let session_defaults = { values: {}, warnings: [], state: 'pending' };
    try {
      const read = sessionDefaultsFor(root_dir);
      session_defaults = {
        values: read?.values || {},
        warnings: Array.isArray(read?.warnings) ? read.warnings : [],
        state: read?.state === 'ready' ? 'ready' : 'pending'
      };
    } catch {
      session_defaults = { values: {}, warnings: [], state: 'pending' };
    }
    /** @type {{ state: 'absent'|'usable'|'unusable', values: Record<string, string>, warnings: string[] }|null} */
    let workspace_accounts = null;
    try {
      workspace_accounts = workspaceAccountsFor(root_dir) || null;
    } catch {
      workspace_accounts = null;
    }
    out.push({
      root_dir,
      name: path.basename(root_dir),
      issue_prefix,
      ...(!detailed.has(root_dir) &&
      !hasPipeline(queue) &&
      Number.isSafeInteger(queue.revision) &&
      queue.workspace_info?.repo_ops
        ? {
            idle_repo_ops: {
              repo_ops: queue.workspace_info.repo_ops,
              repo_ops_opt_out: queue.repo_ops_opt_out,
              repo_ops_auto_resolve: queue.repo_ops_auto_resolve,
              conversation_auto_launch: queue.conversation_auto_launch,
              read_only: queue.read_only,
              can_write: queue.can_write
            }
          }
        : {}),
      auto_advance: queue.auto_advance === true,
      auto_advance_pause_reason:
        queue.auto_advance_pause_reason === 'restart' ? 'restart' : null,
      auto_merge: queue.auto_merge === true,
      slots: typeof queue.slots === 'number' ? queue.slots : 1,
      revision: typeof queue.revision === 'number' ? queue.revision : 0,
      // The queue always derives this (`normalizeQueue`), so the row carries it
      // verbatim: the monitor `⚙` pane draws the STORED limit policy instead of
      // the default, and the 계정 일괄 적용 절 reads its copy source here
      // (UI-8ncz §5).
      provider_limit_policy: queue.provider_limit_policy,
      ...(queue.difficulty_supported ? { difficulty_supported: true } : {}),
      ...(queue.assignment_version
        ? {
            assignment_version: queue.assignment_version,
            orchestration_runtime: queue.orchestration_runtime ?? null,
            quick_fix_orchestration_runtime:
              queue.quick_fix_orchestration_runtime ?? null,
            assignment_profiles: queue.assignment_profiles,
            difficulty_policy: queue.difficulty_policy
          }
        : {}),
      placement_strategy: queue.placement_strategy,
      // The 저장소 tab draws this switch for a repository with no pipeline too.
      spec_authoring_auto_open: queue.spec_authoring_auto_open,
      spec_authoring_auto_open_effective:
        queue.spec_authoring_auto_open_effective,
      auto_position: true,
      placement_batch: 1,
      queue_actions: 1,
      runner_catalog,
      // A legacy queue with no key is in the state the default describes: one
      // serial lane. It is read the same way the Worker snapshot reads it, so a
      // repo panel and the Worker tab agree.
      serial_lane_count:
        typeof queue.serial_lane_count === 'number'
          ? queue.serial_lane_count
          : 1,
      orchestration_model:
        typeof queue.orchestration_model === 'string'
          ? queue.orchestration_model
          : null,
      orchestration_effort:
        typeof queue.orchestration_effort === 'string'
          ? queue.orchestration_effort
          : null,
      orchestration_speed:
        typeof queue.orchestration_speed === 'string'
          ? queue.orchestration_speed
          : null,
      // Always present, `null` included: the settings pane reads the KEY, not
      // the value, to tell a new server from one that never had the quick_fix
      // lane. Dropping the key here would make every repo panel judge this
      // server old and disable the lane it actually supports.
      quick_fix_orchestration_model:
        typeof queue.quick_fix_orchestration_model === 'string'
          ? queue.quick_fix_orchestration_model
          : null,
      quick_fix_orchestration_effort:
        typeof queue.quick_fix_orchestration_effort === 'string'
          ? queue.quick_fix_orchestration_effort
          : null,
      quick_fix_orchestration_speed:
        typeof queue.quick_fix_orchestration_speed === 'string'
          ? queue.quick_fix_orchestration_speed
          : null,
      execution_defaults,
      // Cold/expired cache ships the empty layer and the fill re-pushes; see
      // `prewarmSessionDefaults`.
      session_defaults: session_defaults.values,
      session_defaults_warnings: session_defaults.warnings,
      // The one field that tells `조회 전` from `확인된 부재`: the empty layer
      // above is shipped for both, so a client that READS settings out of this
      // row would otherwise turn a cold cache into a deletion request
      // (UI-e1ta §8).
      session_defaults_state: session_defaults.state,
      ...(session_defaults.state === 'ready'
        ? {
            session_defaults_revision: settingsRevision(
              root_dir,
              SESSION_DEFAULTS_KV_KEY,
              session_defaults
            )
          }
        : {}),
      // Same prewarm boundary, but a repo that has not been read yet omits the
      // key entirely — `absent` is a read RESULT, not the cold state.
      ...(workspace_accounts === null
        ? {}
        : {
            workspace_accounts,
            workspace_accounts_revision: settingsRevision(
              root_dir,
              WORKSPACE_ACCOUNTS_KV_KEY,
              workspace_accounts
            )
          }),
      // The queue's own record of the last fully applied profile, one field
      // per profile, carried verbatim like `provider_limit_policy`. The second
      // field is ADDED rather than replacing the first, so a client that only
      // knows the general record keeps reading it (design §4.1).
      applied_exec_preset: queue.applied_exec_preset ?? null,
      applied_quick_fix_preset: queue.applied_quick_fix_preset ?? null,
      external_wait_count: (queue.external_waits || []).filter(
        (/** @type {any} */ row) =>
          ['hold', 'detached', 'completing'].includes(row.stage)
      ).length,
      external_wait_attention_count: (queue.external_waits || []).filter(
        (/** @type {any} */ row) =>
          ['hold', 'detached', 'completing'].includes(row.stage) &&
          (queue.wait_reasons || []).some(
            (/** @type {any} */ reason) =>
              reason.kind === 'external_job' &&
              reason.subject.root_dir === root_dir &&
              reason.subject.bead_id === row.bead_id &&
              ['action_required', 'overdue'].includes(reason.verdict)
          )
      ).length,
      pr_counts: prCounts(queue),
      counts: laneCountsFor(root_dir, queue, runnableFor, sessionActiveFor)
    });
  }
  return out;
}

/**
 * Push a freshly built snapshot to every subscriber.
 */
function pushNow() {
  if (SUBSCRIBERS.size === 0) {
    return;
  }
  prewarmVisibleIssuePrefixes();
  let workspaces = /** @type {Array<Record<string, unknown>>} */ ([]);
  try {
    workspaces = buildMonitorPipeline();
  } catch (err) {
    log('monitor: pipeline build failed: %o', err);
    return;
  }
  const body = {
    workspaces,
    workspaces_state: safeWorkspacesState({}, workspaces)
  };
  try {
    pushQueueFrames(SUBSCRIBERS, 'monitor-pipeline', body);
  } catch (err) {
    log('monitor: pipeline split failed: %o', err);
  }
}

/**
 * The control-state array, or an empty one. Fail-quiet on its own: the heavy
 * pipeline array is the payload's reason to exist, so a control-state build that
 * throws must degrade the group headers, not suppress the whole push.
 *
 * @param {Parameters<typeof buildMonitorWorkspacesState>[0]} [options]
 * @param {Array<Record<string, unknown>>} [workspaces]
 * @returns {Array<Record<string, unknown>>}
 */
function safeWorkspacesState(options = {}, workspaces = []) {
  try {
    return buildMonitorWorkspacesState(
      options,
      new Set(workspaces.map((row) => row.root_dir))
    );
  } catch (err) {
    log('monitor: workspace state build failed: %o', err);
    return [];
  }
}

/**
 * Schedule a coalesced rebuild + push.
 */
function schedulePush() {
  if (SUBSCRIBERS.size === 0) {
    return;
  }
  if (push_timer !== null) {
    return;
  }
  push_timer = setTimeout(() => {
    push_timer = null;
    pushNow();
  }, PUSH_DEBOUNCE_MS);
  push_timer.unref?.();
}

/**
 * The runnable cache this channel drives. Read through the runtime on every
 * use, never captured, so a test-time runtime reset cannot leave the channel
 * holding a dead instance.
 *
 * @returns {ReturnType<typeof getWorkerRuntime>['runnableCache']}
 */
function runnableCache() {
  return getWorkerRuntime().runnableCache;
}

/**
 * Everybody the runnable cache's scan serves (UI-0a2m): the aggregated monitor
 * viewers PLUS every per-workspace worker-queue viewer, whose 실행중 그리드
 * renders the same `session_active` bucket. Gating the `bd` spawn on the
 * monitor count alone would leave a worker-tab-only viewer with a lane that
 * never fills.
 */
export function runnableScanSubscriberCount() {
  return (
    SUBSCRIBERS.size + workerQueueSubscriberTotal() + recommendDemand.count()
  );
}

/**
 * Re-push one workspace's worker-queue snapshot after a scan lands (UI-0a2m) —
 * the worker channel's delivery path for a `session_active` list that missed
 * the snapshot that asked for it, mirroring what {@link schedulePush} does for
 * the monitor. The projection also runs for recommend demand without a tab.
 *
 * @param {string} workspace
 */
function refanoutWorkerSnapshot(workspace) {
  try {
    fanout(workspace, getWorkerRuntime().queueStore.snapshot(workspace));
  } catch (err) {
    log('monitor: worker refanout failed for %s: %o', workspace, err);
  }
}

/**
 * Drop one workspace's cached candidates, fail-quiet.
 *
 * @param {string} workspace
 */
function invalidateRunnable(workspace) {
  try {
    runnableCache().invalidate(workspace);
  } catch (err) {
    log('monitor: runnable invalidation failed for %s: %o', workspace, err);
  }
}

/**
 * Whether this workspace's queue has actually changed since the last snapshot
 * refresh we observed for it.
 *
 * The CAS `revision` is the queue store's own "something was written" counter,
 * so it separates a real mutation from a re-push caused by an async decoration
 * fill. An unreadable snapshot answers `true`: re-scanning one workspace costs
 * one `bd list`, while wrongly deciding "nothing changed" leaves a placed bead
 * in the 실행가능 lane.
 *
 * @param {string} workspace
 * @returns {boolean}
 */
function queueRevisionMoved(workspace) {
  const key = path.resolve(String(workspace || ''));
  let revision = null;
  try {
    const snapshot = /** @type {any} */ (
      getWorkerRuntime().queueStore.snapshot(key)
    );
    revision =
      typeof snapshot?.revision === 'number' ? snapshot.revision : null;
  } catch (err) {
    log('monitor: revision probe failed for %s: %o', key, err);
    return true;
  }
  if (revision === null) {
    return true;
  }
  const seen = last_seen_revision.get(key);
  last_seen_revision.set(key, revision);
  return seen !== revision;
}

/**
 * Whether a live monitor subscriber shows `workspace` — at least one
 * monitor-pipeline subscriber and the workspace is visible (not hidden). The
 * historical-usage retainer and the placement projection's `observe` read
 * this through the registration in {@link ensureRefreshWired}.
 *
 * @param {string} workspace
 * @returns {boolean}
 */
function monitorShowsWorkspace(workspace) {
  return (
    SUBSCRIBERS.size > 0 &&
    visibleWorkspaceRoots().includes(path.resolve(workspace))
  );
}

/** @type {WeakSet<ReturnType<typeof runnableCache>>} */
const WIRED_RUNNABLE_CACHES = new WeakSet();

/** Wire candidate fills without arming the periodic driver. */
export function ensureRunnableCacheWired() {
  try {
    const cache = runnableCache();
    if (WIRED_RUNNABLE_CACHES.has(cache)) {
      return;
    }
    cache.setOnFilled((workspace) => {
      schedulePush();
      refanoutWorkerSnapshot(workspace);
    });
    cache.setSubscriberCount(runnableScanSubscriberCount);
    WIRED_RUNNABLE_CACHES.add(cache);
  } catch (err) {
    log('monitor: runnable cache wiring failed: %o', err);
  }
}

/**
 * Attach the queue-refresh observer exactly once, and only while somebody is
 * watching: with no monitor subscriber the aggregation has nothing to feed.
 *
 * The runnable cache is wired here too (UI-qrfo §4), on TWO signals, because
 * neither one alone sees every real queue change:
 *
 * - `onQueueChanged` covers the SCHEDULER's autonomous transitions (dispatch,
 *   admission refusal, session done/fail). Those never pass through a ws
 *   handler, so nothing else observes them.
 * - `onWorkerSnapshotRefresh` covers the ws MUTATION handlers, which fan a fresh
 *   snapshot out without emitting a queue-change event — a placement made from
 *   the monitor itself would otherwise leave the placed bead in the cached
 *   candidate list for a whole TTL. That listener also fires on the async
 *   title / REVISE-parking fills, which change no queue, so it invalidates only
 *   when the workspace's CAS `revision` actually moved. Judging by revision
 *   rather than by event source is what keeps this from re-scanning `bd` on
 *   every fill.
 * - the fill callback schedules a push, which is the whole delivery path for a
 *   candidate list that missed the snapshot that asked for it.
 * - the subscriber count gates the cache's `bd` spawning on somebody watching.
 */
function ensureRefreshWired() {
  ensureRunnableCacheWired();
  if (!queue_changed_unsubscribe) {
    setHistoricalUsageRetainer(monitorShowsWorkspace);
    // 모니터가 보는 레포도 jev 쌍 판정 일정에 넣는다 (UI-hf8v §3.1) — 숨긴 레포는
    // 모니터 때문에 observe하지 않는다.
    setPlacementMonitorObserver(monitorShowsWorkspace);
    queue_changed_unsubscribe = onQueueChanged((workspace) => {
      // `emitQueueChanged`는 진짜 레인 전이만이 아니라 세션 로그 하트비트
      // (`session-log.js`의 last_event_at fanout, 3초 코얼레스)로도 온다 —
      // revision이 안 움직인 이벤트로 캐시를 만료시키면 라이브 세션이 있는
      // 동안 레포마다 몇 초 간격으로 `bd list`가 다시 돈다. 판정은 snapshot
      // refresh 리스너와 같은 revision 이동이다.
      if (queueRevisionMoved(workspace)) {
        invalidateRunnable(workspace);
      }
      schedulePush();
    });
  }
  if (!foreign_resolved_unsubscribe) {
    // 요청자 집합은 무시한다 (UI-u6zf §3.3): 한 스냅샷이 보이는 모든 workspace를
    // 그리므로, 누가 그 조회를 유발했든 다시 그릴 것은 그 하나다. 워커 채널만
    // 요청자별 fanout이 필요하다.
    foreign_resolved_unsubscribe = onForeignBlockerResolved(() => {
      schedulePush();
    });
  }
  if (refresh_unsubscribe) {
    return;
  }
  refresh_unsubscribe = onWorkerSnapshotRefresh((workspace) => {
    if (queueRevisionMoved(workspace)) {
      invalidateRunnable(workspace);
    }
    schedulePush();
  });
}

/**
 * Kick the external-PR registry for every visible workspace and push once the
 * scans land.
 *
 * Driven by the RAW visible list, never by the aggregation's own output: a
 * workspace whose only pipeline content is an external PR nobody has scanned yet
 * has an empty aggregate, so seeding the scan from the aggregate would omit
 * exactly the repos that need the scan — permanently. Deliberately not awaited:
 * a slow `bd list` must not delay the first snapshot.
 */
function refreshExternalPrsForVisible() {
  for (const root_dir of visibleWorkspaceRoots()) {
    void refreshWorkerExternalPrs(root_dir)
      .then((scanned) => {
        if (scanned) {
          schedulePush();
        }
      })
      .catch((err) => {
        log('monitor: external PR refresh failed for %s: %o', root_dir, err);
      });
  }
}

/**
 * Refill every visible workspace's runnable candidates.
 *
 * Driven by the RAW visible list for the same reason the external-PR seeding is
 * (see above): a repo whose only content is an unfetched candidate has an empty
 * aggregate, so seeding from the aggregate would skip exactly the repos that
 * need the scan.
 *
 * @param {(root_dir: string) => void} [refresh] - Test seam.
 * @param {() => string[]} [listRoots] - Test seam.
 */
function refillRunnableForVisible(refresh, listRoots) {
  const refreshOne =
    refresh || ((root_dir) => runnableCache().refresh(root_dir));
  // 워커 구독 워크스페이스도 함께 돈다 (UI-0a2m): 모니터에서 숨긴 레포라도 그
  // 워커 탭이 세션 레인을 그리는 동안은 구독-시점 스캔에서 얼어붙으면 안 된다.
  const roots =
    listRoots ||
    (() => {
      const out = new Set(visibleWorkspaceRoots());
      try {
        for (const key of workerQueueSubscribedWorkspaces()) {
          out.add(path.resolve(String(key || '')));
        }
      } catch (err) {
        log('monitor: worker-subscribed roots unreadable: %o', err);
      }
      return [...out];
    });
  for (const root_dir of roots()) {
    try {
      refreshOne(root_dir);
    } catch (err) {
      log('monitor: runnable refresh failed for %s: %o', root_dir, err);
    }
  }
}

/**
 * The periodic runnable-refresh driver (UI-qrfo §4 갱신 driver).
 *
 * TTL alone is not enough. The aggregation only pushes on a queue/snapshot
 * refresh event, so while the queues are quiet there is no push → no cache read
 * → no fill, and a `spec_review` another session pinned would never appear.
 * This ticks the refill itself.
 *
 * Built on `createPoller`, which already owns the two properties this needs —
 * `unref()` so it never holds the process open, and "tick only while somebody is
 * connected", here bound to the MONITOR subscriber count so an unwatched
 * dashboard spawns no `bd`.
 *
 * @param {{
 *   intervalSeconds?: number,
 *   subscriberCount?: () => number,
 *   listRoots?: () => string[],
 *   refresh?: (root_dir: string) => void,
 *   onRefreshed?: () => void
 * }} [options] - Test seams; each defaults to the live server source.
 * @returns {{ start: () => void, stop: () => void }}
 */
export function createRunnableRefreshDriver(options = {}) {
  const onRefreshed = options.onRefreshed || schedulePush;
  const fixed_interval = typeof options.intervalSeconds === 'number';
  const poller = createPoller({
    intervalSeconds: fixed_interval
      ? /** @type {number} */ (options.intervalSeconds)
      : timingSeconds('list_poll_interval_seconds'),
    getClientCount: options.subscriberCount || runnableScanSubscriberCount,
    onTick() {
      refillRunnableForVisible(options.refresh, options.listRoots);
      onRefreshed();
    }
  });
  /** @type {(() => void) | null} */
  let unsubscribe = null;
  return {
    start() {
      if (!fixed_interval && !unsubscribe) {
        // The settings value re-arms the running driver at once (UI-ny0h §3.3).
        unsubscribe = onTimingSettingsChanged((snapshot) => {
          poller.setIntervalSeconds(
            /** @type {number} */ (snapshot.values.list_poll_interval_seconds)
          );
        });
        // A change made while stopped (or before the first start) still lands.
        poller.setIntervalSeconds(timingSeconds('list_poll_interval_seconds'));
      }
      poller.start();
    },
    stop() {
      unsubscribe?.();
      unsubscribe = null;
      poller.stop();
    }
  };
}

/**
 * Arm the refresh driver on the first subscriber.
 */
function ensureDriverStarted() {
  if (refresh_driver) {
    return;
  }
  refresh_driver = createRunnableRefreshDriver();
  refresh_driver.start();
}

/**
 * Disarm the refresh driver once the last subscriber leaves — nobody is looking,
 * so there is no reason to keep spawning `bd` across every repo. "Subscriber"
 * spans both channels (UI-0a2m): a monitor unsubscribe must not kill the driver
 * while a worker-tab viewer still renders the session lane. The poller itself
 * also gates every tick on the same count, so a driver left armed with zero
 * subscribers spawns nothing.
 */
export function stopDriverIfIdle() {
  if (runnableScanSubscriberCount() > 0 || !refresh_driver) {
    return;
  }
  refresh_driver.stop();
  refresh_driver = null;
}

/**
 * How much PR-poll demand a workspace carries (UI-nprg §서버 설계).
 *
 * The poller was gated on the per-workspace worker-queue subscriber count
 * alone; a monitor-only viewer holds NO such subscription, so every repo's PR
 * observations would stay unpolled while the dashboard claimed to show PR-wait
 * state. A live monitor subscriber therefore contributes one unit of demand to
 * every VISIBLE workspace — hidden ones stay unpolled, since nothing renders
 * them.
 *
 * @param {string} workspace_key
 * @returns {number}
 */
export function pollDemandFor(workspace_key) {
  const key = path.resolve(String(workspace_key || ''));
  let demand = workerQueueSubscriberCount(key);
  if (SUBSCRIBERS.size === 0) {
    return demand;
  }
  try {
    const hidden = new Set(
      sharedVisibleWorkspacesStore()
        .listHidden()
        .map((p) => path.resolve(p))
    );
    if (!hidden.has(key)) {
      demand += 1;
    }
  } catch (err) {
    log('monitor: poll demand visibility check failed: %o', err);
  }
  return demand;
}

/**
 * How many clients are watching the aggregated pipeline.
 *
 * @returns {number}
 */
export function monitorPipelineSubscriberCount() {
  return SUBSCRIBERS.size;
}

/**
 * Arm the runnable/session scan machinery for a WORKER-queue viewer (UI-0a2m).
 * The worker channel's snapshot peeks the session bucket without triggering
 * fills, so its data depends entirely on the wiring this module owns — the
 * subscriber-count gate, the fill-completion delivery, and the periodic driver.
 * A worker-tab-only server lifetime must arm them too, or the session lane
 * never fills. Idempotent, called by the connection dispatcher on every
 * `subscribe-worker-queue`.
 */
export function ensureRunnableScanWired() {
  ensureRefreshWired();
  ensureDriverStarted();
}

/**
 * Registry-change trigger (wired from the server entrypoint, which already owns
 * the single registry watcher).
 */
export function notifyMonitorRegistryChanged() {
  releaseUnobservedQueueHistory();
  refreshExternalPrsForVisible();
  schedulePush();
}

/**
 * Runner-catalog trigger (UI-gpac §3.3): every workspace row carries the
 * resolved `runner_catalog`, so a Codex model list swap pushes one snapshot.
 */
export function notifyMonitorCatalogChanged() {
  schedulePush();
}

/**
 * Visibility-toggle trigger: the visible set IS the monitor's scope, and a repo
 * that just became visible has never been polled.
 */
export function notifyMonitorVisibilityChanged() {
  releaseUnobservedQueueHistory();
  refreshExternalPrsForVisible();
  schedulePush();
}

/**
 * The addressing id a monitor subscription answers to when the request carries
 * none. The channel is one-per-connection, so the id exists only to keep the
 * push envelope's `payload.id` shape uniform with every other channel — a
 * payload-less subscribe (the protocol's own shape) is the normal case.
 */
const DEFAULT_MONITOR_CLIENT_ID = 'monitor:pipeline';

/**
 * @param {RequestEnvelope} req
 * @returns {string}
 */
function clientIdOf(req) {
  const raw = /** @type {any} */ (req.payload)?.id;
  return typeof raw === 'string' && raw.length > 0
    ? raw
    : DEFAULT_MONITOR_CLIENT_ID;
}

/**
 * Handle `subscribe-monitor-pipeline`. Payload is optional (`{ id }` addresses
 * the pushes; absent means the default id). `passive: true` sends cached state
 * without starting subscription-time scans.
 *
 * @param {WebSocket} ws
 * @param {RequestEnvelope} req
 */
export function handleSubscribeMonitorPipeline(ws, req) {
  const client_id = clientIdOf(req);
  const passive = /** @type {any} */ (req.payload)?.passive === true;
  /** @type {Parameters<typeof buildMonitorPipeline>[0]} */
  const options = passive
    ? {
        runnableFor: (key, exclude_ids, query) =>
          runnableCache().runnablePeek(key, exclude_ids, query),
        sessionActiveFor: (key, exclude_ids) =>
          runnableCache().sessionActivePeek(key, exclude_ids)
      }
    : {};
  // Re-subscribing the same (ws, client_id) is idempotent.
  for (const sub of SUBSCRIBERS) {
    if (sub.ws === ws && sub.client_id === client_id) {
      SUBSCRIBERS.delete(sub);
    }
  }
  const sub = {
    ws,
    client_id,
    summary: /** @type {any} */ (req.payload)?.format === 'summary'
  };
  SUBSCRIBERS.add(sub);
  ensureRefreshWired();
  ensureDriverStarted();
  log('subscribe-monitor-pipeline %s', client_id);
  void DIRECT_CAPABILITIES.refresh(() => {
    if (SUBSCRIBERS.has(sub)) {
      schedulePush();
    }
  }).catch((err) =>
    log('monitor: direct capabilities refresh failed: %o', err)
  );
  ws.send(JSON.stringify(makeOk(req, { id: client_id })));

  if (!passive) {
    prewarmVisibleIssuePrefixes();
  }

  let workspaces = /** @type {Array<Record<string, unknown>>} */ ([]);
  try {
    workspaces = buildMonitorPipeline(options);
  } catch (err) {
    log('monitor: initial pipeline build failed: %o', err);
  }
  try {
    const body = {
      workspaces,
      workspaces_state: safeWorkspacesState(options, workspaces)
    };
    pushQueueFrames([sub], 'monitor-pipeline', body);
  } catch (err) {
    log('monitor: initial pipeline split failed: %o', err);
  }
  if (!passive) {
    refreshExternalPrsForVisible();
    // A dashboard needs fresh candidates before the first periodic tick.
    refillRunnableForVisible();
  }
}

/**
 * Handle `unsubscribe-monitor-pipeline`. Payload is optional, mirroring
 * subscribe.
 *
 * @param {WebSocket} ws
 * @param {RequestEnvelope} req
 */
export function handleUnsubscribeMonitorPipeline(ws, req) {
  const client_id = clientIdOf(req);
  let removed = false;
  for (const sub of SUBSCRIBERS) {
    if (sub.ws === ws && sub.client_id === client_id) {
      SUBSCRIBERS.delete(sub);
      removed = true;
    }
  }
  stopDriverIfIdle();
  releaseUnobservedQueueHistory();
  runnableCache().releaseObservationsIfIdle?.();
  ws.send(
    JSON.stringify(makeOk(req, { id: client_id, unsubscribed: removed }))
  );
}

/**
 * Detach a connection from the monitor channel (close hook).
 *
 * @param {WebSocket} ws
 */
export function detachMonitorPipeline(ws) {
  for (const sub of SUBSCRIBERS) {
    if (sub.ws === ws) {
      SUBSCRIBERS.delete(sub);
    }
  }
  stopDriverIfIdle();
  releaseUnobservedQueueHistory();
  runnableCache().releaseObservationsIfIdle?.();
}

/**
 * Test-only: drop subscribers, any pending push, and every piece of wiring the
 * channel arms on its first subscriber.
 */
export function __resetMonitorPipelineForTest() {
  __resetForeignBlockerCachesForTest();
  SUBSCRIBERS.clear();
  releaseUnobservedQueueHistory();
  if (push_timer !== null) {
    clearTimeout(push_timer);
    push_timer = null;
  }
  if (refresh_unsubscribe) {
    refresh_unsubscribe();
    refresh_unsubscribe = null;
  }
  if (queue_changed_unsubscribe) {
    queue_changed_unsubscribe();
    queue_changed_unsubscribe = null;
  }
  if (foreign_resolved_unsubscribe) {
    foreign_resolved_unsubscribe();
    foreign_resolved_unsubscribe = null;
  }
  if (refresh_driver) {
    refresh_driver.stop();
    refresh_driver = null;
  }
  last_seen_revision.clear();
  session_defaults_cache.clear();
  workspace_accounts_cache.clear();
  workspace_kv_in_flight.clear();
}
