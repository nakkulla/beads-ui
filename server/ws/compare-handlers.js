/**
 * Preset comparison channel (preset-compare §3.5).
 *
 * The tab gets one response, `get-compare` → `compare-snapshot`. Only the
 * deployment audit can opt into progress. Nothing a Worker tick
 * changes needs to redraw a comparison table, so the tab asks on open, on a
 * filter change, and on 새로고침.
 *
 * @import { WebSocket } from 'ws'
 * @import { RequestEnvelope } from '../../app/protocol.js'
 */
import { compareRangeSince } from '../../app/data/closed-range.js';
import { makeError } from '../../app/protocol.js';
import { isDefaultProblemCriteria } from '../../app/utils/compare-problem-criteria.js';
import {
  normalizeCompareFilters,
  prepareCompareSnapshot
} from '../worker/compare-projection.js';
import { HISTORICAL_REVIEW_RANGE } from '../worker/compare-review-evidence.js';
import { log } from './context.js';

export { compareRangeSince };

/**
 * @param {unknown} value
 * @returns {number|null}
 */
function num(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/**
 * Resolve inclusive `since` and exclusive `until` comparison bounds.
 *
 * @param {Record<string, any>} payload
 * @param {number} [now]
 * @returns {{ since: number|null, until: number|null }}
 */
export function compareRangeBounds(payload, now = Date.now()) {
  const range = payload.range ?? '30d';
  if (range === 'custom') {
    return { since: num(payload.since), until: num(payload.until) };
  }
  return { since: compareRangeSince(range, now), until: null };
}

/**
 * @param {WebSocket} ws
 * @param {RequestEnvelope} req
 * @param {{ snapshot?: typeof prepareCompareSnapshot }} [seams]
 */
export async function handleGetCompare(ws, req, seams = {}) {
  const payload = /** @type {any} */ (req.payload || {});
  const build = seams.snapshot || prepareCompareSnapshot;
  const bounds = compareRangeBounds(payload);
  /** @type {any} */
  let model;
  try {
    const normalized = normalizeCompareFilters(payload);
    const audit =
      payload.historical_review_audit === true &&
      payload.range === HISTORICAL_REVIEW_RANGE.range &&
      bounds.since === HISTORICAL_REVIEW_RANGE.since &&
      bounds.until === HISTORICAL_REVIEW_RANGE.until &&
      normalized.routes.length === HISTORICAL_REVIEW_RANGE.routes.length &&
      HISTORICAL_REVIEW_RANGE.routes.every((route) =>
        normalized.routes.includes(route)
      ) &&
      normalized.root_dirs.length === 0 &&
      normalized.reviewers.length === 0 &&
      normalized.orchestrators.length === 0 &&
      !normalized.orchestrator_versions.length &&
      !normalized.implementation_versions.length &&
      normalized.group_by === 'impl_model' &&
      isDefaultProblemCriteria(normalized.problem_criteria);
    const filters = {
      root_dirs: payload.root_dirs,
      group_by: normalized.group_by,
      orchestrators: normalized.orchestrators,
      reviewers: normalized.reviewers,
      ...(normalized.orchestrator_versions.length
        ? { orchestrator_versions: normalized.orchestrator_versions }
        : {}),
      ...(normalized.implementation_versions.length
        ? { implementation_versions: normalized.implementation_versions }
        : {}),
      routes: payload.routes,
      problem_criteria: payload.problem_criteria,
      since: bounds.since,
      until: bounds.until
    };
    let completed = 0;
    function onProgress() {
      ws.send(
        JSON.stringify({
          id: req.id,
          ok: true,
          type: 'compare-progress',
          payload: { completed: ++completed }
        })
      );
    }
    model = audit
      ? await build(filters, {
          auditHistoricalReview: true,
          ...(payload.historical_review_progress === true ? { onProgress } : {})
        })
      : await build(filters);
  } catch (err) {
    log('compare snapshot failed: %o', err);
    ws.send(
      JSON.stringify(
        makeError(
          req,
          'compare_projection_failed',
          err instanceof Error ? err.message : String(err)
        )
      )
    );
    return;
  }
  ws.send(
    JSON.stringify({
      id: req.id,
      ok: true,
      type: /** @type {import('../../app/protocol.js').MessageType} */ (
        'compare-snapshot'
      ),
      payload: model
    })
  );
}
