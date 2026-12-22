/** Read one approved design per group. Never run bd show or synchronous Git for a card. */
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { resolveRealpathWithinDocs } from '../path-safety.js';
import { specSections } from '../placement/spec-sections.js';
import {
  peekWorkspaceSnapshot,
  requestWorkspaceSnapshot
} from '../workspace-snapshot-runtime.js';
import { visibleWorkspaceRoots } from './foreign-blocker-status.js';
import {
  SHARED_SPEC_VERSION,
  digest,
  reference,
  sharedMarked
} from './shared-design.js';
import { repositories } from './shared-repository.js';
import {
  cancelled,
  completedResult,
  readSharedGroup,
  sharedFailure
} from './shared-spec.js';

/** @typedef {import('../workspace-snapshot-coordinator.js').WorkspaceSnapshot} Snapshot */

// Keep approved sections off serializable rows and their public shared_group.
/** @type {WeakMap<object, {workspace: string, value: import('../placement/spec-sections.js').SpecMaterial}>} */
const placement_specs = new WeakMap();

/**
 * @param {string} workspace
 * @param {Record<string, unknown>} row
 * @returns {import('../placement/spec-sections.js').SpecPeek|null} Null for ordinary rows.
 */
export function sharedPlacementSpec(workspace, row) {
  if (!sharedMarked(row.metadata)) {
    return null;
  }
  const entry = placement_specs.get(row);
  return entry?.workspace === workspace
    ? { state: 'hit', value: entry.value }
    : { state: 'failed' };
}

/**
 * Cold peers may refer to each other. Read only committed generations and
 * reproject the requesting workspace once after its first generation settles.
 *
 * @param {string} workspace
 * @param {Snapshot} snapshot
 * @param {Set<string>} cold
 * @param {{peek?:typeof peekWorkspaceSnapshot,request?:typeof requestWorkspaceSnapshot,publish?:(root:string)=>Promise<void>}} [options]
 */
export async function refreshColdPeers(
  workspace,
  snapshot,
  cold,
  options = {}
) {
  const peek = options.peek || peekWorkspaceSnapshot;
  const request = options.request || requestWorkspaceSnapshot;
  const available = await Promise.all(
    [...cold].map(async (key) => {
      if (peek(key)) {
        return true;
      }
      const result = await request(key, 'shared-peer-warm').catch(() => null);
      return !!result?.ok && !result.stale;
    })
  );
  if (!available.some(Boolean) || peek(workspace) !== snapshot) {
    return;
  }
  const updated = await request(workspace, 'shared-peer-ready');
  if (!updated.ok || updated.stale) {
    return;
  }
  if (options.publish) {
    await options.publish(workspace);
    return;
  }
  const [{ getWorkerRuntime }, { scheduleListRefresh }, { emitQueueChanged }] =
    await Promise.all([
      import('./runtime.js'),
      import('../ws/refresh.js'),
      import('./queue-events.js')
    ]);
  const cache = getWorkerRuntime().runnableCache;
  cache.invalidate(workspace);
  cache.refresh(workspace);
  scheduleListRefresh('shared-peer', workspace);
  emitQueueChanged(workspace);
}

/** @param {string} workspace
 * @param {Snapshot} snapshot
 * @param {string} [cause] */
