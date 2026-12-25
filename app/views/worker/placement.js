/**
 * 대기 배치 판정 하나 (UI-6g3t §6.1).
 *
 * 후보 카드의 `[↴ 대기로]`(`workspace-adapter.js` → `lanes.js`)와 이슈 상세 바의
 * 같은 버튼(`views/detail-panel/index.js`)은 같은 재료 — bd 페이로드와
 * `worker-queue` 스냅샷 — 를 보고 같은 답을 내야 한다. 그래서 그 판정과 사유
 * 문장을 이 모듈 하나가 소유한다: 같은 식이 두 벌이 되면 한 벌은 반드시 낡고,
 * 두 표면이 같은 이슈를 두고 다른 말을 한다.
 *
 * admission 자체는 서버(`checkWorkerQueueAdmission`)가 그대로 소유한다 (§6.4).
 * 이 모듈이 정하는 것은 버튼을 활성으로 그릴지와 그 title 문장뿐이다.
 *
 * 같은 모듈이 Worker 탭의 배치 추천 미리보기(UI-izba §4.7)도 소유한다: `[추천 배치]`의
 * 켜짐·title, 근거 상자, 점선 카드와 그 포함 체크, 카드 없는 후보 줄과 그 전송이다. 자리 계산 자체는
 * `app/utils/placement/compute.js`의 순수 함수다.
 *
 * @import { MiniItem, PlaceMenuEntry } from './lanes.js'
 * @import { PlacementStatus,PlacementStrategy } from '../../../server/placement/wire.js'
 * @import { BundleStep, PlacementLane, PlacementPlan, PlacementWarning, PlannedPlacement, RelationLine } from '../../utils/placement/compute.js'
 * @import { PlacementBatchResult } from '../../utils/placement/apply.js'
 */
import { html } from 'lit-html';
import { ifDefined } from 'lit-html/directives/if-defined.js';
import { live } from 'lit-html/directives/live.js';
import {
  ADOPT_CONFIDENCE,
  OVERLAP_INDEPENDENT_CONFIDENCE,
  isPlacementStrategy,
  placementStrategy,
  projectStatus,
  projectStatuses
} from '../../../server/placement/wire.js';
import { resolveSpecEvidence } from '../../../server/spec-id.js';
import { WORKFLOW_ROUTES } from '../../../server/worker/routes.js';
import {
  isSinglePlacement,
  placementSendNotice,
  sendPlacementBatch,
  sendPlacementStrategy,
  sendReplan
} from '../../utils/placement/apply.js';
import { placementReason } from '../../utils/placement/batch.js';
import {
  computePlacement,
  movablePositions,
  registrationPlan,
  serialLaneNumber
} from '../../utils/placement/compute.js';
import { sharedSpecState } from '../../utils/plan-group.js';
import {
  formatClockLocal,
  formatTimestampLocal
} from '../../utils/relative-time.js';
import { isWorkerIneligible } from '../../utils/worker-eligibility.js';
import { runningLaneBeadIds } from './lane-model.js';
import {
  attributeChipsTemplate,
  priorityBadgeTemplate,
  routeCardTone,
  routeChipTemplate
} from './lanes.js';
import { createPlacementRefresh } from './placement-refresh.js';

/**
 * @typedef {{ lane: 'parallel'|'s1'|'s2'|'s3'|'s4'|'s5', index: number }} QueuedLocation
 * @typedef {{ lane: 'running'|'pr_wait'|'done' }} LaneLocation
 * @typedef {QueuedLocation|LaneLocation} PlacementLocation
 */

/**
 * @typedef {Object} CandidateFacts
 * @property {string} route
 * @property {'published'|'draft'|'none'|'conflict'|'n/a'|'shared_unavailable'} spec_state
 * @property {boolean} has_description
 * @property {boolean} awaiting_user
 * @property {string} [awaiting_user_reason]
 * @property {object} [release_info]
 * @property {object} [dependents_info]
 * @property {Record<string, string>} exec_pins
 * @property {boolean} worker_ineligible
 * @property {string} session_preferred_reason
 * @property {string} [complex_reason] - 서버가 라벨 `complex`와 metadata에서
 * 판정해 더하는 키 (UI-7nhi §2). 표시 전용이라 배치 판정에 쓰지 않는다.
 * @property {boolean} spec_after_blocker
 * @property {true} [observation]
 * @property {true} [blocked_without_ids]
 */

/**
 * @typedef {Pick<CandidateFacts, 'route'|'has_description'|'awaiting_user'|'worker_ineligible'> & { spec: CandidateFacts['spec_state'] }} PlacementFacts
 */

/**
 * @typedef {Object} Placement
 * @property {boolean} placeable - 자격을 갖췄고 `location`이 null인가.
 * @property {boolean} route_ok
 * @property {boolean} worker_ineligible
 * @property {boolean} awaiting_user
 * @property {boolean} missing_description - quick_fix인데 description이 없다.
 * @property {'published'|'draft'|'none'|'conflict'|'n/a'|'shared_unavailable'} spec - `n/a`는 spec을
 * 자격 입력으로 쓰지 않는 route(quick_fix)다.
 * @property {PlacementLocation|null} location - 이미 서 있는 레인, 없으면 null.
 */

/** @type {ReadonlySet<string>} */
const ROUTES = new Set(WORKFLOW_ROUTES);

/**
 * 스냅샷 하나당 한 번만 세는 실행중 구성원. 스냅샷은 스토어가 통째로 갈아
 * 끼우는 값이라 객체 정체성이 곧 세대이고, 후보 N개를 판정할 때마다 attempts
 * 전체를 다시 도는 것을 막는다.
 *
 * @type {WeakMap<object, Set<string>>}
 */
const running_ids_cache = new WeakMap();

/**
 * @param {unknown} value
 * @returns {Record<string, any>}
 */
function objectOf(value) {
  return value && typeof value === 'object'
    ? /** @type {Record<string, any>} */ (value)
    : {};
}

/**
 * @param {Record<string, any>} queue
 * @returns {Set<string>}
 */
function runningIdsOf(queue) {
  const cached = running_ids_cache.get(queue);
  if (cached) {
    return cached;
  }
  const ids = runningLaneBeadIds(queue);
  running_ids_cache.set(queue, ids);
  return ids;
}

/**
 * `bead_id`가 레인 항목 배열의 몇 번째인가. 없으면 `-1`.
 *
 * @param {unknown} entries
 * @param {string} bead_id
 * @returns {number}
 */
function indexOfBead(entries, bead_id) {
  const list = Array.isArray(entries) ? entries : [];
  return list.findIndex(
    (/** @type {any} */ entry) => entry && entry.bead_id === bead_id
  );
}

/**
 * `bead_id`가 지금 서 있는 레인. 우선순위는 레인 모델의 배타 순서
 * (`lane-model.js` 머리말: `running > pr_wait > (queue ∪ serial_lanes) > done`)와
 * 같다 — 실행중인 bead는 대기 레인에 그대로 남으므로, 순서가 다르면 같은 사실을
 * 두 화면이 다른 자리로 부른다.
 *
 * @param {string} bead_id
 * @param {Record<string, any>} queue
 * @returns {PlacementLocation|null}
 */
function locationOf(bead_id, queue) {
  if (bead_id.length === 0) {
    return null;
  }
  if (runningIdsOf(queue).has(bead_id)) {
    return { lane: 'running' };
  }
  if (indexOfBead(queue.pr_wait, bead_id) >= 0) {
    return { lane: 'pr_wait' };
  }
  const parallel_index = indexOfBead(queue.queue, bead_id);
  if (parallel_index >= 0) {
    return { lane: 'parallel', index: parallel_index };
  }
  for (const lane of Array.isArray(queue.serial_lanes)
    ? queue.serial_lanes
    : []) {
    if (!lane || typeof lane.id !== 'string' || !/^s[1-5]$/.test(lane.id)) {
      continue;
    }
    const index = indexOfBead(lane.entries, bead_id);
    if (index >= 0) {
      return {
        lane: /** @type {'s1'|'s2'|'s3'|'s4'|'s5'} */ (lane.id),
        index
      };
    }
  }
  if (indexOfBead(queue.done, bead_id) >= 0) {
    return { lane: 'done' };
  }
  return null;
}

/**
 * Fold raw eligibility facts into the single queue-placement judgment.
 *
 * @param {PlacementFacts} facts
 * @param {PlacementLocation|null} location
 * @returns {Placement}
 */
export function placementFromFacts(facts, location) {
  const route_ok = ROUTES.has(facts.route);
  const is_quick_fix = facts.route === 'quick_fix';
  // `worker-ineligible` no longer blocks placement (UI-lbm5 §4.2): such a Bead
  // runs in the session lane, and the flag stays a display fact only.
  const eligible =
    route_ok &&
    !facts.awaiting_user &&
    (is_quick_fix ? facts.has_description : facts.spec === 'published');
  return {
    placeable: eligible && location === null,
    route_ok,
    worker_ineligible: facts.worker_ineligible,
    awaiting_user: facts.awaiting_user,
    missing_description: is_quick_fix && !facts.has_description,
    spec: facts.spec,
    location
  };
}

/**
 * `queue`에 이 이슈를 지금 넣을 수 있는가, 없다면 무엇 때문인가 (§6.1).
 *
 * 필드 부재는 판정하지 않는다 (fail-quiet): `labels`·`description`이 없는 부분
 * 페이로드는 서버 admission이 권위 있게 다시 본다.
 *
 * @param {any} issue - bd 페이로드 (labels·metadata·description·workflow·status).
 * @param {any} queue - `worker-queue` 스냅샷.
 * @returns {Placement}
 */
