/**
 * @import {Selection,Receipt,Unit,Item,Journal} from './queue-placement-batch-records.js'
 * @import {Queue,QueueOpResult} from './queue-store.js'
 * @import {AdmissionResult} from './admission.js'
 * @import {Position} from '../../app/utils/placement/apply.js'
 * @typedef {ReturnType<typeof getWorkerRuntime>['queueStore']} Store
 * @typedef {{store:Store,root:string,batch_id:string,index:number,attempt:number}} Turn
 */
import { canonicalJson } from '../../app/data/keyed-patch.js';
import { waitingLayout } from '../../app/utils/placement/compute.js';
import { debug } from '../logging.js';
import { writePrerequisites } from '../placement/prerequisites.js';
import {
  batchReplanDrops,
  checkedBatchReplan,
  fanout,
  laneBlocksEdges
} from '../ws/worker-handlers.js';
import { checkWorkerQueueAdmission, tickWorkerQueue } from './attach.js';
import { beadDeferLockKey } from './bead-defer.js';
import { ADMISSION_LOOKUP_FAILURES } from './queue-place.js';
import {
  ACCEPT_MS,
  CHECK_LIMIT,
  batchGroups,
  batchKeys,
  rejectBatchUnit,
  settleBatchUnit,
  validBatch,
  validBatchIdentity
} from './queue-placement-batch-records.js';
import {
  actualPositions,
  registeredPosition,
  registrationEdges,
  registrationRefusal,
  registrationSeats,
  replanChanges,
  replanPositions,
  validReplanSelection
} from './queue-registration.js';
import { getWorkerRuntime } from './runtime.js';
import {
  readSpecAuthoringIssue,
  specAuthoringRoots
} from './spec-authoring.js';

const log = debug('worker:placement-batch');
// The deadline counts the wait for a bd lane and a process slot, not only the
// read itself, so it has to hold under a loaded host.
const CHECK_MS = 30000;
/** @type {WeakMap<Store,Map<string,Promise<void>>>} */
const processors = new WeakMap();

/** @param {Receipt} record */
function project(record) {
  const { batch_id, issued_at } = record.input;
  return {
    batch_id,
    issued_at,
    state: record.completed_at ? 'done' : 'accepted',
    strategy_saved: record.strategy_saved,
    items: record.units.flatMap(
      (unit) =>
        unit.items || unit.ids.map((id) => ({ id, state: 'processing' }))
    )
  };
}

/** @param {Store} store
 * @param {string} root
 * @param {Selection} input */
function accept(store, root, input) {
  const queue = store.snapshot(root, { strict: true });
  /** @type {Receipt} */
  const record = {
    input,
    strategy_saved: false,
    units: batchGroups(input).map((ids) => ({ ids, attempts: 0 }))
  };
  for (const unit of record.units) {
    if (
      input.expected_revision > queue.revision ||
      input.saved_strategy !== queue.placement_strategy ||
      !store.actionRevisionMatches(
        root,
        input.expected_revision,
        batchKeys(queue, input, unit)
      ) ||
      unit.ids.some(
        (id) =>
          input.expected_revision <=
            (queue.followup_invalid_through[id] ?? -1) ||
          input.expected_revision <=
            (queue.placement_batches?.invalid_through?.[id] ?? -1) ||
          queue.followup_requests[id]?.state === 'pending'
      )
    ) {
      rejectBatchUnit(record, unit, 'selection_changed', queue);
    } else if (input.mode === 'replan' && !validReplanSelection(queue, input)) {
      rejectBatchUnit(record, unit, 'layout_changed');
    } else if (
      input.mode === 'append' &&
      unit.ids.some((id) => registeredPosition(queue, id))
    ) {
      rejectBatchUnit(record, unit, 'bundle_changed', queue);
    }
  }
  store.editPlacementBatches(root, (journal) => {
    journal.records = journal.records.filter(
      (r) =>
        !r.completed_at ||
        Date.now() <= Math.max(r.input.issued_at, r.completed_at) + ACCEPT_MS
    );
    journal.records.push(record);
    return true;
  });
  if (!record.completed_at) {
    queueMicrotask(() => {
      void recoverPlacementBatches(root).catch((error) =>
        log('placement recovery failed for %s: %o', root, error)
      );
    });
  }
  return project(record);
}

/** @param {string} root
 * @param {any} p
 * @param {boolean} submit */
