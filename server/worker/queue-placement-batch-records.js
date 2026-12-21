/**
 * @import {Queue} from './queue-store.js'
 * @import {Position} from '../../app/utils/placement/apply.js'
 * @import {PlacementStrategy} from '../placement/wire.js'
 * @typedef {{ids:string[],preview_lane:string}} Group
 * @typedef {{version:1,root_dir:string,batch_id:string,issued_at:number,expected_revision:number,saved_strategy:PlacementStrategy,placement_strategy:PlacementStrategy}} Identity
 * @typedef {Identity & ({mode:'append',groups:Group[]}|{mode:'replan',chosen:string[],unchecked:string[],display_order:string[],layout:Record<string,string[]>,pins:Record<string,{lane:string,index:number}>})} Selection
 * @typedef {{id:string,state:'placed'|'reused'|'moved'|'unchanged'|'rejected'|'processing'|'checking',position?:Position,reason?:string}} Item
 * @typedef {{ids:string[],attempts:number,items?:Item[]}} Unit
 * @typedef {{input:Selection,units:Unit[],strategy_saved:boolean,completed_at?:number}} Receipt
 * @typedef {{records:Receipt[],deferring:string[],invalid_through?:Record<string,number>}} Journal
 */
import { registeredPosition } from '../../app/utils/placement/apply.js';
import { isPlacementStrategy } from '../placement/wire.js';
import { actionFacts, actionKeys, targetKeys } from './queue-actions.js';

export const ACCEPT_MS = 86400000;
export const CHECK_LIMIT = 3;

/** @param {any} value */
function object(value) {
  return value && typeof value === 'object' && !Array.isArray(value);
}

/** @param {any} values */
function ids(values) {
  return (
    Array.isArray(values) &&
    new Set(values).size === values.length &&
    values.every(
      (id) =>
        typeof id === 'string' &&
        /^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(id) &&
        !Object.hasOwn(Object.prototype, id)
    )
  );
}

/** @param {unknown} value */
function lane(value) {
  return typeof value === 'string' && /^(parallel|s[1-5])$/.test(value);
}

/** @param {any} p */
export function validBatchIdentity(p) {
  return (
    object(p) &&
    p.version === 1 &&
    typeof p.root_dir === 'string' &&
    typeof p.batch_id === 'string' &&
    /^[a-zA-Z0-9_-]{8,128}$/.test(p.batch_id) &&
    Number.isSafeInteger(p.issued_at) &&
    p.issued_at > 0
  );
}

/** @param {any} p
 * @returns {p is Selection} */
export function validBatch(p) {
  if (
    !validBatchIdentity(p) ||
    !Number.isSafeInteger(p.expected_revision) ||
    p.expected_revision < 0 ||
    !isPlacementStrategy(p.placement_strategy) ||
    !isPlacementStrategy(p.saved_strategy)
  ) {
    return false;
  }
  const common = [
    'version',
    'root_dir',
    'batch_id',
    'issued_at',
    'expected_revision',
    'mode',
    'placement_strategy',
    'saved_strategy'
  ];
  if (p.mode === 'append') {
    return (
      Object.keys(p).every((k) => common.includes(k) || k === 'groups') &&
      Array.isArray(p.groups) &&
      p.groups.length > 0 &&
      p.groups.every(
        (/** @type {Group} */ g) =>
          object(g) &&
          Object.keys(g).length === 2 &&
          lane(g.preview_lane) &&
          ids(g.ids) &&
          g.ids.length > 0
      ) &&
      ids(p.groups.flatMap((/** @type {Group} */ g) => g.ids))
    );
  }
  return (
    p.mode === 'replan' &&
    Object.keys(p).every(
      (k) =>
        common.includes(k) ||
        ['chosen', 'unchecked', 'display_order', 'layout', 'pins'].includes(k)
    ) &&
    ids(p.chosen) &&
    ids(p.unchecked) &&
    ids(p.display_order) &&
    object(p.layout) &&
    object(p.pins) &&
    Object.entries(p.layout).every(([k, v]) => lane(k) && ids(v)) &&
    ids(Object.values(p.layout).flat()) &&
    ids(Object.keys(p.pins)) &&
    Object.values(p.pins).every(
      (pin) =>
        object(pin) &&
        lane(pin.lane) &&
        Number.isSafeInteger(pin.index) &&
        pin.index >= 0
    )
  );
}

/** @param {Selection} input */
export function batchGroups(input) {
  if (input.mode === 'append') {
    return input.groups.map((g) => g.ids);
  }
  const excluded = new Set(input.unchecked);
  return [
    Object.values(input.layout)
      .flat()
      .filter((id) => !excluded.has(id))
  ];
}

/** @param {any} value
 * @returns {Journal|null} */