export async function sharedSnapshot(workspace, snapshot, cause = '') {
  const rows = snapshot.all.filter((row) => sharedMarked(row.metadata));
  if (!rows.length) {
    return;
  }
  for (const row of rows) {
    placement_specs.delete(row);
    delete row.shared_error;
    delete row.shared_group;
  }
  /** @type {Map<string,Promise<Awaited<ReturnType<typeof readSharedGroup>>>>} */
  const groups = new Map();
  /** @type {Map<string,Snapshot|null>} */
  const peers = new Map([[workspace, snapshot]]);
  /** @type {Set<string>} */
  const cold = new Set();
  snapshot.shared_peers = new Set();
  const registered = visibleWorkspaceRoots();
  const locations = await repositories({
    registered,
    checkPrefix: async () => true
  });
  /** @param {string} root */
  async function peer(root) {
    const key = await locations.registeredPath(root);
    if (!key) {
      return null;
    }
    if (!peers.has(key)) {
      snapshot.shared_peers?.add(key);
      const cached = peekWorkspaceSnapshot(key);
      peers.set(key, cached);
      if (!cached) {
        cold.add(key);
      }
    }
    return peers.get(key);
  }
  /** @param {string} root
   * @param {string} id */
  async function read(root, id) {
    const row = (await peer(root))?.id_index.get(id);
    if (!row) {
      throw new Error('shared_spec_unavailable');
    }
    return row;
  }
  /** @param {string} root
   * @param {any} issue */
  async function readEdges(root, issue) {
    const ids = (await peer(root))?.blocks_out.get(issue.id) || [];
    return ids.map((id) => ({ id, type: 'blocks' }));
  }
  for (const row of rows) {
    try {
      const ref = reference(row);
      const key = JSON.stringify([ref.owner, ref.origin]);
      const pending =
        groups.get(key) ||
        readSharedGroup(row, {
          locations,
          read,
          edges: readEdges,
          for_snapshot: true
        });
      groups.set(key, pending);
      const group = await pending;
      const { design, ledger, source, pin, revision, spec_id, plan_path } =
        group;
      const registration = group.registration(ref.task);
      const task = design.tasks.get(ref.task);
      const workspace_root = await locations.local(task.workspace);
      if (workspace_root !== (await locations.canonical(workspace))) {
        throw new Error('shared_spec_invalid');
      }
      group.validateRow(ref.task, workspace_root, row);
      const source_workspace = await locations.registeredPath(source.root);
      const allowed =
        source_workspace &&
        [spec_id, ...(plan_path ? [plan_path] : [])].every((file) => {
          const resolved = resolveRealpathWithinDocs(source_workspace, file);
          return (
            resolved.ok && resolved.path.startsWith(source.root + path.sep)
          );
        });
      const tasks = [...design.tasks.values()];
      const accepted = ledger.acceptance?.[revision];
      const members = await Promise.all(
        tasks.map(async (entry) => {
          const name = entry.name;
          const record = ledger.members[name];
          const edges = entry.needs.map(
            (/** @type {string} */ dep) => ledger.members[dep]?.id || dep
          );
          const base = {
            id: record?.id || '',
            anchor: name,
            workspace: entry.workspace,
            blocked_by: edges,
            revision: record?.revision
          };
          try {
            group.registration(name);
            const root = await locations.local(entry.workspace);
            const registered_root = await locations.registeredPath(root);
            const view = await peer(root);
            const issue = /** @type {any} */ (view?.id_index.get(record.id));
            if (!issue || !registered_root) {
              throw new Error('shared_spec_unavailable');
            }
            group.validateRow(name, root, issue);
            const meta = issue.metadata;
            const blockers = view?.blocks_out.get(issue.id) || [];
            let reason = '';
            let reviewing = false;
            if (group.changed(name)) {
              try {
                reviewing =
                  (await group.check(root, issue, true)).action === 'rereview';
              } catch (error) {
                reason = sharedFailure(error);
              }
            }
            reason ||=
              !reviewing &&
              edges.some((/** @type {string} */ id) => !blockers.includes(id))
                ? 'shared_spec_edge'
                : Object.hasOwn(meta, 'awaiting_user')
                  ? 'awaiting_user'
                  : Object.hasOwn(meta, 'external_wait')
                    ? 'external_wait'
                    : '';
            return {
              ...base,
              status: issue.status,
              accepted:
                !reviewing &&
                !reason &&
                completedResult(issue, record, entry) &&
                accepted?.[name]?.id === record.id &&
                isDeepStrictEqual(accepted[name].result, meta.shared_result),
              reason,
              root_dir: registered_root,
              pr_url: meta.pr_url || '',
              cancelled: cancelled(issue)
            };
          } catch (error) {
            return { ...base, status: 'unknown', reason: sharedFailure(error) };
          }
        })
      );
      const index = tasks.findIndex((entry) => entry.name === ref.task);
      const own = members[index];
      const reason = own.reason || '';
      if (!reason) {
        placement_specs.set(row, {
          workspace,
          value: {
            scope: task.scope,
            sections: specSections(design.text),
            shared_key: digest([
              workspace_root,
              row.id,
              ref,
              source.root,
              pin.repo,
              pin.base,
              spec_id,
              pin.sha,
              revision,
              registration.spec_sha,
              registration.revision
            ])
          }
        });
      }
      row.shared_group = {
        shared_spec_version: SHARED_SPEC_VERSION,
        revision,
        spec_id,
        spec_sha: pin.sha,
        owner: ref.owner,
        origin: ref.origin,
        source_workspace: allowed ? source_workspace : null,
        source: pin.workspace,
        plan_path: plan_path || '',
        slug: ref.origin,
        index: index + 1,
        total: tasks.length,
        repositories: new Set(
          tasks.map((entry) => entry.foreign?.repo || entry.repo)
        ).size,
        members,
        scope: task.scope,
        reason,
        spec_review: group.original.metadata.spec_review,
        plan_review: group.original.metadata.plan_review,
        plan_approval: group.original.metadata.plan_approval,
        accepted:
          !group.pending &&
          members.every(
            (member) =>
              'accepted' in member && member.accepted && !member.cancelled
          )
      };
    } catch (error) {
      row.shared_error = sharedFailure(error);
    }
  }
  if (cold.size && cause !== 'shared-peer-ready') {
    setImmediate(() => {
      void refreshColdPeers(workspace, snapshot, cold).catch(() => {});
    });
  }
}
