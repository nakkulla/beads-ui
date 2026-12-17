/** Preview and replay an ordered, immutable selection. Each workspace owns its own CAS. */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { requireBdJsonCapabilityForWorkspace } from '../bd-effect-gate.js';
import { requestWorkspaceSnapshot } from '../workspace-snapshot-runtime.js';
import { checkWorkerQueueAdmission, workerAttached } from './attach.js';
import { visibleWorkspaceRoots } from './foreign-blocker-status.js';
import { placeBundleInQueue } from './queue-place-bundle.js';
import { getWorkerRuntime } from './runtime.js';
import {
  ISSUE_ID,
  SHARED_SPEC_VERSION,
  digest,
  requireShared
} from './shared-design.js';
import {
  readSharedGroup,
  readSharedIssue,
  sharedFailure
} from './shared-spec.js';
import { workspaceStateDir } from './state-paths.js';

/** @type {Set<string>} */
const active = new Set();

/** @param {string} root
 * @param {string} token */
function journal(root, token) {
  requireShared(typeof token === 'string' && /^[a-f0-9-]{36}$/u.test(token));
  const directory = path.join(workspaceStateDir(root), 'shared-spec');
  const file = path.join(directory, token + '.json');
  return {
    load: () => JSON.parse(fs.readFileSync(file, 'utf8')),
    /** @param {any} data */
    save(data) {
      fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
      const temp = file + '.' + randomUUID();
      fs.writeFileSync(temp, JSON.stringify(data), {
        flag: 'wx',
        mode: 0o600,
        flush: true
      });
      fs.renameSync(temp, file);
    }
  };
}

/** @param {string} root */
async function latest(root) {
  const result = await requestWorkspaceSnapshot(root, 'mutation');
  if (!result.ok || result.stale) {
    throw new Error('shared_spec_unavailable');
  }
  return result.snapshot;
}

/** @param {string} root */
async function allowed(root) {
  return (
    visibleWorkspaceRoots().includes(root) &&
    workerAttached(root) &&
    (await requireBdJsonCapabilityForWorkspace('write', root)).ok
  );
}

/** @param {import('./queue-store.js').Queue} queue
 * @param {string} id */
function occupied(queue, id) {
  return [
    ...queue.queue,
    ...queue.serial_lanes.flatMap((lane) => lane.entries),
    ...queue.pr_wait,
    ...queue.done
  ].some((row) => row.bead_id === id);
}

/** @param {string} root
 * @param {any} request
 * @param {import('./shared-spec.js').SharedInputs & {store?:ReturnType<typeof getWorkerRuntime>['queueStore'], latest?:typeof latest, allowed?:typeof allowed, admit?:typeof checkWorkerQueueAdmission, place?:typeof placeBundleInQueue}} [options] */
