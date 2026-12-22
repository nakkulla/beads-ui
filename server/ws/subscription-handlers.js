/**
 * @import { RawData, WebSocket } from 'ws'
 * @import { RequestEnvelope } from '../../app/protocol.js'
 */
import { makeError, makeOk } from '../../app/protocol.js';
import { fetchListForSubscription } from '../list-adapters.js';
import { keyOf } from '../subscriptions.js';
import { validateSubscribeListPayload } from '../validators.js';
import {
  applyClosedIssuesFilter,
  emitSubscriptionSnapshot,
  ensureSubs,
  getConnWorkspace,
  log,
  registryFor,
  setCachedSnapshot
} from './context.js';
import { scheduleBackgroundRefresh } from './refresh.js';

/**
 * Handle a `subscribe-list` request. Payload: { id: string, type: string, params?: object }.
 *
 * @param {WebSocket} ws
 * @param {RequestEnvelope} req
 */
export async function handleSubscribeList(ws, req) {
  const payload_id = /** @type {any} */ (req.payload)?.id || '';
  log('subscribe-list %s', payload_id);
  const validation = validateSubscribeListPayload(
    /** @type {any} */ (req.payload || {})
  );
  if (!validation.ok) {
    ws.send(
      JSON.stringify(makeError(req, validation.code, validation.message))
    );
    return;
  }
  const client_id = validation.id;
  const spec = validation.spec;
  const key = keyOf(spec);
  const root_dir = getConnWorkspace(ws)?.root_dir || '';
  const reg = registryFor(root_dir);
  const { entry: existing_entry } = reg.ensure(spec);

  /**
   * Reply with an error and avoid attaching the subscription when
   * initialization fails.
   *
   * @param {string} code
   * @param {string} message
   * @param {Record<string, unknown>|undefined} details
   */
  const replyWithError = (code, message, details = undefined) => {
    ws.send(JSON.stringify(makeError(req, code, message, details)));
  };

  const s = ensureSubs(ws);
  s.pending_lists ||= new Map();
  s.pending_lists.set(client_id, req);

  function current() {
    return (
      s.pending_lists.get(client_id) === req &&
      ws.readyState === ws.OPEN &&
      (getConnWorkspace(ws)?.root_dir || '') === root_dir &&
      reg.get(key) === existing_entry
    );
  }

  /** @param {Array<Record<string, unknown>>} items */
  function attach(items) {
    reg.attach(spec, ws);
    s.list_subs?.set(client_id, { key, spec });
    try {
      emitSubscriptionSnapshot(ws, client_id, key, items);
    } catch (error) {
      s.list_subs?.delete(client_id);
      reg.detach(spec, ws);
      throw error;
    }
  }

  try {
    if (existing_entry.cachedSnapshot !== null) {
      attach(existing_entry.cachedSnapshot);
      ws.send(JSON.stringify(makeOk(req, { id: client_id, key })));
      scheduleBackgroundRefresh(root_dir, spec);
      return;
    }
    // Only the first subscriber seeds the cache. A second cold read must
    // never overwrite a newer projection or attach before its own snapshot.
    const failure = await reg.withKeyLock(key, async () => {
      if (!current()) {
        return;
      }
      if (existing_entry.cachedSnapshot !== null) {
        attach(existing_entry.cachedSnapshot);
        return;
      }
      const initial = await fetchListForSubscription(spec, {
        cwd: root_dir || undefined,
        workspace_snapshot: true,
        snapshot_cause: 'cold-subscribe'
      });
      if (!current()) {
        return;
      }
      if (!initial.ok) {
        return initial.error;
      }
      const items = applyClosedIssuesFilter(spec, initial.items);
      reg.applyItems(key, items);
      setCachedSnapshot(root_dir, key, items);
      attach(items);
      if (initial.followUp) {
        scheduleBackgroundRefresh(root_dir, spec, initial.followUp);
      }
    });
    if (failure) {
      replyWithError(failure.code, failure.message, {
        ...failure.details,
        key
      });
    } else if (ws.readyState === ws.OPEN) {
      ws.send(JSON.stringify(makeOk(req, { id: client_id, key })));
    }
  } catch (err) {
    log('subscribe-list snapshot error for %s: %o', key, err);
    if (ws.readyState === ws.OPEN) {
      replyWithError(
        'bd_error',
        err instanceof Error ? err.message : 'Failed to load list',
        { key }
      );
    }
  } finally {
    if (s.pending_lists.get(client_id) === req) {
      s.pending_lists.delete(client_id);
    }
  }
}

/**
 * Handle an `unsubscribe-list` request. Payload: { id: string }.
 *
 * @param {WebSocket} ws
 * @param {RequestEnvelope} req
 */
export function handleUnsubscribeList(ws, req) {
  log('unsubscribe-list %s', /** @type {any} */ (req.payload)?.id || '');
  const { id: client_id } = /** @type {any} */ (req.payload || {});
  if (typeof client_id !== 'string' || client_id.length === 0) {
    ws.send(
      JSON.stringify(
        makeError(req, 'bad_request', 'payload.id must be a non-empty string')
      )
    );
    return;
  }
  const s = ensureSubs(ws);
  const sub = s.list_subs?.get(client_id) || null;
  let removed = s.pending_lists?.delete(client_id) || false;
  if (sub) {
    try {
      removed = registryFor(getConnWorkspace(ws)?.root_dir).detach(
        sub.spec,
        ws
      );
    } catch {
      removed = false;
    }
    s.list_subs?.delete(client_id);
  }
  ws.send(
    JSON.stringify(
      makeOk(req, {
        id: client_id,
        unsubscribed: removed
      })
    )
  );
}
