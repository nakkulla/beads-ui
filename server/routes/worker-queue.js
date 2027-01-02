/**
 * Session-facing HTTP entry points onto the Worker queue. A session can read
 * the waiting lanes or the UI's recommendation before sending a separate
 * placement request.
 *
 * @import { NextFunction, Request, Response } from 'express'
 * @import { Queue } from '../worker/queue-store.js'
 */
import path from 'node:path';
import { isImplementationAttempt } from '../../app/utils/active-attempts.js';
import { debug } from '../logging.js';
import { getAvailableWorkspaces } from '../registry-watcher.js';
import {
  announceWorkerSessionInquiry,
  forceWorker,
  reconcileWorkerRepoOperations,
  workerAttached,
  workerDirectPrerequisite,
  workerLaunchFeedback,
  workerRepoOperationCoordinator
} from '../worker/attach.js';
import {
  AUTHORING_DEPLOY_PROBE,
  AUTHORING_VERSION,
  RESOLVE_VERSION,
  authoringId,
  authoringVerification,
  resolveVerification
} from '../worker/authoring-evidence.js';
import { verifyAuthoringPlacement } from '../worker/authoring-placement.js';
import { validDeployRequest } from '../worker/deploy-exclusion.js';
import { validDirectRequest } from '../worker/direct-prerequisite.js';
import { WAIT_ID_RE } from '../worker/external-wait/contract.js';
import { recommendPlacement } from '../worker/placement-recommend.js';
import { targetKeys } from '../worker/queue-actions.js';
import { emitQueueChanged } from '../worker/queue-events.js';
import {
  placeBundleInQueue,
  placeBundleShapeOf
} from '../worker/queue-place-bundle.js';
import { placeBeadInQueue } from '../worker/queue-place.js';
import { validAutoPosition } from '../worker/queue-registration.js';
import { isRelocation, relocateQueue } from '../worker/queue-relocate.js';
import { removeBeadFromQueue } from '../worker/queue-remove.js';
import { publicDirectPrerequisites } from '../worker/queue-store.js';
import { validRequestRef } from '../worker/request-origin.js';
import { getWorkerRuntime } from '../worker/runtime.js';
import {
  INQUIRY_ID_RE,
  INQUIRY_STATES,
  makeInquiryId,
  validateInquiryRequest
} from '../worker/session-inquiry/contract.js';
import { SHARED_SPEC_VERSION } from '../worker/shared-design.js';

const log = debug('worker:queue');

/**
 * Resolve a request-supplied `root_dir` to a workspace key.
 *
 * Same rule as `ws/workspace-target.js` — absolute, resolved BEFORE the
 * comparison so a `..` segment cannot smuggle a path past an allow list built
 * from resolved entries, and present in the registry. HTTP has no connected
 * workspace to fall back on, so an absent value is a rejection rather than a
 * default.
 *
 * @param {unknown} raw
 * @returns {string|null} The absolute workspace key, or `null` when the request
 * named a directory it may not touch.
 */
export function workspaceKeyOf(raw) {
  if (typeof raw !== 'string' || raw.length === 0 || !path.isAbsolute(raw)) {
    return null;
  }
  const resolved = path.resolve(raw);
  /** @type {Set<string>} */
  let allowed;
  try {
    allowed = new Set(
      getAvailableWorkspaces().map((workspace) => path.resolve(workspace.path))
    );
  } catch {
    // An unreadable registry cannot vouch for anything, and fail-closed is the
    // only safe direction for a path check.
    return null;
  }
  return allowed.has(resolved) ? resolved : null;
}

/**
 * @param {unknown} entries
 * @returns {{ bead_id: string, added_at: number }[]}
 */
function projectEntries(entries) {
  return (Array.isArray(entries) ? entries : []).map((entry) => ({
    bead_id: entry.bead_id,
    added_at: entry.added_at
  }));
}

/**
 * The waiting lanes, parallel first, serial lanes truncated to the configured
 * count (UI-16b8 §4's cut: a lane beyond `serial_lane_count` is inert storage,
 * not a place anything may be put).
 *
 * @param {Queue} queue
 */
function projectLanes(queue) {
  const serial_lanes = Array.isArray(queue.serial_lanes)
    ? queue.serial_lanes
    : [];
  const count =
    typeof queue.serial_lane_count === 'number' ? queue.serial_lane_count : 0;
  return [
    { id: 'parallel', entries: projectEntries(queue.queue) },
    ...serial_lanes
      .slice(0, count)
      .map((lane) => ({ id: lane.id, entries: projectEntries(lane.entries) }))
  ];
}

