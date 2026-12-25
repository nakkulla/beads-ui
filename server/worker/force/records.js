/**
 * The durable records of the force API (worker-force-api spec §1, §3, §5, §8)
 * as they stand in `queue.json`. Pure shapes and normalizers: the queue store
 * owns every write, and these decide what survives a restart.
 *
 * @import { ForceAction, ForceTargetKind } from './exits.js'
 */
import crypto from 'node:crypto';
import { FORCE_TARGET_FIELDS, FORCE_TARGET_IDS } from './exits.js';
import { resultLine } from './result-line.js';

/**
 * @typedef {{ kind: 'click' }|{ kind: 'session', session_ref: string }} ForceActor
 * @typedef {{ kind: ForceTargetKind, attempt_id?: string, bead_id?: string, operation_id?: string, runner?: string, target_id?: string, conversation_key?: string, wait_id?: string }} ForceTarget
 */

/**
 * The identity a caller saw. `pr_number`/`head_sha` pin a PR and commit;
 * `operation_id`/`generation` pin the one running execution an `interrupt`
 * may end.
 *
 * @typedef {{ pr_number?: number, head_sha?: string, operation_id?: string, generation?: string }} ForcePin
 */

/**
 * One thing the server did, in order. `data` is what a replay needs to go on
 * (an execution it started, the row it settled) and never leaves the server.
 *
 * @typedef {{ step: string, result: 'ok'|'skipped'|'unconfirmed'|'failed', reason?: string, data?: Record<string, unknown> }} ForceStep
 */

/**
 * The execution a `queued` request stands behind. `own` is the request's own
 * run, which has its place in line and starts by itself. `unconfirmed` is one
 * nobody can say has ended: the request waits until its record says so or a
 * person settles it.
 *
 * @typedef {{ operation_id: string, generation: string, kind: string, bead_ids: string[], own?: true, unconfirmed?: true }} ForceWaiting
 */

/**
 * A merge that was queued when its request answered `started`. The request
 * ends `failed` when GitHub, or a commit that moved, turns it down later.
 *
 * @typedef {{ kind: 'merge', bead_id: string, authority_id: string, head_sha: string }} ForceFollow
 */

/**
 * The Bead a request is about to close and what it was before. It stands from
 * the moment before the close until the row is finished, the Bead was put back
 * or the request ended, so one a restart finds says: closed here, maybe, with
 * its row unfinished and nothing put back yet.
 *
 * @typedef {{ bead_id: string, status: string }} ForceClosing
 */

/**
 * The click in an issue thread a request answers (UI-n22x): the notice it was
 * made on, and the hub's event and reply that name its receipt. It stays on the
 * record, so a request that waited for its turn is judged again after a restart
 * too.
 *
 * @typedef {{ key: string, event_id: string, reply_id: string }} ForceNotice
 */

/**
 * There is no `refused` (spec §1). A queued request another one replaced ends
 * `failed` with the reason `superseded`.
 *
 * @typedef {'applied'|'started'|'queued'|'failed'} ForceOutcome
 */

/**
 * One forced request (spec §1). `state` is `running` until its result is
 * written, so a request a restart cut off is told from a finished one, and
 * `queued` while it waits behind a running script.
 *
 * @typedef {Object} ForceRequestRecord
 * @property {string} request_id
 * @property {string} digest - What was asked, so the same id with other
 * content is told apart.
 * @property {ForceTarget} target
 * @property {string|null} bead_id - The Bead the target belonged to when it was
 * opened. What the request did may have taken the target away since.
 * @property {ForceAction} action
 * @property {ForceActor} actor
 * @property {string|null} reason
 * @property {ForcePin|null} pin
 * @property {number} [seen_revision] - The queue a clicking person looked at.
 * A session's request has none: it applies to the newest state.
 * @property {true} [interrupt]
 * @property {string[]} [path] - `patch` only.
 * @property {unknown} [value] - `patch` only.
 * @property {number} at
 * @property {'running'|'queued'|'done'} state
 * @property {ForceOutcome|null} outcome
 * @property {ForceStep[]} steps
 * @property {string[]} skipped_checks
 * @property {{ step: string, reason: string }|null} failure
 * @property {ForceWaiting|null} waiting_for
 * @property {number|null} finished_at
 * @property {'ok'|'failed'|null} history
 * @property {string[]} [notes] - Lines the response must repeat, such as an
 * interrupted deployment.
 * @property {ForceFollow} [follow] - Gone once the verdict is in.
 * @property {ForceClosing} [closing]
 * @property {ForceNotice} [notice]
 * @property {string} [line] - The result line, once the steps it is made of
 * are no longer kept.
 */