export async function sharedPlacement(root, request, options = {}) {
  const { shared_action, bead_id, shared_spec_version, shared_spec_revision } =
    request;
  requireShared(
    shared_spec_version === SHARED_SPEC_VERSION &&
      ISSUE_ID.test(bead_id) &&
      ['preview', 'apply', 'resume'].includes(shared_action),
    'shared_spec_version'
  );
  const preview = shared_action === 'preview';
  const token = preview ? randomUUID() : request.request_id;
  const log = journal(root, token);
  requireShared(!active.has(token), 'shared_spec_pending');
  active.add(token);
  try {
    const store = options.store || getWorkerRuntime().queueStore;
    const read = options.read || readSharedIssue;
    const issue = await read(root, bead_id);
    const group = await readSharedGroup(issue, options);
    const { ref, revision, design, ledger, locations } = group;
    requireShared(
      (!preview || revision === shared_spec_revision) &&
        ledger.members[ref.task]?.id === bead_id &&
        (await locations.canonical(root)) ===
          (await locations.local(design.tasks.get(ref.task).workspace)),
      'shared_spec_changed'
    );
    const original_binding = digest([
      root,
      bead_id,
      ref,
      group.pin,
      group.spec_id,
      revision,
      [...design.tasks.keys()].map((name) => [
        name,
        ledger.members[name]?.id,
        ledger.members[name]?.revision
      ])
    ]);
    const identity = digest([
      root,
      bead_id,
      ref,
      group.spec_id,
      group.source.root,
      group.pin.workspace,
      group.pin.repo,
      group.pin.base,
      design.original
    ]);
    /** @type {any} */
    const record = preview
      ? {
          binding: original_binding,
          identity,
          request_id: token,
          revision,
          choices: null,
          workspaces: [],
          excluded: []
        }
      : log.load();
    requireShared(
      ((record.binding === original_binding &&
        record.revision === shared_spec_revision) ||
        (record.identity === identity &&
          [record.revision, revision].includes(shared_spec_revision))) &&
        record.request_id === token,
      'shared_spec_changed'
    );
    const binding = record.binding;
    /** @type {Map<string,any>} */
    const batches = new Map();
    /** @type {Map<string,string>} */
    const refusals = new Map();
    /** @type {Map<string,Awaited<ReturnType<typeof latest>>>} */
    const snapshots = new Map();
    for (const [name, task] of design.tasks) {
      const id = ledger.members[name]?.id;
      try {
        const member = group.registration(name);
        const canonical = await locations.rig(task.workspace, task.prefix);
        const workspace = await locations.registeredPath(canonical);
        if (!workspace || !(await (options.allowed || allowed)(workspace))) {
          throw new Error('shared_spec_permission');
        }
        let snapshot = snapshots.get(workspace);
        if (!snapshot) {
          snapshot = await (options.latest || latest)(workspace);
          snapshots.set(workspace, snapshot);
        }
        const row = /** @type {any} */ (snapshot.id_index.get(id));
        const queue = store.snapshot(workspace);
        if (!row) {
          throw new Error('shared_spec_unavailable');
        }
        if (
          row.status === 'deferred' ||
          row.defer_until ||
          row.defer ||
          Object.hasOwn(row.metadata || {}, 'awaiting_user') ||
          Object.hasOwn(row.metadata || {}, 'external_wait')
        ) {
          throw new Error('shared_spec_held');
        }
        if (row.status !== 'open') {
          throw new Error('shared_spec_occupied');
        }
        const attempts = store.readAttemptsForBead(workspace, id, true);
        if (
          attempts.some(
            (attempt) => attempt.withdrawn || !!attempt.dismissed_at
          )
        ) {
          throw new Error('shared_spec_withdrawn');
        }
        if (
          occupied(queue, id) ||
          attempts.some((attempt) => attempt.status === 'running')
        ) {
          throw new Error('shared_spec_occupied');
        }
        await group.check(workspace, row, true);
        const admission = await (options.admit || checkWorkerQueueAdmission)(
          workspace,
          id,
          true
        );
        if (
          !admission.ok ||
          !admission.shared ||
          admission.shared.revision !== member.revision ||
          admission.issue?.status !== 'open'
        ) {
          throw new Error(admission.reason || 'shared_spec_unavailable');
        }
        const batch = batches.get(workspace) || {
          root_dir: workspace,
          workspace: task.workspace,
          queue_revision: queue.revision,
          lanes: queue.serial_lanes
            .slice(0, queue.serial_lane_count)
            .map((lane) => lane.id),
          targets: [],
          state: 'pending',
          attempts: 0
        };
        batch.targets.push({
          id,
          name,
          destination: digest([
            task.workspace,
            task.prefix,
            task.repo,
            task.base,
            task.foreign ?? null
          ]),
          revision: member.revision,
          needs: task.needs.map(
            (/** @type {string} */ dep) => ledger.members[dep].id
          ),
          attempts: attempts.map((item) => item.attempt_id)
        });
        batches.set(workspace, batch);
      } catch (error) {
        const reason = sharedFailure(error);
        refusals.set(name, reason);
        if (preview) {
          record.excluded.push({
            id,
            name,
            workspace: task.workspace,
            reason: sharedFailure(error)
          });
        }
      }
    }
    if (preview) {
      record.workspaces = [...batches.values()];
      log.save(record);
      return record;
    }
    const choices = request.choices;
    requireShared(
      Array.isArray(choices) &&
        choices.length === record.workspaces.length &&
        choices.every((choice, index) => {
          const batch = record.workspaces[index];
          return (
            batch.lanes.includes(choice.lane) &&
            isDeepStrictEqual(choice, {
              root_dir: batch.root_dir,
              queue_revision: batch.queue_revision,
              targets: batch.targets.map((/** @type {any} */ item) => item.id),
              lane: choice.lane
            })
          );
        }),
      'shared_spec_selection'
    );
    if (record.choices) {
      requireShared(
        isDeepStrictEqual(record.choices, choices),
        'shared_spec_selection'
      );
      if (shared_action === 'apply') {
        return record;
      }
    } else {
      // A response may disappear before the first request even reaches the server.
      requireShared(shared_action === 'apply' || shared_action === 'resume');
      record.choices = choices;
      log.save(record);
    }
    for (const [index, batch] of record.workspaces.entries()) {
      const workspace = batch.root_dir;
      if (batch.state === 'excluded') {
        continue;
      }
      const current = batches.get(workspace);
      const lane = choices[index].lane;
      try {
        if (!(await (options.allowed || allowed)(workspace))) {
          throw new Error('shared_spec_permission');
        }
        const queue = store.snapshot(workspace);
        const placement = digest([binding, token, workspace, lane]);
        const states = batch.targets.map((/** @type {any} */ item) => {
          const saved = record.excluded.find(
            (/** @type {any} */ row) => row.name === item.name
          );
          if (saved) {
            return saved.reason;
          }
          if (refusals.get(item.name) === 'shared_spec_held') {
            return 'shared_spec_held';
          }
          const attempts = store
            .readAttemptsForBead(workspace, item.id, true)
            .filter((attempt) => !item.attempts.includes(attempt.attempt_id));
          const owned = attempts.find(
            (attempt) => attempt.shared_placement_id === placement
          );
          if (owned?.withdrawn || owned?.dismissed_at) {
            return 'shared_spec_withdrawn';
          }
          const seat = queue.serial_lanes
            .find((entry) => entry.id === lane)
            ?.entries.find((row) => row.bead_id === item.id);
          if (owned || seat?.shared_placement_id === placement) {
            return 'placed';
          }
          if (occupied(queue, item.id) || attempts.length) {
            return 'shared_spec_occupied';
          }
          if (batch.state === 'placed') {
            return 'shared_spec_withdrawn';
          }
          return refusals.get(item.name) || '';
        });
        // Keep the original choices immutable. Only the still-eligible ordered
        // subset can reach the single per-workspace CAS.
        const targets = batch.targets.filter(
          (/** @type {any} */ item, /** @type {number} */ i) => {
            const reason = states[i];
            if (
              [
                'shared_spec_occupied',
                'shared_spec_held',
                'shared_spec_withdrawn',
                'shared_spec_unregistered'
              ].includes(reason)
            ) {
              if (
                !record.excluded.some(
                  (/** @type {any} */ row) => row.name === item.name
                )
              ) {
                record.excluded.push({
                  workspace: batch.workspace,
                  id: item.id,
                  name: item.name,
                  reason
                });
              }
              return false;
            }
            return reason !== 'placed';
          }
        );
        if (!targets.length) {
          batch.state = states.includes('placed') ? 'placed' : 'excluded';
          batch.reason = batch.state === 'excluded' ? states[0] : '';
          log.save(record);
          continue;
        }
        const ids = targets.map((/** @type {any} */ item) => item.id);
        const blocked = targets.find((/** @type {any} */ item) =>
          refusals.has(item.name)
        );
        if (blocked) {
          batch.reason = refusals.get(blocked.name);
          log.save(record);
          continue;
        }
        if (
          batch.state === 'unknown' &&
          queue.revision !== batch.queue_revision
        ) {
          continue;
        }
        const refreshed = current?.targets.filter((/** @type {any} */ item) =>
          ids.includes(item.id)
        );
        if (
          !current ||
          !refreshed ||
          refreshed.length !== targets.length ||
          !targets.every(
            (/** @type {any} */ target, /** @type {number} */ i) => {
              const item = refreshed[i];
              if (!target.destination) {
                return isDeepStrictEqual(
                  { ...target, destination: item.destination },
                  item
                );
              }
              return isDeepStrictEqual(
                { ...target, revision: item.revision, needs: item.needs },
                item
              );
            }
          ) ||
          !store.placementRevisionMatches(workspace, batch.queue_revision) ||
          !current.lanes.includes(lane)
        ) {
          batch.reason = 'shared_spec_changed';
          log.save(record);
          continue;
        }
        if (batch.attempts >= 2) {
          batch.reason = 'shared_spec_limit';
          log.save(record);
          continue;
        }
        const size =
          queue.serial_lanes.find((entry) => entry.id === lane)?.entries
            .length || 0;
        batch.state = 'unknown';
        batch.reason = '';
        batch.attempts++;
        log.save(record);
        const outcome = await (options.place || placeBundleInQueue)(workspace, {
          lane,
          shared_placement_id: placement,
          binds: [],
          expected_revision: batch.queue_revision,
          steps: ids.map(
            (/** @type {string} */ id, /** @type {number} */ offset) => ({
              bead_id: id,
              index: size + offset
            })
          ),
          shared_request: {
            version: SHARED_SPEC_VERSION,
            revision: refreshed[0].revision
          },
          shared_selection: {
            group: digest([
              ref.owner,
              ref.origin,
              group.pin,
              group.spec_id,
              revision
            ]),
            targets: refreshed
          },
          matches_preview: (q) =>
            ids.every((/** @type {string} */ id) => !occupied(q, id))
        });
        batch.state = outcome.applied ? 'placed' : 'pending';
        batch.reason =
          outcome.reason ||
          outcome.admission_reason ||
          (outcome.conflict ? 'shared_spec_changed' : '');
      } catch (error) {
        batch.reason = sharedFailure(error);
      }
      log.save(record);
    }
    return record;
  } finally {
    active.delete(token);
  }
}