/**
 * Beads holding a lane RIGHT NOW, one row per bead.
 *
 * `status === 'running'` is the whole test: a paused attempt keeps that status
 * (the pause lives in `control`) and keeps its lane binding, which is exactly
 * the occupancy a session must see before it picks a serial lane. When a bead
 * has several such attempts the LAST insertion wins, matching how every other
 * reader here resolves "this bead's latest attempt".
 *
 * @param {Queue} queue
 * @returns {{ bead_id: string, serial_lane_id: string|null }[]}
 */
function projectRunning(queue) {
  /** @type {Map<string, string|null>} */
  const by_bead = new Map();
  const attempts =
    queue.attempts && typeof queue.attempts === 'object' ? queue.attempts : {};
  for (const attempt of Object.values(attempts)) {
    if (attempt.status !== 'running') {
      continue;
    }
    by_bead.set(attempt.bead_id, attempt.serial_lane_id ?? null);
  }
  return [...by_bead].map(([bead_id, serial_lane_id]) => ({
    bead_id,
    serial_lane_id
  }));
}

/**
 * Every attempt the live queue still holds, so a session can tell whether it is
 * taking over Worker-dispatched work before it resolves its own mode (spec §7).
 *
 * The selector is deliberately the SAME one `pr-actions.js` uses to find the
 * attempt whose frozen `receipt_baseline` the merge gate compares against: a
 * narrower set here would leave the session unwarned on exactly the statuses
 * that still produce a forgery finding. Status is projected for the session's
 * own message, not for the judgement (D3).
 *
 * @param {Queue} queue
 * @returns {{ attempt_id: string, bead_id: string, status: string|null, kind: string|null }[]}
 */
function projectAttempts(queue) {
  const attempts =
    queue.attempts && typeof queue.attempts === 'object' ? queue.attempts : {};
  /** @type {{ attempt_id: string, bead_id: string, status: string|null, kind: string|null }[]} */
  const rows = [];
  for (const attempt of Object.values(attempts)) {
    if (
      !attempt ||
      /** @type {any} */ (attempt).external_conflict === true ||
      !isImplementationAttempt(attempt)
    ) {
      continue;
    }
    rows.push({
      attempt_id: attempt.attempt_id,
      bead_id: attempt.bead_id,
      status: attempt.status,
      ...(attempt.continuity ? { continuity: attempt.continuity } : {}),
      ...(attempt.discord_delivery
        ? { discord_delivery: attempt.discord_delivery }
        : {}),
      kind: /** @type {any} */ (attempt).kind ?? null
    });
  }
  return rows;
}

/**
 * @param {Queue} queue
 * @returns {{ bead_id: string, serial_lane_id: string|null }[]}
 */
function projectPrWait(queue) {
  return (Array.isArray(queue.pr_wait) ? queue.pr_wait : []).map((entry) => ({
    bead_id: entry.bead_id,
    serial_lane_id: entry.serial_lane_id ?? null
  }));
}

/**
 * @param {Request} req
 * @param {Response} res
 * @param {string|null} revision
 */
export function workerAuthoringOpeningHandler(req, res, revision) {
  res.set('Cache-Control', 'no-store');
  const { root_dir, session } = req.query;
  if (
    session === AUTHORING_DEPLOY_PROBE &&
    typeof root_dir === 'string' &&
    path.isAbsolute(root_dir)
  ) {
    res.status(200).json({ version: AUTHORING_VERSION, revision });
    return;
  }
  const root = workspaceKeyOf(root_dir);
  if (root === null || typeof session !== 'string' || !authoringId(session)) {
    res.status(400).json({ ok: false, error: 'bad_request' });
    return;
  }
  const { authoring_openings } = getWorkerRuntime().queueStore.snapshot(root);
  const opening = authoring_openings[session];
  if (opening?.root !== root || opening.session !== session) {
    res.status(404).json({ ok: false, error: 'opening_not_found' });
    return;
  }
  res.status(200).json(opening);
}

/** @param {string} session */
function findResolveOpening(session) {
  const store = getWorkerRuntime().queueStore;
  const roots = new Set(
    getAvailableWorkspaces().map((workspace) => path.resolve(workspace.path))
  );
  const matches = [...roots].flatMap((root) => {
    const opening = store.resolveOpening(root, session);
    return opening ? [opening] : [];
  });
  const distinct = new Map(
    matches.map((opening) => [
      JSON.stringify([opening.root, opening.row, opening.opening_id]),
      opening
    ])
  );
  return distinct.size === 1 ? matches[0] : null;
}