export function placementBatchRequest(root, p, submit) {
  const server_time = Date.now();
  const reply = { version: 1, root_dir: root, server_time };
  const latest = !submit && p.batch_id === undefined;
  if (
    p.version !== 1 ||
    (!latest && !validBatchIdentity(p)) ||
    (submit && !validBatch(p)) ||
    p.issued_at > server_time
  ) {
    return { code: 'bad_request' };
  }
  try {
    const store = getWorkerRuntime().queueStore;
    const journal = store.snapshot(root, { strict: true }).placement_batches;
    if (journal === null) {
      return { ...reply, state: 'unknown' };
    }
    const records = journal?.records || [];
    const prior = latest
      ? records.find((r) => !r.completed_at) || records.at(-1)
      : records.find((r) => r.input.batch_id === p.batch_id);
    if (prior) {
      if (prior.input.root_dir !== root) {
        return { ...reply, state: 'unknown' };
      }
      if (
        !latest &&
        (p.issued_at !== prior.input.issued_at ||
          (submit && canonicalJson(prior.input) !== canonicalJson(p)))
      ) {
        return { code: 'batch_conflict' };
      }
      return { ...reply, ...project(prior) };
    }
    if (latest) {
      return { ...reply, state: 'none' };
    }
    const identity = { ...reply, batch_id: p.batch_id, issued_at: p.issued_at };
    if (p.issued_at + ACCEPT_MS <= server_time) {
      return { ...identity, state: 'expired' };
    }
    return submit
      ? { ...reply, ...accept(store, root, p) }
      : { ...identity, state: 'absent' };
  } catch (error) {
    log('placement request for %s failed: %o', root, error);
    return { ...reply, state: 'unknown' };
  }
}

/** @param {string} root
 * @param {string} id
 * @param {'pending'|'failed'|'deferred'|'unknown'} outcome */
export function noteBatchDefer(root, id, outcome) {
  const store = getWorkerRuntime().queueStore;
  const { placement_batches: journal, revision } = store.snapshot(root);
  const invalidate = outcome === 'deferred' || outcome === 'unknown';
  if (
    journal === null ||
    !root ||
    Object.hasOwn(Object.prototype, id) ||
    !/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(id) ||
    (!invalidate &&
      !journal?.deferring.includes(id) &&
      !journal?.records.some((record) =>
        record.units.some((u) => !u.items && u.ids.includes(id))
      ))
  ) {
    return;
  }
  store.editPlacementBatches(
    root,
    (draft) => {
      draft.deferring = draft.deferring.filter((value) => value !== id);
      if (outcome === 'pending') {
        draft.deferring.push(id);
      } else if (invalidate) {
        // A delayed first send can arrive after defer and revival. A fresh
        // preview is required even if neither operation moved a waiting seat.
        draft.invalid_through = Object.fromEntries(
          Object.entries(draft.invalid_through || {}).filter(
            ([, at]) => at >= revision - 1023
          )
        );
        draft.invalid_through[id] = revision;
        for (const record of draft.records) {
          for (const unit of record.units) {
            if (!unit.items && unit.ids.includes(id)) {
              rejectBatchUnit(
                record,
                unit,
                outcome === 'deferred' ? 'deferred' : 'defer_unknown'
              );
            }
          }
        }
      }
      return true;
    },
    invalidate
  );
}

/** @param {Turn} turn
 * @param {Journal|null|undefined} journal */
function current(turn, journal) {
  const record = journal?.records.find(
    (entry) => entry.input.batch_id === turn.batch_id
  );
  const unit = record?.units[turn.index];
  if (
    !record ||
    !unit ||
    unit.items ||
    unit.attempts !== turn.attempt ||
    turn.store !== getWorkerRuntime().queueStore
  ) {
    return null;
  }
  return { record, unit };
}

/** @param {Turn} turn
 * @param {(record:Receipt,unit:Unit)=>void} update */
function edit(turn, update) {
  return turn.store.editPlacementBatches(turn.root, (journal) => {
    const state = current(turn, journal);
    if (!state) {
      return false;
    }
    update(state.record, state.unit);
    return true;
  });
}

/** @param {Turn} turn
 * @param {string} reason */
function reject(turn, reason) {
  edit(turn, (r, u) => rejectBatchUnit(r, u, reason));
}

/** @param {string|undefined} reason */
function retryable(reason) {
  return (
    reason === 'check_timeout' || ADMISSION_LOOKUP_FAILURES.has(reason || '')
  );
}

/**
 * One turn's admission reads. A read that outlives an attempt stays open, so
 * the next attempt waits for it instead of queueing the same read again
 * behind it. A passed or declined read is kept, a failed lookup is read again.
 *
 * @param {string} root
 * @returns {(id:string)=>Promise<AdmissionResult>} */
