/**
 * The `[적용]` and `[전체 적용]` sends of the placement preview (UI-izba §4.7).
 *
 * The drag controller's `sendCas` resends once on ANY conflict. A recommended
 * place is computed on one snapshot, so after a conflict or a newer snapshot
 * these sends recompute it and send the recomputed place instead (UI-teg1).
 * They own that CAS rule and take everything else (transport, the snapshot
 * source, the recompute and the adopt step) from the caller.
 *
 * The unit of a send is the bundle (UI-blx2 §3.3): a lone candidate goes as
 * `worker-queue-place`, any bundle with a bind, a move or a second candidate
 * as ONE `worker-queue-place-bundle`, so no partner or candidate can start
 * between its steps.
 *
 * @import { PlacementPlan, PlannedPlacement } from './compute.js'
 * @import {PlacementStrategy} from '../../../server/placement/wire.js'
 */
import {
  isPlacementStrategy,
  placementStrategy
} from '../../../server/placement/wire.js';
import { isLonePlace, serialLaneNumber, waitingLayout } from './compute.js';

const MAX_CONFLICT_RETRIES = 5;

/**
 * @typedef {(type: string, payload?: unknown) => Promise<any>} PlacementTransport
 */

/**
 * The outcome of one recommended send.
 *
 * - `applied`: the store took it; `placement` is the place that went in.
 * - `moved`: the candidate has no sendable place on the newest snapshot;
 *   nothing more was sent. `placement` is the newest computed place (null when
 *   the candidate is no longer placeable on the new snapshot).
 * - `contended`: the conflict retry limit was exhausted; the queue is the last
 *   conflict snapshot.
 * - `refused`: the store or admission refused it; `reason` is the admission
 *   reason when there is one.
 * - `grow_refused`: the place needs more serial lanes and the store refused
 *   to add them (UI-lsr4 §3.3); nothing was placed.
 * - `unsupported`: the server does not know `worker-queue-place-bundle`
 *   (`unknown_type`, UI-blx2 §3.9); nothing was placed.
 * - `error`: the transport threw.
 *
 * @typedef {{ status: 'applied', queue: any, placement: PlannedPlacement }|{ status: 'moved', placement: PlannedPlacement|null, queue: any }|{ status: 'contended', queue: any }|{ status: 'refused', reason: string|null, placement: PlannedPlacement, queue: any }|{ status: 'grow_refused' }|{ status: 'unsupported' }|{ status: 'error', message: string }} PlacementSendResult
 */

/**
 * Whether a rejected request is the server's `unknown_type` reply.
 *
 * @param {unknown} error
 * @returns {boolean}
 */
function isUnknownType(error) {
  return (
    !!error &&
    typeof error === 'object' &&
    /** @type {Record<string, unknown>} */ (error).code === 'unknown_type'
  );
}

/**
 * @param {unknown} error
 * @returns {string}
 */
function errorMessage(error) {
  if (typeof error === 'string' && error.length > 0) {
    return error;
  }
  if (error && typeof error === 'object') {
    const value = /** @type {Record<string, any>} */ (error);
    if (typeof value.message === 'string' && value.message.length > 0) {
      return value.message;
    }
  }
  return '요청에 실패했습니다';
}

/**
 * The `worker-queue-place` payload of one computed place.
 *
 * @param {PlannedPlacement} placement
 * @param {number} revision
 * @param {string} root_dir
 * @returns {Record<string, unknown>}
 */
export function placePayload(placement, revision, root_dir) {
  return {
    bead_id: placement.id,
    lane: placement.lane,
    index: placement.index,
    ...(root_dir ? { root_dir } : {}),
    expected_revision: revision
  };
}

/**
 * The `worker-queue-place-bundle` payload of the bundle a computed place
 * belongs to (UI-blx2 §3.4): the bind, then every move and place with the
 * index the store splices it at.
 *
 * @param {PlannedPlacement} placement
 * @param {number} revision
 * @param {string} root_dir
 * @returns {Record<string, unknown>}
 */
