/**
 * The placement judgment service (UI-izba §4.2–§4.5): turns a workspace's
 * candidates and lane members into `placement_relations`/`placement_status`
 * from cached answers, and schedules the jev calls the cache is missing.
 *
 * The projection is synchronous and never calls jev — `[추천 배치]` only shows
 * finished results. Calls are scheduled: a workspace's change in candidates,
 * members or material digests is gathered for {@link BATCH_DELAY_MS}, then only
 * the uncached pairs are queued; at most {@link CONCURRENCY} calls run server
 * wide. A failed pair waits {@link FAILURE_BACKOFF_MS}; a missing key stops
 * queueing until its recheck window passes (§4.8).
 *
 * `server/worker/queue-place.js` never reads this module: placement writes stay
 * judgment-free and take the lane and index they are given.
 *
 * @import { PlacementWire } from './wire.js'
 * @import { IssueMaterial } from './material.js'
 * @import { PlacementRefreshCounts, PlacementRefreshReason } from '../../app/protocol.js'
 */
import fs from 'node:fs';
import path from 'node:path';
import { debug } from '../logging.js';
import { resolveSpecId } from '../spec-id.js';
import { WORKFLOW_ROUTES } from '../worker/routes.js';
import { sharedPlacementSpec } from '../worker/shared-snapshot.js';
import { stateRootDir } from '../worker/state-paths.js';
import { createCallLog } from './call-log.js';
import { createJevClient } from './jev-client.js';
import { issueMaterial, pairState } from './material.js';
import { createPairCache, foundationKey, pairCacheKey } from './pair-cache.js';
import {
  ADOPT_CONFIDENCE,
  BATCH_DELAY_MS,
  CONCURRENCY,
  FAILURE_BACKOFF_MS
} from './question.js';
import { placementRelations } from './relations.js';
import { createSpecSectionCache } from './spec-sections.js';

const log = debug('placement:service');

/** @type {number} While calls are outstanding, progress is announced this often. */
const PROGRESS_ANNOUNCE_MS = 2_000;

/** @type {ReadonlySet<string>} */
const ROUTES = new Set(WORKFLOW_ROUTES);

/**
 * Whether a candidate belongs in placement recommendations. Hygiene checks
 * remain directly placeable. Other rows follow the browser's
 * `placementFromFacts`, including the permissive fallback for legacy rows
 * and session-lane eligibility for `worker_ineligible` (UI-lbm5 §4.2).
 *
 * @param {Record<string, unknown>} row
 * @returns {boolean}
 */
export function isPlaceableCandidate(row) {
  if (
    typeof row.hygiene_kind === 'string' &&
    row.hygiene_kind.trim().length > 0
  ) {
    return false;
  }
  const has_facts =
    Object.hasOwn(row, 'route') &&
    Object.hasOwn(row, 'spec_state') &&
    Object.hasOwn(row, 'has_description') &&
    Object.hasOwn(row, 'awaiting_user');
  if (!has_facts) {
    return true;
  }
  const route = typeof row.route === 'string' ? row.route : '';
  return (
    ROUTES.has(route) &&
    row.awaiting_user !== true &&
    (route === 'quick_fix'
      ? row.has_description === true
      : row.spec_state === 'published')
  );
}

/**
 * A folder test of declared scope items against one repository root (UI-lsr4
 * §3.1): an item ending in `/` is a folder; any other is a folder only when it
 * is an existing directory under the root. A file, a path not there yet and a
 * failed stat all read as a file. Answers are kept for the returned function's
 * life — one projection.
 *
 * @param {string} root - The repository root (the workspace key).
 * @returns {(item: string) => boolean}
 */
export function scopeDirectoryTest(root) {
  /** @type {Map<string, boolean>} */
  const known = new Map();
  return (item) => {
    if (item.endsWith('/')) {
      return true;
    }
    const cached = known.get(item);
    if (cached !== undefined) {
      return cached;
    }
    let is_directory = false;
    try {
      is_directory = fs.statSync(path.join(root, item)).isDirectory();
    } catch {
      is_directory = false;
    }
    known.set(item, is_directory);
    return is_directory;
  };
}

