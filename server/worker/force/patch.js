/**
 * The escape hatch of the exit table (worker-force-api spec §3 `patch`): one
 * path of the queue gets a new value, checked by the queue's own normalizer
 * and written together with its ledger entry.
 *
 * @import { Queue } from '../queue-store.js'
 * @import { ForceContext } from './handler.js'
 * @import { ForcePatchEntry } from './records.js'
 * @import { ForceRun } from './run.js'
 */
import { isDeepStrictEqual } from 'node:util';
import { normalizeForcePatches } from './records.js';
import { ForceFailure } from './run.js';

/**
 * What no patch may touch: the ledger and the request records that tell a
 * resent request from a new one, the review conditions a person passed, the PRs
 * a person left to automatic merge, and the write counter the store owns.
 */
export const PROTECTED_FIELDS = new Set([
  'force_patches',
  'force_requests',
  'review_waivers',
  'merge_released',
  'revision'
]);

/**
 * Every mark on a record that only the force handler writes, and that takes
 * the record past a hold or a condition or says who fixed its result. A name
 * that is read anywhere in the Worker stands here (`patch.test.js`).
 *
 * @type {Readonly<Record<string, ReadonlyArray<string>>>}
 */
export const FORCED_MARKS = Object.freeze({
  attempts: ['force_request'],
  discard_operations: ['source_snapshot.forced', 'receipts.forced_finish'],
  manual_deploy_requests: ['forced'],
  post_merge_jobs: ['forced'],
  // `pr_skips` is what a forced skip leaves where the cleanup and the shared
  // acceptance read it.
  repo_operations: ['force_request', 'forced', 'forced_subjects', 'pr_skips']
});

/**
 * The marks every record of the queue carries. A patch may change anything
 * around them, never one of them: not by its own path and not with the record
 * or the list that holds it.
 *
 * @param {any} queue - Also one a patch put a value of the wrong shape in.
 */
function forcedMarks(queue) {
  return Object.fromEntries(
    Object.entries(FORCED_MARKS).flatMap(([field, marks]) =>
      Object.entries(queue[field] ?? {}).flatMap(([key, record]) => {
        // A request keeps its mark wherever it stands in the list.
        const id = Array.isArray(queue[field]) ? record?.operation_id : key;
        const values = marks.map((mark) =>
          mark.split('.').reduce((node, name) => node?.[name], record)
        );
        return values.some(Boolean) ? [[`${field}/${id}`, values]] : [];
      })
    )
  );
}

/**
 * The container a path ends in, or null when the queue has no such place.
 *
 * @param {any} root
 * @param {string[]} path
 * @returns {any}
 */
function containerOf(root, path) {
  let node = root;
  for (const key of path.slice(0, -1)) {
    if (!node || typeof node !== 'object' || !Object.hasOwn(node, key)) {
      return null;
    }
    node = node[key];
  }
  const last = String(path.at(-1));
  return node &&
    typeof node === 'object' &&
    !Object.hasOwn(Object.prototype, last) &&
    (!Array.isArray(node) || /^\d+$/.test(last))
    ? node
    : null;
}

/**
 * Put `value` at `path` of `next` when it is allowed there and the normalizer
 * keeps it exactly as given. The normalized copy only answers that question:
 * reading a queue from disk also resets what a restart resets, and a patch
 * must not.
 *
 * @param {Queue} next - Changed only when the answer is `ok`.
 * @param {(raw: any) => Queue} normalize
 * @param {Omit<ForcePatchEntry, 'before'|'after'> & { value: unknown }} input
 * @returns {{ ok: true }|{ ok: false, reason: string }}
 */
export function applyForcePatch(next, normalize, input) {
  const { path, value, ...about } = input;
  if (PROTECTED_FIELDS.has(path[0])) {
    return { ok: false, reason: 'patch_path_protected' };
  }
  const trial = structuredClone(next);
  const last = String(path.at(-1));
  const tried = containerOf(trial, path);
  if (!tried) {
    return { ok: false, reason: 'patch_path_unknown' };
  }
  tried[last] = value;
  if (!isDeepStrictEqual(forcedMarks(next), forcedMarks(trial))) {
    return { ok: false, reason: 'patch_path_protected' };
  }
  const kept = containerOf(normalize(structuredClone(trial)), path);
  if (!kept || !isDeepStrictEqual(kept[last], value)) {
    return { ok: false, reason: 'patch_value_dropped' };
  }
  const container = containerOf(next, path);
  const before = structuredClone(container[last] ?? null);
  const [entry] = normalizeForcePatches([
    { ...about, path, before, after: value }
  ]);
  if (!entry) {
    return { ok: false, reason: 'patch_ledger_rejected' };
  }
  const operations = structuredClone(next.repo_operations);
  container[last] = value;
  for (const [id, operation] of Object.entries(next.repo_operations)) {
    if (!isDeepStrictEqual(operation, operations[id])) {
      // Until a real run answers for it, no other work counts on this record.
      operation.patched = { request_id: input.request_id, at: input.at };
    }
  }
  next.force_patches.push(entry);
  return { ok: true };
}

/**
 * @param {ForceContext} ctx
 * @param {ForceRun} run
 */
export async function patchQueue(ctx, run) {
  const { request_id, actor, path = [], value } = ctx.request;
  const reason = String(ctx.request.reason);
  await run.step(`patch:queue ${path.join('.')}`, () => {
    const patched = ctx.store.forcePatchQueue(ctx.workspace, {
      request_id,
      actor,
      reason,
      path,
      value
    });
    if (!patched.ok) {
      throw new ForceFailure(patched.reason);
    }
  });
}
