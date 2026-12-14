import { resolveSpecEvidence } from '../../../server/spec-id.js';
import { sharedSpecState } from '../../utils/plan-group.js';
import { coerceTimestampMs } from '../../utils/relative-time.js';
import {
  APPLIED_EXEC_PRESET_KEY,
  BEAD_PIN_KEYS,
  CHIP_PRESET_SOURCE_KEY
} from '../settings-dialog/session-model.js';
import { blockerIdsOf } from './blocker-ids.js';

/**
 * 계정 핀 두 키. `server/worker/exec-enums.js ACCOUNT_KEYS`의 클라이언트 사본이다
 * — 서버 모듈은 `node:fs`를 끌고 오므로 프런트 번들이 import할 수 없다.
 *
 * @type {ReadonlyArray<string>}
 */
const ACCOUNT_KEYS = ['claude_account', 'codex_account'];

/**
 * 실행 핀으로 인정하는 metadata 키 집합 — 이슈별 실행 핀 17키와 계정 2키,
 * 그리고 칩 바인딩 판정이 그 핀들과 **한 객체에서** 읽는 정체성 두 키
 * (`applied_exec_preset`·`chip_preset_source`, UI-wg68 §5.1)다. 서버
 * `runnable-cache.js`의 `EXEC_PIN_KEYS`와 같은 집합이어야 두 원천의 후보 행이
 * 같은 칩을 얻는다. quick_fix 저장 키는 여기 없다: 그 값은 워크스페이스 kv와
 * 큐에 살고 Bead metadata에는 쓰이지 않는다 (design §5).
 *
 * @type {ReadonlyArray<string>}
 */
const EXEC_PIN_KEYS = [
  ...BEAD_PIN_KEYS,
  ...ACCOUNT_KEYS,
  APPLIED_EXEC_PRESET_KEY,
  CHIP_PRESET_SOURCE_KEY
];

/**
 * A full_plan phase child (`UI-xxxx.N`) is a sub-unit of its parent plan's
 * execution, never a standalone worker candidate (spec §1). Judged by the
 * flattened `parent` edge OR a dotted id suffix, since `bd ready --json` may
 * omit `parent`.
 *
 * @param {any} issue
 * @returns {boolean}
 */
export function isPhaseChild(issue) {
  const raw = issue && issue.parent;
  const has_parent =
    typeof raw === 'string' ? raw.length > 0 : !!(raw && raw.id);
  return has_parent || /\.\d+$/.test((issue && issue.id) || '');
}

/**
 * @param {unknown} value
 * @returns {Record<string, any>}
 */
export function objectOf(value) {
  return value && typeof value === 'object'
    ? /** @type {Record<string, any>} */ (value)
    : {};
}

/**
 * The execution pins of one issue's metadata. Non-string values are dropped
 * rather than coerced — a pin is an enum token, and a number where one belongs
 * is a malformed record, not a selection (server `execPinsOf`).
 *
 * @param {Record<string, any>} metadata
 * @returns {Record<string, string>}
 */
export function execPinsOf(metadata) {
  /** @type {Record<string, string>} */
  const pins = {};
  for (const key of EXEC_PIN_KEYS) {
    const value = metadata[key];
    if (typeof value === 'string' && value.length > 0) {
      pins[key] = value;
    }
  }
  return pins;
}

/**
 * The 보류 선반 observation rows (UI-p7s2 §3.1). 후보 행과 같은 사실 키를 싣되 자격
 * 판정은 하나도 하지 않는다 — `route`·`spec_state`는 칩 재료로만 쓰이고,
 * 정렬은 `updated_at` 내림차순 고정이다(선반이라 정렬 선택지가 없다).
 *
 * @param {any[]} deferred
 * @returns {any[]}
 */
export function deferredRows(deferred) {
  /** @type {any[]} */
  const rows = [];
  for (const it of deferred) {
    if (!it || typeof it.id !== 'string' || isPhaseChild(it)) {
      continue;
    }
    const spec = resolveSpecEvidence(it);
    const route =
      (it.workflow?.route_source === 'explicit' &&
        typeof it.workflow.route === 'string' &&
        it.workflow.route) ||
      (it.metadata && typeof it.metadata.route === 'string'
        ? it.metadata.route
        : '');
    // 의존 칩의 재료는 후보 행과 같다 (§3.2 "의존 칩은 그대로") — 선행 ID와
    // 서버의 해제·후속 장식을 그대로 옮긴다. 자격 판정만 없다.
    const blocker_ids = blockerIdsOf(it);
    rows.push({
      bead_id: it.id,
      title: it.title || it.id,
      route,
      spec_id: spec.conflict ? '' : spec.path,
      published: (sharedSpecState(it) || spec.evidence) === 'published',
      blocked: blocker_ids.length > 0,
      blocked_by: blocker_ids,
      labels: Array.isArray(it.labels) ? it.labels : [],
      ...(typeof it.issue_type === 'string' && it.issue_type.length > 0
        ? { issue_type: it.issue_type }
        : {}),
      ...(typeof it.priority === 'number' ? { priority: it.priority } : {}),
      created_at: it.created_at,
      updated_at: it.updated_at,
      status: it.status,
      workflow: it.workflow || null,
      exec_pins: execPinsOf(objectOf(it.metadata)),
      observation: true,
      deferred: true,
      release_info: it.release_info,
      dependents_info: it.dependents_info,
      ...(it.plan_group ? { plan_group: it.plan_group } : {})
    });
  }
  rows.sort(
    (a, b) =>
      (coerceTimestampMs(b.updated_at) ?? 0) -
        (coerceTimestampMs(a.updated_at) ?? 0) ||
      a.bead_id.localeCompare(b.bead_id)
  );
  return rows;
}