/**
 * @typedef {Object} ProjectInput
 * @property {import('./wire.js').PlacementStrategy} [placement_strategy]
 * @property {string[]} candidates - Placeable candidate ids, display order.
 * @property {string[]} [waiting] - Movable waiting rows.
 * @property {string[]} members - Waiting entries and lane-occupying lineages.
 * @property {Record<string, string[]>} blocked_by
 * @property {import('./relations.js').RelationsInput['waits']} [waits]
 * @property {Record<string, string[]>} scopes
 * @property {{ blocker: string, blockee: string }[]} lane_edges
 * @property {Map<string, Record<string, unknown>>|null} rows - The workspace
 * snapshot's `id_index`, or null when there is no snapshot yet.
 */

/**
 * @typedef {Object} WorkspaceState
 * @property {string[]} foundation_ids
 * @property {string[]} candidates
 * @property {Map<string, IssueMaterial>} materials
 * @property {Array<{ a: string, b: string, overlap?: string[] }>} pairs
 * @property {string} signature
 */

/**
 * @typedef {Object} Job
 * @property {'append'|'replan'|'snapshot'} [scope]
 * @property {boolean} [foundation]
 * @property {number} [generation]
 * @property {string} workspace
 * @property {string} key
 * @property {string} a
 * @property {string} b
 * @property {IssueMaterial} material_a
 * @property {IssueMaterial} material_b
 * @property {string[]} overlap
 */

/**
 * @typedef {Object} Refresh
 * @property {'append'|'replan'} mode
 * @property {Set<string>} pending
 * @property {PlacementRefreshCounts} counts
 * @property {(counts: PlacementRefreshCounts) => void} notify
 */

/** @param {string} workspace
 * @param {string} key
 */
function workspaceJobKey(workspace, key) {
  return JSON.stringify([workspace, key]);
}

/**
 * @typedef {Object} PlacementServiceOptions
 * @property {ReturnType<typeof createJevClient>} client
 * @property {ReturnType<typeof createPairCache>} pairCache
 * @property {ReturnType<typeof createSpecSectionCache>} specSections
 * @property {ReturnType<typeof createCallLog>} callLog
 * @property {() => number} [now]
 */

/**
 * Create a placement service.
 *
 * @param {PlacementServiceOptions} options
 */
