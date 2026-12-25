/**
 * Which `pr_wait` rows are worth putting in the sequential merge queue
 * (UI-5v7d §3, moved worker-side by UI-yk55 §4.2).
 *
 * There are now TWO callers — the lane's toggle click and the automatic
 * enroller — and the point of the move is that they cannot drift apart: a
 * judgment that lived in the ws layer would have to be reimplemented for the
 * enroller, and two eligibility rules for one queue means nobody can say which
 * one is right. The ws handler keeps its own DISPLAY overlay (`wt_present` and
 * friends); only the judgment lives here.
 *
 * Advisory exactly like the badge it mirrors: the driver re-gates every item at
 * its turn, so a row that goes stale between this call and its merge is refused
 * there, not merged wrongly.
 *
 * @import { Queue } from './queue-store.js'
 */
import { isImplementationAttempt } from '../../app/utils/active-attempts.js';
import {
  evaluateMergeGate,
  observedReviewReceiptState,
  prHoldOf
} from './merge-gate.js';
import { AUTO_REVIEW_HOLD_REASONS } from './queue-store.js';
import { repoOpsVerifyReceiptState } from './repo-ops-display.js';
import { isCleanupResolutionFailure } from './resolution-ladder.js';
import { getWorkerRuntime } from './runtime.js';

/**
 * The `[verify]` policy one observation is gated by. A pinned foreign PR's
 * policy is the fetched `foreign_base` tip's declaration its observation
 * recorded (UI-k467 §3.5), never the workspace's.
 *
 * @param {any} record - One observation entry, or null.
 * @param {{ declaration_state: 'present'|'absent'|'invalid', base_sha: string|null, error?: string }} verify_policy
 * @returns {{ declaration_state: 'present'|'absent'|'invalid', base_sha: string|null, error?: string }}
 */
export function observationVerifyPolicy(record, verify_policy) {
  const foreign = record && record.foreign ? record.foreign : null;
  if (!foreign) {
    return verify_policy;
  }
  return {
    declaration_state: foreign.verify_declared === true ? 'present' : 'absent',
    base_sha: typeof foreign.base_sha === 'string' ? foreign.base_sha : null
  };
}

/**
 * Whether a durable PR wait row carries the PR of a session instead of a
 * Worker run (UI-o4po). The poller moves a placed issue there with the PR it
 * observed, so such a row has a `pr_url` and no implementation run. A conflict
 * session or a verify repair started on that PR is recorded as a run too, but
 * it opened nothing. Once there is a completion root, the root answers.
 *
 * @param {Record<string, any>} queue
 * @param {string} bead_id
 * @returns {boolean}
 */
export function isSessionPrWaitRow(queue, bead_id) {
  const row = (Array.isArray(queue.pr_wait) ? queue.pr_wait : []).find(
    (/** @type {any} */ entry) => entry?.bead_id === bead_id
  );
  if (!row) {
    return false;
  }
  const intent = queue.completion_intents?.[bead_id];
  if (row.external === true || intent) {
    return row.external === true || intent.session_pr === true;
  }
  return (
    typeof row.pr_url === 'string' &&
    row.pr_url.length > 0 &&
    !Object.values(queue.attempts || {}).some(
      (attempt) =>
        attempt?.bead_id === bead_id &&
        isImplementationAttempt(attempt) &&
        attempt.external_conflict !== true &&
        attempt.verify_repair !== true
    )
  );
}

/**
 * Whether a bead has a conflict-resolution session of its own in flight
 * (running or paused). The lane row's [머지] is quiet in exactly that state
 * (UI-dxgz §1), so bulk queuing must not take it either — there is nothing to
 * dispatch until the session settles.
 *
 * @param {Record<string, unknown>} queue
 * @param {string} bead_id
 * @returns {boolean}
 */
