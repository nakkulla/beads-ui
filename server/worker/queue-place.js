/**
 * The queue `place` mutation body, shared by the WS handler and the HTTP route
 * (UI-1gpj §3.3).
 *
 * Automatic registration chooses a position synchronously after admission.
 * Explicit requests retain the caller's lane. Both use the admission → CAS place →
 * admission-record → fanout → tick sequence that both entry points must run
 * identically, because a second copy of it would drift.
 *
 * @import { Queue, FollowupRequest } from './queue-store.js'
 * @import { RequestEvidence } from './request-origin.js'
 * @import { AdmissionResult } from './admission.js'
 * @import { ResolveOpening } from './authoring-evidence.js'
 * @import { PlacementAuthorization } from './authoring-placement.js'
 */
import { isImplementationAttempt } from '../../app/utils/active-attempts.js';
import { isWorkerIneligible } from '../../app/utils/worker-eligibility.js';
import { planGroupForPath } from '../list-adapters.js';
import { debug } from '../logging.js';
import { writePrerequisites } from '../placement/prerequisites.js';
import { resolveSpecEvidence } from '../spec-id.js';
import { parseImplEntry } from '../workflow-enrich.js';
import { requestWorkspaceSnapshot } from '../workspace-snapshot-runtime.js';
// Import cycle accepted: `worker-handlers.js` imports this module back. Both
// symbols are function declarations called only after both modules initialize,
// so ESM live bindings resolve regardless of which loads first. Relocating
// `fanout` would drag `decorateQueue` and the whole wire projection with it.
import {
  fanout,
  laneBlocksEdges,
  laneMemberIds
} from '../ws/worker-handlers.js';
import { checkWorkerQueueAdmission, tickWorkerQueue } from './attach.js';
import { resolveSourceId } from './authoring-evidence.js';
import { authoringFailure } from './authoring-placement.js';
import { beadDeferLockKey } from './bead-defer.js';
import { TRANSIENT_ADMISSION_REASONS } from './continuation-refusal.js';
import { isImplementationSource } from './implementation-attempt.js';
import { actionKeys } from './queue-actions.js';
import {
  actualPositions,
  registeredPosition,
  registrationEdges,
  registrationRefusal,
  registrationSeats
} from './queue-registration.js';
import { activeDirectWait } from './queue-store.js';
import { judgeQuickFixHandoff } from './quick-fix-handoff.js';
import { getWorkerRuntime } from './runtime.js';
import { matchesSharedRequest, sharedMarked } from './shared-design.js';
import {
  discoveredFromSources,
  readSpecAuthoringIssue
} from './spec-authoring.js';

const log = debug('worker:queue-place');
export const ADMISSION_LOOKUP_FAILURES = new Set([
  ...TRANSIENT_ADMISSION_REASONS,
  'base_unresolved:git_error',
  'base_unresolved:fetch'
]);

/**
 * @typedef {Object} PlaceOutcome
 * @property {import('../../app/utils/placement/apply.js').Position[]} [positions]
 * @property {boolean} applied - True when the bead was written into a lane.
 * @property {boolean} conflict - True when the revision CAS rejected the write.
 * @property {string} [admission_reason] - Why auto-run admission refused; the
 * queue is unchanged apart from the persisted refusal record.
 * @property {string} [reason] - `'rejected'` when the store refused the write
 * for a non-CAS cause (unknown lane, slot beyond the configured count, discard
 * in flight); `'dependency_conflict'` when the seat would make beads wait on
 * each other.
 * @property {string} [lane] - The lane the bead actually landed in, after the
 * `blocks` reordering pass; `'parallel'` or `'s1'`..`'s5'`.
 * @property {number} [index] - Its index within that lane.
 * @property {Queue} queue - The snapshot the caller should project.
 */

/**
 * @returns {ReturnType<typeof import('./queue-store.js').createQueueStore>}
 */
function queueStore() {
  return getWorkerRuntime().queueStore;
}

/**
 * Where a bead sits among the WAITING entries of a snapshot.
 *
 * Read back from the result rather than echoed from the request because
 * `applyLaneBlocksOrder` may move the row after the insert, and the caller's
 * report has to name the seat the bead really got.
 *
 * @param {Queue} queue
 * @param {string} bead_id
 * @returns {{ lane: string, index: number }|null}
 */
function waitingSeatOf(queue, bead_id) {
  const parallel = Array.isArray(queue.queue) ? queue.queue : [];
  const parallel_index = parallel.findIndex(
    (entry) => entry.bead_id === bead_id
  );
  if (parallel_index >= 0) {
    return { lane: 'parallel', index: parallel_index };
  }
  const lanes = Array.isArray(queue.serial_lanes) ? queue.serial_lanes : [];
  for (const lane of lanes) {
    const entries = Array.isArray(lane.entries) ? lane.entries : [];
    const index = entries.findIndex((entry) => entry.bead_id === bead_id);
    if (index >= 0) {
      return { lane: lane.id, index };
    }
  }
  return null;
}