export function bundlePayload(placement, revision, root_dir) {
  const steps = placement.bundle_steps;
  return {
    lane: placement.lane,
    binds: steps.filter((step) => step.kind === 'bind').map((step) => step.id),
    steps: steps
      .filter((step) => step.kind !== 'bind')
      .map((step) => ({ bead_id: step.id, index: step.index })),
    ...(root_dir ? { root_dir } : {}),
    expected_revision: revision
  };
}

/**
 * Why the store or admission refused a send: the admission reason, naming
 * the bundle step it refused, else the store's own reason.
 *
 * @param {any} response
 * @returns {string|null}
 */
function refusalReason(response) {
  if (response && typeof response.admission_reason === 'string') {
    return typeof response.bead_id === 'string'
      ? `${response.admission_reason} (${response.bead_id})`
      : response.admission_reason;
  }
  return response && typeof response.reason === 'string'
    ? response.reason
    : null;
}

/**
 * The toast a refused or failed send becomes; the same sentences the
 * `[↴ 대기로]` path shows.
 *
 * @param {PlacementSendResult} result
 * @returns {string|null}
 */
export function placementSendNotice(result) {
  if (result.status === 'contended') {
    return '큐가 계속 바뀌어 멈췄습니다';
  }
  if (result.status === 'refused') {
    return result.reason
      ? `큐 적재 거부: ${result.reason}`
      : '큐 요청이 적용되지 않았습니다';
  }
  if (result.status === 'grow_refused') {
    return '직렬 레인을 늘리지 못했습니다';
  }
  if (result.status === 'unsupported') {
    return '서버가 묶음 배치를 지원하지 않음';
  }
  if (result.status === 'error') {
    return result.message;
  }
  return null;
}

/**
 * Whether a recomputed place may still go out: it exists, and a lone-only send
 * still places just that candidate.
 *
 * @param {PlannedPlacement} placement - The place sent before.
 * @param {PlannedPlacement|null} next
 * @param {boolean} lone_only
 * @returns {next is PlannedPlacement}
 */
function sendable(placement, next, lone_only) {
  return (
    !!next &&
    (!lone_only ||
      (isLonePlace(next) && next.bundle_steps[0].id === placement.id))
  );
}

/**
 * @typedef {{chosen: string[], display_order: string[], placement_strategy?: PlacementStrategy}} AppendPreview
 */

/**
 * Send the bundle of one computed place with the CAS rule (UI-teg1): on a
 * conflict, recompute on the reply's snapshot and resend the recomputed
 * bundle with its revision; stop when nothing sendable is left on that
 * snapshot, when `stale` says its premise changed, or when a sixth conflict
 * arrives — the lane growth and the place share that one conflict budget. A
 * lone-only send also stops when the
 * recomputed bundle would move another issue. A lone candidate goes as
 * `worker-queue-place`, any other bundle as one `worker-queue-place-bundle`
 * (UI-blx2 §3.3). A bundle beyond `configured_lane_count` first grows the
 * serial lanes to `lane_count` (UI-lsr4 §3.3); without the two counts no
 * growth is checked.
 *
 * @param {Object} input
 * @param {PlacementTransport} input.transport
 * @param {string} input.root_dir
 * @param {PlannedPlacement} input.placement - The place to send; its bundle
 * is what goes out.
 * @param {number} input.revision - The revision it was computed on.
 * @param {number} [input.configured_lane_count] - The plan's
 * `configured_lane_count`.
 * @param {number} [input.lane_count] - The plan's `lane_count`.
 * @param {boolean} [input.lone_only]
 * @param {(queue: any) => boolean} [input.stale] - Whether a reply's snapshot
 * no longer holds the premise the send was decided on; such a reply stops it.
 * @param {(plan: PlacementPlan, previous: PlannedPlacement) => PlannedPlacement|null} [input.pick] - The
 * place to send next on a recomputed plan; the same candidate's by default.
 * @param {(plan: PlacementPlan) => AppendPreview|undefined} [input.preview] - The
 * `append_preview` for a recomputed plan; `append_preview` by default.
 * @param {(queue: any) => PlacementPlan} input.recompute
 * @param {(queue: any) => void} input.adopt
 * @param {AppendPreview} [input.append_preview]
 * @returns {Promise<PlacementSendResult>}
 */