/**
 * One `patch` (spec §3): written in the same write as the change it describes.
 *
 * @typedef {{ request_id: string, path: string[], before: unknown, after: unknown, actor: ForceActor, reason: string, at: number }} ForcePatchEntry
 */

/**
 * A closed attempt whose process nobody could prove gone. A new run of the
 * same Bead shares its work folder, so none starts while this stands.
 *
 * @typedef {{ attempt_id: string, reason: string, at: number }} ProcessUnconfirmed
 */

/**
 * A PR whose row a person took down. The PR list read never draws it again.
 *
 * @typedef {{ pr_url: string|null, pr_number: number|null, request_id: string, at: number }} DroppedPr
 */

/**
 * The review condition a person passed for one commit of one PR.
 *
 * @typedef {{ pr_number: number, head_sha: string, request_id: string, at: number }} ReviewWaiver
 */

/**
 * Who forced a repository operation's result and what was not checked.
 * `replaced` is what the record really said before; the exit code and the log
 * stay on the operation itself. `observed_sha` is the commit the service
 * answered with, or null when nobody could ask it. `merged_sha`, on a Bead's
 * own mark, is the merge the request confirmed: the mark is good for that merge
 * alone. Without one nothing was merged yet, or an earlier version wrote it.
 *
 * @typedef {{ request_id: string, action: 'pass'|'fail'|'skip', actor: ForceActor, reason: string|null, skipped_checks: string[], at: number, replaced?: { state: string, code: string|null }, observed_sha?: string|null, merged_sha?: string }} ForcedResult
 */

/**
 * A landing of a shared design whose verification or deployment a person
 * forced (worker-force-api §3): the Bead is finished, the shared acceptance is
 * not. It is judged again from real runs only.
 *
 * @typedef {{ landing: string, pr_url: string|null, target_sha: string|null, head_sha: string|null, at: number }} UnconfirmedAcceptance
 */

/** Finished requests kept with every step they took. */
const FORCE_REQUESTS_KEPT = 300;

/**
 * Finished requests kept beyond those by their answer alone. While one is
 * here its id is never taken for a new request. The queue file is written
 * again on every change, so the number has an end: a reduced record takes
 * about half a kilobyte, and 2,000 stay near one megabyte, no more than a
 * busy queue already weighs. At a few dozen requests a day they reach months
 * back, and a request is sent again within minutes.
 */
const FORCE_ANSWERS_KEPT = 2_000;

/**
 * A request id the manual run admissions accept, the same for the same forced
 * request, so a resent one finds the run it already asked for.
 *
 * @param {string} request_id
 */
export function forcedRunId(request_id) {
  return `force-${crypto
    .createHash('sha256')
    .update(request_id)
    .digest('hex')
    .slice(0, 40)}`;
}

const SHA_RE = /^[0-9a-f]{40}$/;

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * @param {unknown} value
 * @returns {value is string}
 */
function text(value) {
  return typeof value === 'string' && value.length > 0;
}

/**
 * @param {unknown} value
 * @returns {number|null}
 */