export function readBatchJournal(value) {
  if (
    !object(value) ||
    (value.invalid_through !== undefined &&
      (!object(value.invalid_through) ||
        !ids(Object.keys(value.invalid_through)) ||
        !Object.values(value.invalid_through).every(Number.isSafeInteger))) ||
    !ids(value.deferring) ||
    !Array.isArray(value.records)
  ) {
    return null;
  }
  const seen = new Set();
  for (const record of value.records) {
    if (
      !validBatch(record?.input) ||
      seen.has(record.input.batch_id) ||
      typeof record.strategy_saved !== 'boolean' ||
      !Array.isArray(record.units)
    ) {
      return null;
    }
    seen.add(record.input.batch_id);
    const groups = batchGroups(record.input);
    if (record.units.length !== groups.length) {
      return null;
    }
    let done = true;
    for (const [i, unit] of record.units.entries()) {
      if (
        !unit ||
        !Number.isSafeInteger(unit.attempts) ||
        unit.attempts < 0 ||
        unit.attempts > CHECK_LIMIT ||
        JSON.stringify(unit.ids) !== JSON.stringify(groups[i])
      ) {
        return null;
      }
      if (unit.items === undefined) {
        done = false;
      } else if (
        !Array.isArray(unit.items) ||
        unit.items.length !== unit.ids.length ||
        unit.items.some(
          (/** @type {Item} */ item, /** @type {number} */ index) =>
            !item ||
            item.id !== unit.ids[index] ||
            !['placed', 'reused', 'moved', 'unchanged', 'rejected'].includes(
              item.state
            )
        )
      ) {
        return null;
      }
    }
    if (
      done
        ? !Number.isSafeInteger(record.completed_at)
        : record.completed_at !== undefined
    ) {
      return null;
    }
  }
  return value;
}

/** @param {Queue} queue
 * @param {Selection} input
 * @param {Unit} unit */
export function batchKeys(queue, input, unit) {
  return input.mode === 'replan'
    ? actionKeys(queue, 'worker-queue-replan', input)
    : [
        'placement_strategy',
        'serial_lane_count',
        ...unit.ids.flatMap(targetKeys)
      ];
}

/** @param {Receipt} record
 * @param {Unit} unit
 * @param {Item[]} items */
export function settleBatchUnit(record, unit, items) {
  unit.items = items;
  if (record.units.every((u) => u.items)) {
    record.completed_at = Date.now();
  }
}

/** @param {Receipt} record
 * @param {Unit} unit
 * @param {string} reason
 * @param {Queue} [queue] */
export function rejectBatchUnit(record, unit, reason, queue) {
  settleBatchUnit(
    record,
    unit,
    unit.ids.map((id) => {
      const position =
        queue &&
        record.input.mode === 'append' &&
        registeredPosition(queue, id);
      return position
        ? { id, state: 'reused', position }
        : { id, state: 'rejected', reason };
    })
  );
}

/** @param {Queue} queue
 * @param {string} id
 * @param {string} reason */
export function cancelBatchTarget(queue, id, reason) {
  let changed = false;
  for (const record of queue.placement_batches?.records || []) {
    for (const unit of record.units) {
      if (!unit.items && unit.ids.includes(id)) {
        rejectBatchUnit(record, unit, reason);
        changed = true;
      }
    }
  }
  return changed;
}

/**
 * Compare the same action facts as the click guard, while the queue mutation
 * and the invalidation can still be committed by one rename.
 *
 * @param {Queue} before
 * @param {Queue} after */
export function reconcileBatchChanges(before, after) {
  const pending = after.placement_batches?.records.filter(
    (r) => !r.completed_at
  );
  if (!pending?.length) {
    return;
  }
  const previous = actionFacts(before);
  const next = actionFacts(after);
  for (const record of pending) {
    const prior = before.placement_batches?.records.find(
      (r) => r.input.batch_id === record.input.batch_id
    );
    const own_strategy = record.strategy_saved && !prior?.strategy_saved;
    for (const unit of record.units) {
      if (unit.items) {
        continue;
      }
      // Only the newly seated member may wait for reuse at settlement.
      // A withdrawal or strategy change in the same unit still invalidates it.
      const arrivals = new Set(
        record.input.mode === 'append'
          ? unit.ids.flatMap((id) => {
              const seat = registeredPosition(after, id);
              if (!seat || registeredPosition(before, id)) {
                return [];
              }
              const field =
                seat.state === 'running'
                  ? 'attempts'
                  : seat.state === 'pr_wait'
                    ? 'pr'
                    : 'member';
              return [field + ':' + id];
            })
          : []
      );
      if (
        batchKeys(before, record.input, unit).some(
          (k) =>
            !(own_strategy && k === 'placement_strategy') &&
            !arrivals.has(k) &&
            previous.get(k) !== next.get(k)
        )
      ) {
        rejectBatchUnit(record, unit, 'selection_changed', after);
      }
    }
  }
}
