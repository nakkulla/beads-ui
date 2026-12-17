/**
 * @import { PlacementStatus, PlacementWire } from '../placement/wire.js'
 * @import { PlacementWarning } from '../../app/utils/placement/compute.js'
 */
import {
  bundlePayload,
  placePayload
} from '../../app/utils/placement/apply.js';
import {
  computePlacement,
  isLonePlace,
  registrationPlan,
  serialLaneNumber
} from '../../app/utils/placement/compute.js';
import { requestWorkspaceSnapshot } from '../workspace-snapshot-runtime.js';
import { log } from '../ws/context.js';
import {
  ensureRunnableCacheWired,
  stopDriverIfIdle
} from '../ws/monitor-handlers.js';
import { decorateQueue, laneMemberIds } from '../ws/worker-handlers.js';
import { getWorkerRuntime } from './runtime.js';

const DEMAND_MS = 120_000;

/**
 * Read only available material. No demand, scan, async refresh or retry
 * separates this choice from the synchronous write.
 *
 * @param {string} workspace
 * @param {import('./queue-store.js').Queue} snapshot
 * @param {string[]} chosen
 * @param {import('../placement/wire.js').PlacementStrategy} [strategy]
 */
export function automaticPlan(workspace, snapshot, chosen, strategy) {
  const selection = {
    chosen,
    display_order: chosen,
    placement_strategy: strategy
  };
  try {
    const queue = /** @type {any} */ (decorateQueue(workspace, snapshot, true));
    return registrationPlan({
      ...selection,
      queue,
      relations: queue.placement_relations,
      priority: Object.fromEntries(
        getWorkerRuntime()
          .runnableCache.runnablePeek(workspace)
          .filter((row) => typeof row.priority === 'number')
          .map((row) => [row.bead_id, Number(row.priority)])
      )
    });
  } catch (err) {
    log('placement material unavailable in %s: %o', workspace, err);
    return registrationPlan(
      { ...selection, queue: snapshot, relations: {} },
      'recommend_failed'
    );
  }
}

/**
 * @param {() => void} onExpire
 * @param {{ now?: () => number, schedule?: (fn: () => void, delay: number) => NodeJS.Timeout, cancel?: (timer: NodeJS.Timeout) => void }} [clock]
 */
export function createRecommendDemand(
  onExpire,
  {
    now = () => Date.now(),
    schedule = (fn, delay) => setTimeout(fn, delay),
    cancel = (timer) => clearTimeout(timer)
  } = {}
) {
  /** @type {Map<string, {started_at: number, timer: ReturnType<typeof setTimeout>}>} */
  const demands = new Map();
  return {
    /** @param {string} workspace */
    renew(workspace) {
      const existing = demands.get(workspace);
      if (existing) {
        cancel(existing.timer);
      }
      const started_at = existing ? existing.started_at : now();
      const timer = schedule(() => {
        demands.delete(workspace);
        onExpire();
      }, DEMAND_MS);
      timer.unref();
      demands.set(workspace, { started_at, timer });
      return { started_at, created: !existing };
    },
    /** @param {string} workspace */
    has(workspace) {
      return demands.has(workspace);
    },
    count() {
      return demands.size;
    }
  };
}

export const recommendDemand = createRecommendDemand(() => {
  stopDriverIfIdle();
  getWorkerRuntime().runnableCache.releaseObservationsIfIdle();
});

/** @typedef {PlacementStatus | {state: 'not_candidate'}} TargetStatus */

/**
 * @param {TargetStatus[]} statuses
 * @returns {TargetStatus}
 */
export function mergeTargetStatuses(statuses) {
  const blocking =
    statuses.find((status) => status.state === 'unavailable') ||
    statuses.find((status) => status.state === 'pending') ||
    statuses.find((status) => status.state === 'not_candidate');
  if (blocking) {
    return blocking;
  }
  if (statuses.every((status) => status.state === 'no_counterpart')) {
    return { state: 'no_counterpart' };
  }
  if (statuses.every((status) => status.state !== 'ready')) {
    return { state: 'fixed_only' };
  }
  return { state: 'ready' };
}