function finite(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/**
 * @param {unknown} value
 * @returns {ForceActor|null}
 */
export function normalizeForceActor(value) {
  if (!isRecord(value)) {
    return null;
  }
  if (value.kind === 'click') {
    return { kind: 'click' };
  }
  const session_ref = text(value.session_ref) ? value.session_ref.trim() : '';
  return value.kind === 'session' && session_ref
    ? { kind: 'session', session_ref }
    : null;
}

/**
 * Keep the known fields of a target, or null when its kind is unknown or its
 * identifier is missing.
 *
 * @param {unknown} value
 * @returns {ForceTarget|null}
 */
export function normalizeForceTarget(value) {
  if (
    !isRecord(value) ||
    !Object.hasOwn(FORCE_TARGET_IDS, String(value.kind))
  ) {
    return null;
  }
  const kind = /** @type {ForceTargetKind} */ (value.kind);
  /** @type {Record<string, string>} */
  const target = {};
  for (const field of FORCE_TARGET_FIELDS) {
    if (value[field] === undefined || value[field] === null) {
      continue;
    }
    if (!text(value[field])) {
      return null;
    }
    target[field] = String(value[field]);
  }
  return FORCE_TARGET_IDS[kind].every((field) => Object.hasOwn(target, field))
    ? /** @type {ForceTarget} */ (/** @type {unknown} */ (target))
    : null;
}

/**
 * @param {unknown} value
 * @returns {ForcePin|null}
 */
export function normalizeForcePin(value) {
  if (!isRecord(value)) {
    return null;
  }
  /** @type {ForcePin} */
  const pin = {};
  if (Number.isSafeInteger(value.pr_number) && Number(value.pr_number) > 0) {
    pin.pr_number = Number(value.pr_number);
  }
  if (
    typeof value.head_sha === 'string' &&
    SHA_RE.test(value.head_sha.toLowerCase())
  ) {
    pin.head_sha = value.head_sha.toLowerCase();
  }
  if (text(value.operation_id)) {
    pin.operation_id = value.operation_id;
  }
  if (text(value.generation)) {
    pin.generation = value.generation;
  }
  return Object.keys(pin).length > 0 ? pin : null;
}

/**
 * @param {unknown} value
 * @returns {ForceStep|null}
 */
function normalizeStep(value) {
  if (
    !isRecord(value) ||
    !text(value.step) ||
    !['ok', 'skipped', 'unconfirmed', 'failed'].includes(String(value.result))
  ) {
    return null;
  }
  return {
    step: value.step,
    result: /** @type {ForceStep['result']} */ (value.result),
    ...(text(value.reason) ? { reason: value.reason } : {}),
    ...(isRecord(value.data) ? { data: value.data } : {})
  };
}

/**
 * @param {unknown} value
 * @returns {string[]}
 */
function strings(value) {
  return Array.isArray(value) ? value.filter(text) : [];
}

/**
 * @param {string} request_id
 * @param {unknown} value
 * @returns {ForceRequestRecord|null}
 */
function normalizeRequest(request_id, value) {
  const actor = isRecord(value) ? normalizeForceActor(value.actor) : null;
  const target = isRecord(value) ? normalizeForceTarget(value.target) : null;
  const at = isRecord(value) ? finite(value.at) : null;
  if (
    !isRecord(value) ||
    actor === null ||
    target === null ||
    at === null ||
    !text(value.digest) ||
    !text(value.action) ||
    !['running', 'queued', 'done'].includes(String(value.state))
  ) {
    return null;
  }
  const waiting = isRecord(value.waiting_for) ? value.waiting_for : null;
  const notes = strings(value.notes);
  const follow = isRecord(value.follow) ? value.follow : null;
  const closing = isRecord(value.closing) ? value.closing : null;
  const notice = isRecord(value.notice) ? value.notice : null;
  return {
    request_id,
    digest: value.digest,
    target,
    bead_id: text(value.bead_id) ? value.bead_id : (target.bead_id ?? null),
    action: /** @type {ForceAction} */ (value.action),
    actor,
    reason: text(value.reason) ? value.reason : null,
    pin: normalizeForcePin(value.pin),
    ...(finite(value.seen_revision) === null
      ? {}
      : { seen_revision: Number(value.seen_revision) }),
    ...(value.interrupt === true
      ? { interrupt: /** @type {const} */ (true) }
      : {}),
    ...(Array.isArray(value.path) ? { path: strings(value.path) } : {}),
    ...(Object.hasOwn(value, 'value') ? { value: value.value } : {}),
    at,
    state: /** @type {ForceRequestRecord['state']} */ (value.state),
    outcome: ['applied', 'started', 'queued', 'failed'].includes(
      String(value.outcome)
    )
      ? /** @type {ForceOutcome} */ (value.outcome)
      : null,
    steps: (Array.isArray(value.steps) ? value.steps : [])
      .map(normalizeStep)
      .filter((step) => step !== null),
    skipped_checks: strings(value.skipped_checks),
    failure:
      isRecord(value.failure) &&
      text(value.failure.step) &&
      text(value.failure.reason)
        ? { step: value.failure.step, reason: value.failure.reason }
        : null,
    waiting_for:
      waiting && text(waiting.operation_id) && text(waiting.generation)
        ? {
            operation_id: waiting.operation_id,
            generation: waiting.generation,
            kind: String(waiting.kind ?? ''),
            bead_ids: strings(waiting.bead_ids),
            ...(waiting.own === true
              ? { own: /** @type {const} */ (true) }
              : {}),
            ...(waiting.unconfirmed === true
              ? { unconfirmed: /** @type {const} */ (true) }
              : {})
          }
        : null,
    finished_at: finite(value.finished_at),
    history:
      value.history === 'ok' || value.history === 'failed'
        ? value.history
        : null,
    ...(notes.length > 0 ? { notes } : {}),
    ...(text(value.line) ? { line: value.line } : {}),
    ...(closing && text(closing.bead_id) && text(closing.status)
      ? { closing: { bead_id: closing.bead_id, status: closing.status } }
      : {}),
    ...(notice &&
    text(notice.key) &&
    text(notice.event_id) &&
    text(notice.reply_id)
      ? {
          notice: {
            key: notice.key,
            event_id: notice.event_id,
            reply_id: notice.reply_id
          }
        }
      : {}),
    ...(follow &&
    follow.kind === 'merge' &&
    text(follow.bead_id) &&
    text(follow.authority_id) &&
    text(follow.head_sha)
      ? {
          follow: {
            kind: /** @type {const} */ ('merge'),
            bead_id: follow.bead_id,
            authority_id: follow.authority_id,
            head_sha: follow.head_sha
          }
        }
      : {})
  };
}

/**
 * @param {unknown} raw
 * @returns {Record<string, ForceRequestRecord>}
 */
export function normalizeForceRequests(raw) {
  /** @type {Record<string, ForceRequestRecord>} */
  const out = {};
  for (const [id, value] of Object.entries(isRecord(raw) ? raw : {})) {
    const record = normalizeRequest(id, value);
    if (record) {
      out[id] = record;
    }
  }
  return out;
}

/**
 * Why the last merge a person asked for a PR ended without one (UI-yvny §3), or
 * null while it is under way, once it landed, and when nobody asked. The
 * request says it for every ending alike; the queue's own merge record is gone
 * as soon as the PR moves to another commit.
 *
 * @param {Record<string, ForceRequestRecord>|undefined} requests
 * @param {string} bead_id
 * @param {number|null} pr_number - Null while the PR is not observed.
 * @returns {string|null}
 */
export function lastMergeFailure(requests, bead_id, pr_number) {
  const last = Object.values(requests ?? {})
    .filter(
      (record) =>
        record.bead_id === bead_id &&
        record.target.kind === 'pr_wait' &&
        record.action === 'merge' &&
        (pr_number === null ||
          !record.pin?.pr_number ||
          record.pin.pr_number === pr_number)
    )
    .sort((a, b) => b.at - a.at)[0];
  return last?.outcome === 'failed' ? (last.failure?.reason ?? null) : null;
}

/**
 * Reduce the requests that finished longest ago to their answer, and drop the
 * oldest of those beyond the cap. One still running or queued stays whole,
 * because a replay continues it, and so does one whose merge is still followed
 * or whose history line is not written yet.
 *
 * @param {Record<string, ForceRequestRecord>} requests
 */
export function pruneForceRequests(requests) {
  const over = Object.values(requests)
    .filter(
      (record) =>
        record.state === 'done' && !record.follow && record.history !== null
    )
    .sort((a, b) => (b.finished_at ?? b.at) - (a.finished_at ?? a.at))
    .slice(FORCE_REQUESTS_KEPT);
  for (const [index, record] of over.entries()) {
    if (index >= FORCE_ANSWERS_KEPT) {
      delete requests[record.request_id];
      continue;
    }
    record.line ??= resultLine(record);
    record.steps = [];
    record.skipped_checks = [];
    record.reason = null;
    record.pin = null;
    delete record.notes;
    delete record.path;
    delete record.value;
  }
}

/**
 * @param {unknown} raw
 * @returns {ForcePatchEntry[]}
 */
export function normalizeForcePatches(raw) {
  return (Array.isArray(raw) ? raw : []).flatMap((value) => {
    const actor = isRecord(value) ? normalizeForceActor(value.actor) : null;
    const at = isRecord(value) ? finite(value.at) : null;
    return isRecord(value) &&
      actor !== null &&
      at !== null &&
      text(value.request_id) &&
      text(value.reason) &&
      Array.isArray(value.path) &&
      value.path.length > 0 &&
      value.path.every(text)
      ? [
          {
            request_id: value.request_id,
            path: value.path,
            before: value.before ?? null,
            after: value.after ?? null,
            actor,
            reason: value.reason,
            at
          }
        ]
      : [];
  });
}

/**
 * Read one record per Bead, keeping only what `read` accepts.
 *
 * @template T
 * @param {unknown} raw
 * @param {(value: Record<string, unknown>, at: number) => T|null} read
 * @returns {Record<string, T>}
 */
function perBead(raw, read) {
  /** @type {Record<string, T>} */
  const out = {};
  for (const [bead_id, value] of Object.entries(isRecord(raw) ? raw : {})) {
    const at = isRecord(value) ? finite(value.at) : null;
    const record = isRecord(value) && at !== null ? read(value, at) : null;
    if (record !== null && !Object.hasOwn(Object.prototype, bead_id)) {
      out[bead_id] = record;
    }
  }
  return out;
}

/**
 * @param {unknown} raw
 * @returns {Record<string, ProcessUnconfirmed>}
 */
export function normalizeProcessUnconfirmed(raw) {
  return perBead(raw, (value, at) =>
    text(value.attempt_id)
      ? {
          attempt_id: value.attempt_id,
          reason: text(value.reason) ? value.reason : 'identity_unknown',
          at
        }
      : null
  );
}

/**
 * @param {unknown} raw
 * @returns {Record<string, DroppedPr>}
 */
export function normalizeDroppedPrs(raw) {
  return perBead(raw, (value, at) => {
    const pr_url = text(value.pr_url) ? value.pr_url : null;
    const pr_number = Number.isSafeInteger(value.pr_number)
      ? Number(value.pr_number)
      : null;
    return (pr_url !== null || pr_number !== null) && text(value.request_id)
      ? { pr_url, pr_number, request_id: value.request_id, at }
      : null;
  });
}

/**
 * Whether `pr_url` names the PR whose row was taken down.
 *
 * @param {DroppedPr} record
 * @param {string} pr_url
 */
export function droppedPrMatches(record, pr_url) {
  return record.pr_url !== null
    ? record.pr_url === pr_url
    : pr_url.endsWith(`/pull/${record.pr_number}`);
}

/**
 * @param {unknown} raw
 * @returns {Record<string, ReviewWaiver>}
 */
export function normalizeReviewWaivers(raw) {
  return perBead(raw, (value, at) => {
    const pin = normalizeForcePin(value);
    return pin?.pr_number && pin.head_sha && text(value.request_id)
      ? {
          pr_number: pin.pr_number,
          head_sha: pin.head_sha,
          request_id: value.request_id,
          at
        }
      : null;
  });
}

/**
 * @param {unknown} value
 * @returns {ForcedResult|null}
 */
export function normalizeForcedResult(value) {
  const actor = isRecord(value) ? normalizeForceActor(value.actor) : null;
  const at = isRecord(value) ? finite(value.at) : null;
  if (
    !isRecord(value) ||
    actor === null ||
    at === null ||
    !text(value.request_id) ||
    !['pass', 'fail', 'skip'].includes(String(value.action))
  ) {
    return null;
  }
  const replaced = isRecord(value.replaced) ? value.replaced : null;
  return {
    request_id: value.request_id,
    action: /** @type {ForcedResult['action']} */ (value.action),
    actor,
    reason: text(value.reason) ? value.reason : null,
    skipped_checks: strings(value.skipped_checks),
    at,
    ...(replaced && text(replaced.state)
      ? {
          replaced: {
            state: replaced.state,
            code: text(replaced.code) ? replaced.code : null
          }
        }
      : {}),
    ...(value.observed_sha === null ||
    (typeof value.observed_sha === 'string' && SHA_RE.test(value.observed_sha))
      ? { observed_sha: value.observed_sha }
      : {}),
    ...(typeof value.merged_sha === 'string' && SHA_RE.test(value.merged_sha)
      ? { merged_sha: value.merged_sha }
      : {})
  };
}

/**
 * The forced result each Bead of a repository operation carries.
 *
 * @param {unknown} raw
 * @returns {Record<string, ForcedResult>}
 */
export function normalizeForcedSubjects(raw) {
  return perBead(raw, normalizeForcedResult);
}

/**
 * @param {unknown} raw
 * @returns {Record<string, UnconfirmedAcceptance>}
 */
export function normalizeUnconfirmedAcceptances(raw) {
  /** @param {unknown} value */
  const sha = (value) =>
    typeof value === 'string' && SHA_RE.test(value) ? value : null;
  return perBead(raw, (value, at) => {
    const landing = sha(value.landing);
    return landing
      ? {
          landing,
          pr_url: text(value.pr_url) ? value.pr_url : null,
          target_sha: sha(value.target_sha),
          head_sha: sha(value.head_sha),
          at
        }
      : null;
  });
}