export function candidatePlacement(issue, queue) {
  const row = objectOf(issue);
  const snapshot = objectOf(queue);
  const evidence = resolveSpecEvidence(row);
  // 자격 판정은 **핀된** route만 읽는다 (§4.1). `workflow.route`는 표시용 파생값
  // 이라 `metadata.route`가 없으면 `deriveRoute`가 `spec_backed`를 돌려준다
  // (server/workflow-enrich.js) — 그것을 자격 입력으로 읽으면 route 미핀 행이
  // 발행 스펙만으로 자격을 얻어, 서버 admission이 `invalid_route`로 거부하는 행을
  // 화면이 "넣을 수 있다"고 말한다. `route_source: 'explicit'`인 행만 그 값을
  // 신뢰하고, 나머지는 metadata를 직접 읽는다.
  const route =
    (row.workflow?.route_source === 'explicit' &&
      typeof row.workflow.route === 'string' &&
      row.workflow.route) ||
    (typeof objectOf(row.metadata).route === 'string'
      ? objectOf(row.metadata).route
      : '');
  const is_quick_fix = route === 'quick_fix';
  const has_description =
    !Object.hasOwn(row, 'description') ||
    (typeof row.description === 'string' && row.description.trim().length > 0);
  const worker_ineligible =
    Object.hasOwn(row, 'labels') && isWorkerIneligible(row.labels);
  // 사용자 결정 대기 파킹 (UI-dqg9 §2.2): 서버 admission과 같은 presence 규칙.
  const awaiting_user = Object.hasOwn(objectOf(row.metadata), 'awaiting_user');
  const location = locationOf(
    typeof row.id === 'string' ? row.id : '',
    snapshot
  );
  return placementFromFacts(
    {
      route,
      spec: is_quick_fix
        ? 'n/a'
        : evidence.conflict
          ? 'conflict'
          : sharedSpecState(row) || evidence.evidence,
      has_description,
      awaiting_user,
      worker_ineligible
    },
    location
  );
}

/**
 * `[↴ 대기로]` 버튼의 title 문장 (§6.1). 후보 카드와 이슈 상세가 같은 문장을 쓰는 것이
 * 이 함수의 목적이므로, 부분 판정(카드가 행 투영에서 되살린 플래그)도 받는다.
 *
 * @param {Partial<Placement>} placement
 * @returns {string}
 */
export function placementTitle(placement) {
  const location = placement.location;
  if (location) {
    switch (location.lane) {
      case 'running':
        return '실행 중이라 대기 큐에 넣을 수 없습니다';
      case 'pr_wait':
        return 'PR 대기 중이라 대기 큐에 넣을 수 없습니다';
      // 완료 레인에 남아 있는 bead는 status와 무관하게 이 문장이다 (§6.1).
      case 'done':
        return '완료 레인에 있어 대기 큐에 넣을 수 없습니다';
      case 'parallel':
        return `이미 대기 중 · 병렬 #${location.index + 1}`;
      default:
        return `이미 대기 중 · 직렬 ${location.lane.slice(1)} #${
          location.index + 1
        }`;
    }
  }
  if (placement.placeable) {
    return placement.worker_ineligible
      ? '대기 큐 맨 뒤에 추가 — 세션 레인으로 실행된다'
      : '대기 큐 맨 뒤에 추가';
  }
  if (placement.route_ok === false) {
    return 'route가 정해지지 않아 대기 큐에 넣을 수 없습니다';
  }
  if (placement.awaiting_user) {
    return '사용자 리뷰를 기다리는 중이라 대기 큐에 넣을 수 없습니다';
  }
  if (placement.missing_description) {
    return 'description이 없어 대기 큐에 넣을 수 없습니다';
  }
  if (placement.spec === 'shared_unavailable') {
    return '원래 이슈의 공유 스펙 위치와 승인판, 작업 등록을 확인해 주세요';
  }
  if (placement.spec === 'conflict') {
    return 'spec 경로가 충돌해 대기 큐에 넣을 수 없습니다';
  }
  return 'spec이 발행되지 않아 대기 큐에 넣을 수 없습니다';
}

/**
 * `[↴ 대기로]`의 레인 선택지 (§6.2). 권위 있는 스냅샷의 `serial_lane_count`·`serial_lanes`만
 * 읽는다. `null`이면 고를 것이 병렬 하나뿐이라 메뉴가 필요 없고, 클릭 한 번이
 * 그대로 맨 뒤 적재다.
 *
 * @param {any} queue - `worker-queue` 스냅샷.
 * @returns {PlaceMenuEntry[]|null}
 */
export function placeMenuLanes(queue) {
  const snapshot = objectOf(queue);
  const serial_lane_count =
    typeof snapshot.serial_lane_count === 'number' &&
    Number.isInteger(snapshot.serial_lane_count) &&
    snapshot.serial_lane_count > 0
      ? Math.min(snapshot.serial_lane_count, 5)
      : 0;
  const serial_lanes = Array.isArray(snapshot.serial_lanes)
    ? snapshot.serial_lanes
    : [];
  /** @type {Array<{ id: 's1'|'s2'|'s3'|'s4'|'s5', label: string, count: number }>} */
  const choices = [];
  for (const lane of serial_lanes) {
    if (choices.length >= serial_lane_count) {
      break;
    }
    if (
      !lane ||
      typeof lane.id !== 'string' ||
      !/^s[1-5]$/.test(lane.id) ||
      !Array.isArray(lane.entries)
    ) {
      continue;
    }
    choices.push({
      id: /** @type {'s1'|'s2'|'s3'|'s4'|'s5'} */ (lane.id),
      label: `직렬 ${lane.id.slice(1)}`,
      count: lane.entries.length
    });
  }
  if (choices.length === 0) {
    return null;
  }
  const queue_entries = Array.isArray(snapshot.queue) ? snapshot.queue : [];
  return [
    { id: 'parallel', label: '병렬', count: queue_entries.length },
    ...choices
  ];
}

/**
 * `lane` 좌표의 사람 라벨 (§6.4의 성공 토스트). 메뉴 항목과 같은 말이어야 사용자가
 * 고른 자리와 결과를 같은 이름으로 읽는다.
 *
 * @param {string} lane
 * @returns {string}
 */
export function placeLaneLabel(lane) {
  return /^s[1-5]$/.test(lane) ? `직렬 ${lane.slice(1)}` : '병렬';
}

/**
 * Whether a candidate state can be recommended: `ready`, `fixed_only` since a
 * shared file became a fixed condition (UI-lsr4 §3.1), and `no_counterpart`
 * since a lone candidate takes the parallel lane's waiting end without a jev
 * call (UI-gmww).
 *
 * @param {string|undefined} state
 * @returns {boolean}
 */
export function isRecommendableState(state) {
  return (
    state === 'ready' || state === 'fixed_only' || state === 'no_counterpart'
  );
}

/**
 * `[추천 배치]`의 켜짐과 title (UI-izba §4.7). `ready`·`fixed_only`(UI-lsr4
 * §3.1)·`no_counterpart`(UI-gmww)일 때 켜지고, 알 수 없는 상태는 꺼진 채 둔다.
 *
 * @param {PlacementStatus} status
 * @returns {{ enabled: boolean, title: string }}
 */
export function recommendButtonState(status) {
  switch (status.state) {
    case 'ready':
      return {
        enabled: true,
        title: '고정 조건과 jev 판정으로 계산한 자리를 대기 열에 미리 보입니다'
      };
    case 'fixed_only':
      return {
        enabled: true,
        title: '고정 조건으로 계산한 자리를 대기 열에 미리 보입니다'
      };
    case 'no_counterpart':
      return {
        enabled: true,
        title: '비교할 이슈가 없어 병렬 레인 대기 끝 자리를 미리 보입니다'
      };
    case 'pending':
      return {
        enabled: false,
        title:
          typeof status.total === 'number' && status.total > 0
            ? `jev 판정 중 (${status.total}쌍 중 ${status.done ?? 0}쌍 완료)`
            : 'jev 판정 중'
      };
    case 'unavailable':
      return {
        enabled: false,
        title: status.reason === 'key_missing' ? 'jev 키 없음' : 'jev 응답 없음'
      };
    default:
      return { enabled: false, title: '알 수 없는 상태' };
  }
}

/** @param {any} queue */
export function registrationAvailable(queue) {
  return (
    queue?.auto_position === true ||
    isPlacementStrategy(queue?.placement_strategy)
  );
}

/** @param {any} queue
 * @param {string} id
 * @param {boolean} eligible
 * @returns {PlacementStatus|undefined} */
export function registrationStatus(queue, id, eligible) {
  if (!eligible) {
    return undefined;
  }
  return (
    queue?.placement_status?.[id] ||
    (registrationAvailable(queue)
      ? { state: 'unavailable', reason: 'candidate_missing' }
      : undefined)
  );
}

/**
 * Position line — "직렬 2 · #2 — UI-a7f2 뒤", or "병렬 · 대기 #2". 번호는 그 레인
 * 대기 항목 안의 최종 순번이다 (blocks 정렬 뒤). `— X 뒤`·`맨 앞`은 앞 항목이 끝나야
 * 시작하는 직렬 레인에서만 붙인다 (UI-lsr4 §3.4). 설정 수 밖 레인은 `(새 레인)`이다.
 *
 * @param {Pick<PlannedPlacement, 'lane'|'final_index'|'before'>} placement
 * @param {number} [configured_lane_count] - Omitted, no lane reads as new.
 * @returns {string}
 */
export function placementPositionText(placement, configured_lane_count) {
  if (placement.lane === 'parallel') {
    return `병렬 · 대기 #${placement.final_index + 1}`;
  }
  const is_new =
    typeof configured_lane_count === 'number' &&
    serialLaneNumber(placement.lane) > configured_lane_count;
  return `${placeLaneLabel(placement.lane)}${is_new ? '(새 레인)' : ''} · #${
    placement.final_index + 1
  } — ${placement.before === null ? '맨 앞' : `${placement.before} 뒤`}`;
}

/**
 * The lane-growth notice of a plan that needs more serial lanes (UI-lsr4
 * §3.3), or null.
 *
 * @param {Pick<PlacementPlan, 'configured_lane_count'|'lane_count'>} plan
 * @returns {string|null}
 */