function admissionReads(root) {
  /** @type {Map<string,{read:Promise<AdmissionResult>,started:number}>} */
  const open = new Map();
  return async (id) => {
    let entry = open.get(id);
    if (!entry) {
      /** @type {Promise<AdmissionResult>} */
      const read = (async () => checkWorkerQueueAdmission(root, id, true))()
        .catch(() => ({
          ok: false,
          reason: /** @type {const} */ ('git_error')
        }))
        .then((admission) => {
          if (!admission.ok && retryable(admission.reason)) {
            open.delete(id);
          }
          return admission;
        });
      entry = { read, started: Date.now() };
      open.set(id, entry);
    }
    const { read, started } = entry;
    /** @type {ReturnType<typeof setTimeout>|undefined} */
    let timer;
    try {
      /** @type {Promise<AdmissionResult>} */
      const timeout = new Promise((resolve) => {
        timer = setTimeout(() => {
          // Unconditional: the shared server runs without DEBUG, and this
          // line is the only record of how slow a refused read was.
          console.warn(
            `placement admission read for ${root}/${id} still open after ${Date.now() - started}ms`
          );
          resolve({ ok: false, reason: 'check_timeout' });
        }, CHECK_MS);
      });
      return await Promise.race([read, timeout]);
    } finally {
      clearTimeout(timer);
    }
  };
}

/**
 * Reserve each attempt before starting any reads. Only a failed read
 * can use another attempt. A completed or superseded turn cannot write.
 *
 * @param {Turn} turn
 * @param {string[]} ids */
async function inspect(turn, ids) {
  const before = turn.store.snapshot(turn.root, { strict: true });
  const state = current(turn, before.placement_batches);
  if (!state) {
    return null;
  }
  const { input } = state.record;
  const checked =
    input.mode === 'append'
      ? new Set(ids)
      : replanChanges(waitingLayout(before), input);
  const check = admissionReads(turn.root);
  while (turn.attempt < CHECK_LIMIT) {
    if (
      !edit(turn, (_, unit) => {
        unit.attempts++;
      })
    ) {
      return null;
    }
    turn.attempt++;
    /** @type {AdmissionResult[]} */
    const checks = await Promise.all(
      ids.map((id) => (checked.has(id) ? check(id) : { ok: true }))
    );
    const declined = checks.find((a) => !a.ok && !retryable(a.reason));
    // A decline refuses an append group whole. A replan only leaves that bead
    // out, so the failed reads of the others still get their attempts.
    if (
      (declined && input.mode === 'append') ||
      !checks.some((a) => !a.ok && retryable(a.reason)) ||
      turn.attempt === CHECK_LIMIT
    ) {
      return checks;
    }
  }
  reject(turn, 'check_limit');
  return null;
}

/** @param {Turn} turn
 * @param {Queue} queue
 * @param {Selection} input
 * @param {string[]} ids
 * @param {AdmissionResult[]} admissions
 * @param {{blocker:string,blockee:string}[]} waits */