/**
 * Run the server's queue-entry admission for one bead. A thrown check reads as
 * a refusal (`git_error`) rather than an escape, so a caller never has to guess
 * whether a bead it could not check may be placed.
 *
 * @param {string} workspace_key
 * @param {string} bead_id
 * @param {boolean} [include_issue]
 * @returns {Promise<AdmissionResult>}
 */
export async function admitBead(workspace_key, bead_id, include_issue = false) {
  try {
    return await checkWorkerQueueAdmission(
      workspace_key,
      bead_id,
      include_issue
    );
  } catch (err) {
    log('admission check failed for %s/%s: %o', workspace_key, bead_id, err);
    return { ok: false, reason: 'git_error' };
  }
}

/**
 * @param {AdmissionResult} admission
 * @returns {RequestEvidence|undefined}
 */
function entryChoice(admission) {
  return parseImplEntry(admission.issue?.metadata?.impl_entry)
    ? { source: 'entry_choice' }
    : undefined;
}

/**
 * @param {Record<string,any>|undefined} issue
 */
function placementEvidence(issue) {
  if (!issue || issue.metadata?.route !== 'quick_fix') {
    return null;
  }
  const sources = discoveredFromSources(issue.dependencies);
  if (sources.length !== 1) {
    return null;
  }
  const review = judgeQuickFixHandoff(issue);
  if (review?.state !== 'reviewed' || !review.digest) {
    return null;
  }
  /** @type {Set<string>} */
  const blockers = new Set();
  for (const edge of issue.dependencies) {
    if ((edge?.dependency_type || edge?.type) === 'blocks') {
      const id = edge.depends_on_id || edge.id;
      if (typeof id !== 'string' || !id) {
        return null;
      }
      blockers.add(id);
    }
  }
  return {
    source_id: sources[0],
    digest: review.digest,
    blockers: [...blockers].sort()
  };
}

/**
 * Journal only the incoming bead's in-lane relations from the admission read.
 * The display cache may still be filling, especially on the first replay.
 *
 * @param {Queue} queue
 * @param {string} lane
 * @param {string} bead_id
 * @param {string[]} blockers
 * @param {unknown} dependents
 */
function followupLaneEdges(queue, lane, bead_id, blockers, dependents) {
  const entries = queue.serial_lanes.find((row) => row.id === lane)?.entries;
  if (!entries?.length) {
    return [];
  }
  const members = new Set(entries.map((row) => row.bead_id));
  const edges = blockers
    .filter((id) => members.has(id))
    .map((blocker) => ({ blocker, blockee: bead_id }));
  /** @type {Set<string>} */
  const blockees = new Set();
  for (const edge of Array.isArray(dependents) ? dependents : []) {
    const id = edge?.issue_id || edge?.id;
    if ((edge?.dependency_type || edge?.type) === 'blocks' && members.has(id)) {
      blockees.add(id);
    }
  }
  for (const blockee of blockees) {
    edges.push({ blocker: bead_id, blockee });
  }
  return edges;
}

/**
 * @param {string} workspace
 * @param {FollowupRequest} request
 * @param {ReturnType<typeof queueStore>} store
 * @returns {PlaceOutcome}
 */
function followupOutcome(workspace, request, store) {
  const queue = store.snapshot(workspace);
  const current = queue.followup_requests[request.bead_id];
  if (
    current?.accepted_revision === request.accepted_revision &&
    current.state === 'consumed'
  ) {
    const seat = waitingSeatOf(queue, request.bead_id);
    if (seat) {
      return { applied: true, conflict: false, ...seat, queue };
    }
    if (hasFollowupExecution(workspace, request, store)) {
      return { applied: true, conflict: false, ...current.seat, queue };
    }
  }
  return { applied: false, conflict: current?.state === 'changed', queue };
}

/**
 * @param {string} workspace
 * @param {FollowupRequest} request
 * @param {ReturnType<typeof queueStore>} store
 */
function hasFollowupExecution(workspace, request, store) {
  const queue = store.snapshot(workspace);
  return (
    queue.pr_wait.some((row) => row.bead_id === request.bead_id) ||
    queue.done.some(
      (row) =>
        row.bead_id === request.bead_id && row.added_at >= request.accepted_at
    ) ||
    store
      .readAttemptsForBead(workspace, request.bead_id, true)
      .some(
        (attempt) =>
          isImplementationAttempt(attempt) &&
          (attempt.status === 'running' ||
            (!request.prior_attempt_ids.includes(attempt.attempt_id) &&
              (attempt.started_at ??
                attempt.finished_at ??
                request.accepted_at) >= request.accepted_at))
      )
  );
}