export async function sendPlacement(input) {
  const { transport, root_dir, recompute, adopt } = input;
  const lone_only = !!input.lone_only;
  const stale = input.stale || (() => false);
  const pick =
    input.pick ||
    ((/** @type {PlacementPlan} */ plan, /** @type {PlannedPlacement} */ was) =>
      plan.by_id[was.id] || null);
  const preview = input.preview || (() => input.append_preview);
  let placement = input.placement;
  let revision = input.revision;
  let configured_lane_count = input.configured_lane_count;
  let lane_count = input.lane_count;
  let append_preview = input.append_preview;
  let conflicts = 0;
  for (;;) {
    const grow =
      typeof configured_lane_count === 'number' &&
      typeof lane_count === 'number' &&
      serialLaneNumber(placement.lane) > configured_lane_count;
    const lone = isLonePlace(placement);
    /** @type {any} */
    let response;
    try {
      if (grow) {
        response = await transport('worker-queue-set-serial-lane-count', {
          count: lane_count,
          ...(root_dir ? { root_dir } : {}),
          expected_revision: revision
        });
      } else {
        const payload = lone
          ? placePayload(placement, revision, root_dir)
          : bundlePayload(placement, revision, root_dir);
        if (append_preview) {
          payload.append_preview = append_preview;
        }
        response = await transport(
          lone ? 'worker-queue-place' : 'worker-queue-place-bundle',
          payload
        );
      }
    } catch (error) {
      if (!grow && !lone && isUnknownType(error)) {
        return { status: 'unsupported' };
      }
      return { status: 'error', message: errorMessage(error) };
    }
    if (response && response.queue) {
      adopt(response.queue);
    }
    const applied =
      !!response && response.applied === true && !response.conflict;
    if (applied && !grow) {
      return { status: 'applied', queue: response.queue, placement };
    }
    if (!applied && (!response || response.conflict !== true)) {
      if (grow) {
        return { status: 'grow_refused' };
      }
      if (response?.applied !== false) {
        return {
          status: 'error',
          message: '큐 적용 결과를 확인하지 못했습니다'
        };
      }
      return {
        status: 'refused',
        reason: refusalReason(response),
        placement,
        queue: response.queue
      };
    }
    const next_queue = response.queue || null;
    const next_plan = next_queue ? recompute(next_queue) : null;
    const next =
      next_plan && !next_plan.blocked ? pick(next_plan, placement) : null;
    if (
      !next_plan ||
      stale(next_queue) ||
      !sendable(placement, next, lone_only)
    ) {
      return { status: 'moved', placement: next, queue: next_queue };
    }
    if (applied) {
      // The lanes grew; a plan that still needs more of them is a refusal.
      if (serialLaneNumber(next.lane) > next_plan.configured_lane_count) {
        return { status: 'grow_refused' };
      }
    } else {
      if (conflicts === MAX_CONFLICT_RETRIES) {
        return { status: 'contended', queue: next_queue };
      }
      conflicts += 1;
    }
    placement = next;
    revision =
      typeof next_queue.revision === 'number' ? next_queue.revision : revision;
    configured_lane_count = next_plan.configured_lane_count;
    lane_count = next_plan.lane_count;
    append_preview = preview(next_plan);
  }
}