/**
 * @param {Request} req
 * @param {Response} res
 * @param {string|null} revision
 */
export function workerResolveOpeningHandler(req, res, revision) {
  res.set('Cache-Control', 'no-store');
  const { session } = req.query;
  if (session === AUTHORING_DEPLOY_PROBE) {
    res.status(200).json({ version: RESOLVE_VERSION, revision });
    return;
  }
  if (typeof session !== 'string' || !authoringId(session)) {
    res.status(400).json({ ok: false, error: 'bad_request' });
    return;
  }
  const opening = findResolveOpening(session);
  if (!opening) {
    res.status(404).json({ ok: false, error: 'opening_not_found' });
    return;
  }
  res.status(200).json(opening);
}

/** @param {Response} res */
function rejectResolveVerification(res) {
  res.set('Cache-Control', 'no-store');
  res.json({
    ok: true,
    applied: false,
    conflict: false,
    reason: 'resolve_verification_invalid'
  });
}

/**
 * @param {string} root
 * @param {unknown} raw
 * @param {number} revision
 * @param {string[]} members
 * @param {Response} res
 * @param {boolean} [shared]
 * @returns {import('../worker/authoring-placement.js').PlacementAuthorization|null}
 */
function checkAuthoringPlacement(
  root,
  raw,
  revision,
  members,
  res,
  shared = false
) {
  const proof = authoringVerification(raw);
  const store = getWorkerRuntime().queueStore;
  if (!store.placementRevisionMatches(root, revision)) {
    res.json({
      ok: true,
      applied: false,
      conflict: true,
      revision: store.snapshot(root).revision
    });
    return null;
  }
  if (!proof) {
    res.json({
      ok: true,
      applied: false,
      conflict: false,
      reason: 'authoring_verification_invalid'
    });
    return null;
  }
  return {
    proof,
    verify: (queue) => {
      const placed = [
        ...projectLanes(queue).flatMap((lane) => lane.entries),
        ...projectRunning(queue),
        ...projectPrWait(queue)
      ].map((row) => row.bead_id);
      return verifyAuthoringPlacement(root, queue, proof, members, {
        placed,
        shared
      });
    }
  };
}

/**
 * GET /api/worker/queue?root_dir=<abs>
 *
 * Projects the queue snapshot a session needs to choose a lane: the waiting
 * lanes plus who is occupying a serial lane without waiting in it (`running`,
 * `pr_wait`). Derived entirely from the existing snapshot — no new durable
 * field backs any of it.
 *
 * @param {Request} req
 * @param {Response} res
 */
export function workerQueueGetHandler(req, res) {
  const workspace_key = workspaceKeyOf(req.query.root_dir);
  if (workspace_key === null) {
    res.status(400).json({ ok: false, error: 'bad_request' });
    return;
  }
  res.set('Cache-Control', 'no-store');
  res.status(200).json({ ok: true, ...sessionQueueView(workspace_key) });
}

/**
 * @param {Request} req
 * @param {Response} res
 */
export async function workerDirectPrerequisiteHandler(req, res) {
  res.set('Cache-Control', 'no-store');
  const root = workspaceKeyOf(req.body?.root_dir);
  if (!root || !validDirectRequest(req.body)) {
    res.status(400).json({ ok: false, error: 'bad_request' });
    return;
  }
  const { operation, version, bead_id, round, request_id } = req.body;
  const result = await workerDirectPrerequisite(root, req.body);
  res.status(200).json(
    result ?? {
      ok: true,
      operation,
      version,
      bead_id,
      round,
      request_id,
      outcome: 'unknown'
    }
  );
}

/**
 * The queue a session reads and the queue a force request answers with
 * (worker-force-api §1): one projection, so the two never disagree.
 *
 * @param {string} workspace_key
 */