/**
 * @param {string} workspace
 * @param {FollowupRequest} request
 * @param {boolean} replay
 * @param {ReturnType<typeof queueStore>} store
 * @param {typeof admitBead} check
 * @param {typeof readSpecAuthoringIssue} readIssue
 * @returns {Promise<PlaceOutcome>}
 */
async function finishFollowup(
  workspace,
  request,
  replay,
  store,
  check,
  readIssue
) {
  const { bead_id, lane, index } = request;
  const end = (
    /** @type {Exclude<import('./queue-store.js').FollowupState,'pending'>} */ state
  ) => {
    const result = store.endFollowup(workspace, request, state);
    if (result.ok) {
      fanout(workspace, result.queue);
    }
    return followupOutcome(workspace, request, store);
  };
  if (request.state !== 'pending') {
    return followupOutcome(workspace, request, store);
  }
  if (
    waitingSeatOf(store.snapshot(workspace), bead_id) ||
    hasFollowupExecution(workspace, request, store)
  ) {
    return end('consumed');
  }
  let prerequisite_state = 'ready';
  if (replay) {
    for (const blocker of request.blockers) {
      const issue = await readIssue(workspace, blocker).catch(() => null);
      if (!issue) {
        prerequisite_state = 'unknown';
        break;
      }
      if (['closed', 'resolved'].includes(issue.status)) {
        continue;
      }
      const route = issue.metadata?.route;
      if (
        route !== 'quick_fix' &&
        !(
          ['spec_backed', 'full_plan'].includes(route) &&
          resolveSpecEvidence(issue).evidence === 'published'
        )
      ) {
        prerequisite_state = 'changed';
        break;
      }
    }
  }
  const admission = await check(workspace, bead_id, true);
  const issue = admission.issue;
  if (
    issue &&
    (issue.status === 'deferred' ||
      Object.hasOwn(issue.metadata || {}, 'awaiting_user'))
  ) {
    return end('held');
  }
  if (issue && ['closed', 'resolved'].includes(issue.status)) {
    return end('cancelled');
  }
  if (!issue) {
    return followupOutcome(workspace, request, store);
  }
  const evidence = placementEvidence(issue);
  if (
    prerequisite_state === 'changed' ||
    issue.status !== 'open' ||
    evidence?.source_id !== request.source_id ||
    evidence.digest !== request.digest ||
    JSON.stringify(evidence.blockers) !== JSON.stringify(request.blockers)
  ) {
    return end('changed');
  }
  if (!admission.ok) {
    return ADMISSION_LOOKUP_FAILURES.has(admission.reason || '')
      ? followupOutcome(workspace, request, store)
      : end('changed');
  }
  if (prerequisite_state === 'unknown') {
    return followupOutcome(workspace, request, store);
  }
  const prerequisites = writePrerequisites(workspace, [bead_id], lane);
  let waits = prerequisites.now();
  while (waits === null && (await prerequisites.read())) {
    waits = prerequisites.now();
  }
  if (waits === null) {
    return followupOutcome(workspace, request, store);
  }
  const queue = store.snapshot(workspace);
  if (
    waitingSeatOf(queue, bead_id) ||
    hasFollowupExecution(workspace, request, store)
  ) {
    return end('consumed');
  }
  const result = store.place(workspace, {
    bead_id,
    lane,
    index,
    expected_revision: queue.revision,
    followup_generation: request.accepted_revision,
    request_origin: request.request_ref
      ? { source: 'hermes_directive', ref: request.request_ref }
      : entryChoice(admission),
    blocks_edges: followupLaneEdges(
      queue,
      lane,
      bead_id,
      evidence.blockers,
      issue.dependents
    ),
    waits
  });
  if (result.reason === 'dependency_conflict') {
    // The accepted seat cannot hold now. Trying it again on every pass would
    // never end, so the submission closes as any other changed premise does.
    return { ...end('changed'), conflict: false, reason: result.reason };
  }
  if (result.ok) {
    if (result.queue.followup_requests[bead_id]?.state === 'consumed') {
      settleAdmission(workspace, bead_id, admission, store);
    }
    fanout(workspace, store.snapshot(workspace));
  }
  return followupOutcome(workspace, request, store);
}

/** @type {WeakMap<ReturnType<typeof queueStore>, Map<string,Promise<PlaceOutcome>>>} */
const followup_checks = new WeakMap();

/**
 * Share the active check for this durable generation. A second waiter taking
 * the lock alone could repeat an inconclusive final read as a fresh recovery.
 *
 * @param {string} workspace
 * @param {FollowupRequest} request
 * @param {boolean} replay
 * @param {ReturnType<typeof queueStore>} [store]
 * @param {typeof admitBead} [check]
 * @param {typeof readSpecAuthoringIssue} [readIssue]
 */
