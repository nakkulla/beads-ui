/**
 * The shape of one force request and the caller checks (worker-force-api spec
 * §1, §6). Only a request that is itself wrong is turned away here, as
 * `bad_request`; what the Worker's records say never is.
 *
 * The caller checks keep an unattended run from using force by accident and
 * keep the history's caller true. They are not a security boundary: a process
 * of the same account can write any value.
 *
 * @import { Queue } from '../queue-store.js'
 * @import { ForceAction } from './exits.js'
 * @import { ForceActor, ForcePin, ForceTarget } from './records.js'
 */
import crypto from 'node:crypto';
import { canonicalJson } from '../../../app/data/keyed-patch.js';
import { parseSessionRef } from '../session-ref.js';
import { forceExit } from './exits.js';
import {
  normalizeForceActor,
  normalizeForcePin,
  normalizeForceTarget
} from './records.js';

/**
 * @typedef {Object} ForceRequest
 * @property {string} request_id
 * @property {string} digest
 * @property {ForceTarget} target
 * @property {ForceAction} action
 * @property {ForceActor} actor
 * @property {string|null} reason
 * @property {ForcePin|null} pin
 * @property {boolean} interrupt
 * @property {number} [seen_revision] - A click's `expected_revision`. Not part
 * of the digest: the same click sent again may name a newer one.
 * @property {string[]} [path]
 * @property {unknown} [value]
 */

/**
 * @typedef {{ ok: false, code: string, message: string }} BadForceRequest
 */

const REQUEST_ID_RE = /^[A-Za-z0-9._:-]{8,128}$/;
const REASON_MAX = 500;

/**
 * @param {string} code
 * @param {string} message
 * @returns {BadForceRequest}
 */
export function badForceRequest(code, message) {
  return { ok: false, code, message };
}

/**
 * Every session id a caller's reference names. The contract form is
 * `<provider>:<id>@<host>`; a bare id stands for itself.
 *
 * @param {string} session_ref
 * @returns {string[]}
 */
export function sessionIdsOf(session_ref) {
  const entries = parseSessionRef(session_ref);
  return entries.length > 0
    ? entries.map((entry) => entry.session_id)
    : [session_ref.trim()];
}

/**
 * The sessions of every attempt the Worker is running unattended in one
 * queue. A session-lane window (`exec: 'session'`) counts: the Worker opened
 * it for its own dispatch, and the three conversations a person watches keep
 * no running attempt of their own.
 *
 * @param {Queue} queue
 * @returns {string[]}
 */
export function unattendedSessions(queue) {
  return Object.values(queue.attempts).flatMap((attempt) =>
    (attempt.status === 'running' || attempt.status === 'pending') &&
    typeof attempt.session_id === 'string' &&
    attempt.session_id.length > 0
      ? [attempt.session_id]
      : []
  );
}

/**
 * @param {unknown} body
 * @param {'rest'|'ws'} channel
 * @param {{ runningSessions: () => string[] }} deps
 * @returns {{ ok: true, request: ForceRequest }|BadForceRequest}
 */
export function parseForceRequest(body, channel, deps) {
  const input = /** @type {Record<string, any>} */ (
    body !== null && typeof body === 'object' && !Array.isArray(body)
      ? body
      : {}
  );
  if (
    typeof input.request_id !== 'string' ||
    !REQUEST_ID_RE.test(input.request_id)
  ) {
    return badForceRequest(
      'request_id_invalid',
      'request_id must be 8-128 characters of [A-Za-z0-9._:-]'
    );
  }
  const target = normalizeForceTarget(input.target);
  if (target === null) {
    return badForceRequest(
      'target_invalid',
      'target must name a known kind and its identifier'
    );
  }
  const exit = forceExit(target.kind, input.action);
  if (exit === null) {
    return badForceRequest(
      'action_unknown',
      `no forced operation ${String(input.action)} for ${target.kind}`
    );
  }
  const actor = normalizeForceActor(input.actor);
  if (actor === null) {
    return badForceRequest(
      input.actor?.kind === 'session' ? 'session_ref_missing' : 'actor_invalid',
      'actor must be a click or a session with its session_ref'
    );
  }
  if (actor.kind === 'click' && channel === 'rest') {
    return badForceRequest(
      'click_over_rest',
      'a click is accepted over the WebSocket only'
    );
  }
  if (actor.kind === 'session') {
    const running = new Set(deps.runningSessions());
    if (sessionIdsOf(actor.session_ref).some((id) => running.has(id))) {
      return badForceRequest(
        'unattended_session',
        'a running Worker attempt cannot force its own Worker'
      );
    }
  }
  const reason =
    typeof input.reason === 'string' && input.reason.trim().length > 0
      ? input.reason.trim().slice(0, REASON_MAX)
      : null;
  if (
    reason === null &&
    (actor.kind === 'session' || exit.reason === 'always')
  ) {
    return badForceRequest('reason_missing', 'reason is required');
  }
  const pin = normalizeForcePin(input.pin);
  if (exit.pin === 'pr' && !(pin?.pr_number && pin.head_sha)) {
    return badForceRequest(
      'pin_missing',
      'pin requires { pr_number, head_sha }'
    );
  }
  const interrupt = input.interrupt === true;
  if (interrupt && !(pin?.operation_id && pin.generation)) {
    return badForceRequest(
      'pin_missing',
      'interrupt requires pin { operation_id, generation }'
    );
  }
  /** @type {{ path?: string[], value?: unknown }} */
  const patch = {};
  if (target.kind === 'queue') {
    if (
      !Array.isArray(input.path) ||
      input.path.length === 0 ||
      input.path.some(
        (/** @type {unknown} */ part) =>
          typeof part !== 'string' || part.length === 0
      ) ||
      !Object.hasOwn(input, 'value')
    ) {
      return badForceRequest(
        'patch_invalid',
        'patch requires a non-empty path of strings and a value'
      );
    }
    patch.path = input.path;
    patch.value = input.value;
  }
  const action = /** @type {ForceAction} */ (input.action);
  return {
    ok: true,
    request: {
      request_id: input.request_id,
      digest: crypto
        .createHash('sha256')
        .update(
          String(
            canonicalJson({
              target,
              action,
              actor,
              reason,
              pin,
              interrupt,
              ...patch
            })
          )
        )
        .digest('hex'),
      target,
      action,
      actor,
      reason,
      pin,
      interrupt,
      ...(actor.kind === 'click' &&
      Number.isSafeInteger(input.expected_revision)
        ? { seen_revision: input.expected_revision }
        : {}),
      ...patch
    }
  };
}