function sessionQueueView(workspace_key) {
  const queue = getWorkerRuntime().queueStore.snapshot(workspace_key);
  const coordinator = workerRepoOperationCoordinator(workspace_key);
  const cards = coordinator?.deployCards(queue);
  const launch_feedback = workerLaunchFeedback(workspace_key, queue);
  return {
    revision: queue.revision,
    auto_position: true,
    queue_actions: 1,
    shared_spec_version: SHARED_SPEC_VERSION,
    direct_prerequisite: { version: 1 },
    direct_prerequisites: publicDirectPrerequisites(queue),
    ...(launch_feedback ? { launch_feedback } : {}),
    serial_lane_count: queue.serial_lane_count,
    lanes: projectLanes(queue),
    running: projectRunning(queue),
    pr_wait: projectPrWait(queue),
    attempts: projectAttempts(queue),
    ...(cards && Object.keys(cards).length ? { deploy_cards: cards } : {}),
    repo_operations: coordinator?.cancellationTargets(queue) ?? []
  };
}

/**
 * POST /api/worker/force (worker-force-api §1).
 *
 * Body `{ request_id, root_dir, target, action, actor, reason?, pin?,
 * interrupt?, path?, value? }`. A request that is itself wrong is a 400 with
 * its `code`; everything else is a 200 whose `outcome` says what happened. A
 * click is accepted over the WebSocket only.
 *
 * @param {Request} req
 * @param {Response} res
 */
export async function workerForceHandler(req, res) {
  res.set('Cache-Control', 'no-store');
  const body = /** @type {any} */ (req.body || {});
  const workspace = workspaceKeyOf(body.root_dir);
  if (workspace === null) {
    res.status(400).json({
      ok: false,
      error: 'bad_request',
      code: 'workspace_unknown',
      message: 'root_dir is not a registered workspace'
    });
    return;
  }
  const answer = await forceWorker(workspace, body, 'rest');
  if (!answer.ok) {
    res.status(400).json({
      ok: false,
      error: 'bad_request',
      code: answer.code,
      message: answer.message
    });
    return;
  }
  res.status(200).json({ ...answer, queue: sessionQueueView(workspace) });
}

/**
 * Read a placement recommendation for POST /api/worker/queue/recommend.
 * Strategy and merge risks are response-only. Both placement routes below
 * pass explicit fields so a conversation cannot set a UI preview strategy.
 *
 * @param {Request} req
 * @param {Response} res
 */
export function workerQueueRecommendHandler(req, res) {
  const body = req.body || {};
  const workspace_key = workspaceKeyOf(body.root_dir);
  const bead_ids = body.bead_ids;
  if (
    workspace_key === null ||
    !Array.isArray(bead_ids) ||
    bead_ids.length === 0 ||
    bead_ids.some((id) => typeof id !== 'string' || id.trim().length === 0)
  ) {
    res.status(400).json({ ok: false, error: 'bad_request' });
    return;
  }
  res.set('Cache-Control', 'no-store');
  res
    .status(200)
    .json(recommendPlacement(workspace_key, [...new Set(bead_ids)]));
}

/**
 * POST /api/worker/queue/place
 *
 * Body `{ root_dir, bead_id, lane?, index?, expected_revision, request_ref? }`. Runs the same
 * shared body the WS mutation runs, so a session placement is indistinguishable
 * from a drag in the Worker tab — including the fanout every subscriber sees.
 *
 * `expected_revision` is REQUIRED here, unlike the WS payload's tolerant
 * default: the session chose this seat from a snapshot it fetched separately,
 * so the placement fingerprint at that revision must still match.
 *
 * @param {Request} req
 * @param {Response} res
 */