/**
 * The outcome of `[적용]` and `[전체 적용 (n)]`: the candidates whose bundles
 * went in, and where it stopped — `id` is the first candidate of that bundle.
 * `relocated`, present only when non-empty, names the candidates that went in
 * at a place other than the one shown, with the lane they went to (UI-teg1).
 *
 * @typedef {{ id: string, lane: PlannedPlacement['lane'] }} RelocatedPlacement
 * @typedef {{ id: string, reason: string|null }} SkippedPlacement
 * @typedef {{bead_id:string,lane:string,index?:number,state?:'waiting'|'running'|'pr_wait',attempt_id?:string,source:'fallback'|'specified'|'recommended'|'reused',reason?:string,warnings?:Array<{code?:string,paths?:string[]}>}} Position
 * @typedef {{ placed: string[], positions?: Position[], skipped?: SkippedPlacement[], relocated?: RelocatedPlacement[], stopped: null|{ id: string, cause: 'moved'|'contended'|'grow_refused'|'unsupported'|'error', result: PlacementSendResult } }} PlacementBatchResult
 */

/**
 * @param {PlannedPlacement[]} rows
 * @param {string} id
 */
export function isSinglePlacement(rows, id) {
  return (
    rows.length === 1 &&
    rows[0].id === id &&
    isLonePlace(rows[0]) &&
    rows[0].bundle_steps[0].id === id
  );
}

/** @param {any} queue
 * @param {string} bead_id
 * @returns {Position|null} */
export function registeredPosition(queue, bead_id) {
  const common = { bead_id, source: /** @type {const} */ ('reused') };
  const running = Object.values(
    /** @type {Record<string,any>} */ (queue.attempts || {})
  ).find(
    (attempt) => attempt.bead_id === bead_id && attempt.status === 'running'
  );
  if (running) {
    return {
      ...common,
      state: 'running',
      attempt_id: running.attempt_id,
      lane: running.serial_lane_id || 'parallel'
    };
  }
  const pr = (queue.pr_wait || []).find(
    (/** @type {any} */ row) => row.bead_id === bead_id
  );
  if (pr) {
    return {
      ...common,
      state: 'pr_wait',
      lane: pr.serial_lane_id || 'parallel'
    };
  }
  for (const lane of [
    { id: 'parallel', entries: queue.queue || [] },
    ...(queue.serial_lanes || [])
  ]) {
    const index = lane.entries.findIndex(
      (/** @type {any} */ row) => row.bead_id === bead_id
    );
    if (index >= 0) {
      return { ...common, state: 'waiting', lane: lane.id, index };
    }
  }
  return null;
}

/**
 * Preserve the displayed group boundaries for both monitor and single sends.
 *
 * @param {PlannedPlacement[]} shown
 * @param {string} [single_id]
 */
export function placementGroups(shown, single_id) {
  const selected = new Set(shown.map((row) => row.id));
  /** @type {Array<{row:PlannedPlacement,ids:string[]}>} */
  const groups = [];
  for (const row of shown) {
    if (!selected.has(row.id)) {
      continue;
    }
    const ids = row.bundle_steps
      .filter((step) => step.kind === 'place' && selected.has(step.id))
      .map((step) => step.id);
    if (!ids.length || single_id !== undefined) {
      ids.splice(0, ids.length, row.id);
    }
    for (const id of ids) {
      selected.delete(id);
    }
    groups.push({ row, ids });
  }
  return groups;
}

/**
 * Keep the selection and revision of the original click for every independent
 * request. Read an uncertain reply back once without resending the mutation.
 *
 * @param {Parameters<typeof sendPlacementBatch>[0]} input
 * @returns {Promise<PlacementBatchResult>}
 */