export function hasConflictSession(queue, bead_id) {
  const attempts = /** @type {Record<string, any>} */ (queue.attempts || {});
  const values = Object.values(attempts);
  // A paused attempt that was already RESUMED is spent history — its child is
  // the live one. Counting it forever would keep a row out of bulk queuing long
  // after the row's own badge said the session was over, which is the exact
  // leaf/supersession rule the client's running list applies.
  const resumed_from = new Set(
    values
      .map((a) => a && a.resumed_from)
      .filter((id) => typeof id === 'string')
  );
  /**
   * `conflict_resolution` is INHERITED through `resumed_from`, exactly as the
   * client inherits it: resuming a paused resolution mints a child that does
   * not re-declare the flag.
   *
   * @param {any} attempt
   * @returns {boolean}
   */
  function isResolution(attempt) {
    let cur = attempt;
    const seen = new Set();
    while (cur && !seen.has(cur.attempt_id)) {
      if (cur.conflict_resolution === true) {
        return true;
      }
      seen.add(cur.attempt_id);
      cur =
        typeof cur.resumed_from === 'string'
          ? attempts[cur.resumed_from]
          : null;
    }
    return false;
  }
  for (const attempt of values) {
    if (!attempt || attempt.bead_id !== bead_id) {
      continue;
    }
    const live =
      attempt.status === 'running' ||
      (attempt.status === 'paused' && !resumed_from.has(attempt.attempt_id));
    if (live && isResolution(attempt)) {
      return true;
    }
  }
  return false;
}

/**
 * The lane as the user sees it: the durable `pr_wait` plus the EXTERNAL rows,
 * which live only in the in-memory registry (UI-7agi §2) and therefore cannot be
 * read out of `queue.json` at all.
 *
 * THREE sources feed a row, in order (UI-17mj §2.1): durable `pr_wait`, the
 * registry, and finally `queue.merge_queue`. The third exists because the scan
 * EXCLUDES a bead the worker is currently running (`externalProtectedBeadIds`,
 * UI-b8n8) — so a conflict-resolution session, which is dispatched from the
 * queue's own authority, drops out of the registry for as long as it runs and
 * its row used to vanish from the lane mid-resolution. The queue item is the
 * evidence that survives that window, and it is cleared on resolution, merge or
 * cancel — by which time the next scan has refilled the registry.
 *
 * Only the two fields the judgment needs are synthesized here — the ws layer's
 * own overlay additionally carries display state (`wt_present`), which no
 * eligibility rule reads.
 *
 * @param {string} workspace_key
 * @param {Record<string, unknown>} queue
 * @returns {Array<{ bead_id: string, external: boolean }>}
 */
export function overlaidPrWait(workspace_key, queue) {
  const lane = Array.isArray(queue.pr_wait)
    ? /** @type {any[]} */ (queue.pr_wait)
    : [];
  /** @type {Array<{ bead_id: string, external: boolean }>} */
  const out = [];
  // What an external row YIELDS to (UI-wwby §2). It is seeded with the OTHER
  // durable lanes before anything is emitted: the registry is a whole-set
  // replace on a ~30s tick, so it stays stale for a while after a bead merges
  // and leaves `pr_wait`. Yielding to `pr_wait` alone let that stale row
  // resurrect a bead already sitting in `queue`/`done` as an external
  // candidate — the head that stuck the merge queue. `out`'s composition rule
  // is unchanged; only the yield set widened, which is why the `pr_wait`
  // dedupe below keeps its own set.
  /** @type {Set<string>} */
  const seen = new Set();
  for (const lane_name of ['queue', 'done']) {
    const rows = Array.isArray(queue[lane_name])
      ? /** @type {any[]} */ (queue[lane_name])
      : [];
    for (const entry of rows) {
      const bead_id = entry && entry.bead_id;
      if (typeof bead_id === 'string' && bead_id.length > 0) {
        seen.add(bead_id);
      }
    }
  }
  /** @type {Set<string>} */
  const emitted = new Set();
  for (const entry of lane) {
    const bead_id = entry && entry.bead_id;
    if (
      typeof bead_id !== 'string' ||
      bead_id.length === 0 ||
      emitted.has(bead_id)
    ) {
      continue;
    }
    emitted.add(bead_id);
    seen.add(bead_id);
    out.push({ bead_id, external: entry.external === true });
  }
  /** @type {import('./external-pr.js').ExternalPrRow[]} */
  let rows = [];
  try {
    rows = getWorkerRuntime().externalPrs.list(workspace_key);
  } catch {
    rows = [];
  }
  for (const row of rows) {
    // A bead the worker itself put in `pr_wait` is a WORKER row: the durable
    // attempt is the better record, so the overlay yields to it.
    if (seen.has(row.bead_id)) {
      continue;
    }
    seen.add(row.bead_id);
    out.push({ bead_id: row.bead_id, external: true });
  }
  const merge_queue = Array.isArray(queue.merge_queue)
    ? /** @type {any[]} */ (queue.merge_queue)
    : [];
  for (const entry of merge_queue) {
    const bead_id = entry && entry.bead_id;
    if (
      typeof bead_id !== 'string' ||
      bead_id.length === 0 ||
      seen.has(bead_id)
    ) {
      continue;
    }
    seen.add(bead_id);
    out.push({ bead_id, external: true });
  }
  return out;
}