export function createPlacementService(options) {
  const { client, pairCache, specSections, callLog } = options;
  const now = options.now || (() => Date.now());

  /** @type {Map<string, WorkspaceState>} */
  const workspaces = new Map();
  /** @type {Map<string,Set<string>>} */
  const requested_waiting = new Map();
  /** @type {Map<string,ProjectInput>} */
  const latest_inputs = new Map();
  /** @type {Map<string,Set<string>>} */
  const requested_foundation = new Map();
  /** @type {Map<string,number>} */
  const generations = new Map();
  /** @type {Map<string, Set<Refresh>>} */
  const refreshes = new Map();
  /**
   * Material memo by workspace and id: a row object and a spec value that did
   * not change since the last projection reuse the same text and digest.
   *
   * @type {Map<string, Map<string, { row: unknown, spec: unknown, scope_key: string, material: IssueMaterial|null }>>}
   */
  const memo = new Map();
  /** @type {Map<string, { reason: string, at: number }>} */
  const failures = new Map();
  /** @type {Job[]} */
  const queue = [];
  /** @type {Set<string>} Workspace job keys queued or in flight. */
  const outstanding = new Set();
  /** @type {Map<string, number>} */
  const outstanding_by_workspace = new Map();
  let active = 0;
  /** @type {Map<string, ReturnType<typeof setTimeout>>} */
  const batch_timers = new Map();
  /** @type {Map<string, { at: number, timer: ReturnType<typeof setTimeout> }>} */
  const recheck_timers = new Map();
  /** @type {Map<string, ReturnType<typeof setTimeout>>} */
  const announce_timers = new Map();
  /** @type {Set<(workspace: string) => void>} */
  const listeners = new Set();
  /** @type {Array<() => void>} */
  let idle_waiters = [];

  specSections.onFilled((workspace) => announce(workspace));

  /**
   * @param {string} workspace
   */
  function announce(workspace) {
    const timer = announce_timers.get(workspace);
    if (timer !== undefined) {
      clearTimeout(timer);
      announce_timers.delete(workspace);
    }
    for (const listener of listeners) {
      try {
        listener(workspace);
      } catch (err) {
        log('placement fill callback failed for %s: %o', workspace, err);
      }
    }
  }

  /**
   * One fanout when a workspace's last outstanding call ends; while calls are
   * still running, at most one progress fanout per {@link PROGRESS_ANNOUNCE_MS}.
   *
   * @param {string} workspace
   */
  function scheduleAnnounce(workspace) {
    if ((outstanding_by_workspace.get(workspace) || 0) === 0) {
      announce(workspace);
      return;
    }
    if (announce_timers.has(workspace)) {
      return;
    }
    const timer = setTimeout(() => {
      announce_timers.delete(workspace);
      announce(workspace);
    }, PROGRESS_ANNOUNCE_MS);
    timer.unref?.();
    announce_timers.set(workspace, timer);
  }

  /**
   * Run {@link fire} for a workspace at `at` (the earliest asked time wins).
   *
   * @param {string} workspace
   * @param {number|null} at
   * @param {Job['scope']} [scope]
   */
  function scheduleRecheck(
    workspace,
    at,
    scope = /** @type {NonNullable<Job['scope']>} */ ('snapshot')
  ) {
    if (at === null) {
      return;
    }
    const timer_key = JSON.stringify([workspace, scope]);
    const existing = recheck_timers.get(timer_key);
    if (existing && existing.at <= at) {
      return;
    }
    if (existing) {
      clearTimeout(existing.timer);
    }
    const timer = setTimeout(
      () => {
        recheck_timers.delete(timer_key);
        void fire(workspace, scope);
      },
      Math.max(0, at - now())
    );
    timer.unref?.();
    recheck_timers.set(timer_key, { at, timer });
  }

  /**
   * @param {string} key
   * @returns {{ reason: string, at: number }|null}
   */
  function activeFailure(key) {
    const failure = failures.get(key);
    if (!failure) {
      return null;
    }
    if (now() - failure.at >= FAILURE_BACKOFF_MS) {
      failures.delete(key);
      return null;
    }
    return failure;
  }

  /**
   * @param {string} workspace
   * @param {WorkspaceState} state
   * @param {'append'|'replan'|'snapshot'} scope
   */
  function targetsOf(workspace, state, scope) {
    /** @type {Job[]} */
    const jobs = [];
    for (const { a, b, overlap } of state.pairs) {
      if (
        scope !== 'replan' &&
        !state.candidates.includes(a) &&
        !state.candidates.includes(b)
      ) {
        continue;
      }
      const material_a = state.materials.get(a);
      const material_b = state.materials.get(b);
      if (!material_a || !material_b) {
        continue;
      }
      const key = pairCacheKey(a, b, material_a.digest, material_b.digest);
      jobs.push({
        workspace,
        key,
        a,
        b,
        material_a,
        material_b,
        overlap: overlap || []
      });
    }
    for (const a of state.foundation_ids) {
      if (
        scope === 'snapshot' ||
        (scope === 'append' && !state.candidates.includes(a))
      ) {
        continue;
      }
      const material_a = state.materials.get(a);
      if (!material_a) {
        continue;
      }
      const key = foundationKey(a, material_a.digest);
      jobs.push({
        foundation: true,
        workspace,
        key,
        a,
        b: a,
        material_a,
        material_b: material_a,
        overlap: []
      });
    }
    return jobs;
  }

  /** @param {string} workspace
   * @param {string} key
   */
  function isRefreshPending(workspace, key) {
    for (const refresh of refreshes.get(workspace) || []) {
      if (refresh.pending.has(key)) {
        return true;
      }
    }
    return false;
  }

  /** @param {string} workspace
   * @param {Refresh} refresh
   */
  function forgetRefresh(workspace, refresh) {
    const requests = refreshes.get(workspace);
    if (requests?.delete(refresh) && requests.size === 0) {
      refreshes.delete(workspace);
    }
  }

  /** @param {string} workspace
   * @param {Refresh} refresh
   * @param {string} key
   * @param {'success'|'failed'|'changed'} result
   */
  function finishTarget(workspace, refresh, key, result) {
    if (!refresh.pending.delete(key)) {
      return;
    }
    const counts = refresh.counts;
    counts.done += 1;
    if (result !== 'success') {
      counts[result] += 1;
    }
    if (counts.done === counts.total) {
      forgetRefresh(workspace, refresh);
    }
    try {
      refresh.notify({ ...counts });
    } catch (err) {
      log('placement refresh callback failed for %s: %o', workspace, err);
    }
  }

  /** @param {Job} job
   * @param {'success'|'failed'|'changed'} result
   */
  function finishJob(job, result) {
    for (const refresh of refreshes.get(job.workspace) || []) {
      finishTarget(job.workspace, refresh, job.key, result);
    }
  }

  /** @param {string} workspace
   * @param {NonNullable<Job['scope']>} scope
   */
  function queueableJobs(workspace, scope) {
    const state = workspaces.get(workspace);
    if (!state) {
      return [];
    }
    /** @type {number|null} */
    let next_retry = null;
    const jobs = targetsOf(workspace, state, scope).filter((job) => {
      const key = workspaceJobKey(workspace, job.key);
      const failure = activeFailure(key);
      if (failure) {
        const at = failure.at + FAILURE_BACKOFF_MS;
        next_retry = next_retry === null ? at : Math.min(next_retry, at);
        return false;
      }
      if (outstanding.has(key)) {
        return false;
      }
      if (isRefreshPending(workspace, job.key)) {
        return true;
      }
      return job.foundation
        ? !pairCache.getFoundation(job.key)
        : !pairCache.get(
            job.a,
            job.b,
            job.material_a.digest,
            job.material_b.digest
          );
    });
    scheduleRecheck(workspace, next_retry, scope);
    return jobs;
  }

  /**
   * Queue uncached judgments for the latest projection.
   *
   * @param {string} workspace
   * @param {NonNullable<Job['scope']>} [scope]
   */
  async function fire(workspace, scope = 'snapshot') {
    let jobs = queueableJobs(workspace, scope);
    if (jobs.length === 0) {
      return;
    }
    if (client.keys.state() === 'missing') {
      scheduleRecheck(workspace, client.keys.recheckAt(), scope);
      return;
    }
    if (client.keys.state() !== 'present') {
      const key = await client.keys.get();
      if (key === null) {
        scheduleRecheck(workspace, client.keys.recheckAt(), scope);
        announce(workspace);
        return;
      }
      jobs = queueableJobs(workspace, scope);
    }
    for (const job of jobs) {
      const key = workspaceJobKey(workspace, job.key);
      outstanding.add(key);
      outstanding_by_workspace.set(
        workspace,
        (outstanding_by_workspace.get(workspace) || 0) + 1
      );
      job.scope = scope;
      job.generation = generations.get(key) || 0;
      queue.push(job);
    }
    announce(workspace);
    pump();
  }

  /**
   * An invalidated call can have a narrower scope than the refresh that
   * replaced it, especially when a candidate becomes a waiting row.
   *
   * @param {Job} job
   * @param {string} key - Workspace job key.
   */
  async function retryInvalidated(job, key) {
    const { workspace } = job;
    let scope = job.scope || 'snapshot';
    for (const refresh of refreshes.get(workspace) || []) {
      if (!refresh.pending.has(job.key)) {
        continue;
      }
      if (refresh.mode === 'replan') {
        scope = 'replan';
        break;
      }
      if (scope === 'snapshot') {
        scope = 'append';
      }
    }
    await fire(workspace, scope);
    if (outstanding.has(key)) {
      return;
    }
    const state = workspaces.get(workspace);
    for (const refresh of refreshes.get(workspace) || []) {
      if (refresh.pending.has(job.key)) {
        const eligible =
          state &&
          targetsOf(workspace, state, refresh.mode).some(
            (target) => target.key === job.key
          );
        finishTarget(
          workspace,
          refresh,
          job.key,
          eligible ? 'failed' : 'changed'
        );
      }
    }
  }

  function pump() {
    while (active < CONCURRENCY && queue.length > 0) {
      const job = /** @type {Job} */ (queue.shift());
      const key = workspaceJobKey(job.workspace, job.key);
      active += 1;
      void run(job, key).finally(() => {
        active -= 1;
        outstanding.delete(key);
        const left = (outstanding_by_workspace.get(job.workspace) || 1) - 1;
        if (left > 0) {
          outstanding_by_workspace.set(job.workspace, left);
        } else {
          outstanding_by_workspace.delete(job.workspace);
        }
        if (job.generation !== (generations.get(key) || 0)) {
          void retryInvalidated(job, key);
        }
        scheduleAnnounce(job.workspace);
        pump();
      });
    }
    if (active === 0 && queue.length === 0) {
      const waiters = idle_waiters;
      idle_waiters = [];
      for (const resolve of waiters) {
        resolve();
      }
    }
  }

  /**
   * @param {Job} job
   * @param {string} key
   */
  async function run(job, key) {
    if (job.generation !== (generations.get(key) || 0)) {
      return;
    }
    const started = now();
    if (job.foundation) {
      const result = await client.foundation(job.material_a.text).catch(() => ({
        ok: /** @type {const} */ (false),
        reason: 'connection_failed'
      }));
      if (job.generation !== (generations.get(key) || 0)) {
        return;
      }
      if (result.ok) {
        pairCache.setFoundation(job.key, result);
        failures.delete(key);
      } else {
        failures.set(key, { reason: result.reason, at: now() });
        scheduleRecheck(job.workspace, now() + FAILURE_BACKOFF_MS, job.scope);
      }
      finishJob(job, result.ok ? 'success' : 'failed');
      return;
    }
    /** @type {import('./jev-client.js').JevResult} */
    let result;
    try {
      result = await client.judge(
        pairState(
          job.a,
          job.material_a.text,
          job.b,
          job.material_b.text,
          job.overlap
        )
      );
    } catch {
      result = { ok: false, reason: 'connection_failed' };
    }
    if (job.generation !== (generations.get(key) || 0)) {
      return;
    }
    const ended = now();
    if (result.ok) {
      failures.delete(key);
      pairCache.set(
        job.a,
        job.b,
        job.material_a.digest,
        job.material_b.digest,
        {
          choice: result.choice,
          confidence: result.confidence,
          prefer_choice: result.prefer_choice,
          prefer_confidence: result.prefer_confidence,
          judged_at: ended
        }
      );
    } else {
      failures.set(key, { reason: result.reason, at: ended });
      scheduleRecheck(job.workspace, ended + FAILURE_BACKOFF_MS, job.scope);
    }
    finishJob(job, result.ok ? 'success' : 'failed');
    void callLog.append({
      at: new Date(ended).toISOString(),
      workspace: job.workspace,
      a: job.a,
      b: job.b,
      digest_a: job.material_a.digest,
      digest_b: job.material_b.digest,
      choice: result.ok ? result.choice : null,
      confidence: result.ok ? result.confidence : null,
      prefer_choice: result.ok ? result.prefer_choice : null,
      prefer_confidence: result.ok ? result.prefer_confidence : null,
      ms: ended - started,
      reason: result.ok ? null : result.reason
    });
  }

  /**
   * @param {string} workspace
   * @param {string} id
   * @param {Record<string, unknown>|undefined} row
   * @param {string[]|undefined} scope - The declared scope the placement
   * judgment reads for this bead.
   * @param {import('./material.js').SpecPart} shared
   * @returns {IssueMaterial|null|undefined} Undefined while the first spec
   * read is in flight, null for known missing material.
   */
  function materialOf(workspace, id, row, scope, shared) {
    const spec_path = row ? resolveSpecId(row).path : '';
    const spec =
      shared ?? (spec_path ? specSections.peek(workspace, spec_path) : null);
    if (spec?.state === 'miss' && typeof row?.description === 'string') {
      return undefined;
    }
    const spec_ref = spec && spec.state === 'hit' ? spec.value : spec?.state;
    let by_id = memo.get(workspace);
    if (!by_id) {
      by_id = new Map();
      memo.set(workspace, by_id);
    }
    const scope_key = Array.isArray(scope) ? JSON.stringify(scope) : '';
    const cached = by_id.get(id);
    if (
      cached &&
      cached.row === row &&
      cached.spec === spec_ref &&
      cached.scope_key === scope_key
    ) {
      return cached.material;
    }
    const material = issueMaterial(row, spec_path, spec, scope);
    by_id.set(id, { row, spec: spec_ref, scope_key, material });
    return material;
  }

  return {
    /**
     * The wire fields of one workspace from what is cached right now. With
     * `observe`, the projection also becomes the workspace's latest state and
     * a changed pair set arms the batch timer.
     *
     * @param {string} workspace
     * @param {ProjectInput} input
     * @param {{ observe: boolean }} mode
     * @returns {PlacementWire}
     */
    project(workspace, input, mode) {
      latest_inputs.set(workspace, input);
      /** @type {Map<string, IssueMaterial>} */
      const materials = new Map();
      /** @type {Record<string, string|null|undefined>} */
      const digests = {};
      const scopes = { ...input.scopes };
      const ids = new Set([...input.candidates, ...input.members]);
      for (const id of ids) {
        const row = input.rows?.get(id);
        const shared = row ? sharedPlacementSpec(workspace, row) : null;
        if (shared?.state === 'hit') {
          scopes[id] = shared.value.scope;
        }
        const material =
          input.rows === null
            ? undefined
            : materialOf(workspace, id, row, scopes[id], shared);
        digests[id] = material === null ? null : material?.digest;
        if (material) {
          materials.set(id, material);
        }
      }
      const by_id = memo.get(workspace);
      if (by_id) {
        for (const id of by_id.keys()) {
          if (!ids.has(id)) {
            by_id.delete(id);
          }
        }
      }
      const waiting = (input.waiting || input.members).filter((id) =>
        requested_waiting.get(workspace)?.has(id)
      );
      const foundation_ids = [
        ...new Set([...input.candidates, ...(input.waiting || input.members)])
      ].filter((id) => {
        const digest = digests[id];
        return (
          requested_foundation.get(workspace)?.has(id) ||
          (digest && isRefreshPending(workspace, foundationKey(id, digest)))
        );
      });
      const blocked_by = { ...input.blocked_by };
      for (const { blocker, blockee } of input.lane_edges) {
        blocked_by[blockee] = [...(blocked_by[blockee] || []), blocker];
      }
      const out = placementRelations({
        placement_strategy: input.placement_strategy,
        candidates: [...new Set([...input.candidates, ...waiting])],
        members: input.members,
        blocked_by,
        waits: input.waits,
        scopes,
        lane_edges: input.lane_edges,
        digests,
        key_state: client.keys.state(),
        isDirectory: scopeDirectoryTest(workspace),
        judgmentFor: (a, b, digest_a, digest_b) => {
          const entry = pairCache.get(a, b, digest_a, digest_b);
          if (entry) {
            return {
              kind: 'answer',
              choice: entry.choice,
              confidence: entry.confidence,
              prefer_choice: entry.prefer_choice,
              prefer_confidence: entry.prefer_confidence,
              judged_at: entry.judged_at
            };
          }
          const failure = activeFailure(
            workspaceJobKey(workspace, pairCacheKey(a, b, digest_a, digest_b))
          );
          return failure ? { kind: 'failed', reason: failure.reason } : null;
        }
      });
      if (mode.observe || refreshes.has(workspace)) {
        const pair_keys = out.jev_pairs.map(({ a, b }) =>
          pairCacheKey(
            a,
            b,
            /** @type {string} */ (digests[a]),
            /** @type {string} */ (digests[b])
          )
        );
        const foundation_keys = foundation_ids.flatMap((id) => {
          const digest = digests[id];
          return digest ? [foundationKey(id, digest)] : [];
        });
        const signature = [...pair_keys, ...foundation_keys].sort().join('\n');
        const previous = workspaces.get(workspace);
        const state = {
          foundation_ids,
          candidates: [...input.candidates],
          materials,
          pairs: out.jev_pairs,
          signature
        };
        workspaces.set(workspace, state);
        for (const refresh of refreshes.get(workspace) || []) {
          const eligible = new Set(
            targetsOf(workspace, state, refresh.mode).map((job) => job.key)
          );
          for (const key of refresh.pending) {
            if (!eligible.has(key)) {
              finishTarget(workspace, refresh, key, 'changed');
            }
          }
        }
        if (!previous || previous.signature !== signature) {
          const timer = batch_timers.get(workspace);
          if (timer !== undefined) {
            clearTimeout(timer);
          }
          const next = setTimeout(() => {
            batch_timers.delete(workspace);
            const scope = requested_waiting.get(workspace)?.size
              ? 'replan'
              : requested_foundation.get(workspace)?.size
                ? 'append'
                : 'snapshot';
            void fire(workspace, scope);
          }, BATCH_DELAY_MS);
          next.unref?.();
          batch_timers.set(workspace, next);
        }
      }
      return {
        placement_priority: Object.fromEntries(
          [...ids].flatMap((id) => {
            const level = input.rows?.get(id)?.priority;
            return typeof level === 'number' ? [[id, level]] : [];
          })
        ),
        placement_relations: out.relations,
        placement_status: Object.fromEntries(
          input.candidates.map((id) => [id, out.status[id]])
        ),
        placement_waiting_status: Object.fromEntries(
          waiting.map((id) => [id, out.status[id]])
        ),
        placement_foundation: [...materials]
          .filter(([id, material]) => {
            const entry = pairCache.getFoundation(
              foundationKey(id, material.digest)
            );
            return (
              entry?.choice === 'provides_foundation' &&
              entry.confidence >= ADOPT_CONFIDENCE
            );
          })
          .map(([id]) => id),
        placement_progress: out.progress
      };
    },

    /**
     * `↻ 다시 판정`: drop the cached answers and remembered failures naming
     * one of the workspace's current candidates, then queue those pairs again
     * at once.
     *
     * @param {string} workspace
     * @param {(counts: PlacementRefreshCounts) => void} [notify]
     */
    async rejudge(workspace, notify) {
      return this.preview(workspace, 'append', true, notify);
    },

    /**
     * @param {string} workspace
     * @param {'append'|'replan'} mode
     * @param {boolean} [refresh]
     * @param {(counts: PlacementRefreshCounts) => void} [notify]
     * @returns {Promise<{cleared: number, total?: number, reason?: PlacementRefreshReason}>}
     */
    async preview(workspace, mode, refresh = false, notify) {
      const track = refresh && notify;
      const input = latest_inputs.get(workspace);
      if (!input) {
        return track
          ? { cleared: 0, total: 0, reason: 'no_input' }
          : { cleared: 0 };
      }
      /** @param {ProjectInput} latest */
      const projectTargets = (latest) => {
        const waiting =
          mode === 'replan' ? latest.waiting || latest.members : [];
        if (mode === 'replan') {
          requested_waiting.set(workspace, new Set(waiting));
        }
        requested_foundation.set(
          workspace,
          new Set([...latest.candidates, ...waiting])
        );
        this.project(workspace, latest, { observe: true });
        const state = /** @type {WorkspaceState} */ (workspaces.get(workspace));
        return new Set(
          refresh ? targetsOf(workspace, state, mode).map((job) => job.key) : []
        );
      };
      let pending = projectTargets(input);
      if (track && pending.size > 0 && client.keys.state() !== 'present') {
        if ((await client.keys.get()) === null) {
          scheduleRecheck(workspace, client.keys.recheckAt(), mode);
          announce(workspace);
          return { cleared: 0, total: 0, reason: 'key_missing' };
        }
        pending = projectTargets(latest_inputs.get(workspace) || input);
      }
      const total = pending.size;
      if (track && total > 0) {
        const requests = refreshes.get(workspace) || new Set();
        requests.add({
          mode,
          pending,
          counts: { total, done: 0, failed: 0, changed: 0 },
          notify: track
        });
        refreshes.set(workspace, requests);
      }
      let cleared = 0;
      for (const cache_key of pending) {
        if (pairCache.forget(cache_key)) {
          cleared++;
        }
        const key = workspaceJobKey(workspace, cache_key);
        failures.delete(key);
        if (outstanding.has(key)) {
          generations.set(key, (generations.get(key) || 0) + 1);
        }
      }
      announce(workspace);
      await fire(workspace, mode);
      if (!track) {
        return { cleared };
      }
      return total > 0
        ? { cleared, total }
        : { cleared, total: 0, reason: 'empty' };
    },

    /**
     * Register a "placement material or answers changed" callback; the ws
     * layer wires it to the queue fanout.
     *
     * @param {(workspace: string) => void} listener
     * @returns {() => void} Unregister.
     */
    onFilled(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    /**
     * Resolve once no call is queued or running (tests).
     *
     * @returns {Promise<void>}
     */
    idle() {
      if (active === 0 && queue.length === 0) {
        return Promise.resolve();
      }
      return new Promise((resolve) => {
        idle_waiters.push(resolve);
      });
    }
  };
}

/**
 * The service with the real jev client, the state-directory cache and call
 * log, and the pinned-base spec reader.
 */
export function createDefaultPlacementService() {
  const pairCache = createPairCache({
    file: path.join(stateRootDir(), 'placement-pair-cache.json')
  });
  pairCache.load();
  return createPlacementService({
    client: createJevClient(),
    pairCache,
    specSections: createSpecSectionCache(),
    callLog: createCallLog({
      file: path.join(stateRootDir(), 'placement-calls.jsonl')
    })
  });
}

/**
 * The installed instance. Null until the server installs one at startup, so a
 * test that decorates a queue never reaches jev, `secrets-get` or the state
 * directory; with no service the decoration omits both wire fields.
 *
 * @type {ReturnType<typeof createPlacementService>|null}
 */
let INSTALLED = null;

/**
 * @returns {ReturnType<typeof createPlacementService>|null}
 */
export function placementService() {
  return INSTALLED;
}

/**
 * Install the process-wide service (server startup).
 *
 * @param {ReturnType<typeof createPlacementService>} [service]
 */
export function installPlacementService(service) {
  INSTALLED = service || createDefaultPlacementService();
  return INSTALLED;
}

/**
 * @param {ReturnType<typeof createPlacementService>|null} service
 */
export function __setPlacementServiceForTest(service) {
  INSTALLED = service;
}
