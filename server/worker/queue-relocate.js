/** @import {Relocation} from '../../app/utils/placement/relocation.js' */
import { relocationPlacements } from '../../app/utils/placement/relocation.js';
import { debug } from '../logging.js';
import { writePrerequisites } from '../placement/prerequisites.js';
import { fanout, laneBlocksEdges } from '../ws/worker-handlers.js';
import { tickWorkerQueue } from './attach.js';
import { beadDeferLockKey } from './bead-defer.js';
import {
  cachedIssuePrefixFor,
  prefixOfBeadId
} from './foreign-blocker-status.js';
import { isImplementationSource } from './implementation-attempt.js';
import { targetKeys } from './queue-actions.js';
import { admitBead } from './queue-place.js';
import { registrationEdges } from './queue-registration.js';
import { getWorkerRuntime } from './runtime.js';
import { matchesSharedRequest, sharedMarked } from './shared-design.js';

const log = debug('worker:relocate');
const FIELDS = new Set([
  'root_dir',
  'expected_revision',
  'lane',
  'members',
  'index',
  'shared_spec_version',
  'shared_spec_revision'
]);

/** @param {unknown} n */
function position(n) {
  return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
}
/** @param {unknown} lane */
function validLane(lane) {
  return typeof lane === 'string' && /^(parallel|s[1-5])$/.test(lane);
}

/** @param {any} body
 * @returns {body is Relocation} */
export function isRelocation(body) {
  if (
    !body ||
    Object.keys(body).some((key) => !FIELDS.has(key)) ||
    !position(body.expected_revision) ||
    !validLane(body.lane) ||
    !Array.isArray(body.members) ||
    ((Object.hasOwn(body, 'shared_spec_version') ||
      Object.hasOwn(body, 'shared_spec_revision')) &&
      (!position(body.shared_spec_version) ||
        typeof body.shared_spec_revision !== 'string' ||
        !body.shared_spec_revision))
  ) {
    return false;
  }
  /** @type {Set<string>} */
  const ids = new Set();
  let existing = false;
  let running = 0;
  for (const m of body.members) {
    if (
      !m ||
      typeof m.bead_id !== 'string' ||
      !/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(m.bead_id) ||
      Object.hasOwn(Object.prototype, m.bead_id) ||
      ids.has(m.bead_id)
    ) {
      return false;
    }
    ids.add(m.bead_id);
    if (m.from === 'new') {
      if (Object.keys(m).length !== 2) {
        return false;
      }
      continue;
    }
    existing = true;
    if (Object.keys(m).length !== 4 || !validLane(m.lane)) {
      return false;
    }
    if (m.from === 'running') {
      if (typeof m.attempt_id !== 'string' || !m.attempt_id.trim()) {
        return false;
      }
      running++;
    } else if (m.from !== 'waiting' || !position(m.index)) {
      return false;
    }
  }
  return (
    existing &&
    (body.lane === 'parallel' ||
      !running ||
      body.members[0].from === 'running') &&
    (running === ids.size
      ? !Object.hasOwn(body, 'index')
      : position(body.index))
  );
}

/** @param {string} workspace
 * @param {Relocation} input */
export async function relocateQueue(workspace, input) {
  const { locks } = getWorkerRuntime();
  /** @type {Array<()=>void>} */
  const releases = [];
  try {
    // Defer, revival and pending follow-up recovery use the same lock.
    // A stable order prevents opposing multi-member moves from deadlocking.
    for (const id of input.members.map((m) => m.bead_id).sort()) {
      releases.push(await locks.acquire(beadDeferLockKey(workspace, id)));
    }
    return await relocateLocked(workspace, input);
  } finally {
    for (const release of releases.reverse()) {
      release();
    }
  }
}

/** @param {string} workspace
 * @param {Relocation} input */
