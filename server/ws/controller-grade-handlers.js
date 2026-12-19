/**
 * @import { WebSocket } from 'ws'
 * @import { RequestEnvelope } from '../../app/protocol.js'
 */
import { makeError, makeOk } from '../../app/protocol.js';
import {
  controllerGradeSnapshot,
  saveControllerGrades,
  uniqueGradeKeys
} from '../controller-grade-table.js';
import { getAvailableWorkspaces } from '../registry-watcher.js';
import { getWorkerRuntime } from '../worker/runtime.js';
import { getCurrentWss, log } from './context.js';
import { prepareAssignments } from './difficulty-handlers.js';
import { fanout, workerQueueSubscribedWorkspaces } from './worker-handlers.js';

/** @type {ReturnType<typeof controllerGradeSnapshot>|undefined} */
let observed;

/** @param {ReturnType<typeof controllerGradeSnapshot>} snapshot */
function publish(snapshot) {
  observed = snapshot;
  const server = getCurrentWss();
  if (!server) {
    return;
  }
  const msg = JSON.stringify({
    id: 'evt-' + Date.now(),
    ok: true,
    type: 'controller-grade-table-snapshot',
    payload: snapshot
  });
  for (const client of server.clients) {
    if (client.readyState === client.OPEN) {
      try {
        client.send(msg);
      } catch (err) {
        log('grade snapshot delivery failed: %o', err);
      }
    }
  }
  const roots = new Set(workerQueueSubscribedWorkspaces());
  try {
    for (const entry of getAvailableWorkspaces()) {
      roots.add(entry.path);
    }
  } catch (err) {
    log('grade refresh registry unavailable: %o', err);
  }
  for (const root of roots) {
    try {
      fanout(root, getWorkerRuntime().queueStore.snapshot(root));
      prepareAssignments(root, undefined, true);
    } catch (err) {
      log('grade preview refresh failed for %s: %o', root, err);
    }
  }
}

/** @param {WebSocket} ws
 * @param {RequestEnvelope} req
 * @param {string} raw */
export async function handleControllerGrades(ws, req, raw) {
  if (req.type === 'controller-grade-table-get') {
    const old = observed || controllerGradeSnapshot();
    const snapshot = controllerGradeSnapshot(true);
    observed = snapshot;
    if (
      old.error !== snapshot.error ||
      old.revision !== snapshot.revision ||
      old.capabilities?.contract_digest !==
        snapshot.capabilities?.contract_digest
    ) {
      publish(snapshot);
    }
    ws.send(JSON.stringify(makeOk(req, { snapshot })));
    return;
  }
  if (
    /** @type {any} */ (ws).read_only === true ||
    /** @type {any} */ (req.payload)?.read_only === true
  ) {
    ws.send(JSON.stringify(makeError(req, 'read_only', 'read only')));
    return;
  }
  if (!uniqueGradeKeys(raw, req)) {
    ws.send(
      JSON.stringify(
        makeError(req, 'invalid_controller_grade_table', 'duplicate grade key')
      )
    );
    return;
  }
  const result = await saveControllerGrades(req.payload);
  const { snapshot, code } = result;
  if (!result.ok && code) {
    ws.send(
      JSON.stringify(
        makeError(req, code, 'controller grade table rejected', { snapshot })
      )
    );
    return;
  }
  // A disconnected writer must not prevent other connections from observing the edit.
  publish(snapshot);
  ws.send(JSON.stringify(makeOk(req, { snapshot })));
}
