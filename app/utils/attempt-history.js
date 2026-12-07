import { isImplementationAttempt } from './active-attempts.js';

/**
 * Pick the newest attempt of a bead that has already ENDED.
 *
 * @param {Record<string, any>} attempts
 * @param {string} bead_id
 * @returns {any|null}
 */
export function latestTerminalAttempt(attempts, bead_id) {
  /** @type {any|null} */
  let best = null;
  let best_at = -Infinity;
  for (const attempt of Object.values(attempts)) {
    if (
      !attempt ||
      attempt.bead_id !== bead_id ||
      attempt.status === 'running' ||
      // 완료 종류를 정하는 것은 이 bead의 구현 시도다 (UI-hk74 §7): 나중에 끝난
      // head review가 이기면 실제 완료 종류 배지가 사라진다.
      !isImplementationAttempt(attempt)
    ) {
      continue;
    }
    const at =
      typeof attempt.finished_at === 'number'
        ? attempt.finished_at
        : typeof attempt.started_at === 'number'
          ? attempt.started_at
          : 0;
    if (at >= best_at) {
      best_at = at;
      best = attempt;
    }
  }
  return best;
}

/**
 * Whether this attempt is doing conflict-resolution work (UI-dxgz §1). The ▶
 * resume path mints its child with `conflict_resolution: false`, so the flag is
 * inherited through `resumed_from` — otherwise resuming a paused resolution
 * makes the badge vanish.
 *
 * @param {any} attempt
 * @param {Map<string, any>} attempt_by_id
 * @returns {boolean}
 */
export function resolvesConflict(attempt, attempt_by_id) {
  /** @type {Set<string>} */
  const seen = new Set();
  let cur = attempt;
  while (cur && !seen.has(cur.attempt_id)) {
    if (cur.conflict_resolution === true) {
      return true;
    }
    seen.add(cur.attempt_id);
    cur =
      typeof cur.resumed_from === 'string' && cur.resumed_from.length > 0
        ? attempt_by_id.get(cur.resumed_from) || null
        : null;
  }
  return false;
}

/**
 * `review_session` 시도를 한 bead의 완료 행 배지로 요약한다 (UI-d7fy §5.5).
 *
 * 이 시도들은 일반 attempt와 같은 이력 표면에 있다 — 토큰 합계와 작업 시간은
 * `bead_id`만 보므로 이미 함께 세어진다. 배지는 그 합계 안에 무엇이 섞여
 * 있는지를 구분하는 유일한 표시다. 모양이 어긋난 입력은 조용히
 * 무시한다(fail-quiet).
 *
 * @param {unknown} attempts - 큐 스냅샷의 attempt_id → attempt record 맵.
 * @param {string} bead_id
 * @returns {string[]}
 */
export function reviewSessionAttemptBadges(attempts, bead_id) {
  if (typeof attempts !== 'object' || attempts === null) {
    return [];
  }
  let seen = false;
  let auto = false;
  for (const attempt of Object.values(attempts)) {
    if (typeof attempt !== 'object' || attempt === null) {
      continue;
    }
    const a = /** @type {Record<string, unknown>} */ (attempt);
    if (a.bead_id !== bead_id || a.kind !== 'review_session') {
      continue;
    }
    seen = true;
    auto = auto || a.origin === 'auto';
  }
  if (!seen) {
    return [];
  }
  return [auto ? '리뷰 · 자동' : '리뷰'];
}

/**
 * Resume 체인 포함 attempt별 실행 벽시계 시간의 합 — 완료 레인 행의 "작업
 * 시간"으로 쓴다. `attempts`는 큐 스냅샷의 attempt_id → attempt record 맵이며,
 * 모양이 어긋난 입력은 조용히 무시한다(fail-quiet).
 *
 * @param {unknown} attempts
 * @param {string} bead_id
 * @returns {number|null}
 */
export function sumAttemptWorkMs(attempts, bead_id) {
  if (typeof attempts !== 'object' || attempts === null) {
    return null;
  }
  let total_ms = 0;
  let found = false;
  for (const attempt of Object.values(attempts)) {
    if (typeof attempt !== 'object' || attempt === null) {
      continue;
    }
    const a = /** @type {Record<string, unknown>} */ (attempt);
    if (a.bead_id !== bead_id) {
      continue;
    }
    const started_at = a.started_at;
    const finished_at = a.finished_at;
    if (
      typeof started_at !== 'number' ||
      typeof finished_at !== 'number' ||
      !Number.isFinite(started_at) ||
      !Number.isFinite(finished_at) ||
      finished_at < started_at
    ) {
      continue;
    }
    total_ms += finished_at - started_at;
    found = true;
  }
  return found ? total_ms : null;
}