function checkFollowup(
  workspace,
  request,
  replay,
  store = queueStore(),
  check = admitBead,
  readIssue = readSpecAuthoringIssue
) {
  let checks = followup_checks.get(store);
  if (!checks) {
    checks = new Map();
    followup_checks.set(store, checks);
  }
  const key = JSON.stringify([
    workspace,
    request.bead_id,
    request.accepted_revision
  ]);
  const active = checks.get(key);
  if (active) {
    return active;
  }
  const processing = checkLockedFollowup(
    workspace,
    request,
    replay,
    store,
    check,
    readIssue
  ).finally(() => checks.delete(key));
  checks.set(key, processing);
  return processing;
}

/**
 * @param {string} workspace
 * @param {FollowupRequest} request
 * @param {boolean} replay
 * @param {ReturnType<typeof queueStore>} store
 * @param {typeof admitBead} check
 * @param {typeof readSpecAuthoringIssue} readIssue
 */
async function checkLockedFollowup(
  workspace,
  request,
  replay,
  store,
  check,
  readIssue
) {
  const release = await getWorkerRuntime().locks.acquire(
    beadDeferLockKey(workspace, request.bead_id)
  );
  try {
    const current =
      store.snapshot(workspace).followup_requests[request.bead_id];
    if (
      current?.state !== 'pending' ||
      current.accepted_revision !== request.accepted_revision
    ) {
      return followupOutcome(workspace, request, store);
    }
    return await finishFollowup(
      workspace,
      request,
      replay,
      store,
      check,
      readIssue
    );
  } catch (err) {
    log(
      'follow-up check interrupted for %s/%s: %o',
      workspace,
      request.bead_id,
      err
    );
    return {
      applied: false,
      conflict: false,
      admission_reason: 'bd_snapshot_failed',
      queue: store.snapshot(workspace)
    };
  } finally {
    release();
  }
}

/**
 * @param {string} workspace
 * @param {ReturnType<typeof queueStore>} [store]
 * @param {typeof admitBead} [check]
 * @param {typeof readSpecAuthoringIssue} [readIssue]
 */
export async function recoverSubmittedPlacements(
  workspace,
  store = queueStore(),
  check = admitBead,
  readIssue = readSpecAuthoringIssue
) {
  for (const request of Object.values(
    store.snapshot(workspace).followup_requests || {}
  )) {
    if (request.state === 'pending') {
      await checkFollowup(workspace, request, true, store, check, readIssue);
    }
  }
}

/**
 * The admission record a successful placement leaves behind: the non-blocking
 * stale mark when the pass observed a stale receipt (UI-dlim §3.2), else the
 * clearing of any prior refusal.
 *
 * @param {string} workspace_key
 * @param {string} bead_id
 * @param {AdmissionResult} admission
 * @param {ReturnType<typeof queueStore>} [store]
 * @returns {import('./queue-store.js').QueueOpResult}
 */
function settleAdmission(
  workspace_key,
  bead_id,
  admission,
  store = queueStore()
) {
  if (admission.github_wait) {
    return store.recordAdmission(workspace_key, {
      bead_id,
      reason: 'gh_transient'
    });
  }
  return admission.stale
    ? store.recordAdmission(workspace_key, {
        bead_id,
        reason: 'spec_review_stale',
        stale: true
      })
    : store.clearAdmission(workspace_key, bead_id);
}

/**
 * @param {FollowupRequest|undefined} prior
 * @param {{expected_revision:number,lane?:string,index?:number,auto_position?:boolean,request_origin?:RequestEvidence}} input
 */
function sameSubmission(prior, input) {
  if (!prior || input.expected_revision !== prior.submitted_revision) {
    return false;
  }
  if (prior.auto_selection || input.auto_position) {
    const ref =
      input.request_origin?.source === 'hermes_directive'
        ? input.request_origin.ref
        : undefined;
    return (
      !!input.auto_position &&
      !!prior.auto_selection &&
      (prior.state !== 'pending' || prior.request_ref === ref) &&
      input.lane === prior.auto_selection.lane &&
      input.index === prior.auto_selection.index
    );
  }
  if ((input.lane || 'parallel') !== prior.lane) {
    return false;
  }
  const index =
    input.index === undefined || input.index < 0
      ? prior.lane_length
      : Math.min(input.index, prior.lane_length);
  return index === prior.index;
}

/**
 * Place a bead into a waiting lane, admission-gated and CAS-guarded.
 *
 * Every branch that CHANGED the queue — a placement, a persisted refusal, the
 * stale mark or the refusal clear that follows a placement — fans the final
 * snapshot out exactly once, so an HTTP caller reaches Worker-tab subscribers
 * on the same terms a WS caller does.
 *
 * @param {string} workspace_key
 * @param {{ bead_id: string, handoff?:string, lane?: string, index?: number, expected_revision: number, auto_position?:boolean, queue_actions?:number, request_origin?: RequestEvidence, matches_preview?: (queue: Queue) => boolean, placement_strategy?: Queue['placement_strategy'], authoring?: PlacementAuthorization, resolve?: ResolveOpening, shared_request?: import('./shared-design.js').SharedRequest }} input
 * @param {boolean} [submitted] - A single HTTP request from a session.
 * @returns {Promise<PlaceOutcome>}
 */