async function registerSelection(input) {
  const { transport, root_dir, adopt, shown, preview_plan: plan } = input;
  const revision = plan?.revision ?? input.queue.revision;
  /** @type {Position[]} */
  const positions = [];
  /** @type {string[]} */
  const placed = [];
  /** @type {SkippedPlacement[]} */
  const skipped = [];
  const automatic = input.queue.auto_position === true;
  const strategy =
    plan?.placement_strategy !== plan?.saved_strategy
      ? plan?.placement_strategy
      : undefined;
  let saved = false;
  let queue = input.queue;
  /** @param {PlacementBatchResult['stopped']} stopped */
  const finish = (stopped) => ({
    placed,
    positions,
    ...(skipped.length ? { skipped } : {}),
    stopped
  });
  let confirmed_revision = revision;
  /** @param {string} id */
  const changed = (id) =>
    finish({
      id,
      cause: /** @type {const} */ ('moved'),
      result: { status: /** @type {const} */ ('moved'), placement: null, queue }
    });
  if (!automatic && plan && strategy) {
    if (
      queue.revision !== revision ||
      placementStrategy(queue.placement_strategy) !== plan.saved_strategy
    ) {
      return changed(shown[0].id);
    }
    const ok = await sendPlacementStrategy(
      transport,
      root_dir,
      plan,
      (next) => {
        queue = next;
        adopt(next);
      }
    );
    if (!ok || queue.revision !== revision + 1) {
      return changed(shown[0].id);
    }
    confirmed_revision = queue.revision;
  }
  for (const { row, ids } of placementGroups(shown, input.single_id)) {
    const single = ids.length === 1;
    if (
      !automatic &&
      (queue.revision !== confirmed_revision ||
        ids.some((id) => registeredPosition(queue, id)) ||
        (strategy && queue.placement_strategy !== strategy))
    ) {
      return changed(row.id);
    }
    const payload = automatic
      ? {
          auto_position: true,
          ...(single ? { bead_id: ids[0] } : { bead_ids: ids }),
          ...(strategy && !saved ? { placement_strategy: strategy } : {}),
          ...(root_dir ? { root_dir } : {}),
          expected_revision: revision
        }
      : row.fallback
        ? {
            bead_id: row.id,
            lane: 'parallel',
            ...(root_dir ? { root_dir } : {}),
            expected_revision: confirmed_revision
          }
        : single
          ? placePayload(row, confirmed_revision, root_dir)
          : bundlePayload(row, confirmed_revision, root_dir);
    const type = single ? 'worker-queue-place' : 'worker-queue-place-bundle';
    /** @type {any} */
    let reply;
    try {
      reply = await transport(type, payload);
    } catch (error) {
      if (isUnknownType(error)) {
        return finish({
          id: row.id,
          cause: 'unsupported',
          result: { status: 'unsupported' }
        });
      }
    }
    if (reply?.queue) {
      adopt(reply.queue);
      queue = reply.queue;
    }
    if (reply?.conflict || reply?.applied === false) {
      if (!automatic && reply.conflict) {
        return changed(row.id);
      }
      const reason = reply.conflict
        ? '대상이나 설정이 바뀌었습니다. 다시 선택하세요'
        : refusalReason(reply);
      skipped.push(...ids.map((id) => ({ id, reason })));
      continue;
    }
    if (!reply?.applied) {
      queue = await readPlacement(transport, root_dir, adopt);
      if (!queue || !ids.every((id) => registeredPosition(queue, id))) {
        return finish({
          id: row.id,
          cause: 'error',
          result: {
            status: 'error',
            message: row.id + ' 등록 결과 미확인 · 다시 보내지 않았습니다'
          }
        });
      }
    }
    saved ||= !!strategy && queue?.placement_strategy === strategy;
    // On a legacy server only an adjacent revision proves our last write was
    // the sole change. A later response must not renew the remaining clicks.
    if (!automatic) {
      confirmed_revision++;
    }
    for (const id of ids) {
      const found = reply?.positions?.find(
        (/** @type {Position} */ p) => p.bead_id === id
      );
      const actual = found || registeredPosition(queue, id);
      if (actual) {
        positions.push(
          !automatic && row.fallback
            ? { ...actual, source: 'fallback', reason: row.fallback }
            : actual
        );
      }
      placed.push(id);
    }
  }
  return finish(null);
}

