import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { parseReviewStats } from '../workflow-enrich.js';
import { REVIEW_STEP_MODELS } from './exec-enums.js';

export const HISTORICAL_REVIEW_RANGE = Object.freeze({
  range: 'custom',
  since: 1794514809343,
  until: 1797106809343,
  routes: ['spec_backed', 'full_plan', 'quick_fix']
});

/** @typedef {{ bead_id: string, reviewer: string, verdict: 'APPROVE'|'REVISE', anchor: string, attempt_ids: string[], stats: NonNullable<ReturnType<typeof parseReviewStats>>, receipt: string|null }} HistoricalReviewRow */

/** @param {unknown} value */
function isToken(value) {
  return typeof value === 'string' && /^[a-z0-9][a-z0-9._:-]*$/i.test(value);
}

/** @param {unknown} value */
function isHistoricalReviewReceipt(value) {
  if (typeof value !== 'string') {
    return false;
  }
  const [reviewer, sha, extra] = value.split('@');
  return (
    extra === undefined &&
    reviewer !== 'skip' &&
    REVIEW_STEP_MODELS.includes(reviewer) &&
    /^[a-f0-9]{40}$/.test(sha) &&
    sha.length === 40
  );
}

/** @param {Record<string, any>} value */
export function parseHistoricalReviewRow(value) {
  const stats = parseReviewStats('impl', value.stats);
  if (
    !isToken(value.bead_id) ||
    !REVIEW_STEP_MODELS.includes(value.reviewer) ||
    value.reviewer === 'skip' ||
    !['APPROVE', 'REVISE'].includes(value.verdict) ||
    typeof value.anchor !== 'string' ||
    !/^[0-9a-f]{40}$/i.test(value.anchor) ||
    !Array.isArray(value.attempt_ids) ||
    value.attempt_ids.length === 0 ||
    !value.attempt_ids.every(isToken) ||
    stats === null ||
    ![stats.round, stats.blocking, stats.minor].every(Number.isSafeInteger) ||
    stats.round < 1 ||
    (value.receipt !== null && !isHistoricalReviewReceipt(value.receipt))
  ) {
    return null;
  }
  return /** @type {HistoricalReviewRow} */ ({
    bead_id: value.bead_id,
    reviewer: value.reviewer,
    verdict: value.verdict,
    anchor: value.anchor,
    attempt_ids: [...new Set(value.attempt_ids)].sort(),
    stats,
    receipt: value.receipt
  });
}

/** @param {string} filename */
export function readHistoricalReviewEvidence(filename) {
  /** @type {Map<string, HistoricalReviewRow>} */
  const rows = new Map();
  try {
    const document = JSON.parse(fs.readFileSync(filename, 'utf8'));
    if (document?.version !== 1 || !Array.isArray(document.rows)) {
      return rows;
    }
    /** @type {Set<string>} */
    const rejected = new Set();
    for (const value of document.rows) {
      if (!isToken(value?.bead_id) || rejected.has(value.bead_id)) {
        continue;
      }
      const row = parseHistoricalReviewRow(value);
      const earlier = rows.get(value.bead_id);
      if (!row || (earlier && !isDeepStrictEqual(row, earlier))) {
        rejected.add(value.bead_id);
        rows.delete(value.bead_id);
      } else {
        rows.set(value.bead_id, row);
      }
    }
  } catch {
    rows.clear();
  }
  return rows;
}

/**
 * @param {HistoricalReviewRow} evidence
 * @param {Array<Record<string, any>>} sessions
 * @param {Record<string, any>|null} stats
 * @param {unknown} receipt
 * @param {boolean} unconfirmed
 */
export function historicalReviewStatus(
  evidence,
  sessions,
  stats,
  receipt,
  unconfirmed
) {
  if (!unconfirmed && stats !== null) {
    return 'current_reviewer';
  }
  const attempts = new Set(
    sessions
      .filter(({ attempt }) => !attempt.direct_sha)
      .map(({ attempt_id }) => attempt_id)
  );
  if (!evidence.attempt_ids.every((id) => attempts.has(id))) {
    return 'attempts_changed';
  }
  if (!isDeepStrictEqual(evidence.stats, stats)) {
    return 'stats_changed';
  }
  if ((receipt ?? null) !== evidence.receipt) {
    return 'receipt_changed';
  }
  return 'applied';
}

/** @param {HistoricalReviewRow} row */
export function historicalReviewerName(row) {
  return row.reviewer === 'self' ? '자체 리뷰' : row.reviewer;
}

/**
 * @param {string} root_dir
 * @param {string} bead_id
 */
export function historicalReviewKey(root_dir, bead_id) {
  return createHash('sha256')
    .update(JSON.stringify([root_dir, bead_id]))
    .digest('hex');
}