function commit(turn, queue, input, ids, admissions, waits) {
  const { root, store } = turn;
  if (
    input.mode === 'append' &&
    ids.some((id) => registeredPosition(queue, id))
  ) {
    edit(turn, (r, u) => rejectBatchUnit(r, u, 'bundle_changed', queue));
    return;
  }
  // A decline ends the checks at once, so it is the cause even when a slower
  // read of an earlier bead only timed out.
  const declined = admissions.findIndex((a) => !a.ok && !retryable(a.reason));
  const given = declined === -1 ? admissions.findIndex((a) => !a.ok) : declined;
  if (input.mode === 'append' && given !== -1) {
    const reason = admissions[given].reason || 'git_error';
    edit(turn, (r, u) =>
      settleBatchUnit(
        r,
        u,
        ids.map((id, i) => ({
          id,
          state: 'rejected',
          // A bead that failed its own read keeps its own reason.
          reason: admissions[i].ok
            ? ids[given] + ' · ' + reason
            : admissions[i].reason || 'git_error'
        }))
      )
    );
    return;
  }
  /** @type {Set<string>} */
  let changed = new Set();
  /** @type {Map<string,string>} */
  let dropped = new Map();
  if (input.mode === 'append') {
    for (const [i, id] of ids.entries()) {
      const refusal = registrationRefusal(admissions[i], id);
      if (refusal) {
        reject(turn, refusal);
        return;
      }
    }
  } else {
    if (!validReplanSelection(queue, input)) {
      reject(turn, 'layout_changed');
      return;
    }
    changed = replanChanges(waitingLayout(queue), input);
    dropped = batchReplanDrops(
      root,
      queue,
      input,
      changed,
      new Map(ids.map((id, i) => [id, admissions[i]]))
    );
  }
  /** @param {string} id
   * @returns {Item} */
  const untouched = (id) => {
    const reason = dropped.get(id);
    return reason
      ? { id, state: 'rejected', reason }
      : {
          id,
          state: 'unchanged',
          position: registeredPosition(queue, id) || undefined
        };
  };
  // Nothing passed, so not even the strategy is saved (UI-rj2g).
  if (dropped.size && dropped.size === changed.size) {
    edit(turn, (r, u) => settleBatchUnit(r, u, ids.map(untouched)));
    return;
  }
  const added = (input.mode === 'append' ? ids : input.chosen).filter(
    (id) => !dropped.has(id)
  );
  const edges = ids.flatMap((id, i) =>
    dropped.has(id) ? [] : registrationEdges(id, admissions[i])
  );
  const stale = ids.filter(
    (id, i) => admissions[i].stale && added.includes(id)
  );
  const placement_strategy =
    input.placement_strategy === queue.placement_strategy
      ? undefined
      : input.placement_strategy;
  const expected_revision = queue.revision;
  /** @param {Queue} next
   * @param {Position[]} positions */
  function finish(next, positions) {
    const state = current(turn, next.placement_batches);
    if (!state) {
      return false;
    }
    if (placement_strategy) {
      state.record.strategy_saved = true;
    }
    for (const id of added) {
      if (stale.includes(id)) {
        next.admission[id] = {
          reason: 'spec_review_stale',
          stale: true,
          at: Date.now()
        };
      } else {
        delete next.admission[id];
      }
    }
    /** @type {Item[]} */
    const items = ids.map((id) => {
      if (dropped.has(id)) {
        return untouched(id);
      }
      const before = registeredPosition(queue, id);
      const position =
        positions.find((p) => p.bead_id === id) || registeredPosition(next, id);
      if (!position) {
        throw new Error('placement_position_missing');
      }
      const moved =
        before &&
        (before.index !== position.index || before.lane !== position.lane);
      return {
        id,
        state: !before ? 'placed' : moved ? 'moved' : 'unchanged',
        position
      };
    });
    settleBatchUnit(state.record, state.unit, items);
    return true;
  }
  /** @type {QueueOpResult} */
  let result;
  let wake = true;
  if (input.mode === 'append') {
    // Monitor groups use each member's admission. Only an explicit REST
    // shared_request requires all members to share a specification.
    const seat = registrationSeats(root, queue, ids, {
      expected_revision,
      placement_strategy,
      waits
    });
    if ('error' in seat) {
      reject(turn, seat.error);
      return;
    }
    const { lane, index, positions } = seat;
    const options = {
      expected_revision,
      lane,
      auto_position: true,
      placement_strategy,
      blocks_edges: [...laneBlocksEdges(root, queue, lane, ids), ...edges],
      waits,
      finishBatch: (/** @type {Queue} */ next) =>
        finish(next, actualPositions(next, positions))
    };
    result =
      ids.length === 1
        ? store.place(root, {
            ...options,
            bead_id: ids[0],
            index,
            request_origin: { source: 'ui_placement' }
          })
        : store.placeBundle(root, {
            ...options,
            binds: [],
            steps: ids.map((bead_id, i) => ({ bead_id, index: index + i }))
          });
  } else {
    const plan = checkedBatchReplan(
      root,
      queue,
      input,
      changed,
      dropped,
      edges,
      waits
    );
    if (!plan) {
      reject(turn, 'layout_changed');
      return;
    }
    const layout = /** @type {Record<string,string[]>} */ (plan.layout);
    const finishBatch = (/** @type {Queue} */ next) =>
      finish(next, replanPositions(next, plan));
    if (canonicalJson(waitingLayout(queue)) === canonicalJson(layout)) {
      wake = false;
      if (!placement_strategy) {
        edit(turn, (r, u) => settleBatchUnit(r, u, ids.map(untouched)));
        return;
      }
      result = store.setPlacementStrategy(root, {
        expected_revision,
        placement_strategy,
        finishBatch
      });
    } else {
      result = store.replan(root, {
        expected_revision,
        placement_strategy,
        layout,
        pins: plan.pins || {},
        added: plan.added || [],
        stale,
        waits,
        finishBatch
      });
    }
  }
  if (!result.ok) {
    reject(turn, result.reason || 'selection_changed');
    return;
  }
  try {
    fanout(root, result.queue);
  } catch (error) {
    log('batch fanout failed: %o', error);
  }
  if (wake) {
    void tickWorkerQueue(root).catch((error) =>
      log('batch tick failed: %o', error)
    );
  }
}