/**
 * Send the checked bundles one at a time in apply order (§4.7, UI-blx2 §3.7);
 * `[적용]` is the same call with one candidate. Before each send the remaining
 * candidates are recomputed on the latest snapshot — the previous reply's —
 * and the first remaining candidate's recomputed bundle goes out with that
 * snapshot's revision, even when it differs from the one shown (UI-teg1); the
 * candidates it places leave the remaining set and those whose bundle differs
 * from the shown one are reported in `relocated`. A bundle beyond the
 * configured serial lanes first grows them to the recomputed plan's
 * `lane_count`. A blocked plan, a candidate without a place, a single
 * recommendation that would move another issue, a saved strategy another
 * screen changed, refused lane growth, the conflict retry limit or an error
 * stops the batch. A refused placement skips only that bundle's candidates.
 *
 * @param {Object} input
 * @param {PlacementTransport} input.transport
 * @param {string} input.root_dir
 * @param {PlannedPlacement[]} input.shown - The checked rows, apply order;
 * the rows of one bundle stand together.
 * @param {any} input.queue - The snapshot to start from.
 * @param {(queue: any, chosen: string[]) => PlacementPlan} input.recompute
 * @param {(queue: any) => void} input.adopt
 * @param {() => any} input.snapshot - The latest snapshot, read when a reply
 * carries no queue.
 * @param {boolean} [input.validate_preview]
 * @param {string} [input.single_id] - Validate the preview and send only this candidate.
 * @param {PlacementPlan} [input.preview_plan]
 * @returns {Promise<PlacementBatchResult>}
 */
export async function sendPlacementBatch(input) {
  const { transport, root_dir, shown, recompute, adopt } = input;
  /** @type {string[]} */
  const placed = [];
  /** @type {SkippedPlacement[]} */
  const skipped = [];
  /** @type {RelocatedPlacement[]} */
  const relocated = [];
  let queue = input.queue;
  const { single_id } = input;
  if (single_id !== undefined && !isSinglePlacement(shown, single_id)) {
    return {
      placed,
      stopped: {
        id: single_id,
        cause: 'moved',
        result: { status: 'moved', placement: null, queue }
      }
    };
  }
  const shown_plan = input.preview_plan;
  if (queue?.auto_position === true || shown.some((row) => row.fallback)) {
    return registerSelection(input);
  }
  const strategy =
    shown_plan &&
    (isPlacementStrategy(queue?.placement_strategy) ||
      shown_plan.placement_strategy !== shown_plan.saved_strategy)
      ? shown_plan.placement_strategy
      : undefined;
  /** @type {Map<string, PlannedPlacement>} */
  const shown_by_id = new Map(shown.map((item) => [item.id, item]));
  /**
   * @param {PlacementBatchResult['stopped']} stopped
   * @returns {PlacementBatchResult}
   */
  const outcome = (stopped) => ({
    placed,
    ...(skipped.length > 0 ? { skipped } : {}),
    ...(relocated.length > 0 ? { relocated } : {}),
    stopped
  });
  /**
   * Whether another screen changed the saved strategy since the preview: the
   * first bundle expects the saved one, later ones the one this apply saved.
   *
   * @param {any} snapshot
   * @returns {boolean}
   */
  const strategyChanged = (snapshot) =>
    !!strategy &&
    placementStrategy(snapshot?.placement_strategy) !==
      (placed.length === 0 ? shown_plan?.saved_strategy : strategy);
  /**
   * The `append_preview` the server rechecks for a plan: the candidates the
   * plan actually chose, so one that stopped being recommendable does not
   * fail the others' check.
   *
   * @param {PlacementPlan} plan
   * @param {string[]} chosen
   * @returns {AppendPreview|undefined}
   */
  const previewOf = (plan, chosen) =>
    single_id !== undefined || input.validate_preview || strategy
      ? {
          chosen: plan.selected || chosen,
          display_order: plan.display_order || [],
          ...(strategy ? { placement_strategy: strategy } : {})
        }
      : undefined;
  /**
   * The bundle to send first on a plan: its apply order's head, since every
   * later index assumes the earlier bundles went in (UI-teg1). A single
   * recommendation sends only its own candidate.
   *
   * @param {PlacementPlan} plan
   * @param {string[]} chosen - The candidates still to place.
   * @returns {PlannedPlacement|null}
   */
  const head = (plan, chosen) => {
    if (plan.blocked) {
      return null;
    }
    if (single_id !== undefined) {
      return isSinglePlacement(plan.order, single_id) ? plan.order[0] : null;
    }
    return plan.order.find((row) => chosen.includes(row.id)) || null;
  };
  /** @type {string[]} */
  let remaining = shown.map((item) => item.id);
  while (remaining.length > 0) {
    const chosen = remaining;
    const now_plan = recompute(queue, chosen);
    const now = head(now_plan, chosen);
    if (!now || strategyChanged(queue)) {
      return outcome({
        id: now ? now.id : remaining[0],
        cause: 'moved',
        result: { status: 'moved', placement: now, queue }
      });
    }
    const append_preview = previewOf(now_plan, chosen);
    const result = await sendPlacement({
      transport,
      root_dir,
      placement: now,
      revision: typeof queue?.revision === 'number' ? queue.revision : 0,
      configured_lane_count: now_plan.configured_lane_count,
      lane_count: now_plan.lane_count,
      lone_only: single_id !== undefined,
      stale: strategyChanged,
      pick: (plan) => head(plan, chosen),
      preview: (plan) => previewOf(plan, chosen),
      recompute: (next_queue) => recompute(next_queue, chosen),
      ...(append_preview ? { append_preview } : {}),
      adopt
    });
    if (result.status !== 'applied' && result.status !== 'refused') {
      if (strategy && result.status === 'error') {
        await readPlacement(transport, root_dir, adopt);
      }
      return outcome({ id: now.id, cause: result.status, result });
    }
    // A conflict can change both the head and the membership before a refusal.
    const sent = result.placement;
    /** @type {Map<string, string|null>} */
    const steps = new Map(
      sent.bundle_steps
        .filter((step) => step.kind === 'place')
        .map((step) => [step.id, step.before])
    );
    const members = chosen.filter(
      (item) => item === sent.id || steps.has(item)
    );
    remaining = remaining.filter((item) => !members.includes(item));
    queue = result.queue || input.snapshot();
    if (result.status === 'refused') {
      for (const id of members) {
        skipped.push({ id, reason: result.reason });
      }
      continue;
    }
    for (const member of members) {
      const was = shown_by_id.get(member);
      const before = steps.has(member) ? steps.get(member) : sent.before;
      if (!was || was.lane !== sent.lane || was.before !== before) {
        relocated.push({ id: member, lane: sent.lane });
      }
    }
    placed.push(...members);
  }
  return outcome(null);
}