async function relocateLocked(workspace, input) {
  const store = getWorkerRuntime().queueStore;
  const ids = input.members.map((m) => m.bead_id);
  /** @param {string} reason
   * @param {string[]} [bead_ids] */
  function refuse(reason, bead_ids = ids) {
    const revision = store.snapshot(workspace).revision;
    const conflict = revision !== input.expected_revision;
    return {
      ok: true,
      applied: false,
      conflict,
      revision,
      bead_ids,
      reason: conflict ? 'revision_changed' : reason
    };
  }
  const before = store.snapshot(workspace);
  const keys = [
    'lane:' + input.lane,
    ...ids.flatMap(targetKeys),
    ...input.members.flatMap((m) =>
      m.from === 'new' ? [] : ['seat:' + m.bead_id]
    )
  ];
  if (!store.actionRevisionMatches(workspace, input.expected_revision, keys)) {
    return refuse('revision_changed');
  }
  const live = input.members.filter((m) => m.from === 'running');
  for (const member of live) {
    const attempt = before.attempts[member.attempt_id];
    if (
      !attempt ||
      attempt.bead_id !== member.bead_id ||
      attempt.status !== 'running' ||
      !isImplementationSource(attempt) ||
      attempt.external_conflict ||
      (attempt.serial_lane_id ?? 'parallel') !== member.lane
    ) {
      return refuse('source_changed', [member.bead_id]);
    }
  }
  if (input.lane !== 'parallel' && live.length > 1) {
    return refuse(
      'already_running_together',
      live.map((m) => m.bead_id)
    );
  }
  const prefix = cachedIssuePrefixFor(workspace);
  /** @type {import('./admission.js').AdmissionResult[]} */
  const checked = [];
  /** @type {Set<string>} */
  const stale = new Set();
  /** @type {{blocker:string,blockee:string}[]} */
  const edges = [];
  for (const { bead_id, from } of input.members) {
    if (from === 'new' && prefix && prefixOfBeadId(bead_id) !== prefix) {
      return refuse('workspace_mismatch', [bead_id]);
    }
    const admission = await admitBead(workspace, bead_id, true);
    const { issue, shared, reason } = admission;
    if (!admission.ok || !issue || issue.id !== bead_id) {
      return refuse(reason || 'bd_snapshot_failed', [bead_id]);
    }
    if (
      issue.status === 'deferred' ||
      (from === 'new' &&
        (issue.status !== 'open' ||
          Object.hasOwn(issue.metadata || {}, 'awaiting_user')))
    ) {
      return refuse('not_eligible', [bead_id]);
    }
    if (sharedMarked(issue.metadata) && !shared) {
      return refuse('shared_spec_unavailable', [bead_id]);
    }
    checked.push(admission);
    if (admission.stale) {
      stale.add(bead_id);
    }
    // The title cache can be cold. Include both directions of the same
    // authoritative issue read, including edges to unselected waiting rows.
    edges.push(...registrationEdges(bead_id, admission));
  }
  if (
    !matchesSharedRequest(
      {
        version: input.shared_spec_version,
        revision: input.shared_spec_revision
      },
      checked
    )
  ) {
    return refuse('shared_spec_version');
  }
  let result;
  const prerequisites = writePrerequisites(workspace, ids, input.lane);
  let waits = prerequisites.now();
  while (waits === null && (await prerequisites.read())) {
    waits = prerequisites.now();
  }
  const current = store.snapshot(workspace);
  if (!store.actionRevisionMatches(workspace, input.expected_revision, keys)) {
    return refuse('revision_changed');
  }
  if (waits === null) {
    return { ...refuse('revision_changed'), conflict: true };
  }
  edges.push(...laneBlocksEdges(workspace, current, input.lane, ids));
  try {
    result = store.relocate(
      workspace,
      { ...input, expected_revision: current.revision },
      edges,
      stale,
      waits
    );
  } catch (err) {
    log('relocation failed for %s: %o', workspace, err);
    return refuse('save_failed');
  }
  if (!result.ok && result.reason !== 'unchanged') {
    return refuse(result.reason, result.bead_ids);
  }
  if (result.ok) {
    fanout(workspace, result.queue);
    void tickWorkerQueue(workspace).catch((err) =>
      log('tick after relocation: %o', err)
    );
  }
  return {
    ok: true,
    applied: result.ok,
    conflict: false,
    revision: result.queue.revision,
    ...(!result.ok ? { unchanged: true } : {}),
    placements: relocationPlacements(input)
  };
}