export async function workerQueuePlaceHandler(req, res) {
  const body = /** @type {any} */ (req.body || {});
  const workspace_key = workspaceKeyOf(body.root_dir);
  const lane_ok =
    body.lane === undefined ||
    (typeof body.lane === 'string' && /^(parallel|s[1-5])$/.test(body.lane));
  const has_request_ref = Object.hasOwn(body, 'request_ref');
  if (
    workspace_key === null ||
    typeof body.bead_id !== 'string' ||
    body.bead_id.length === 0 ||
    !lane_ok ||
    !validAutoPosition(body, false) ||
    (has_request_ref && !validRequestRef(body.request_ref)) ||
    !Number.isInteger(body.expected_revision) ||
    (body.index !== undefined && !Number.isInteger(body.index))
  ) {
    res.status(400).json({ ok: false, error: 'bad_request' });
    return;
  }
  res.set('Cache-Control', 'no-store');
  const automatic = Object.hasOwn(body, 'authoring_verification');
  const resolve_provided = Object.hasOwn(body, 'resolve_verification');
  const resolve_proof = resolve_provided
    ? resolveVerification(body.resolve_verification)
    : null;
  const opening =
    resolve_proof && !automatic && resolve_proof.target === body.bead_id
      ? findResolveOpening(resolve_proof.session)
      : null;
  if (
    resolve_provided &&
    (!opening ||
      opening.row !== resolve_proof?.row ||
      opening.opening_id !== resolve_proof.opening_id)
  ) {
    rejectResolveVerification(res);
    return;
  }
  const proof = automatic
    ? checkAuthoringPlacement(
        workspace_key,
        body.authoring_verification,
        body.auto_position
          ? getWorkerRuntime().queueStore.snapshot(workspace_key).revision
          : body.expected_revision,
        [body.bead_id],
        res,
        body.shared_spec_version === SHARED_SPEC_VERSION
      )
    : null;
  if (automatic && !proof) {
    return;
  }
  const outcome = await placeBeadInQueue(
    workspace_key,
    {
      bead_id: body.bead_id,
      auto_position: body.auto_position,
      request_origin:
        !automatic && !opening && has_request_ref
          ? { source: 'hermes_directive', ref: body.request_ref }
          : undefined,
      shared_request: {
        version: body.shared_spec_version,
        revision: body.shared_spec_revision
      },
      lane: body.lane,
      index: body.index,
      expected_revision: body.expected_revision,
      ...(proof ? { authoring: proof } : {}),
      ...(opening ? { resolve: opening } : {})
    },
    !automatic && !opening
  );
  if (outcome.reason === 'resolve_verification_invalid') {
    rejectResolveVerification(res);
    return;
  }
  if (body.auto_position) {
    const { queue, ...result } = outcome;
    res.status(200).json({ ok: true, ...result, revision: queue.revision });
    return;
  }
  if (typeof outcome.admission_reason === 'string') {
    res.status(200).json({
      ok: true,
      applied: false,
      conflict: false,
      admission_reason: outcome.admission_reason
    });
    return;
  }
  if (!outcome.applied) {
    res.status(200).json(
      outcome.conflict
        ? {
            ok: true,
            applied: false,
            conflict: true,
            revision: outcome.queue.revision
          }
        : {
            ok: true,
            applied: false,
            conflict: false,
            reason: outcome.reason || 'rejected'
          }
    );
    return;
  }
  res.status(200).json({
    ok: true,
    applied: true,
    lane: outcome.lane,
    index: outcome.index,
    revision: outcome.queue.revision
  });
}

/**
 * POST /api/worker/queue/place-bundle
 *
 * Body `{ root_dir, expected_revision, lane, binds, steps }` (UI-blx2 §3.4).
 * Optional HTTP-only pair `request_bead_id` and `request_ref` names one
 * selected step before automatic positioning, independent of its order.
 * Runs the same shared body the WS `worker-queue-place-bundle` runs, fanout
 * included. `expected_revision` is REQUIRED, as for `place`: the session built
 * the bundle from a snapshot it fetched separately.
 *
 * Replies 200 with `{ ok, applied:true, revision }`, or `applied:false` and
 * one of `conflict:true` + `revision`, `admission_reason` + `bead_id`, or the
 * store's `reason`.
 *
 * @param {Request} req
 * @param {Response} res
 */