export function laneGrowthText(plan) {
  return plan.lane_count > plan.configured_lane_count
    ? `적용하면 직렬 레인을 ${plan.configured_lane_count}개에서 ${plan.lane_count}개로 늘립니다`
    : null;
}

/** @type {Record<string, string>} */
const JEV_CHOICE_WORDS = {
  independent: '독립',
  merge_only: '병합 때 조정',
  c_first: '선후',
  x_first: '선후',
  conflict: '부딪힘'
};

/**
 * Source tail of a reason line: `고정(blocks)`, `고정(같은 파일: a.js)` or
 * `jev 0.92`, plus the declared scope overlap jev read,
 * ` (겹침: tests, app/styles.css)`. A conflict the overlap guard decided says
 * which threshold the answer missed: `jev 독립 0.85 < 0.9 (겹침: tests)`.
 *
 * @param {RelationLine} line
 * @returns {string}
 */
function sourceText(line) {
  if (line.source === 'fixed') {
    if (line.basis === 'blocks') {
      return '고정(blocks)';
    }
    if (line.basis === 'file' && line.overlap && line.overlap.length > 0) {
      const fallback =
        line.file_fallback === 'material_missing'
          ? '자료 없음'
          : line.file_fallback === 'judging'
            ? '판정 중'
            : line.file_fallback
              ? '판정 실패'
              : '';
      return `고정(같은 파일: ${line.overlap.join(', ')})${fallback ? ' · ' + fallback : ''}`;
    }
    return '고정';
  }
  const overlap =
    line.overlap && line.overlap.length > 0
      ? ` (겹침: ${line.overlap.join(', ')})`
      : '';
  const confidence =
    typeof line.confidence === 'number' ? line.confidence.toFixed(2) : '—';
  if (line.overlap_guard === true) {
    const threshold =
      line.jev_choice === 'independent' && !line.shared_files?.length
        ? OVERLAP_INDEPENDENT_CONFIDENCE
        : ADOPT_CONFIDENCE;
    const word = JEV_CHOICE_WORDS[line.jev_choice || ''] || '모름';
    return `jev ${word} ${confidence} < ${threshold}${overlap}`;
  }
  if (
    line.relation === 'conflict' &&
    (line.jev_choice === 'merge_only' || line.jev_choice === 'independent')
  ) {
    return `보수적 배치 · jev ${JEV_CHOICE_WORDS[line.jev_choice]} ${confidence}${overlap}`;
  }
  return `jev ${confidence}${overlap}`;
}

/**
 * @param {string} other
 * @param {string|null} kind
 * @returns {string}
 */
function relationWords(other, kind) {
  switch (kind) {
    case 'c_first':
      return `${other}보다 먼저`;
    case 'x_first':
      return `${other} 다음`;
    case 'conflict':
      return `${other} — 부딪힘`;
    case 'independent':
      return `${other} — 독립`;
    case 'merge_only':
      return `${other} — 병합할 때 조정이 필요할 수 있음`;
    default:
      return `${other} — 관계 모름`;
  }
}

/**
 * The preference tail of a reason line (UI-unf5 §3.9) —
 * ` · 먼저 하면 좋은 쪽: UI-a (jev 0.82)` — or nothing without an adopted
 * preference.
 *
 * @param {RelationLine} line
 * @returns {string}
 */
function preferText(line) {
  if (
    typeof line.prefer_first !== 'string' ||
    typeof line.prefer_confidence !== 'number'
  ) {
    return '';
  }
  return ` · 먼저 하면 좋은 쪽: ${line.prefer_first} (jev ${line.prefer_confidence.toFixed(2)})`;
}

/**
 * One reason line. `참고` 줄(배치에 쓰지 않는 저확신 jev 답)은 jev의 첫 choice를
 * 말한다. 채택된 preference가 있으면 꼬리를 단다.
 *
 * @param {RelationLine} line
 * @param {boolean} [reference]
 * @returns {string}
 */
export function relationLineText(line, reference = false) {
  return reference
    ? `참고: ${relationWords(line.other, line.jev_choice)} · ${sourceText(line)}${preferText(line)}`
    : `${relationWords(line.other, line.relation)} · ${sourceText(line)}${preferText(line)}`;
}

/**
 * Why an `uncovered` partner stays where it is (UI-blx2 §3.8) — the tail of
 * its warning line. A partner without a `reason` gets no tail.
 *
 * @type {Record<import('../../utils/placement/compute.js').UncoveredReason, string>}
 */
const UNCOVERED_REASON_WORDS = {
  occupied_other_lane: '상대가 다른 직렬 레인을 잡고 있음',
  predecessor: '상대가 다른 일의 선행이라 옮기지 않음',
  waits_in_lane: '상대가 이 레인의 대기 항목을 기다려 묶지 않음',
  lane_occupied: '레인에 이미 다른 점유가 있어 묶지 않음',
  discard_active: '상대의 폐기가 진행 중이라 옮기지 않음',
  not_holdable: '상대가 레인을 잡을 수 있는 상태가 아니라 묶지 않음',
  no_serial_lane: '직렬 레인이 없어 옮기지 않음'
};

/**
 * One warning line of the box, a dotted card and a cardless row.
 *
 * @param {PlacementWarning} warning
 * @returns {string}
 */
export function placementWarningText(warning) {
  switch (warning.code) {
    case 'order_cycle':
      return '⚠ 묶음 안 선후가 순환합니다 — 우선순위·표시 순서대로 둡니다';
    case 'order_unsatisfiable':
      return '⚠ 이 레인 안의 선후 조건을 함께 만족할 수 없어 맨 뒤에 둡니다';
    case 'blocks_reordered':
      return '⚠ blocks 정렬이 자리를 옮겨 선후 조건이 어긋납니다';
    case 'predecessor_parallel':
      return `⚠ 선행이라 병렬에 둠 — ${warning.other}와 동시에 돌 수 있음`;
    case 'recommended_order':
      return `⚠ ${warning.other}와 권장 실행 순서가 뒤바뀜`;
    default: {
      const head = `⚠ ${warning.other}(${placeLaneLabel(
        warning.other_lane || 'parallel'
      )})과 동시에 돌 수 있음`;
      const why = warning.reason ? UNCOVERED_REASON_WORDS[warning.reason] : '';
      return why ? `${head} — ${why}` : head;
    }
  }
}

/**
 * What a bound partner is doing now, for its `⛓` line; any other state reads
 * as `점유`.
 *
 * @type {Record<string, string>}
 */
const OCCUPANT_STATE_WORDS = {
  running: '실행 중',
  paused: '일시정지',
  failed: '실패',
  orphaned: '실패',
  parked: '확인 필요',
  retry_wait: '재시도 대기',
  pr_wait: 'PR 대기'
};

/**
 * One `move` or `bind` line of a bundle (UI-blx2 §3.7), drawn under the
 * candidate that pulled the partner — `↪ X: 병렬 #1 → 직렬 1 #1 (옮김)` or
 * `⛓ X: 실행 중 → 직렬 1 점유로 묶음`.
 *
 * @param {BundleStep} step
 * @param {PlacementLane} lane - Where the bundle seats its steps.
 * @returns {string}
 */
export function bundleStepText(step, lane) {
  if (step.kind === 'bind') {
    const state = OCCUPANT_STATE_WORDS[step.from_state || ''] || '점유';
    return `⛓ ${step.id}: ${state} → ${placeLaneLabel(lane)} 점유로 묶음`;
  }
  const from = `${placeLaneLabel(step.from_lane || 'parallel')} #${
    Number(step.from_index) + 1
  }`;
  return `↪ ${step.id}: ${from} → ${placeLaneLabel(lane)} #${
    Number(step.final_index) + 1
  } (옮김)`;
}

/**
 * The line for a constraint with a candidate outside the chosen set (§4.6).
 *
 * @param {RelationLine} line
 * @returns {string}
 */
export function outsideLineText(line) {
  return `${line.other}(후보)와 부딪힘 — 함께 넣으려면 남은 후보 이어 배치`;
}

/**
 * The short state word of a candidate that cannot be recommended — the
 * `recommendButtonState` title without the pending pair count (`jev 판정 중`,
 * `jev 키 없음`, `jev 응답 없음`, `알 수 없는 상태`). The monitor's folded
 * repository line counts candidates by it (UI-hf8v §3.3).
 *
 * @param {PlacementStatus} status
 * @returns {string}
 */
export function placementStateWord(status) {
  return status.state === 'pending'
    ? 'jev 판정 중'
    : recommendButtonState(status).title;
}

/**
 * The latest jev judged-at time among a snapshot's `placement_relations`, or
 * null when no pair carries one.
 *
 * @param {any} queue
 * @returns {number|null}
 */
export function latestJudgedAt(queue) {
  /** @type {number|null} */
  let latest = null;
  for (const raw of Object.values(
    objectOf(objectOf(queue).placement_relations)
  )) {
    const at = /** @type {any} */ (raw)?.judged_at;
    if (typeof at === 'number' && (latest === null || at > latest)) {
      latest = at;
    }
  }
  return latest;
}

/**
 * The recommendable candidates of a snapshot: `ready`, `fixed_only`
 * (UI-lsr4 §3.1) and `no_counterpart` (UI-gmww). Empty without `placement_status`.
 *
 * @param {any} queue
 * @returns {string[]}
 */
export function recommendableIds(queue) {
  const status = objectOf(queue).placement_status;
  if (!status || typeof status !== 'object') {
    return [];
  }
  return Object.keys(status).filter((id) =>
    isRecommendableState(status[id]?.state)
  );
}

/**
 * Why a `[전체 적용]` batch stopped: `자리가 바뀌었습니다` for a changed place,
 * otherwise the send notice (UI-izba §4.7). The monitor's repository result
 * line uses the same words (UI-hf8v §3.4).
 *
 * @param {NonNullable<PlacementBatchResult['stopped']>} stopped
 * @returns {string}
 */
