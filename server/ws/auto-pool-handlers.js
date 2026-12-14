/**
 * Server-global auto-pool WebSocket channel (UI-1800).
 *
 * `subscribe-auto-pool` answers with the current snapshot at once; a
 * successful `auto-pool-set` replies `ok` and then pushes the new snapshot to
 * every subscriber. A rejected set answers with the error code and the current
 * snapshot (plus the offending runtime, when one) in `error.details`, so the
 * settings section can adopt it and let the person save again.
 *
 * @import { WebSocket } from 'ws'
 * @import { RequestEnvelope } from '../../app/protocol.js'
 * @import { ResolvedCatalog } from '../worker/runner-catalog.js'
 * @import { AutoPoolRules } from '../worker/execution-defaults.js'
 * @import { AutoPoolRuntime, AutoPoolSetResult, AutoPoolState } from '../auto-pool-store.js'
 */
import { makeError, makeOk } from '../../app/protocol.js';
import {
  AUTO_POOL_SCHEMA,
  autoPoolStore,
  validateAutoPoolRuntimes
} from '../auto-pool-store.js';
import {
  loadExecutionDefaults,
  projectAutoPool
} from '../worker/execution-defaults.js';
import { isCodexPinnedName } from '../worker/runner-catalog.js';
import { runtimeCatalog } from '../worker/runner/index.js';
import { log } from './context.js';

const DEFAULT_CLIENT_ID = 'auto-pool';

/**
 * @typedef {AutoPoolRules & {catalog_models: string[]|null, invalid_setting?: string}} AutoPoolChoice
 */

/**
 * @typedef {{
 *   store: () => ReturnType<typeof autoPoolStore>,
 *   implementation: () => Record<string, any>|null,
 *   catalog: () => ResolvedCatalog
 * }} AutoPoolDeps
 */

/** @type {AutoPoolDeps} */
const DEFAULT_DEPS = {
  store: autoPoolStore,
  implementation: () => loadExecutionDefaults().session?.implementation ?? null,
  catalog: runtimeCatalog
};

/** @type {AutoPoolDeps} */
let deps = DEFAULT_DEPS;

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
 * Each runtime's choices from the projection and, for Codex, the catalog's
 * pinned names.
 *
 * @param {Record<string, any>|null} implementation
 * @param {ResolvedCatalog|null} catalog
 * @returns {Record<string, AutoPoolChoice>}
 */
export function autoPoolChoices(implementation, catalog) {
  const rules = projectAutoPool(implementation);
  if (!rules) {
    return {};
  }
  const codex_names = Object.keys(catalog?.runners?.codex?.models ?? {});
  const families = rules.codex.models;
  const pinned = codex_names.filter((name) =>
    isCodexPinnedName(name, families)
  );
  /** @type {Record<string, AutoPoolChoice>} */
  const choices = {};
  for (const [runtime, rule] of Object.entries(rules)) {
    choices[runtime] = {
      ...rule,
      models: runtime === 'codex' ? [...families, ...pinned] : rule.models,
      catalog_models: runtime === 'codex' ? codex_names : null
    };
  }
  return choices;
}

/**
 * The wire payload: the stored document plus each runtime's choices.
 *
 * @param {AutoPoolState} state
 * @returns {{ schema: number, revision: number, runtimes: Record<string, AutoPoolRuntime>, choices: Record<string, AutoPoolChoice> }}
 */
function wireSnapshot(state) {
  /** @type {ResolvedCatalog|null} */
  let catalog = null;
  try {
    catalog = deps.catalog();
  } catch (err) {
    log('auto-pool catalog read failed: %o', err);
  }
  const implementation = deps.implementation();
  const choices = autoPoolChoices(implementation, catalog);
  for (const [runtime, entry] of Object.entries(state.runtimes)) {
    if (Object.hasOwn(choices, runtime)) {
      const checked = validateAutoPoolRuntimes(
        { [runtime]: entry },
        implementation
      );
      if (!checked.ok) {
        choices[runtime].invalid_setting = checked.code;
      }
    }
  }
  return {
    schema: AUTO_POOL_SCHEMA,
    revision: state.revision,
    runtimes: state.runtimes,
    choices
  };
}

/**
 * @param {WebSocket} ws
 * @param {string} client_id
 * @param {ReturnType<typeof wireSnapshot>} snapshot
 */
