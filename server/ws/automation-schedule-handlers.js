/**
 * Server-global automation schedule WebSocket channel (UI-c4ic3).
 *
 * `subscribe-automation-schedule` answers with the current schedule at once,
 * and every change — a set, a cancel, a fired time, a missed turn-on found at
 * start — pushes `automation-schedule-snapshot` to every subscriber. The
 * channel is server-wide like the display-policy channel's sibling settings
 * channels: one schedule covers every visible repo.
 *
 * `automation-schedule-set` takes absolute epoch-ms times (`on_at`, `off_at`,
 * either may be null); the browser resolves the person's `시:분` input to the
 * nearest upcoming time in its own clock. `automation-schedule-cancel` clears
 * the pending times and a missed marker.
 *
 * @import { WebSocket } from 'ws'
 * @import { RequestEnvelope } from '../../app/protocol.js'
 * @import { AutomationSchedule } from '../automation-schedule-store.js'
 * @import { AutomationScheduleController } from '../automation-schedule.js'
 */
import { makeError, makeOk } from '../../app/protocol.js';
import { log } from './context.js';

const DEFAULT_CLIENT_ID = 'automation-schedule';

/** @type {AutomationScheduleController|null} */
let SCHEDULE = null;
/** @type {(() => void)|null} */
let unbind = null;

/** @type {Set<{ ws: WebSocket, client_id: string }>} */
const SUBSCRIBERS = new Set();

/**
 * @param {RequestEnvelope} req
 * @returns {string}
 */
function clientIdOf(req) {
  const raw = /** @type {any} */ (req.payload)?.id;
  return typeof raw === 'string' && raw.length > 0 ? raw : DEFAULT_CLIENT_ID;
}

/**
 * @param {WebSocket} ws
 * @param {string} client_id
 * @param {AutomationSchedule} schedule
 */
function emitSnapshot(ws, client_id, schedule) {
  try {
    ws.send(
      JSON.stringify({
        id: `evt-${Date.now()}`,
        ok: true,
        type: 'automation-schedule-snapshot',
        payload: {
          type: 'automation-schedule-snapshot',
          id: client_id,
          ...schedule
        }
      })
    );
  } catch {
    // One disconnected subscriber must not prevent fanout to the others.
  }
}

/**
 * @param {AutomationSchedule} schedule
 */
function fanout(schedule) {
  for (const subscriber of SUBSCRIBERS) {
    emitSnapshot(subscriber.ws, subscriber.client_id, schedule);
  }
}

/**
 * Hand the channel the server's one schedule controller; every change it
 * stores is pushed to the subscribers.
 *
 * @param {AutomationScheduleController|null} schedule
 */
export function bindAutomationSchedule(schedule) {
  unbind?.();
  unbind = null;
  SCHEDULE = schedule;
  if (schedule) {
    unbind = schedule.onChange(fanout);
    // A tab that subscribed while the server was still booting gets the
    // schedule now instead of waiting for its next reconnect.
    fanout(schedule.snapshot());
  }
}

/**
 * Detach a connection from the subscriber registry (close hook).
 *
 * @param {WebSocket} ws
 */
export function detachAutomationSchedule(ws) {
  for (const subscriber of SUBSCRIBERS) {
    if (subscriber.ws === ws) {
      SUBSCRIBERS.delete(subscriber);
    }
  }
}

/**
 * Test-only: clear subscribers and unbind the controller.
 */
export function __resetAutomationScheduleForTest() {
  SUBSCRIBERS.clear();
  bindAutomationSchedule(null);
}

/**
 * @param {WebSocket} ws
 * @param {RequestEnvelope} req
 * @returns {AutomationScheduleController|null}
 */
function scheduleOrRefuse(ws, req) {
  if (!SCHEDULE) {
    ws.send(
      JSON.stringify(
        makeError(req, 'unavailable', 'automation schedule is not running')
      )
    );
  }
  return SCHEDULE;
}

/**
 * Handle `subscribe-automation-schedule`. Payload: `{ id?: client_id }`.
 * Before the schedule is bound (server still booting) the subscription is
 * kept and its first snapshot arrives with the binding.
 *
 * @param {WebSocket} ws
 * @param {RequestEnvelope} req
 */
export function handleSubscribeAutomationSchedule(ws, req) {
  const client_id = clientIdOf(req);
  for (const subscriber of SUBSCRIBERS) {
    if (subscriber.ws === ws && subscriber.client_id === client_id) {
      SUBSCRIBERS.delete(subscriber);
    }
  }
  SUBSCRIBERS.add({ ws, client_id });
  ws.send(JSON.stringify(makeOk(req, { id: client_id })));
  if (SCHEDULE) {
    emitSnapshot(ws, client_id, SCHEDULE.snapshot());
  }
}

/**
 * Handle `unsubscribe-automation-schedule`. Payload: `{ id?: client_id }`.
 *
 * @param {WebSocket} ws
 * @param {RequestEnvelope} req
 */
export function handleUnsubscribeAutomationSchedule(ws, req) {
  const client_id = clientIdOf(req);
  let removed = false;
  for (const subscriber of SUBSCRIBERS) {
    if (subscriber.ws === ws && subscriber.client_id === client_id) {
      SUBSCRIBERS.delete(subscriber);
      removed = true;
    }
  }
  ws.send(
    JSON.stringify(makeOk(req, { id: client_id, unsubscribed: removed }))
  );
}

/**
 * Handle `automation-schedule-set`. Payload: `{ on_at, off_at }`, each epoch
 * milliseconds or null. Replies the stored schedule; a refused input answers
 * `bad_request` and a schedule file that could not be written `write_failed`,
 * each with the unchanged schedule in `error.details`.
 *
 * @param {WebSocket} ws
 * @param {RequestEnvelope} req
 */
export function handleAutomationScheduleSet(ws, req) {
  const schedule = scheduleOrRefuse(ws, req);
  if (!schedule) {
    return;
  }
  const payload = /** @type {any} */ (req.payload ?? {});
  const result = schedule.set({
    on_at: payload.on_at,
    off_at: payload.off_at
  });
  replySchedule(ws, req, result);
}

/**
 * @param {WebSocket} ws
 * @param {RequestEnvelope} req
 * @param {import('../automation-schedule.js').ScheduleSetResult} result
 */
function replySchedule(ws, req, result) {
  if (!result.ok) {
    log('%s refused: %s', req.type, result.reason);
    ws.send(
      JSON.stringify(
        makeError(
          req,
          result.write_failed ? 'write_failed' : 'bad_request',
          result.reason,
          { schedule: result.schedule }
        )
      )
    );
    return;
  }
  ws.send(JSON.stringify(makeOk(req, result.schedule)));
}

/**
 * Handle `automation-schedule-cancel`. Payload: `{}`.
 *
 * @param {WebSocket} ws
 * @param {RequestEnvelope} req
 */
export function handleAutomationScheduleCancel(ws, req) {
  const schedule = scheduleOrRefuse(ws, req);
  if (!schedule) {
    return;
  }
  replySchedule(ws, req, schedule.cancel());
}