export function placementStopReason(stopped) {
  return stopped.cause === 'moved'
    ? '자리가 바뀌었습니다'
    : placementSendNotice(stopped.result) || '';
}

/**
 * @param {PlacementBatchResult} result
 */
export function placementSkippedNotice(result) {
  return (result.skipped || [])
    .map(
      ({ id, reason }) =>
        `${id} 못 넣음: ${reason ? placementReason(reason) : '큐 요청이 적용되지 않았습니다'}`
    )
    .join(' · ');
}

/**
 * The relocated clause of an apply result (UI-teg1): the candidates that went
 * in at a place other than the one shown, with their lane; empty when every
 * candidate went in as shown. The Worker tab and the monitor use the same
 * words.
 *
 * @param {Pick<PlacementBatchResult, 'relocated'|'positions'>} result
 * @returns {string}
 */
export function placementRelocatedNotice(result) {
  if (result.positions?.length) {
    const names = {
      reused: '이미 등록됨',
      specified: '지정 배치',
      fallback: '기본 배치',
      recommended: '추천 배치'
    };
    return result.positions
      .map((p) => {
        const seat =
          p.state === 'running'
            ? '실행 중'
            : p.state === 'pr_wait'
              ? 'PR 대기'
              : placeLaneLabel(/** @type {PlacementLane} */ (p.lane)) +
                ' #' +
                (Number(p.index) + 1);
        const warnings = p.warnings?.some(
          (w) => w.paths || w.code === 'concurrent'
        )
          ? ' · 코드 겹침 주의'
          : '';
        const reason = p.reason ? ' · 추천을 쓰지 못함 (' + p.reason + ')' : '';
        return (
          p.bead_id +
          ' ' +
          names[p.source] +
          ' · ' +
          seat +
          reason +
          warnings +
          (p.lane === 'parallel' && p.state === 'waiting'
            ? ' · 병렬 실행 가능'
            : '')
        );
      })
      .join(' · ');
  }
  const moved = result.relocated || [];
  if (moved.length === 0) {
    return '';
  }
  return `자리 바뀌어 넣음: ${moved
    .map((item) => `${item.id} → ${placeLaneLabel(item.lane)}`)
    .join(', ')}`;
}

/**
 * The candidate order material a plan reads (UI-unf5 §3.4): the display order
 * of the candidate lane and each candidate's priority.
 *
 * @typedef {{ display_order: string[], priority: Record<string, number> }} PlacementOrder
 */

/**
 * The order material of one repository's candidate rows, in their lane sort
 * order — the one place both tabs build a plan's `display_order` and
 * `priority` from, so the Worker tab and the monitor order the same rows the
 * same way. A row without a numeric `priority` gets no entry.
 *
 * @param {Array<{ id: string, priority?: number, queue_placeable?:boolean }>} candidates
 * @returns {PlacementOrder}
 */
export function placementOrderOf(candidates) {
  candidates = candidates.filter((row) => row.queue_placeable !== false);
  /** @type {Record<string, number>} */
  const priority = {};
  for (const row of candidates) {
    if (typeof row.priority === 'number') {
      priority[row.id] = row.priority;
    }
  }
  return { display_order: candidates.map((row) => row.id), priority };
}

/**
 * The plan function of one repository for a fixed candidate order — the
 * `recompute` input of `sendPlacementBatch`.
 *
 * @param {PlacementOrder} order
 * @param {PlacementStrategy} [strategy]
 * @returns {(queue: any, chosen: string[]) => PlacementPlan}
 */
export function placementRecompute(order, strategy) {
  return (queue, chosen) => {
    const selected = strategy || placementStrategy(queue?.placement_strategy);
    if (registrationAvailable(queue)) {
      return registrationPlan({
        queue,
        chosen,
        ...order,
        placement_strategy: selected,
        relations: queue.placement_relations
      });
    }
    const statuses = projectStatuses(queue?.placement_status, selected);
    return computePlacement({
      queue,
      placement_strategy: selected,
      relations: queue?.placement_relations,
      display_order: order.display_order,
      priority: order.priority,
      chosen: queue?.placement_status
        ? chosen.filter((id) => isRecommendableState(statuses[id]?.state))
        : chosen
    });
  };
}

/**
 * The material of one repository's full plan (UI-izba §4.7, shared with
 * the monitor by UI-hf8v §3.3).
 *
 * @typedef {Object} FullPlacementPlan
 * @property {Record<string, PlacementStatus>} status
 * @property {PlacementPlan} plan - The plan of the checked candidates.
 * @property {PlacementPlan} base - The plan of every recommendable candidate.
 * @property {string[]} ready - The recommendable candidates.
 * @property {Set<string>} checked
 */

const STRATEGY_LABELS = { aggressive: '적극적', conservative: '보수적' };
const RISK_REASONS = {
  merge_only: '독립적으로 작업하고 병합할 때 조정할 수 있습니다',
  independent: '같은 경로를 수정해도 서로 독립적인 작업으로 판단했습니다',
  unknown: '같은 폴더에서 필수 순서나 충돌이 확인되지 않았습니다'
};

/**
 * One draft per repository, valid until the saved value changes or the
 * preview closes. A save uses the revision displayed alongside its button.
 *
 * @param {Object} options
 * @param {PlacementPreviewOptions['transport']} options.transport
 * @param {PlacementPreviewOptions['showToast']} options.showToast
 * @param {() => void} options.requestRender
 * @param {(root:string,queue:any)=>void} options.adopt
 * @param {(root:string,plan:PlacementPlan)=>void} [options.onSave]
 * @param {(root:string)=>void} [options.onChange]
 */
export function createStrategyControls(options) {
  /** @type {Map<string,PlacementStrategy>} */
  const drafts = new Map();
  let saving = false;
  /**
   * @param {string} root
   * @param {PlacementStrategy} value
   */
  function select(root, value) {
    drafts.set(root, value);
    options.onChange?.(root);
  }
  /**
   * @param {string} root
   * @param {PlacementPlan} plan
   */
  async function save(root, plan) {
    if (saving || !options.transport) {
      return;
    }
    saving = true;
    options.requestRender();
    const ok = await sendPlacementStrategy(
      options.transport,
      root,
      plan,
      (queue) => options.adopt(root, queue)
    );
    saving = false;
    drafts.delete(root);
    options.showToast(
      ok
        ? '배치 전략을 저장했습니다'
        : '전략 저장을 확인하지 못했습니다. 최신 배치안을 확인하세요',
      ok ? 'success' : 'warning'
    );
    options.requestRender();
  }
  return {
    select,
    get saving() {
      return saving;
    },
    /** @param {string} [root] */
    reset(root) {
      if (root === undefined) {
        drafts.clear();
      } else {
        drafts.delete(root);
      }
    },
    /** @param {string} root
     * @param {any} queue
     */
    selected(root, queue) {
      const saved = placementStrategy(queue?.placement_strategy);
      if (drafts.get(root) === saved) {
        drafts.delete(root);
      }
      return drafts.get(root) || saved;
    },
    /** @param {string} root
     * @param {PlacementPlan} plan
     * @param {boolean} applying
     * @param {boolean} [save_locked]
     */
    template(root, plan, applying, save_locked = false) {
      const locked = applying || saving;
      const saved = plan.saved_strategy || 'aggressive';
      const selected = plan.placement_strategy || saved;
      const risks = plan.merge_risks || [];
      return html`<div class="worker-plan__settings">
        <div class="worker-plan__actions">
          <label class="ui-field"
            >배치 전략
            <select
              class="ui-select worker-plan__strategy"
              data-root-dir=${root}
              .value=${live(selected)}
              ?disabled=${locked}
              @change=${(/** @type {Event} */ event) => {
                const value = /** @type {HTMLSelectElement} */ (event.target)
                  .value;
                if (!locked && isPlacementStrategy(value)) {
                  select(root, value);
                  options.requestRender();
                }
              }}
            >
              <option value="aggressive">적극적</option>
              <option value="conservative">보수적</option>
            </select>
          </label>
          <button
            class="op-btn worker-plan__save-strategy"
            type="button"
            data-root-dir=${root}
            aria-label=${ifDefined(
              options.onSave ? '이 레포 전략만 저장' : undefined
            )}
            ?disabled=${locked || save_locked || selected === saved}
            @click=${() => {
              if (!locked && !save_locked && selected !== saved) {
                void (options.onSave || save)(root, plan);
              }
            }}
          >
            전략만 저장
          </button>
        </div>
        ${selected !== saved
          ? html`<div>저장된 전략 · ${STRATEGY_LABELS[saved]}</div>`
          : ''}
        ${risks.length
          ? html`<details>
              <summary>병렬 허용 ${risks.length}쌍</summary>
              ${risks.map(
                ({ a, b, paths, reason }) =>
                  html`<div class="worker-plan__risk">
                    ${a} · ${b} — ${paths.join(', ') || '경로 미확인'} ·
                    ${RISK_REASONS[reason]}
                  </div>`
              )}
            </details>`
          : ''}
      </div>`;
    }
  };
}

export const PLACEMENT_LABELS = {
  append: '남은 후보 이어 배치',
  replan: '대기열 전체 재배치'
};

/** @param {PlacementPlan} plan */
export function placementApplyCount(plan) {
  return plan.blocked || plan.awaiting_judgments ? 0 : plan.order.length;
}

/** @param {any} queue */
export function hasReplanRows(queue) {
  return (
    Object.keys(movablePositions(queue)).length > 0 ||
    recommendableIds(queue).length > 0
  );
}

/** @param {any} transport
 * @param {string} root_dir
 * @param {'append'|'replan'} mode
 * @param {any} queue
 * @param {(queue:any)=>void} adopt
 * @param {(message:string)=>void} report
 */
export function requestPlacementPreview(
  transport,
  root_dir,
  mode,
  queue,
  adopt,
  report
) {
  if (!transport || !queue || !Object.hasOwn(queue, 'placement_foundation')) {
    return;
  }
  void Promise.resolve(
    transport('worker-placement-preview', {
      ...(root_dir ? { root_dir } : {}),
      mode
    })
  )
    .then((/** @type {any} */ reply) => {
      if (reply?.queue) {
        adopt(reply.queue);
      }
    })
    .catch(() => report('배치 판정을 요청하지 못했습니다'));
}