export async function placeBeadInQueue(
  workspace_key,
  input,
  submitted = false
) {
  const { bead_id, resolve } = input;
  /** @type {PlaceOutcome['positions']} */
  let positions;
  const submitted_revision = input.expected_revision;
  const auto_selection = input.auto_position
    ? { lane: input.lane, index: input.index }
    : undefined;
  if (
    input.matches_preview &&
    !queueStore().placementRevisionMatches(
      workspace_key,
      input.expected_revision
    )
  ) {
    return {
      applied: false,
      conflict: true,
      queue: queueStore().snapshot(workspace_key)
    };
  }
  function joinSubmission() {
    if (
      !submitted ||
      input.shared_request?.version !== undefined ||
      input.shared_request?.revision !== undefined
    ) {
      return null;
    }
    const prior =
      queueStore().snapshot(workspace_key).followup_requests[bead_id];
    if (!sameSubmission(prior, input)) {
      return null;
    }
    return checkFollowup(workspace_key, prior, true).then((result) => {
      const seat = registeredPosition(result.queue, bead_id);
      return input.auto_position && result.applied && seat
        ? { ...result, positions: [seat] }
        : result;
    });
  }
  const existing_submission = joinSubmission();
  if (existing_submission) {
    return existing_submission;
  }
  const admission = await admitBead(
    workspace_key,
    bead_id,
    submitted ||
      !!resolve ||
      !!input.shared_request ||
      !!input.handoff ||
      !!input.auto_position
  );
  const read_lane = input.auto_position ? input.lane : input.lane || 'parallel';
  const prerequisites = writePrerequisites(
    workspace_key,
    [bead_id],
    admission.ok ? read_lane : 'parallel'
  );
  while (prerequisites.now() === null && (await prerequisites.read())) {
    // Ask again: a bead may have joined a chain meanwhile.
  }
  if (input.handoff && admission.ok) {
    const queue = queueStore().snapshot(workspace_key);
    const record = queue.session_handoffs[bead_id];
    if (
      !record ||
      admission.issue?.status !== 'open' ||
      isWorkerIneligible(admission.issue.labels) ||
      admission.issue.metadata?.session_ref !== record.session_ref ||
      admission.issue.metadata?.route !== record.route
    ) {
      return {
        applied: false,
        conflict: false,
        reason: 'handoff_changed',
        queue
      };
    }
  }
  if (
    (input.shared_request &&
      sharedMarked(admission.issue?.metadata) &&
      !admission.shared) ||
    (admission.shared &&
      input.shared_request &&
      admission.issue?.status !== 'open' &&
      !waitingSeatOf(queueStore().snapshot(workspace_key), bead_id)) ||
    !matchesSharedRequest(input.shared_request, [admission])
  ) {
    return {
      applied: false,
      conflict: false,
      admission_reason: admission.reason || 'shared_spec_version',
      queue: queueStore().snapshot(workspace_key)
    };
  }
  if (input.authoring) {
    const store = queueStore();
    const checked = store.snapshot(workspace_key);
    const valid = await input.authoring.verify(checked);
    const failure = authoringFailure(
      store,
      workspace_key,
      input.expected_revision,
      input.authoring.proof.session,
      checked,
      valid,
      input.auto_position
        ? { proof: input.authoring.proof, admissions: [admission] }
        : undefined
    );
    if (failure) {
      return failure;
    }
  }
  if (
    resolve &&
    (!admission.issue ||
      admission.issue.metadata?.route !== 'quick_fix' ||
      admission.issue.metadata.auto_fix_for !== resolveSourceId(resolve.row))
  ) {
    return {
      applied: false,
      conflict: false,
      reason: 'resolve_verification_invalid',
      queue: queueStore().snapshot(workspace_key)
    };
  }
  // Another submission can reach the journal while admission is in flight.
  // Compare the original options before resolving the automatic destination.
  const simultaneous = joinSubmission();
  if (simultaneous) {
    return simultaneous;
  }
  // Nothing below waits before the queue write.
  const waits = prerequisites.now();
  if (waits === null) {
    return {
      applied: false,
      conflict: true,
      queue: queueStore().snapshot(workspace_key)
    };
  }
  if (input.auto_position && admission.ok) {
    const queue = queueStore().snapshot(workspace_key);
    const existing = registeredPosition(queue, bead_id);
    if (
      existing &&
      submitted_revision >= 0 &&
      submitted_revision <= queue.revision
    ) {
      return {
        applied: true,
        conflict: false,
        lane: existing.lane,
        index: existing.index,
        positions: [existing],
        queue
      };
    }
    const refusal = registrationRefusal(admission, bead_id);
    if (refusal) {
      return { applied: false, conflict: false, reason: refusal, queue };
    }
    const choice = registrationSeats(workspace_key, queue, [bead_id], {
      ...input,
      waits
    });
    if ('error' in choice) {
      return {
        applied: false,
        conflict: choice.conflict,
        reason: choice.error,
        queue
      };
    }
    positions = choice.positions;
    input = {
      ...input,
      lane: choice.lane,
      index: choice.index,
      expected_revision: queue.revision
    };
  }
  if (
    submitted &&
    !activeDirectWait(queueStore().snapshot(workspace_key), bead_id)
  ) {
    const store = queueStore();
    const queue = store.snapshot(workspace_key);
    const prior = queue.followup_requests[bead_id];
    const lane = input.lane || 'parallel';
    if (
      prior?.state === 'pending' ||
      input.expected_revision <= (queue.followup_invalid_through[bead_id] ?? -1)
    ) {
      return { applied: false, conflict: true, queue };
    }
    const evidence = placementEvidence(admission.issue);
    let prior_attempt_ids;
    if (admission.ok && evidence) {
      try {
        const source = store.readAttemptsForBead(
          workspace_key,
          evidence.source_id,
          true
        );
        if (source.some(isImplementationSource)) {
          prior_attempt_ids = store
            .readAttemptsForBead(workspace_key, bead_id, true)
            .map((attempt) => attempt.attempt_id);
        }
      } catch {
        return {
          applied: false,
          conflict: false,
          admission_reason: 'bd_snapshot_failed',
          queue
        };
      }
    }
    if (evidence && prior_attempt_ids) {
      if (
        admission.issue?.status !== 'open' ||
        Object.hasOwn(admission.issue.metadata || {}, 'awaiting_user')
      ) {
        return { applied: false, conflict: false, reason: 'rejected', queue };
      }
      const result = store.acceptFollowup(workspace_key, {
        ...input,
        submitted_revision,
        auto_selection,
        ...evidence,
        request_ref:
          input.request_origin?.source === 'hermes_directive'
            ? input.request_origin.ref
            : undefined,
        prior_attempt_ids,
        lane,
        blocks_edges: followupLaneEdges(
          queue,
          lane,
          bead_id,
          evidence.blockers,
          admission.issue.dependents
        )
      });
      if (!result.ok) {
        return {
          applied: false,
          conflict: result.conflict,
          queue: result.queue
        };
      }
      const processing = checkFollowup(
        workspace_key,
        result.queue.followup_requests[bead_id],
        false
      );
      fanout(workspace_key, result.queue);
      const outcome = await processing;
      if (outcome.applied) {
        Promise.resolve(tickWorkerQueue(workspace_key)).catch((err) =>
          log('tick after follow-up: %o', err)
        );
      }
      return outcome.applied && positions
        ? { ...outcome, positions: actualPositions(outcome.queue, positions) }
        : outcome;
    }
  }
  if (!admission.ok) {
    const store = queueStore();
    if (
      resolve &&
      !store.canReserveResolvePlacement(resolve, workspace_key, bead_id)
    ) {
      return {
        applied: false,
        conflict: false,
        reason: 'resolve_verification_invalid',
        queue: store.snapshot(workspace_key)
      };
    }
    const reason = admission.reason || 'git_error';
    // Persist the refusal so the candidate badge renders it for EVERY client
    // (the reply-only admission_reason was droppable — implementation review
    // 2026-07-22 finding 4).
    let recorded = false;
    try {
      recorded = store.recordAdmission(workspace_key, {
        bead_id,
        reason
      }).ok;
    } catch (err) {
      log('admission record failed for %s/%s: %o', workspace_key, bead_id, err);
    }
    const snap = store.snapshot(workspace_key);
    // A REPEATED identical refusal is a no-op write (`recordAdmission` reports
    // `ok:false` without bumping the revision), and so is a throwing one: the
    // fanout obligation is owned by the branches that CHANGED the queue.
    if (recorded) {
      fanout(workspace_key, snap);
    }
    return {
      applied: false,
      conflict: false,
      admission_reason: reason,
      queue: snap
    };
  }
  const place_lane =
    typeof input.lane === 'string' && /^s[1-5]$/.test(input.lane)
      ? input.lane
      : undefined;
  const before = queueStore().snapshot(workspace_key);
  if (
    input.queue_actions === 1 &&
    !input.auto_position &&
    !input.matches_preview
  ) {
    if (
      !queueStore().actionRevisionMatches(
        workspace_key,
        submitted_revision,
        actionKeys(before, 'worker-queue-place', input)
      )
    ) {
      return {
        applied: false,
        conflict: true,
        reason: 'selection_changed',
        queue: before
      };
    }
    input = { ...input, expected_revision: before.revision };
  }
  if (input.matches_preview && !input.matches_preview(before)) {
    return { applied: false, conflict: true, queue: before };
  }
  const store = queueStore();
  if (
    resolve &&
    !store.reserveResolvePlacement(resolve, workspace_key, bead_id)
  ) {
    return {
      applied: false,
      conflict: false,
      reason: 'resolve_verification_invalid',
      queue: before
    };
  }
  /** @type {ReturnType<typeof store.place>|undefined} */
  let result;
  try {
    result = store.place(workspace_key, {
      expected_revision: input.expected_revision,
      bead_id,
      ...(input.handoff ? { handoff: input.handoff } : {}),
      lane: place_lane,
      index: typeof input.index === 'number' ? input.index : undefined,
      authoring: input.authoring?.proof,
      resolve_opening_id: resolve?.opening_id,
      request_origin:
        input.authoring || resolve
          ? undefined
          : (input.request_origin ??
            (submitted ? entryChoice(admission) : undefined)),
      append_only: !!input.matches_preview,
      auto_position: input.auto_position,
      placement_strategy: input.placement_strategy,
      blocks_edges: [
        ...laneBlocksEdges(workspace_key, before, place_lane, bead_id),
        ...registrationEdges(bead_id, admission)
      ],
      waits
    });
  } finally {
    if (resolve && !result?.ok) {
      store.releaseResolvePlacement(resolve, workspace_key, bead_id);
    }
  }
  if (!result.ok) {
    return {
      applied: false,
      conflict: result.conflict,
      ...(result.conflict ? {} : { reason: result.reason || 'rejected' }),
      queue: resolve ? store.snapshot(workspace_key) : result.queue
    };
  }
  // A successful (admission-passed) placement clears any prior refusal —
  // unless the pass itself observed a stale receipt (UI-dlim §3.2), in which
  // case the placement REPLACES the refusal with the non-blocking stale mark
  // so the queued row announces the in-session re-review from the moment it
  // enters the lane.
  const applied = settleAdmission(workspace_key, bead_id, admission);
  if (applied.ok) {
    result = { ...result, queue: applied.queue };
  }
  fanout(workspace_key, result.queue);
  // A placement is the OTHER thing that can fill a free slot, and it is the
  // only dispatch path a discarded bead has (discard spec §1): without this
  // kick an auto_advance-ON queue would sit idle until the next attempt
  // finished. Same fire-and-forget pattern as the toggle-ON tick.
  Promise.resolve(tickWorkerQueue(workspace_key)).catch((err) => {
    log('worker tick after place failed for %s: %o', workspace_key, err);
  });
  const seat = waitingSeatOf(result.queue, bead_id);
  return {
    applied: true,
    conflict: false,
    ...(positions
      ? { positions: actualPositions(result.queue, positions) }
      : {}),
    ...(seat ? { lane: seat.lane, index: seat.index } : {}),
    queue: result.queue
  };
}