/**
 * The rows bulk queuing takes, in lane display order.
 *
 * This is the SERVER's copy of the row's `merge_enabled` judgment, deliberately
 * expressed as the same four disjuncts the client uses: a passing gate, a
 * conflicting non-external row (whose click dispatches a resolution — a
 * first-class queue path), a cleanup retry, and an external merged row's [정리].
 * It has to live server-side because bulk queuing has no per-row click to carry
 * the client's own verdict, and the queue must not be filled with rows the
 * driver would only refuse.
 *
 * @param {string} workspace_key
 * @param {Record<string, unknown>} queue - The OVERLAID snapshot (external rows
 * included), i.e. what the lane actually renders.
 * @param {{ declaration_state: 'present'|'absent'|'invalid', base_sha: string|null }} verify_policy
 * @param {{ include_review_holds?: boolean }} [options]
 * @returns {Array<{ bead_id: string, external: boolean, repairable?: boolean, review_hold?: true }>}
 */
export function mergeQueueCandidates(
  workspace_key,
  queue,
  verify_policy,
  options = {}
) {
  const lane = Array.isArray(queue.pr_wait)
    ? /** @type {any[]} */ (queue.pr_wait)
    : [];
  /** @type {Record<string, any>} */
  let observed = {};
  try {
    observed = getWorkerRuntime().prObservations.snapshot(workspace_key);
  } catch {
    observed = {};
  }
  const cleanup_failed = /** @type {Record<string, any>} */ (
    queue.cleanup_failed || {}
  );
  const merge_shelved = /** @type {Record<string, unknown>} */ (
    queue.merge_shelved || {}
  );
  const completion_intents = /** @type {Queue['completion_intents']} */ (
    queue.completion_intents || {}
  );
  /** @type {ReturnType<typeof mergeQueueCandidates>} */
  const out = [];
  for (const entry of lane) {
    const bead_id = entry && entry.bead_id;
    if (typeof bead_id !== 'string' || bead_id.length === 0) {
      continue;
    }
    // A shelved row is out of every caller of this list — automatic enrolment,
    // [일괄 머지] and the repairable red intake alike (UI-sd12 §3.3).
    if (Object.hasOwn(merge_shelved, bead_id)) {
      continue;
    }
    if (
      hasConflictSession(queue, bead_id) ||
      Object.values(
        /** @type {Queue['verify_repairs']} */ (queue.verify_repairs || {})
      ).some((repair) => repair.bead_id === bead_id && repair.reservation)
    ) {
      continue;
    }
    const external = entry.external === true;
    const record = observed[bead_id] || null;
    // An open PR whose issue this observation did not read may be one the user
    // decides about (UI-yvny §3), so it is no ground to enroll anything.
    if (
      (record?.pr?.state === 'OPEN' && !record.merge_decision) ||
      prHoldOf(record?.pr, record?.merge_decision)
    ) {
      continue;
    }
    const gate = evaluateMergeGate(record, {
      review_receipt_state: observedReviewReceiptState(record),
      verify_receipt_state: repoOpsVerifyReceiptState(
        observationVerifyPolicy(record, verify_policy),
        record?.verify || null
      ),
      // This is a SYNCHRONOUS scan of cached observations, so it has no
      // authority to judge receipts (UI-bu6d §4): the live re-check belongs to
      // the click path, which reads current Bead metadata. Passing
      // `undecidable` keeps this list from inventing either a hold or a pass.
      receipt_state: { state: 'undecidable', codes: [] }
    });
    const conflicting = gate.base_badge === '충돌';
    const merged_tier = gate.tier === 'merged';
    // A pinned foreign PR has no completion repair lane (UI-k467): its
    // handoff and verify failures go to a person, never to a repair intake.
    const repairable =
      !record?.foreign &&
      (!external || typeof record?.session_base_sha === 'string') &&
      ((gate.tier === 'verify' && gate.gate_badge === '검증 실패') ||
        (merged_tier && isCleanupResolutionFailure(cleanup_failed[bead_id])));
    // An EXTERNAL conflict vetoes even a green gate, exactly as the row does
    // (UI-7agi §5): the click-time branch order puts DIRTY before the gate, so
    // `merge()` refuses it whatever the cached eligibility says.
    if (external && conflicting) {
      continue;
    }
    const review_hold =
      options.include_review_holds === true &&
      !record?.foreign &&
      (!external || typeof record?.session_base_sha === 'string') &&
      gate.reason !== null &&
      (AUTO_REVIEW_HOLD_REASONS.has(gate.reason) ||
        gate.reason === 'shared_spec_changed' ||
        gate.reason === 'shared_spec_unavailable');
    const eligible =
      gate.enabled === true ||
      (record?.verification_deferred === true &&
        ['verify_missing', 'verify_receipt_stale', 'verify_sha_stale'].includes(
          gate.reason || ''
        )) ||
      (conflicting &&
        !external &&
        verify_policy.declaration_state !== 'invalid') ||
      (!!cleanup_failed[bead_id] && merged_tier) ||
      (merged_tier &&
        !record?.foreign &&
        typeof record?.session_base_sha === 'string' &&
        completion_intents[bead_id]?.session_pr === true) ||
      repairable ||
      review_hold;
    if (!eligible) {
      continue;
    }
    out.push({
      bead_id,
      external,
      ...(repairable ? { repairable: true } : {}),
      ...(review_hold ? { review_hold: true } : {})
    });
  }
  return out;
}