/**
 * The checked candidates form the applied plan. The all-ready plan provides
 * positions and warnings for unchecked candidates' reference cards.
 *
 * @param {any} queue - One repository's `worker-queue` snapshot.
 * @param {PlacementOrder} order - That repository's candidate order material
 * (`placementOrderOf`); the rows keep the display order alone.
 * @param {ReadonlyMap<string, boolean>} checks - The reader's checkbox changes.
 * @param {'append'|'replan'} [mode]
 * @param {PlacementStrategy} [strategy]
 * @returns {FullPlacementPlan}
 */
export function fullPlacementPlan(
  queue,
  order,
  checks,
  mode = 'append',
  strategy = placementStrategy(queue?.placement_strategy)
) {
  const status = projectStatuses(queue?.placement_status, strategy);
  const waiting_status = projectStatuses(
    queue?.placement_waiting_status,
    strategy
  );
  const waiting = mode === 'replan' ? movablePositions(queue) : {};
  const ready = [
    ...new Set([
      ...(registrationAvailable(queue)
        ? order.display_order
        : recommendableIds({ placement_status: status })),
      ...Object.keys(waiting)
    ])
  ];
  const checked = new Set(ready.filter((id) => checks.get(id) !== false));
  /** @param {string[]} ids */
  const planOn = (ids) => {
    const chosen = ids.filter((id) => !Object.hasOwn(waiting, id));
    const pins = Object.fromEntries(
      Object.entries(waiting).filter(([id]) => !ids.includes(id))
    );
    const plan = (
      registrationAvailable(queue) ? registrationPlan : computePlacement
    )({
      queue,
      mode,
      placement_strategy: strategy,
      pins,
      chosen,
      relations: queue?.placement_relations,
      ...order
    });
    plan.unchecked = ready.filter((id) => checks.get(id) === false);
    if (
      mode === 'replan' &&
      !queue?.auto_position &&
      Object.keys(waiting).some(
        (id) => !isRecommendableState(waiting_status[id]?.state)
      )
    ) {
      plan.awaiting_judgments = true;
    }
    return plan;
  };
  const plan = planOn([...checked]);
  return {
    status: {
      ...status,
      ...(mode === 'replan' ? waiting_status : {})
    },
    plan,
    base: checked.size === ready.length ? plan : planOn(ready),
    ready,
    checked
  };
}

/**
 * The include material a dotted card carries while the full plan is open
 * (UI-golv): the checkbox state and, on a page with several repositories,
 * whose card it is. Without it a card has no checkbox and no warning line —
 * the single `[추천 배치]` preview draws its cards that way.
 *
 * @typedef {{ busy: boolean, root_dir?: string }} PreviewInclude
 */

/**
 * `live` keeps the native checkbox in step when lit reuses its input.
 *
 * @param {string} id
 * @param {boolean} checked
 * @param {boolean} disabled
 * @param {string|undefined} root_dir
 * @returns {import('lit-html').TemplateResult}
 */
function includeBoxTemplate(id, checked, disabled, root_dir) {
  return html`<input
    type="checkbox"
    class="worker-plan__include"
    data-bead-id=${id}
    data-root-dir=${ifDefined(root_dir || undefined)}
    aria-label=${`${id} 포함`}
    .checked=${live(checked)}
    ?disabled=${disabled}
  />`;
}

/**
 * A changed plan can move the checkbox into a different lane.
 *
 * @param {HTMLInputElement} box
 * @param {() => void} render
 */
export function rerenderPlacementCheck(box, render) {
  const root = box.ownerDocument;
  const had_focus = root.activeElement === box;
  const { beadId, rootDir } = box.dataset;
  render();
  if (had_focus) {
    const inputs = /** @type {NodeListOf<HTMLInputElement>} */ (
      root.querySelectorAll('.worker-plan__include')
    );
    const next = Array.from(inputs).find(
      (input) =>
        input.dataset.beadId === beadId && input.dataset.rootDir === rootDir
    );
    next?.focus();
  }
}

/**
 * Warning lines of one candidate, drawn in its card's slot 4b or under its
 * cardless row.
 *
 * @param {PlacementWarning[]} warnings
 * @returns {import('lit-html').TemplateResult[]}
 */
function warningLines(warnings) {
  /** @type {import('lit-html').TemplateResult[]} */
  const lines = [];
  /** @type {string[]} */
  const concurrent = [];
  for (const warning of warnings) {
    const text = placementWarningText(warning);
    if (warning.code === 'concurrent' || warning.code === 'uncovered') {
      concurrent.push(text);
    } else {
      lines.push(
        html`<div class="worker-plan__line worker-plan__warn">${text}</div>`
      );
    }
  }
  if (concurrent.length) {
    lines.push(
      html`<details class="worker-plan__line worker-plan__warn">
        <summary>⚠ 동시 실행 주의</summary>
        ${concurrent.map((text) => html`<div>${text}</div>`)}
      </details>`
    );
  }
  return lines;
}

/**
 * @param {PlacementStatus|undefined} status
 */
export function candidatePlacementStatus(status) {
  return status && !isRecommendableState(status.state)
    ? html`<div class="worker-plan__line worker-plan__state">
        판정 전 · ${recommendButtonState(status).title}
      </div>`
    : '';
}

/**
 * @param {PlacementPlan} plan
 * @param {string} id
 */
function placementIssues(plan, id) {
  return (plan.excluded || [])
    .filter((issue) => issue.id === id || issue.other === id)
    .map((issue) => {
      const other = issue.id === id ? issue.other : issue.id;
      return html`<div class="worker-plan__line worker-plan__warn">
        ${other === id ? '' : `${other} · `}${issue.reason}
      </div>`;
    });
}

/**
 * @param {PlacementPlan} plan
 * @param {string|null} notice
 * @returns {import('lit-html').TemplateResult|''}
 */
export function placementPlanLines(plan, notice) {
  const growth = laneGrowthText(plan);
  if (!plan.awaiting_judgments && !growth && !notice) {
    return '';
  }
  return html`${plan.awaiting_judgments
    ? html`<div class="worker-plan__notice">
        대기 항목의 판정 결과를 확인해야 적용할 수 있습니다
      </div>`
    : ''}
  ${growth
    ? html`<div class="worker-plan__notice worker-plan__growth">${growth}</div>`
    : ''}
  ${notice ? html`<div class="worker-plan__notice">${notice}</div>` : ''}`;
}

/**
 * @param {number|null} at
 * @returns {import('lit-html').TemplateResult|string}
 */
function judgedAtTemplate(at) {
  if (typeof at !== 'number') {
    return '';
  }
  return html`<span
    class="worker-recommend__time"
    title=${`jev 판정 ${formatTimestampLocal(at)}`}
    >판정 ${formatClockLocal(at)}</span
  >`;
}

/**
 * The 근거 상자 under a candidate foot (§4.7): position line, reason lines,
 * warnings, `[적용]`, ✕ and the judged-at time. With the plan's lane counts,
 * a place in a new serial lane says so and adds the lane-growth notice.
 *
 * @param {PlannedPlacement} placement
 * @param {{ busy: boolean, notice: string|null, lanes?: Pick<PlacementPlan, 'configured_lane_count'|'lane_count'>,strategy?:import('lit-html').TemplateResult }} state
 * @returns {import('lit-html').TemplateResult}
 */
export function recommendBoxTemplate(placement, state) {
  const growth = state.lanes ? laneGrowthText(state.lanes) : null;
  return html`<div class="worker-recommend" data-bead-id=${placement.id}>
    <div class="worker-recommend__pos">
      ${placement.fallback
        ? '기본 배치 · 병렬 끝 · 겹침 판정 불가 · 병렬 실행 가능'
        : ''}
      ${placementPositionText(placement, state.lanes?.configured_lane_count)}
    </div>
    ${placement.pulled.map(
      (step) =>
        html`<div class="worker-recommend__line worker-recommend__move">
          ${bundleStepText(step, placement.lane)}
        </div>`
    )}${placement.reasons.map(
      (line) =>
        html`<div class="worker-recommend__line">
          ${relationLineText(line)}
        </div>`
    )}${placement.references.map(
      (line) =>
        html`<div class="worker-recommend__line worker-recommend__line--ref">
          ${relationLineText(line, true)}
        </div>`
    )}${placement.outside.map(
      (line) =>
        html`<div class="worker-recommend__line">${outsideLineText(line)}</div>`
    )}${placement.warnings.map(
      (warning) =>
        html`<div class="worker-recommend__warn">
          ${placementWarningText(warning)}
        </div>`
    )}${growth
      ? html`<div class="worker-recommend__notice">${growth}</div>`
      : ''}${state.notice
      ? html`<div class="worker-recommend__notice">${state.notice}</div>`
      : ''}
    ${state.strategy || ''}
    <div class="worker-recommend__actions">
      <button
        type="button"
        class="op-btn op-btn--primary worker-recommend__apply"
        data-bead-id=${placement.id}
        ?disabled=${state.busy}
        title="이 자리에 넣습니다"
      >
        적용
      </button>
      ${judgedAtTemplate(placement.judged_at)}
      <button
        type="button"
        class="op-btn op-btn--ghost op-btn--icon worker-recommend__close"
        data-bead-id=${placement.id}
        title="미리보기 닫기"
        aria-label="미리보기 닫기"
      >
        ✕
      </button>
    </div>
  </div>`;
}