export async function workerQueuePlaceBundleHandler(req, res) {
  const body = /** @type {any} */ (req.body || {});
  if (Object.hasOwn(body, 'resolve_verification')) {
    rejectResolveVerification(res);
    return;
  }
  const workspace_key = workspaceKeyOf(body.root_dir);
  const shape = placeBundleShapeOf(body);
  const has_request_ref = Object.hasOwn(body, 'request_ref');
  if (
    workspace_key === null ||
    !validAutoPosition(body, true) ||
    (!body.auto_position &&
      (typeof body.lane !== 'string' || !/^s[1-5]$/.test(body.lane))) ||
    shape === null ||
    has_request_ref !== Object.hasOwn(body, 'request_bead_id') ||
    (has_request_ref &&
      (!validRequestRef(body.request_ref) ||
        shape.binds.includes(body.request_bead_id) ||
        shape.steps.filter((step) => step.bead_id === body.request_bead_id)
          .length !== 1)) ||
    !Number.isInteger(body.expected_revision)
  ) {
    res.status(400).json({ ok: false, error: 'bad_request' });
    return;
  }
  res.set('Cache-Control', 'no-store');
  const automatic = Object.hasOwn(body, 'authoring_verification');
  const proof = automatic
    ? checkAuthoringPlacement(
        workspace_key,
        body.authoring_verification,
        body.auto_position
          ? getWorkerRuntime().queueStore.snapshot(workspace_key).revision
          : body.expected_revision,
        shape.steps.map((step) => step.bead_id),
        res,
        body.shared_spec_version === SHARED_SPEC_VERSION
      )
    : null;
  if (automatic && !proof) {
    return;
  }
  const outcome = await placeBundleInQueue(workspace_key, {
    lane: body.lane,
    auto_position: body.auto_position,
    index: body.index,
    binds: shape.binds,
    steps: shape.steps,
    requested_step:
      !automatic && has_request_ref
        ? {
            bead_id: body.request_bead_id,
            request_origin: {
              source: 'hermes_directive',
              ref: body.request_ref
            }
          }
        : undefined,
    shared_request: {
      version: body.shared_spec_version,
      revision: body.shared_spec_revision
    },
    expected_revision: body.expected_revision,
    ...(proof ? { authoring: proof } : {})
  });
  if (body.auto_position) {
    const { queue, ...result } = outcome;
    res.status(200).json({ ok: true, ...result, revision: queue.revision });
    return;
  }
  if (typeof outcome.admission_reason === 'string') {
    res.status(200).json({
      ok: true,
      applied: false,
      conflict: false,
      admission_reason: outcome.admission_reason,
      bead_id: outcome.bead_id
    });
    return;
  }
  if (!outcome.applied) {
    res.status(200).json(
      outcome.conflict
        ? {
            ok: true,
            applied: false,
            conflict: true,
            revision: outcome.queue.revision
          }
        : {
            ok: true,
            applied: false,
            conflict: false,
            reason: outcome.reason || 'rejected'
          }
    );
    return;
  }
  res.status(200).json({
    ok: true,
    applied: true,
    revision: outcome.queue.revision
  });
}

/** @param {Request} req
 * @param {Response} res */
export async function workerQueueRelocateHandler(req, res) {
  res.set('Cache-Control', 'no-store');
  const workspace = workspaceKeyOf(req.body?.root_dir);
  if (!workspace || !isRelocation(req.body)) {
    res.status(400).json({
      ok: false,
      error: 'bad_request',
      applied: false,
      conflict: false,
      reason: 'bad_request'
    });
    return;
  }
  res.status(200).json(await relocateQueue(workspace, req.body));
}

/**
 * POST /api/worker/queue/remove with required root_dir, bead_id and revision.
 *
 * @param {Request} req
 * @param {Response} res
 */
export function workerQueueRemoveHandler(req, res) {
  res.set('Cache-Control', 'no-store');
  const body = /** @type {any} */ (req.body || {});
  const workspace_key = workspaceKeyOf(body.root_dir);
  if (
    workspace_key === null ||
    typeof body.bead_id !== 'string' ||
    body.bead_id.length === 0 ||
    !Number.isInteger(body.expected_revision)
  ) {
    res.status(400).json({ ok: false, error: 'bad_request' });
    return;
  }
  const result = removeBeadFromQueue(workspace_key, {
    bead_id: body.bead_id,
    expected_revision:
      body.queue_actions === 1 &&
      getWorkerRuntime().queueStore.actionRevisionMatches(
        workspace_key,
        body.expected_revision,
        targetKeys(body.bead_id)
      )
        ? getWorkerRuntime().queueStore.snapshot(workspace_key).revision
        : body.expected_revision
  });
  sendQueueResult(res, result);
}

/**
 * @param {Request} req
 * @param {Response} res
 */
export async function workerRepoOperationCancelHandler(req, res) {
  return excludeOperation(req, res, 'cancel');
}

/** @param {Request} req
 * @param {Response} res */
export async function workerRepoOperationSkipHandler(req, res) {
  return excludeOperation(req, res, 'skip-deploy');
}

/** @param {Request} req
 * @param {Response} res
 * @param {import('../worker/deploy-exclusion.js').DeployAction} action */