/**
 * @param {string} workspace
 * @param {string[]} bead_ids
 */
export function recommendPlacement(workspace, bead_ids) {
  /** @type {number|null} */
  let revision = null;
  try {
    const { queueStore, runnableCache } = getWorkerRuntime();
    const raw_queue = queueStore.snapshot(workspace);
    revision = raw_queue.revision;
    const demand = recommendDemand.renew(workspace);
    ensureRunnableCacheWired();
    if (demand.created || runnableCache.needsRefresh(workspace)) {
      void requestWorkspaceSnapshot(workspace, 'recommend').catch((err) => {
        log('recommend snapshot failed for %s: %o', workspace, err);
      });
      runnableCache.refresh(workspace);
    }
    const queue =
      /** @type {Record<string, unknown> & Partial<PlacementWire> & {revision: number}} */ (
        decorateQueue(workspace, raw_queue, true)
      );
    revision = queue.revision;
    const reply = { ok: true, revision };
    const statuses = queue.placement_status;
    if (!statuses) {
      return {
        ...reply,
        state: 'unavailable',
        reason: 'placement_service_missing'
      };
    }

    const placed = new Set(laneMemberIds(queue, true));
    const chosen = bead_ids.filter((id) => !placed.has(id));
    if (chosen.length === 0) {
      return { ...reply, state: 'already_placed' };
    }

    const { filled_at, in_flight } = runnableCache.fillState(workspace);
    /** @type {TargetStatus} */
    const missing =
      in_flight || filled_at === null || filled_at < demand.started_at
        ? { state: 'pending', reason: 'candidates_loading' }
        : { state: 'not_candidate' };
    const status = mergeTargetStatuses(
      chosen.map((id) => (Object.hasOwn(statuses, id) ? statuses[id] : missing))
    );
    if (status.state === 'not_candidate') {
      return { ...reply, state: status.state };
    }
    const { state, reason } = status;
    if (state === 'pending' || state === 'unavailable') {
      return { ...reply, state, ...(reason === undefined ? {} : { reason }) };
    }

    const candidates = Object.keys(statuses).sort();
    /** @type {Record<string, number>} */
    const priority = {};
    for (const row of runnableCache.runnablePeek(workspace)) {
      if (typeof row.priority === 'number') {
        priority[row.bead_id] = row.priority;
      }
    }
    const plan = computePlacement({
      policy: 'automatic',
      queue,
      relations: queue.placement_relations,
      display_order: candidates,
      priority,
      chosen,
      candidates
    });
    const [first] = plan.order;
    if (!first) {
      return {
        ...reply,
        state: 'unavailable',
        reason: 'no_placeable_candidate'
      };
    }
    if (serialLaneNumber(first.lane) > plan.configured_lane_count) {
      return { ...reply, state: 'unavailable', reason: 'lane_growth_needed' };
    }

    /** @type {Map<string|undefined, PlacementWarning>} */
    const warnings = new Map();
    for (const placement of plan.order) {
      if (placement.bundle !== first.bundle) {
        break;
      }
      for (const warning of placement.warnings) {
        if (warning.code === 'uncovered' && !warnings.has(warning.other)) {
          warnings.set(warning.other, warning);
        }
      }
    }
    const request = isLonePlace(first)
      ? { endpoint: '/place', body: placePayload(first, revision, workspace) }
      : {
          endpoint: '/place-bundle',
          body: bundlePayload(first, revision, workspace)
        };
    const sent = new Set(first.bundle_steps.map(({ id }) => id));
    const merge_risks = (plan.merge_risks || [])
      .filter(
        ({ a, b }) =>
          (sent.has(a) && placed.has(b)) || (sent.has(b) && placed.has(a))
      )
      .map(({ a, b, paths }) => ({ a, b, paths }));
    return {
      ...reply,
      state,
      placement_strategy: plan.placement_strategy,
      merge_risks,
      request,
      ...(warnings.size === 0 ? {} : { warnings: [...warnings.values()] })
    };
  } catch (err) {
    log('placement recommendation failed for %s: %o', workspace, err);
    return {
      ok: true,
      revision,
      state: 'unavailable',
      reason: 'recommend_failed'
    };
  }
}