/**
 * One dotted preview card (§4.7): number, id, title. An overlay, not a lane
 * member — no `data-bead-id`, no drag coordinates. While the full plan is open
 * (`include`) the card also carries the include checkbox at the left end of
 * its slot-1 line and warnings in slot 4b. A reference card shows its
 * unchecked state in place of the apply number.
 *
 * With the candidate's own row (`item`, UI-05qw) the card also carries the
 * candidate card's `P n` and attribute chips in slot 1, its route chip in
 * slot 5a and — unless it is a reference card — its route ground. The chips
 * are display-only: the group is `inert`, so an overlay never toggles a lane
 * or opens a popover. A missing row draws none of them (fail-quiet).
 *
 * @param {PlannedPlacement} placement
 * @param {string} title
 * @param {PreviewInclude|null} [include]
 * @param {boolean} [reference]
 * @param {import('lit-html').TemplateResult[]} [issues]
 * @param {MiniItem|null} [item]
 * @returns {import('lit-html').TemplateResult}
 */
export function previewCardTemplate(
  placement,
  title,
  include = null,
  reference = false,
  issues = [],
  item = null
) {
  const tone = routeCardTone(item ? item.workflow : undefined, !reference);
  const attrs = item ? attributeChipsTemplate(item) : '';
  const route_el = item ? routeChipTemplate(item.workflow) : '';
  return html`<div
    class="worker-card worker-card--static worker-card--preview${reference
      ? ' worker-card--reference'
      : ''}${tone.tinted ? ' worker-card--route-bg' : ''}"
    data-preview-id=${placement.id}
    data-route=${ifDefined(tone.route)}
  >
    <div class="worker-card__head">
      ${include
        ? includeBoxTemplate(
            placement.id,
            !reference,
            include.busy,
            include.root_dir
          )
        : ''}
      ${reference
        ? html`<span class="worker-plan__state worker-plan__line"
            >적용 제외</span
          >`
        : html`<span class="worker-card__preview-no"
            >#${placement.number}</span
          >`}
      <span class="worker-card__preview-id">${placement.id}</span>${item
        ? priorityBadgeTemplate(item.priority)
        : ''}${attrs
        ? html`<span class="worker-card__preview-attrs" inert>${attrs}</span>`
        : ''}
    </div>
    ${title ? html`<div class="worker-card__title">${title}</div>` : ''}
    ${placement.fallback
      ? html`<div class="worker-plan__line">
          기본 배치 · 병렬 끝 · 병렬 실행 가능
        </div>`
      : ''}
    ${include ? warningLines(placement.warnings) : ''}${issues}
    ${route_el
      ? html`<div class="worker-chips worker-chips--coords">${route_el}</div>`
      : ''}
  </div>`;
}

/**
 * One dotted card of a partner the plan moves (UI-blx2 §3.7): number, id,
 * title and a `옮김` tag, in the lane it moves to. Like a candidate's card it
 * is an overlay — no `data-bead-id`, no drag coordinates — and the partner's
 * own card stays where it stands until the bundle is applied.
 *
 * @param {BundleStep} step
 * @param {string} title
 * @returns {import('lit-html').TemplateResult}
 */
export function movedCardTemplate(step, title) {
  return html`<div
    class="worker-card worker-card--static worker-card--preview"
    data-preview-id=${step.id}
    aria-label=${`옮길 자리 ${step.number}: ${step.id}`}
  >
    <div class="worker-card__head">
      <span class="worker-card__preview-no">#${step.number}</span>
      <span class="worker-card__preview-id">${step.id}</span>
      <span class="ui-chip worker-card__preview-tag">옮김</span>
    </div>
    ${title ? html`<div class="worker-card__title">${title}</div>` : ''}
  </div>`;
}

/**
 * Lay the dotted cards of one lane among its drawn rows. A lane the plan puts
 * a candidate or a moved partner in is drawn in the plan's final lane order
 * (`plan.layout`, the order after the store's blocks correction), so the
 * preview shows the lane as `[적용]` will leave it. A row the plan moves out
 * keeps its place among its neighbours until applied (UI-blx2 §3.7); other
 * drawn rows the layout does not name keep their place at the end. A lane
 * without a dotted card is drawn as it is.
 *
 * @param {Array<{ id: string, template: import('lit-html').TemplateResult }>} rows
 * @param {PlacementLane} lane
 * @param {PreviewPlan|null} plan
 * @param {(id: string) => string} titleOf
 * @param {PreviewInclude|null} [include] - Given while the full plan is open:
 * the candidates' cards carry the include checkbox (moved cards never do).
 * @param {((id: string) => MiniItem|null)|null} [itemOf] - The candidate's own
 * row a dotted card takes its chips and route ground from (UI-05qw); moved
 * cards never do.
 * @returns {import('lit-html').TemplateResult[]}
 */
export function interleavePreview(
  rows,
  lane,
  plan,
  titleOf,
  include = null,
  itemOf = null
) {
  if (!plan) {
    return rows.map((row) => row.template);
  }
  /** @type {Map<string, import('lit-html').TemplateResult>} */
  const previews = new Map();
  for (const item of plan.order) {
    if (item.lane !== lane) {
      continue;
    }
    previews.set(
      item.id,
      previewCardTemplate(
        item,
        titleOf(item.id),
        include,
        false,
        placementIssues(plan, item.id),
        itemOf ? itemOf(item.id) : null
      )
    );
    for (const step of item.bundle_steps) {
      if (step.kind === 'move' && !previews.has(step.id)) {
        previews.set(step.id, movedCardTemplate(step, titleOf(step.id)));
      }
    }
  }
  const layout = [...(plan.layout[lane] || [])];
  const references = (plan.reference || [])
    .filter((item) => item.lane === lane)
    .sort((a, b) => a.final_index - b.final_index);
  for (const item of references) {
    previews.set(
      item.id,
      previewCardTemplate(
        item,
        titleOf(item.id),
        include,
        true,
        [],
        itemOf ? itemOf(item.id) : null
      )
    );
    layout.splice(item.final_index, 0, item.id);
  }
  /** @type {Set<string>} */
  const moved_out = new Set(
    plan.bundles.flatMap((bundle) =>
      bundle.steps
        .filter((step) => step.kind === 'move' && step.from_lane === lane)
        .map((step) => step.id)
    )
  );
  if (plan.mode === 'replan') {
    const by_id = new Map(rows.map((row) => [row.id, row.template]));
    const members = new Set(Object.values(plan.layout).flat());
    return [
      ...layout.flatMap((id) => {
        const preview = previews.get(id);
        if (preview) {
          return [preview];
        }
        const row = by_id.get(id);
        if (!row) {
          return [];
        }
        const pinned = plan.user_pins?.[id];
        const warnings = warningLines(plan.pinned_warnings?.[id] || []);
        const issues = placementIssues(plan, id);
        return [
          include && (pinned || warnings.length || issues.length)
            ? html`<div>
                ${pinned
                  ? html`${includeBoxTemplate(
                      id,
                      false,
                      include.busy,
                      include.root_dir
                    )}
                    고정`
                  : ''}
                ${row}${warnings}${issues}
              </div>`
            : row
        ];
      }),
      ...rows.filter((row) => !members.has(row.id)).map((row) => row.template)
    ];
  }
  if (previews.size === 0) {
    return rows.map((row) => row.template);
  }
  /** @type {string|null} */
  let previous = null;
  for (const row of rows) {
    if (moved_out.has(row.id) && !layout.includes(row.id)) {
      layout.splice(
        previous === null ? 0 : layout.indexOf(previous) + 1,
        0,
        row.id
      );
    }
    if (layout.includes(row.id)) {
      previous = row.id;
    }
  }
  const by_id = new Map(rows.map((row) => [row.id, row]));
  /** @type {Set<string>} */
  const placed = new Set();
  /** @type {import('lit-html').TemplateResult[]} */
  const out = [];
  for (const id of layout) {
    const preview = previews.get(id);
    const row = by_id.get(id);
    if (preview) {
      out.push(preview);
    } else if (row && !placed.has(id)) {
      placed.add(id);
      out.push(row.template);
    }
  }
  for (const row of rows) {
    if (!placed.has(row.id)) {
      out.push(row.template);
    }
  }
  return out;
}

/**
 * The title a full-plan row and a dotted card show for a Bead: the candidate's
 * own title, else — for a moved partner, which is a waiting Bead — the
 * snapshot's `bead_titles` decoration, else nothing. Both tabs title their
 * rows and cards through it.
 *
 * @param {Array<{ id: string, title?: string }>} candidates
 * @param {any} queue - That repository's `worker-queue` snapshot.
 * @returns {(id: string) => string}
 */
export function placementTitleOf(candidates, queue) {
  const titles = objectOf(objectOf(queue).bead_titles);
  return (id) => {
    const row = candidates.find((item) => item.id === id);
    if (row && typeof row.title === 'string') {
      return row.title;
    }
    const title = titles[id];
    return typeof title === 'string' ? title : '';
  };
}

/**
 * The candidate row a dotted card takes its chips from (UI-05qw): the same
 * candidate list both tabs title their cards from ({@link placementTitleOf}).
 * An id that is not a candidate — a moved partner — has no row. Both tabs
 * hand over their candidate lane's rows, which are `MiniItem`s; the option
 * types only promise the id and title the cards needed before.
 *
 * @param {Array<{ id: string }>} candidates
 * @returns {(id: string) => MiniItem|null}
 */
export function placementItemOf(candidates) {
  return (id) => {
    const row = candidates.find((item) => item.id === id);
    return row ? /** @type {MiniItem} */ (row) : null;
  };
}

/** @typedef {PlacementPlan & {reference?: PlannedPlacement[]}} PreviewPlan */

/** @param {FullPlacementPlan} material */
export function fullPlacementPreview({ plan, base, checked }) {
  return {
    ...plan,
    reference: base.order.filter(
      (item) => !checked.has(item.id) && !plan.pins?.[item.id]
    )
  };
}

/** @param {PreviewPlan|null} plan */
export function previewSerialLaneIds(plan) {
  return [
    ...new Set(
      [...(plan?.order || []), ...(plan?.reference || [])].flatMap(
        ({ lane }) => (lane === 'parallel' ? [] : [lane])
      )
    )
  ].sort();
}