/**
 * @typedef {Object} PlacePlanOutcome
 * @property {boolean} applied - True when at least one bead was written.
 * @property {boolean} conflict - True when the revision CAS rejected the write.
 * @property {string} [reason] - Why nothing was written (`snapshot_unavailable`,
 * `plan_group_not_found`, `no_eligible`, `rejected`, or the store's own reason
 * such as `member_present`); absent on success.
 * @property {string[]} placed - Bead ids written into the lane, in anchor order.
 * @property {Array<{ id: string, reason: string }>} skipped - Group members the
 * server's admission refused. REPLY-ONLY: no refusal is persisted for them.
 * @property {Queue} queue - The snapshot the caller should project.
 */

/**
 * Place a plan's open, not-yet-queued issues into one serial lane (UI-ruwu §3).
 *
 * The targets come from the SERVER's own workspace snapshot, never from the
 * request: the plan group's members in anchor order that are `open` and stand
 * in no lane. Each target goes through the same {@link checkWorkerQueueAdmission}
 * a single placement runs; a refused one is reported in `skipped` and left out.
 * One survivor takes the single {@link placeBeadInQueue} path, none writes
 * nothing, and two or more are added in ONE revision-checked store mutation so
 * the group is never half-placed. The `blocks` correction is the final order.
 *
 * @param {string} workspace_key
 * @param {{ plan_path: string, lane: string, expected_revision: number }} input
 * @returns {Promise<PlacePlanOutcome>}
 */