/**
 * Refresh after a lost response without issuing a second mutation.
 *
 * @param {PlacementTransport} transport
 * @param {string} root_dir
 * @param {(queue:any)=>void} adopt
 */
async function readPlacement(transport, root_dir, adopt) {
  try {
    const reply = await transport('worker-placement-preview', {
      ...(root_dir ? { root_dir } : {}),
      read_only: true
    });
    if (reply?.queue) {
      adopt(reply.queue);
      return reply.queue;
    }
  } catch {
    // The next push or explicit preview can still resolve this unknown result.
  }
  return null;
}

/**
 * @typedef {Pick<PlacementPlan,'revision'|'placement_strategy'>} StrategyRequest
 * @typedef {'saved'|'failed'|'unknown'} StrategyOutcome
 */

/**
 * A read can confirm a change only on a newer snapshot. Missing or stale
 * evidence must not enable another write.
 *
 * @param {PlacementTransport} transport
 * @param {string} root_dir
 * @param {StrategyRequest} plan
 * @param {(queue:any)=>void} adopt
 * @returns {Promise<StrategyOutcome>}
 */
export async function readPlacementStrategy(transport, root_dir, plan, adopt) {
  const current = await readPlacement(transport, root_dir, adopt);
  if (
    !isPlacementStrategy(current?.placement_strategy) ||
    !Number.isInteger(current.revision) ||
    current.revision < plan.revision
  ) {
    return 'unknown';
  }
  if (current.placement_strategy !== plan.placement_strategy) {
    return 'failed';
  }
  return current.revision > plan.revision ? 'saved' : 'unknown';
}