async function excludeOperation(req, res, action) {
  res.set('Cache-Control', 'no-store');
  const { root_dir, operation_id, expected_revision } = req.body || {};
  const workspace = workspaceKeyOf(root_dir);
  const card =
    action === 'skip-deploy' ||
    Object.keys(req.body || {}).some(
      (key) => !['root_dir', 'operation_id', 'expected_revision'].includes(key)
    );
  const referrer = req.get('referer');
  if (
    req.get('sec-fetch-site') === 'cross-site' ||
    (referrer && /^\/next(?:\/|$)/.test(URL.parse(referrer)?.pathname ?? '')) ||
    req.body?.read_only === true
  ) {
    res.status(403).json({ ok: false, error: 'read_only' });
    return;
  }
  if (
    workspace === null ||
    (card && !validDeployRequest(req.body, action)) ||
    typeof operation_id !== 'string' ||
    !/^\S+$/.test(operation_id) ||
    !Number.isSafeInteger(expected_revision) ||
    expected_revision < 0
  ) {
    res.status(400).json({ ok: false, error: 'bad_request' });
    return;
  }
  const coordinator = workerRepoOperationCoordinator(workspace);
  if (!coordinator) {
    res.json({
      ok: true,
      applied: false,
      conflict: false,
      reason: 'no_attachment'
    });
    return;
  }
  let applied = false;
  if (card) {
    const result = await coordinator.excludeDeploy(
      action,
      req.body,
      () =>
        workspaceKeyOf(root_dir) === workspace &&
        workerRepoOperationCoordinator(workspace) === coordinator
    );
    applied = result.applied && !('replayed' in result);
    res.json({ ok: true, ...result });
  } else {
    const result = await coordinator.cancel(operation_id, expected_revision);
    sendQueueResult(res, result);
    applied = result.ok;
  }
  if (applied) {
    emitQueueChanged(workspace);
    void reconcileWorkerRepoOperations(workspace).catch((error) => {
      log('reconcile after cancellation failed for %s: %o', workspace, error);
    });
  }
}

/**
 * @param {Response} res
 * @param {import('../worker/queue-store.js').QueueOpResult} result
 */
function sendQueueResult(res, result) {
  if (result.ok) {
    res
      .status(200)
      .json({ ok: true, applied: true, revision: result.queue.revision });
    return;
  }
  res.status(200).json(
    result.conflict
      ? {
          ok: true,
          applied: false,
          conflict: true,
          revision: result.queue.revision
        }
      : {
          ok: true,
          applied: false,
          conflict: false,
          reason: result.reason || 'rejected'
        }
  );
}

/**
 * @param {'register'|'hold'|'get'|'check'|'stop'|'resume'} method
 * @returns {(req:Request, res:Response)=>Promise<void>}
 */
function externalWaitHandler(method) {
  return async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const body = req.body || {};
    const workspace = workspaceKeyOf(
      method === 'get' ? req.query.root_dir : body.root_dir
    );
    const wait_id = req.params.id;
    if (workspace === null) {
      res.status(400).json({
        ok: false,
        error: 'bad_request',
        message:
          'root_dir could not be verified as a registered workspace root; send the absolute workspace root path, not a worktree path'
      });
      return;
    }
    if (
      method !== 'register' &&
      (typeof wait_id !== 'string' || !WAIT_ID_RE.test(wait_id))
    ) {
      res.status(400).json({
        ok: false,
        error: 'bad_request',
        message: 'wait_id is not a valid external wait id'
      });
      return;
    }
    try {
      const service = getWorkerRuntime().externalWait;
      const result =
        method === 'register'
          ? await service.register(workspace, body)
          : method === 'resume'
            ? await service.resume(workspace, wait_id, body.mode)
            : await service[method](workspace, wait_id);
      const status = 'status' in result ? result.status : 200;
      res.status(status).json(result);
    } catch {
      res.status(500).json({ ok: false, error: 'internal_error' });
    }
  };
}

export const externalWaitRegisterHandler = externalWaitHandler('register');
export const externalWaitHoldHandler = externalWaitHandler('hold');
export const externalWaitGetHandler = externalWaitHandler('get');
export const externalWaitCheckHandler = externalWaitHandler('check');
export const externalWaitStopHandler = externalWaitHandler('stop');
export const externalWaitResumeHandler = externalWaitHandler('resume');

/**
 * POST /api/worker/session-inquiry (UI-gske §3.1, dotfiles workflow-state.yaml
 * session_inquiry `register`).
 *
 * The base-sync set-aside resolution session registers its human-needed row by
 * (repo, ref). `repo` is matched to a registered workspace by the same rule as
 * every other route here. An unattached workspace stores the row and nothing
 * else (UI-gske §4); an attached one sends the once-only push after
 * `notified_at` is written. Every non-200 body is JSON, because the CLI reads
 * a non-JSON 4xx as an unreachable Worker.
 *
 * @param {Request} req
 * @param {Response} res
 */