export async function placePlanInQueue(workspace_key, input) {
  const { plan_path, lane, expected_revision } = input;
  /** @type {Array<{ id: string, reason: string }>} */
  const skipped = [];
  /**
   * @param {string} reason
   * @returns {PlacePlanOutcome}
   */
  const nothingWritten = (reason) => ({
    applied: false,
    conflict: false,
    reason,
    placed: [],
    skipped,
    queue: queueStore().snapshot(workspace_key)
  });
  // A stale view is refused before any admission work: the store would reject
  // the write at its own CAS anyway, and a git-backed check per member is the
  // expensive part.
  if (
    !queueStore().placementRevisionMatches(workspace_key, expected_revision)
  ) {
    return {
      applied: false,
      conflict: true,
      placed: [],
      skipped,
      queue: queueStore().snapshot(workspace_key)
    };
  }
  const fetched = await requestWorkspaceSnapshot(
    workspace_key,
    'worker-queue-place-plan'
  );
  const group =
    fetched.ok && !fetched.stale && fetched.snapshot
      ? planGroupForPath(fetched.snapshot, plan_path)
      : null;
  if (!group) {
    return nothingWritten(
      fetched.ok && !fetched.stale
        ? 'plan_group_not_found'
        : 'snapshot_unavailable'
    );
  }
  const standing = new Set(
    laneMemberIds(queueStore().snapshot(workspace_key), true)
  );
  /** @type {Array<{ id: string, admission: AdmissionResult }>} */
  const eligible = [];
  for (const member of group.members) {
    if (member.status !== 'open' || standing.has(member.id)) {
      continue;
    }
    const admission = await admitBead(workspace_key, member.id);
    if (admission.ok) {
      eligible.push({ id: member.id, admission });
    } else {
      skipped.push({ id: member.id, reason: admission.reason || 'git_error' });
    }
  }
  if (eligible.length === 0) {
    return nothingWritten('no_eligible');
  }
  if (eligible.length === 1) {
    const outcome = await placeBeadInQueue(workspace_key, {
      bead_id: eligible[0].id,
      lane,
      expected_revision
    });
    if (typeof outcome.admission_reason === 'string') {
      skipped.push({ id: eligible[0].id, reason: outcome.admission_reason });
    }
    const reason = outcome.admission_reason ? 'no_eligible' : outcome.reason;
    return {
      applied: outcome.applied,
      conflict: outcome.conflict,
      ...(reason ? { reason } : {}),
      placed: outcome.applied ? [eligible[0].id] : [],
      skipped,
      queue: outcome.queue
    };
  }
  const ordered_bead_ids = eligible.map((entry) => entry.id);
  const prerequisites = writePrerequisites(
    workspace_key,
    ordered_bead_ids,
    lane
  );
  let waits = prerequisites.now();
  while (waits === null && (await prerequisites.read())) {
    waits = prerequisites.now();
  }
  const lane_snapshot = queueStore().snapshot(workspace_key);
  if (waits === null) {
    return {
      applied: false,
      conflict: true,
      placed: [],
      skipped,
      queue: lane_snapshot
    };
  }
  const blocks_edges = laneBlocksEdges(
    workspace_key,
    lane_snapshot,
    lane,
    ordered_bead_ids
  );
  // The member's open blockers ride the same snapshot generation, so a member
  // the title cache has not read yet still orders correctly. The edge set spans
  // the lane's standing entries as well as the new targets: a sibling already
  // seated in the lane must still land after a blocker that arrives now.
  const lane_entries = (
    Array.isArray(lane_snapshot.serial_lanes) ? lane_snapshot.serial_lanes : []
  ).find((serial_lane) => serial_lane.id === lane)?.entries;
  const in_lane = new Set([
    ...(Array.isArray(lane_entries)
      ? lane_entries.map((entry) => entry.bead_id)
      : []),
    ...ordered_bead_ids
  ]);
  for (const member of group.members) {
    if (!in_lane.has(member.id)) {
      continue;
    }
    for (const blocker of member.blocked_by) {
      if (
        in_lane.has(blocker) &&
        !blocks_edges.some(
          (edge) => edge.blocker === blocker && edge.blockee === member.id
        )
      ) {
        blocks_edges.push({ blocker, blockee: member.id });
      }
    }
  }
  const result = queueStore().placeSerialGroup(workspace_key, {
    expected_revision,
    lane,
    ordered_bead_ids,
    blocks_edges,
    waits
  });
  if (!result.ok) {
    return {
      applied: false,
      conflict: result.conflict,
      ...(result.conflict ? {} : { reason: result.reason || 'rejected' }),
      placed: [],
      skipped,
      queue: result.queue
    };
  }
  let queue = result.queue;
  for (const entry of eligible) {
    const settled = settleAdmission(workspace_key, entry.id, entry.admission);
    if (settled.ok) {
      queue = settled.queue;
    }
  }
  fanout(workspace_key, queue);
  Promise.resolve(tickWorkerQueue(workspace_key)).catch((err) => {
    log('worker tick after plan place failed for %s: %o', workspace_key, err);
  });
  return {
    applied: true,
    conflict: false,
    placed: ordered_bead_ids,
    skipped,
    queue
  };
}