function emitSnapshot(ws, client_id, snapshot) {
  try {
    ws.send(
      JSON.stringify({
        id: `evt-${Date.now()}`,
        ok: true,
        type: 'auto-pool-snapshot',
        payload: { type: 'auto-pool-snapshot', id: client_id, ...snapshot }
      })
    );
  } catch {
    // One disconnected subscriber must not prevent fanout to the others.
  }
}

/**
 * @param {ReturnType<typeof wireSnapshot>} snapshot
 */
function fanout(snapshot) {
  for (const subscriber of SUBSCRIBERS) {
    emitSnapshot(subscriber.ws, subscriber.client_id, snapshot);
  }
}

/**
 * Catalog-change hook: the Codex choices follow the catalog's pinned names, so
 * a new Codex CLI list pushes a fresh snapshot to every subscriber.
 */
export function notifyAutoPoolCatalogChanged() {
  if (SUBSCRIBERS.size === 0) {
    return;
  }
  fanout(wireSnapshot(deps.store().snapshot()));
}

/**
 * Detach a connection from the subscriber registry (close hook).
 *
 * @param {WebSocket} ws
 */
export function detachAutoPool(ws) {
  for (const subscriber of SUBSCRIBERS) {
    if (subscriber.ws === ws) {
      SUBSCRIBERS.delete(subscriber);
    }
  }
}

/**
 * Test-only: clear subscribers and replace any dependency (omitted ones fall
 * back to the defaults).
 *
 * @param {Partial<AutoPoolDeps>} [overrides]
 */
export function __resetAutoPoolForTest(overrides = {}) {
  SUBSCRIBERS.clear();
  deps = { ...DEFAULT_DEPS, ...overrides };
}

/**
 * Older tabs assume every entry has a models array, including on errors.
 * Do not send them tier snapshots or accept their whole-document writes.
 *
 * @param {WebSocket} ws
 * @param {RequestEnvelope} req
 */
function acceptsSchema(ws, req) {
  if (/** @type {any} */ (req.payload)?.schema === AUTO_POOL_SCHEMA) {
    return true;
  }
  ws.send(
    JSON.stringify(
      makeError(
        req,
        'auto_pool_reload_required',
        '자동 구현 설정이 바뀌었습니다. 페이지를 새로고침한 뒤 다시 시도하세요.'
      )
    )
  );
  return false;
}

/**
 * Handle `subscribe-auto-pool`. Payload: `{ schema, id?: client_id }`.
 *
 * @param {WebSocket} ws
 * @param {RequestEnvelope} req
 */
export function handleSubscribeAutoPool(ws, req) {
  const client_id = clientIdOf(req);
  for (const subscriber of SUBSCRIBERS) {
    if (subscriber.ws === ws && subscriber.client_id === client_id) {
      SUBSCRIBERS.delete(subscriber);
    }
  }
  if (!acceptsSchema(ws, req)) {
    return;
  }
  SUBSCRIBERS.add({ ws, client_id });
  ws.send(JSON.stringify(makeOk(req, { id: client_id })));
  emitSnapshot(ws, client_id, wireSnapshot(deps.store().snapshot()));
}

/**
 * Handle `unsubscribe-auto-pool`. Payload: `{ id?: client_id }`.
 *
 * @param {WebSocket} ws
 * @param {RequestEnvelope} req
 */
export function handleUnsubscribeAutoPool(ws, req) {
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
 * Handle `auto-pool-set`. Payload: `{ schema, expected_revision, runtimes }`
 * replacing the whole document.
 *
 * @param {WebSocket} ws
 * @param {RequestEnvelope} req
 */
export function handleAutoPoolSet(ws, req) {
  if (!acceptsSchema(ws, req)) {
    return;
  }
  const payload = /** @type {any} */ (req.payload ?? {});
  /** @type {AutoPoolSetResult} */
  let result;
  try {
    result = deps.store().set({
      expected_revision: payload.expected_revision,
      runtimes: payload.runtimes
    });
  } catch (err) {
    log('auto-pool-set failed: %o', err);
    ws.send(
      JSON.stringify(
        makeError(req, 'internal_error', 'failed to persist auto pool', {
          snapshot: wireSnapshot(deps.store().snapshot())
        })
      )
    );
    return;
  }
  const snapshot = wireSnapshot(result.snapshot);
  if (!result.ok) {
    ws.send(
      JSON.stringify(
        makeError(req, result.code, `auto-pool-set: ${result.code}`, {
          snapshot,
          runtime: result.runtime
        })
      )
    );
    return;
  }
  ws.send(JSON.stringify(makeOk(req, { snapshot })));
  fanout(snapshot);
}