export async function sessionInquiryRegisterHandler(req, res) {
  res.set('Cache-Control', 'no-store');
  try {
    const checked = validateInquiryRequest(req.body);
    if (!checked.ok) {
      res
        .status(400)
        .json({ ok: false, error: 'bad_request', message: checked.message });
      return;
    }
    const workspace = workspaceKeyOf(checked.value.repo);
    if (workspace === null) {
      res.status(400).json({
        ok: false,
        error: 'bad_request',
        message: 'repo is not a registered workspace'
      });
      return;
    }
    const attached = workerAttached(workspace);
    const result = getWorkerRuntime().queueStore.upsertSessionInquiry(
      workspace,
      { ...checked.value, repo: workspace },
      { at: Date.now(), makeId: makeInquiryId, notify: attached }
    );
    const row = result.row;
    if (!row) {
      res.status(500).json({ ok: false, error: 'internal_error' });
      return;
    }
    if (result.changed) {
      emitQueueChanged(workspace);
    }
    if (result.created && attached) {
      await announceWorkerSessionInquiry(workspace, row);
    }
    res
      .status(200)
      .json({ id: row.id, state: row.state, created: result.created });
  } catch {
    res.status(500).json({ ok: false, error: 'internal_error' });
  }
}

/**
 * POST /api/worker/session-inquiry/:id/state (UI-gske §3.1, dotfiles
 * workflow-state.yaml session_inquiry `state`).
 *
 * The body carries no `repo`, so the id is looked up across every registered
 * workspace's queue. A malformed body is a 400; the contract's own answers are
 * 404 for an unknown id, 200 for an applied or same-state request and 409 for
 * a transition outside the table.
 *
 * @param {Request} req
 * @param {Response} res
 */
export function sessionInquiryStateHandler(req, res) {
  res.set('Cache-Control', 'no-store');
  try {
    const body = /** @type {any} */ (req.body || {});
    const id = req.params.id;
    if (
      !INQUIRY_STATES.includes(body.state) ||
      (body.note !== undefined &&
        body.note !== null &&
        typeof body.note !== 'string')
    ) {
      res.status(400).json({
        ok: false,
        error: 'bad_request',
        message: `state must be one of ${INQUIRY_STATES.join(', ')}`
      });
      return;
    }
    const store = getWorkerRuntime().queueStore;
    /** @type {string|null} */
    let workspace = null;
    if (typeof id === 'string' && INQUIRY_ID_RE.test(id)) {
      for (const entry of getAvailableWorkspaces()) {
        const key = path.resolve(entry.path);
        if (Object.hasOwn(store.snapshot(key).session_inquiries || {}, id)) {
          workspace = key;
          break;
        }
      }
    }
    if (workspace === null) {
      res.status(404).json({ ok: false, error: 'unknown_id' });
      return;
    }
    const moved = store.transitionSessionInquiry(workspace, id, {
      state: body.state,
      note: typeof body.note === 'string' ? body.note : null,
      at: Date.now()
    });
    // dotfiles workflow-state.yaml session_inquiry: `same_state: no_op_200`
    // is checked before the transition table (closed -> closed included), and
    // `invalid_transition: reject_409_without_state_change`.
    if (moved.outcome === 'same') {
      res.status(200).json({ id, state: body.state });
      return;
    }
    if (moved.outcome === 'invalid') {
      res.status(409).json({
        ok: false,
        error: 'invalid_transition',
        message: `${moved.row?.state ?? '?'} -> ${body.state} is not an allowed transition`
      });
      return;
    }
    if (moved.outcome !== 'moved') {
      res.status(404).json({ ok: false, error: 'unknown_id' });
      return;
    }
    emitQueueChanged(workspace);
    res.status(200).json({ id, state: body.state });
  } catch {
    res.status(500).json({ ok: false, error: 'internal_error' });
  }
}

/**
 * Error middleware for the session-inquiry routes (UI-gske §3.1): a body
 * `express.json` rejects never reaches the handlers, and Express would answer
 * it in HTML, which the CLI reads as an unreachable Worker.
 *
 * @param {unknown} err
 * @param {Request} _req
 * @param {Response} res
 * @param {NextFunction} next
 */
export function sessionInquiryErrorHandler(err, _req, res, next) {
  if (res.headersSent) {
    next(err);
    return;
  }
  const status = /** @type {{ status?: unknown }} */ (err)?.status;
  if (typeof status === 'number' && status >= 400 && status < 500) {
    res.status(status).json({
      ok: false,
      error: 'bad_request',
      message: 'request body is not valid JSON'
    });
    return;
  }
  res.status(500).json({ ok: false, error: 'internal_error' });
}