/**
 * Whether the plan draws a dotted card in this lane.
 *
 * @param {PreviewPlan|null} plan
 * @param {PlacementLane} lane
 * @returns {boolean}
 */
export function planTargetsLane(plan, lane) {
  return [...(plan?.order || []), ...(plan?.reference || [])].some(
    (item) => item.lane === lane
  );
}

/**
 * The slot material both tabs hand to `candidateCard`.
 *
 * @typedef {Object} RecommendSlot
 * @property {boolean} enabled
 * @property {string} title
 * @property {boolean} open
 * @property {import('lit-html').TemplateResult|string} box
 */

/**
 * @param {PlacementPlan} plan
 * @param {string} id
 */
export function canApplySingle(plan, id) {
  return !plan.blocked && isSinglePlacement(plan.order, id);
}

/**
 * @param {PlacementStatus|undefined} status
 * @param {{id: string, plan: PlacementPlan, busy: boolean, notice: string|null, strategy?: import('lit-html').TemplateResult}} [preview]
 * @param {boolean} [allow_fallback]
 * @returns {RecommendSlot|null}
 */
export function recommendSlot(status, preview, allow_fallback = false) {
  if (!status || typeof status !== 'object') {
    return null;
  }
  const state = recommendButtonState(status);
  if (allow_fallback && !state.enabled) {
    state.enabled = true;
    state.title += ' · 기본 배치로 병렬 끝에 넣을 수 있습니다';
  }
  if (!preview) {
    return { ...state, open: false, box: '' };
  }
  const { id, plan, busy, notice, strategy } = preview;
  const restricted = !canApplySingle(plan, id);
  const placement = plan.by_id[id];
  const box =
    placement && !restricted
      ? recommendBoxTemplate(placement, { busy, notice, lanes: plan, strategy })
      : html`<div class="worker-recommend">
          ${strategy || ''}
          ${candidatePlacementStatus(
            projectStatus(status, placementStrategy(plan.placement_strategy))
          )}
          ${(plan.excluded || []).map(
            (item) => html`<div>${item.other} · ${item.reason}</div>`
          )}
          ${restricted && placement && !plan.excluded?.length
            ? '다른 이슈를 옮기거나 레인에 묶어야 해서 개별 적용할 수 없습니다.'
            : ''}
          <button type="button" class="op-btn worker-recommend__close">
            닫기
          </button>
        </div>`;
  return { ...state, open: true, box };
}

/**
 * @typedef {Object} PlacementPreviewOptions
 * @property {((type: string, payload?: unknown) => Promise<any>)|undefined} transport
 * @property {import('./placement-refresh.js').PlacementRefreshSubscribe} [subscribePlacementRefresh]
 * @property {() => any} getQueue - The current `worker-queue` snapshot.
 * @property {() => string} rootDir
 * @property {() => Array<{ id: string, title?: string, priority?: number }>} candidates -
 * The candidate lane in its sort order.
 * @property {() => void} requestRender
 * @property {(queue: any, root_dir: string) => void} adopt - Adopt a reply's
 * queue for the workspace the send went to (captured at send time, so a reply
 * that lands after a workspace switch cannot overwrite the new workspace).
 * @property {(message: string, kind?: 'error'|'success'|'info'|'warning', ms?: number) => void} showToast
 */

/**
 * The Worker tab's placement preview (UI-izba §4.7): the open box, the full
 * plan, their sends and the controls that drive them. Every render recomputes
 * from the current snapshot; nothing here is stored across reloads.
 *
 * @param {PlacementPreviewOptions} options
 */