/**
 * Build the bounded initial root subject for a repairable-red intake from the
 * observation cache and the latest worker attempt, or from the observation
 * alone when a session delivered the PR. The coordinator immediately
 * re-pins both SHAs before acting; this seed exists so intent creation and the
 * public root queue position can be one store mutation.
 *
 * @param {string} workspace_key
 * @param {Record<string, unknown>} queue
 * @param {string} bead_id
 * @param {boolean} [external]
 * @returns {{ source_attempt_id: string|null, target_base: string, subject: any }|null}
 */
export function completionIntentSeed(
  workspace_key,
  queue,
  bead_id,
  external = false
) {
  let observed = null;
  try {
    observed = getWorkerRuntime().prObservations.get(workspace_key, bead_id);
  } catch {
    return null;
  }
  const pr = observed?.pr;
  if (
    !pr ||
    typeof pr.url !== 'string' ||
    pr.url.length === 0 ||
    typeof pr.head_sha !== 'string' ||
    !/^[0-9a-f]{40}$/i.test(pr.head_sha)
  ) {
    return null;
  }
  const merged_sha =
    typeof pr.merged_sha === 'string' && /^[0-9a-f]{40}$/i.test(pr.merged_sha)
      ? pr.merged_sha
      : null;
  if (pr.state === 'MERGED' && merged_sha === null) {
    return null;
  }
  if (external || isSessionPrWaitRow(queue, bead_id)) {
    return observed?.foreign
      ? null
      : sessionCompletionSeed(bead_id, pr, observed?.session_base_sha);
  }
  /** @type {any} */
  let source = null;
  for (const [attempt_id, attempt] of Object.entries(
    /** @type {Record<string, any>} */ (queue.attempts || {})
  )) {
    if (
      attempt &&
      attempt.bead_id === bead_id &&
      // The completion subject is seeded from the bead's own implementation
      // dispatch (UI-hk74 §7) — a review attempt observes a PR it did not open.
      isImplementationAttempt(attempt) &&
      attempt.verify_repair !== true &&
      typeof attempt.target_base === 'string' &&
      attempt.target_base.length > 0 &&
      typeof attempt.base_oid === 'string' &&
      /^[0-9a-f]{40}$/i.test(attempt.base_oid)
    ) {
      source = {
        attempt,
        attempt_id:
          typeof attempt.attempt_id === 'string' &&
          attempt.attempt_id.length > 0
            ? attempt.attempt_id
            : attempt_id
      };
    }
  }
  if (!source) {
    return null;
  }
  return {
    source_attempt_id: source.attempt_id,
    target_base: source.attempt.target_base,
    subject: {
      role: 'root',
      bead_id,
      pr_url: pr.url,
      head_sha: pr.head_sha,
      base_sha: source.attempt.base_oid,
      merged_sha: pr.state === 'MERGED' ? merged_sha : null
    }
  };
}