/**
 * @param {PlacementTransport} transport
 * @param {string} root_dir
 * @param {StrategyRequest} plan
 * @param {(queue:any)=>void} adopt
 * @returns {Promise<StrategyOutcome>}
 */
export async function sendPlacementStrategyResult(
  transport,
  root_dir,
  plan,
  adopt
) {
  try {
    const reply = await transport('worker-queue-set-placement-strategy', {
      ...(root_dir ? { root_dir } : {}),
      expected_revision: plan.revision,
      placement_strategy: plan.placement_strategy
    });
    if (reply?.queue) {
      adopt(reply.queue);
    }
    if (
      reply?.applied === true &&
      reply.queue?.placement_strategy === plan.placement_strategy
    ) {
      return 'saved';
    }
    return reply?.applied === false || reply?.conflict === true
      ? 'failed'
      : 'unknown';
  } catch {
    return readPlacementStrategy(transport, root_dir, plan, adopt);
  }
}

/**
 * @param {PlacementTransport} transport
 * @param {string} root_dir
 * @param {PlacementPlan} plan
 * @param {(queue:any)=>void} adopt
 * @returns {Promise<boolean>}
 */
export async function sendPlacementStrategy(transport, root_dir, plan, adopt) {
  return (
    (await sendPlacementStrategyResult(transport, root_dir, plan, adopt)) ===
    'saved'
  );
}

/**
 * @param {PlacementTransport} transport
 * @param {string} root_dir
 * @param {PlacementPlan} plan
 * @param {(queue:any)=>void} adopt
 * @returns {Promise<PlacementBatchResult>}
 */
export async function sendReplan(transport, root_dir, plan, adopt) {
  const placed = plan.order.map((row) => row.id);
  /** @type {PlacementSendResult} */
  let result = { status: 'moved', placement: null, queue: null };
  if (!plan.blocked && !plan.awaiting_judgments) {
    try {
      const reply = await transport('worker-queue-replan', {
        ...(root_dir ? { root_dir } : {}),
        ...(plan.auto_position ? { auto_position: true } : {}),
        expected_revision: plan.revision,
        ...(plan.placement_strategy !== plan.saved_strategy
          ? { placement_strategy: plan.placement_strategy }
          : {}),
        chosen: plan.selected,
        unchecked: plan.unchecked || [],
        display_order: plan.display_order,
        pins: plan.user_pins,
        layout: plan.layout
      });
      if (reply?.queue) {
        adopt(reply.queue);
      }
      const left_out = reply?.skipped?.length ? { skipped: reply.skipped } : {};
      if (reply?.applied) {
        if (plan.auto_position) {
          return {
            placed: Array.isArray(reply.positions)
              ? reply.positions.map((/** @type {Position} */ p) => p.bead_id)
              : placed,
            positions: reply.positions,
            ...left_out,
            stopped: null
          };
        }
        return { placed, stopped: null };
      }
      // Every bead to place was left out, so the queue stayed as it was.
      if (left_out.skipped && !reply.conflict) {
        return { placed: [], ...left_out, stopped: null };
      }
    } catch (error) {
      result = { status: 'error', message: errorMessage(error) };
      const queue = await readPlacement(transport, root_dir, adopt);
      if (
        queue &&
        placementStrategy(queue.placement_strategy) === plan.placement_strategy
      ) {
        const current = waitingLayout(queue);
        if (
          Object.keys(current).length === Object.keys(plan.layout).length &&
          Object.entries(plan.layout).every(
            ([lane, ids]) =>
              JSON.stringify(
                current[
                  /** @type {import('./compute.js').PlacementLane} */ (lane)
                ]
              ) === JSON.stringify(ids)
          )
        ) {
          return { placed, stopped: null };
        }
      }
    }
  }
  return {
    placed: [],
    stopped: { id: placed[0] || root_dir, cause: result.status, result }
  };
}