export function createPlacementPreview(options) {
  const { transport, getQueue, rootDir, candidates, requestRender, adopt } =
    options;
  const refresh = createPlacementRefresh(options);
  const strategy = createStrategyControls({
    ...options,
    adopt: (root, queue) => adopt(queue, root)
  });
  /** @type {string|null} */
  let open_id = null;
  let full_open = false;
  /** @type {'append'|'replan'} */
  let mode = 'append';
  /** @type {PlacementPlan|null} */
  let displayed = null;
  /** @type {Map<string, boolean>} */
  const checks = new Map();
  /** @type {{ id: string, text: string }|null} */
  let box_notice = null;
  /** @type {string|null} */
  let plan_notice = null;
  let busy = false;

  /** @returns {Record<string, PlacementStatus>|null} */
  function statusMap() {
    const queue = getQueue();
    const status = queue?.placement_status;
    return status && typeof status === 'object'
      ? status
      : registrationAvailable(queue)
        ? {}
        : null;
  }

  /** @returns {PlacementOrder} */
  function orderNow() {
    return placementOrderOf(candidates());
  }

  /**
   * @param {string} id
   * @returns {string}
   */
  function titleOf(id) {
    return placementTitleOf(candidates(), getQueue())(id);
  }

  /**
   * @param {any} queue
   * @param {string[]} chosen
   * @returns {PlacementPlan}
   */
  function planOn(queue, chosen) {
    return placementRecompute(orderNow(), strategy.selected(rootDir(), queue))(
      queue,
      chosen
    );
  }

  /**
   * The full plan on a snapshot — the shared `fullPlacementPlan` with this
   * tab's candidate order and checks.
   *
   * @param {any} queue
   * @returns {FullPlacementPlan}
   */
  function fullPlanOn(queue) {
    return fullPlacementPlan(
      queue,
      orderNow(),
      checks,
      mode,
      strategy.selected(rootDir(), queue)
    );
  }

  /**
   * The plan of the open single preview, or null when its candidate is no
   * longer recommendable.
   *
   * @returns {PlacementPlan|null}
   */
  function openPlan() {
    if (
      open_id === null ||
      (registrationAvailable(getQueue())
        ? !orderNow().display_order.includes(open_id)
        : !isRecommendableState(statusMap()?.[open_id]?.state))
    ) {
      return null;
    }
    const plan = planOn(getQueue(), [open_id]);
    return plan;
  }

  /**
   * @returns {PreviewPlan|null}
   */
  function activePlan() {
    if (!statusMap()) {
      return null;
    }
    if (full_open) {
      return fullPlacementPreview(fullPlanOn(getQueue()));
    }
    const plan = openPlan();
    return plan && open_id && canApplySingle(plan, open_id)
      ? {
          ...plan,
          order: plan.order.filter(
            (item) => serialLaneNumber(item.lane) <= plan.configured_lane_count
          )
        }
      : null;
  }

  /**
   * Apply just the previewed candidate, including after a queue conflict.
   *
   * @param {string} id
   */
  async function applyOne(id) {
    const queue = getQueue();
    // The order the shown place was computed with recomputes every reply.
    const plan = displayed || planOn(queue, [id]);
    const recompute = placementRecompute(orderNow(), plan.placement_strategy);
    if (!transport || !canApplySingle(plan, id) || busy || strategy.saving) {
      return;
    }
    busy = true;
    box_notice = null;
    requestRender();
    const root_dir = rootDir();
    const result = await sendPlacementBatch({
      transport,
      root_dir,
      shown: plan.order,
      preview_plan: plan,
      single_id: id,
      queue,
      recompute,
      adopt: (next) => adopt(next, root_dir),
      snapshot: getQueue
    });
    busy = false;
    if (root_dir !== rootDir()) {
      requestRender();
      return;
    }
    strategy.reset(root_dir);
    const stopped = result.stopped;
    const skipped = placementSkippedNotice(result);
    if (skipped) {
      box_notice = { id, text: skipped };
    } else if (stopped === null) {
      open_id = null;
      const relocated = placementRelocatedNotice(result);
      if (relocated) {
        options.showToast(relocated, 'success');
      }
    } else if (stopped.cause === 'moved') {
      box_notice = { id, text: '자리가 바뀌었습니다' };
    } else if (stopped.cause === 'contended') {
      box_notice = { id, text: placementSendNotice(stopped.result) || '' };
    } else {
      const notice = placementSendNotice(stopped.result);
      if (notice) {
        options.showToast(notice, 'error');
      }
    }
    requestRender();
  }

  async function applyAll() {
    const queue = getQueue();
    // Frozen at the click like the monitor's: the shown order material is
    // what every reply recomputes with (UI-unf5 §3.8).
    const order = orderNow();
    const plan = displayed || fullPlanOn(queue).plan;
    const shown = plan.order;
    if (
      !transport ||
      placementApplyCount(plan) === 0 ||
      busy ||
      strategy.saving
    ) {
      return;
    }
    busy = true;
    plan_notice = null;
    requestRender();
    const root_dir = rootDir();
    const result =
      plan.mode === 'replan'
        ? await sendReplan(transport, root_dir, plan, (next) =>
            adopt(next, root_dir)
          )
        : await sendPlacementBatch({
            transport,
            root_dir,
            shown,
            queue,
            preview_plan: plan,
            recompute: placementRecompute(order, plan.placement_strategy),
            validate_preview: true,
            adopt: (next) => adopt(next, root_dir),
            snapshot: getQueue
          });
    busy = false;
    if (root_dir !== rootDir()) {
      requestRender();
      return;
    }
    strategy.reset(root_dir);
    const relocated = placementRelocatedNotice(result);
    const relocated_tail = relocated ? ` · ${relocated}` : '';
    const skipped = placementSkippedNotice(result);
    if (result.stopped === null && skipped) {
      plan_notice = `${result.placed.length}건 넣음 · ${skipped}${relocated_tail}`;
    } else if (result.stopped === null) {
      full_open = false;
      checks.clear();
      options.showToast(
        plan.mode === 'replan'
          ? relocated || '미리 본 대기열 순서를 적용했습니다'
          : `${result.placed.length}건을 넣었습니다${relocated_tail}`,
        'success'
      );
    } else if (plan.mode === 'replan') {
      plan_notice = `${placementStopReason(result.stopped)} · 최신 배치안을 확인하고 다시 적용하세요`;
    } else {
      plan_notice = `${result.placed.length}건 넣음 — ${result.stopped.id}에서 멈춤: ${placementStopReason(result.stopped)}${skipped ? ` · ${skipped}` : ''}${relocated_tail}`;
    }
    requestRender();
  }

  return {
    resetRefresh() {
      refresh.reset();
      open_id = null;
      full_open = false;
      strategy.reset();
      displayed = null;
      checks.clear();
      plan_notice = null;
      box_notice = null;
    },
    /**
     * `[추천 배치]` material of one candidate card, or null when the snapshot
     * carries no placement judgment (older server) or the candidate has no
     * status entry (fail-quiet).
     *
     * @param {{ id: string }} item
     * @returns {RecommendSlot|null}
     */
    cardSlot(item) {
      const allow = registrationAvailable(getQueue());
      const status = registrationStatus(
        getQueue(),
        item.id,
        !allow || orderNow().display_order.includes(item.id)
      );
      const plan = !full_open && open_id === item.id ? openPlan() : null;
      if (!plan) {
        return recommendSlot(status, undefined, allow);
      }
      displayed = plan;
      return recommendSlot(
        status,
        {
          id: item.id,
          plan,
          busy: busy || strategy.saving,
          strategy: strategy.template(rootDir(), plan, busy),
          notice: box_notice?.id === item.id ? box_notice.text : null
        },
        allow
      );
    },
    /**
     * The drawn rows of one waiting lane with this render's dotted cards.
     *
     * @param {Array<{ id: string, template: import('lit-html').TemplateResult }>} rows
     * @param {PlacementLane} lane
     * @param {PreviewPlan|null} plan
     * @returns {import('lit-html').TemplateResult[]}
     */
    laneRows(rows, lane, plan) {
      return interleavePreview(
        rows,
        lane,
        plan,
        titleOf,
        full_open ? { busy: busy || strategy.saving } : null,
        placementItemOf(candidates())
      );
    },
    activePlan,
    /** @param {string} id */
    candidateStatus(id) {
      const status = statusMap()?.[id];
      return full_open && status
        ? candidatePlacementStatus(
            projectStatus(status, strategy.selected(rootDir(), getQueue()))
          )
        : '';
    },
    /**
     * Waiting column header controls (§4.7): `[전체 배치안]`·`[↻ 다시 판정]` and
     * the latest judged-at time. Nothing without placement material.
     *
     * @returns {import('lit-html').TemplateResult|string}
     */
    headerControls() {
      const queue = getQueue();
      const refresh_button = refresh.button();
      if (!statusMap() && !refresh_button.locked) {
        return '';
      }
      const any_ready = registrationAvailable(queue)
        ? orderNow().display_order.length > 0
        : recommendableIds(queue).length > 0;
      const can_replan = any_ready || hasReplanRows(queue);
      const progress = objectOf(objectOf(queue).placement_progress);
      const judging =
        typeof progress.done === 'number' &&
        typeof progress.total === 'number' &&
        progress.done < progress.total;
      const latest = latestJudgedAt(queue);
      return html`<span class="worker-plan-controls">
        <button
          type="button"
          class="op-btn worker-plan__open${full_open && mode === 'append'
            ? ' is-active'
            : ''}"
          aria-pressed=${full_open && mode === 'append' ? 'true' : 'false'}
          ?disabled=${!any_ready}
          title=${any_ready
            ? '대기열에 넣을 후보와 배치 위치를 확인합니다'
            : '등록할 수 있는 후보가 없습니다'}
        >
          ${PLACEMENT_LABELS.append}
        </button>
        <button
          type="button"
          class="op-btn worker-plan__replan"
          aria-pressed=${full_open && mode === 'replan'}
          ?disabled=${!can_replan}
        >
          ${PLACEMENT_LABELS.replan}
        </button>
        ${!can_replan
          ? html`<button
              type="button"
              class="op-btn worker-plan__strategy-open"
              aria-pressed=${full_open}
            >
              배치 전략
            </button>`
          : ''}
        ${judging
          ? html`<span
              class="worker-plan__progress"
              role="progressbar"
              aria-valuemin="0"
              aria-valuemax=${String(progress.total)}
              aria-valuenow=${String(progress.done)}
              style=${`--progress: ${Math.floor(
                (progress.done / progress.total) * 100
              )}%`}
            >
              <span class="worker-plan__progress-track" aria-hidden="true">
                <span class="worker-plan__progress-fill"></span>
              </span>
              <span class="worker-plan__progress-text"
                >jev 판정 ${progress.done}/${progress.total}</span
              >
            </span>`
          : ''}
        <button
          type="button"
          class="op-btn worker-plan__rejudge"
          ?disabled=${refresh_button.locked}
          aria-live="polite"
          title="미배치 후보와 이동 가능한 대기 이슈의 쌍별 판정과 기반 판정을 다시 받습니다"
        >
          ${refresh_button.label}
        </button>
        ${typeof latest === 'number'
          ? html`<span
              class="worker-plan__time"
              title=${`마지막 jev 판정 ${formatTimestampLocal(latest)}`}
              >판정 ${formatClockLocal(latest)}</span
            >`
          : ''}
      </span>`;
    },
    /**
     * The full plan's notices and actions below the waiting column.
     *
     * @returns {import('lit-html').TemplateResult|string}
     */
    planTemplate() {
      const status = statusMap();
      if (!full_open || !status) {
        return '';
      }
      const material = fullPlanOn(getQueue());
      const { plan } = material;
      displayed = plan;
      return html`<section class="worker-plan">
        ${strategy.template(rootDir(), plan, busy)}
        ${placementPlanLines(plan, plan_notice)}
        <div class="worker-plan__actions">
          <button
            type="button"
            class="op-btn op-btn--primary worker-plan__apply"
            ?disabled=${placementApplyCount(plan) === 0 ||
            busy ||
            strategy.saving}
            title=${mode === 'replan'
              ? '미리 본 대기열 순서를 한 번에 반영합니다'
              : '체크한 후보를 기존 대기열 뒤에 넣습니다'}
          >
            전체 적용 (${plan.order.length})
          </button>
          <button
            type="button"
            class="op-btn op-btn--ghost op-btn--icon worker-plan__close"
            title="배치안 닫기"
            aria-label="배치안 닫기"
          >
            ✕
          </button>
        </div>
      </section>`;
    },
    /**
     * Handle a click inside the Worker tab. True when this module took it.
     *
     * @param {HTMLElement|null} target
     * @returns {boolean}
     */
    handleClick(target) {
      if (!target || typeof target.closest !== 'function') {
        return false;
      }
      const recommend = /** @type {HTMLButtonElement|null} */ (
        target.closest('.worker-card__recommend')
      );
      if (recommend) {
        const id = recommend.dataset.beadId || '';
        if (id && !recommend.disabled) {
          strategy.reset();
          displayed = null;
          open_id = open_id === id ? null : id;
          full_open = false;
          box_notice = null;
          requestRender();
        }
        return true;
      }
      const apply = /** @type {HTMLButtonElement|null} */ (
        target.closest('.worker-recommend__apply')
      );
      if (apply) {
        const id = apply.dataset.beadId || '';
        if (id && !apply.disabled) {
          void applyOne(id);
        }
        return true;
      }
      if (target.closest('.worker-recommend__close')) {
        strategy.reset();
        displayed = null;
        open_id = null;
        box_notice = null;
        requestRender();
        return true;
      }
      const open_plan = /** @type {HTMLButtonElement|null} */ (
        target.closest(
          '.worker-plan__open, .worker-plan__replan, .worker-plan__strategy-open'
        )
      );
      if (open_plan) {
        if (!open_plan.disabled) {
          const next = open_plan.classList.contains('worker-plan__replan')
            ? 'replan'
            : 'append';
          const switching = full_open && mode !== next;
          full_open = !full_open || switching;
          if (!switching) {
            strategy.reset();
            checks.clear();
          }
          displayed = null;
          mode = next;
          if (
            full_open &&
            !open_plan.classList.contains('worker-plan__strategy-open')
          ) {
            const root = rootDir();
            requestPlacementPreview(
              transport,
              root,
              mode,
              getQueue(),
              (q) => adopt(q, root),
              (m) => options.showToast(m, 'error')
            );
          }
          open_id = null;
          plan_notice = null;
          requestRender();
        }
        return true;
      }
      if (target.closest('.worker-plan__close')) {
        strategy.reset();
        displayed = null;
        full_open = false;
        plan_notice = null;
        requestRender();
        return true;
      }
      const apply_all = /** @type {HTMLButtonElement|null} */ (
        target.closest('.worker-plan__apply')
      );
      if (apply_all) {
        if (!apply_all.disabled) {
          void applyAll();
        }
        return true;
      }
      if (target.closest('.worker-plan__rejudge')) {
        refresh.start([{ root_dir: rootDir(), name: '' }]);
        return true;
      }
      // The box, the plan lines and a dotted card's checkbox are not the
      // card: a click inside them must not fall through to the card's
      // open-detail default.
      return !!target.closest(
        '.worker-recommend, .worker-plan, .worker-card--preview'
      );
    },
    /**
     * Handle a change event (the full plan's include checkboxes, on a dotted
     * card or a cardless row).
     *
     * @param {HTMLElement|null} target
     * @returns {boolean}
     */
    handleChange(target) {
      const box = /** @type {HTMLInputElement|null} */ (
        target && typeof target.closest === 'function'
          ? target.closest('.worker-plan__include')
          : null
      );
      if (!box) {
        return false;
      }
      const id = box.dataset.beadId || '';
      if (id) {
        checks.set(id, box.checked);
        plan_notice = null;
        rerenderPlacementCheck(box, requestRender);
      }
      return true;
    },
    /**
     * Esc closes the open box and the full plan. True when something closed.
     *
     * @returns {boolean}
     */
    handleEscape() {
      if (open_id === null && !full_open) {
        return false;
      }
      strategy.reset();
      displayed = null;
      open_id = null;
      full_open = false;
      box_notice = null;
      plan_notice = null;
      requestRender();
      return true;
    }
  };
}