/**
 * @param {string} bead_id
 * @param {import('./gh.js').PrDetail} pr
 * @param {string|null|undefined} base_sha
 */
export function sessionCompletionSeed(bead_id, pr, base_sha) {
  if (
    !pr.base_ref ||
    !pr.url ||
    !/^[0-9a-f]{40}$/i.test(pr.head_sha) ||
    typeof base_sha !== 'string' ||
    !/^[0-9a-f]{40}$/i.test(base_sha) ||
    (pr.state === 'MERGED' && !/^[0-9a-f]{40}$/i.test(pr.merged_sha || ''))
  ) {
    return null;
  }
  return {
    source_attempt_id: null,
    target_base: pr.base_ref,
    subject: {
      role: /** @type {const} */ ('root'),
      bead_id,
      pr_url: pr.url,
      head_sha: pr.head_sha,
      base_sha,
      merged_sha: pr.state === 'MERGED' ? (pr.merged_sha ?? null) : null
    }
  };
}

/**
 * The head SHA the server has OBSERVED for a bead's PR, or null when it has
 * none. The auto-merge exclusion is pinned to this value, so an unreadable head
 * is never guessed — every caller treats null as "cannot decide" and fails
 * closed (UI-yk55 §3.2).
 *
 * @param {string} workspace_key
 * @param {string} bead_id
 * @returns {string|null}
 */
export function observedHeadSha(workspace_key, bead_id) {
  try {
    const entry = getWorkerRuntime().prObservations.get(workspace_key, bead_id);
    const sha = entry && entry.pr ? entry.pr.head_sha : null;
    return typeof sha === 'string' && sha.length > 0 ? sha : null;
  } catch {
    return null;
  }
}

/**
 * The base ref the poller last OBSERVED on a bead's PR (UI-58w8 §1). Read from
 * the same cache entry as {@link observedHeadSha} so an enrolled row's
 * authority names the head and the base of ONE observation; an entry the cache
 * cannot answer for yields null and the row is enrolled without an authority,
 * exactly as a legacy row is.
 *
 * @param {string} workspace_key
 * @param {string} bead_id
 * @returns {string|null}
 */
export function observedBaseRef(workspace_key, bead_id) {
  try {
    const entry = getWorkerRuntime().prObservations.get(workspace_key, bead_id);
    const base = entry && entry.pr ? entry.pr.base_ref : null;
    return typeof base === 'string' && base.length > 0 ? base : null;
  } catch {
    return null;
  }
}

/**
 * When the cache entry {@link observedHeadSha} reads was observed (UI-aui8
 * §3.4), or null when the cache cannot answer. An exclusion recorded after it
 * was decided on a newer GitHub read than this head.
 *
 * @param {string} workspace_key
 * @param {string} bead_id
 * @returns {number|null}
 */
export function observedAtOf(workspace_key, bead_id) {
  try {
    const entry = getWorkerRuntime().prObservations.get(workspace_key, bead_id);
    const at = entry && entry.pr ? entry.observed_at : null;
    return typeof at === 'number' && Number.isFinite(at) ? at : null;
  } catch {
    return null;
  }
}