/** @param {Turn} turn
 * @param {Receipt} record
 * @param {Unit} unit
 * @param {Promise<void>[]} prior */
async function runUnit(turn, record, unit, prior) {
  const { root, store, index } = turn;
  const { input } = record;
  const admissions = await inspect(turn, unit.ids);
  if (!admissions) {
    return;
  }
  const groups = input.mode === 'append' ? input.groups : [];
  const blockers = new Set(
    unit.ids.flatMap((id, i) =>
      registrationEdges(id, admissions[i]).map((edge) => edge.blocker)
    )
  );
  if (admissions.every((a) => a.ok)) {
    const pending = store.snapshot(root, { strict: true });
    const state = current(turn, pending.placement_batches);
    if (!state) {
      return;
    }
    /** @param {string[]} ids */
    const destination = (ids) => {
      const selection = registrationSeats(root, pending, ids, {
        expected_revision: pending.revision,
        placement_strategy: input.placement_strategy
      });
      return 'error' in selection ? null : selection.lane;
    };
    /** @type {string|null|undefined} */
    let lane;
    await Promise.all(
      prior.filter((_, j) => {
        if (state.record.units[j].items) {
          return false;
        }
        if (
          groups[j].preview_lane === groups[index].preview_lane ||
          groups[j].ids.some((id) => blockers.has(id))
        ) {
          return true;
        }
        // Two different previews can both fall back to the parallel tail.
        lane ??= destination(unit.ids);
        return lane === destination(groups[j].ids);
      })
    );
  }
  /** @type {Array<()=>void>} */
  const releases = [];
  try {
    for (const id of [...unit.ids].sort()) {
      releases.push(
        await getWorkerRuntime().locks.acquire(beadDeferLockKey(root, id))
      );
    }
    const prerequisites = writePrerequisites(
      root,
      input.mode === 'replan' ? Object.values(input.layout).flat() : unit.ids,
      null
    );
    while (prerequisites.now() === null && (await prerequisites.read())) {
      // Ask again: a bead may have joined a chain meanwhile.
    }
    const queue = store.snapshot(root, { strict: true });
    if (!current(turn, queue.placement_batches)) {
      return;
    }
    for (const id of unit.ids) {
      if (queue.placement_batches?.deferring.includes(id)) {
        const issue = await readSpecAuthoringIssue(root, id);
        noteBatchDefer(
          root,
          id,
          issue?.status === 'deferred' ? 'deferred' : 'unknown'
        );
        return;
      }
    }
    if (!specAuthoringRoots().includes(root) || input.root_dir !== root) {
      reject(turn, 'workspace_unavailable');
      return;
    }
    const waits = prerequisites.now();
    if (waits === null) {
      reject(turn, 'selection_changed');
      return;
    }
    commit(turn, queue, input, unit.ids, admissions, waits);
  } finally {
    releases.reverse().forEach((release) => release());
  }
}

/** @param {Store} store
 * @param {string} root
 * @param {Receipt} record */
async function processRecord(store, root, record) {
  /** @type {Promise<void>[]} */
  const jobs = [];
  for (const [index, unit] of record.units.entries()) {
    const turn = {
      store,
      root,
      batch_id: record.input.batch_id,
      index,
      attempt: unit.attempts
    };
    jobs.push(
      unit.items
        ? Promise.resolve()
        : runUnit(turn, record, unit, [...jobs]).catch((error) => {
            log('placement unit failed for %s: %o', root, error);
            try {
              reject(turn, 'storage_failed');
            } catch {
              // Leave the persisted reservation for the next recovery pass.
            }
          })
    );
  }
  await Promise.all(jobs);
}

/** @param {string} root */
export async function recoverPlacementBatches(root) {
  const store = getWorkerRuntime().queueStore;
  let active = processors.get(store);
  if (!active) {
    active = new Map();
    processors.set(store, active);
  }
  const owners = active;
  const journal = store.snapshot(root, { strict: true }).placement_batches;
  if (!journal?.records.some((record) => !record.completed_at)) {
    return;
  }
  if (!specAuthoringRoots().includes(root)) {
    return;
  }
  await Promise.all(
    (journal?.records || [])
      .filter((r) => !r.completed_at)
      .map((record) => {
        const key = JSON.stringify([root, record.input.batch_id]);
        let task = owners.get(key);
        if (!task) {
          task = processRecord(store, root, record).finally(() =>
            owners.delete(key)
          );
          owners.set(key, task);
        }
        return task;
      })
  );
}
