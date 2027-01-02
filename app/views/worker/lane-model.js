/**
 * Shared lane builder (Worker · Monitor) (UI-qrfo §8, UI-eey2 §3·§5–§8).
 *
 * The monitor no longer owns card templates. It projects every visible repo's
 * pipeline into WORKER item shapes and the Worker templates
 * (`paneTemplate`/`candidateCard`/`miniRow`/`runningTile`) draw them — 같은
 * 사실은 같은 모양으로 그린다. What is monitor-only is the SECOND axis this tab
 * has and Worker does not: the repo. Repos become 섹션 (실행가능·대기), a badge
 * (실행중·PR 대기·완료), and the coordinate every mutation carries.
 *
 * 배타 우선순위는 `running > pr_wait > (queue ∪ serial_lanes) > runnable >
 * done`이다 — 실행중인 버드는 대기 레인에 그대로 남아 있고
 * conflict-resolution attempt는 `pr_wait` 소속 버드에서도 돌기 때문에, 배타 없이
 * 그리면 같은 버드가 두 레인에 동시에 나타난다. `runnable`은 서버가 이미 레인
 * 소속 버드를 빼고 보내지만, 같은 규약을 클라이언트에서도 한 번 더 건다
 * (스냅샷 사이의 경합).
 *
 * 레포 섹션은 **`workspaces_state`를 돌며** 만든다: 큐가 빈 레포에도 후보가
 * 있으면 드롭 타깃이 필요하고 (§6), 순서는 데크 순서와 같아야 한다.
 */
import { TRANSIENT_ADMISSION_REASONS } from '../../../server/worker/continuation-refusal.js';
import { normalizeStartupWait } from '../../../server/worker/startup-wait.js';
import { priceUsage } from '../../../server/worker/usage-pricing.js';
import {
  activeVerifyRepairHold,
  conversationForRow,
  conversationRows,
  isExternalWaitObservation
} from '../../protocol.js';
import { accountDisplayName } from '../../utils/account-display-name.js';
import {
  activeAttemptStates,
  isImplementationAttempt,
  isUserPausedAttempt,
  latestImplementationAttempts,
  reviewSessionAttemptStates,
  sessionOwnershipMap
} from '../../utils/active-attempts.js';
import {
  latestTerminalAttempt,
  resolvesConflict,
  reviewSessionAttemptBadges,
  sumAttemptWorkMs
} from '../../utils/attempt-history.js';
import { isForeignBlocker } from '../../utils/blocker-scope.js';
import { complexReason } from '../../utils/complex-judgement.js';
import {
  formatAttemptOrchestrationChip,
  formatImplActorChip,
  formatOrchestrationChip,
  formatWorkerChip,
  resolvedRunnerOf
} from '../../utils/exec-settings-chip.js';
import { resolveExecutionSettings } from '../../utils/execution-defaults.js';
import {
  RESUME_REFUSALS,
  directPrerequisiteSentence,
  isRunnerMismatchFailure,
  priorWindowDelayLines,
  restoredWindowSentence
} from '../../utils/failure-sentences.js';
import {
  quickfixDeployProgress,
  resumeKindOf
} from '../../utils/quickfix-resume-kind.js';
import { formatClockLocal } from '../../utils/relative-time.js';
import { scopeSourceOf, sharesScopeSource } from '../../utils/scope-overlap.js';
import { sessionPreferredReason } from '../../utils/session-preferred.js';
import {
  SUM_FIELDS,
  formatUsageTotalWithCost,
  mergeUsageProjections,
  projectAttemptUsage,
  providerUsageBadges,
  sumAttemptUsage
} from '../../utils/token-usage.js';
import {
  execLaneOf,
  isWorkerIneligible
} from '../../utils/worker-eligibility.js';
import { modelRunnerOf } from '../detail-panel/exec-settings.js';
import {
  blockerLocationLabel,
  buildBlockerLocationMap,
  classifyBlockerPrefix,
  describeBlocker,
  detectSerialLaneHeadCycles,
  serialCycleKey
} from '../monitor/blockers.js';
import {
  applyCandidateSort,
  normalizeCandidateSort
} from './candidate-sort.js';
import { cleanupRetryView } from './cleanup-retry.js';
import { matchesDifficulty } from './difficulty.js';
import { EARLY_PROVIDER_WAIT, recoveryWaitSentence } from './failure-labels.js';
import {
  autoSwitchText,
  providerHoldBadgeText,
  providerReadyAt
} from './gate-labels.js';
import { discardProjection, quickFixLanded } from './lanes.js';
import { placementFromFacts } from './placement.js';
import { prWaitProgress } from './pr-wait-progress.js';
// 칩의 모양은 두 탭이 공유한다 (UI-anna §5.1): 워커 투영도 같은 함수를 불러
// 같은 라벨·같은 툴팁 문장 틀을 낸다.
import {
  dependentsChip,
  doneRelationshipChips,
  predecessorChip,
  releasedChip,
  resolvedBlockerChip
} from './queue-blockers.js';
import { pairDisplay } from './queue-overlaps.js';
import { applyResource } from './resource-usage.js';
import {
  directPlacementFields,
  sessionFinishFields,
  specAuthoringFields,
  tileResolveFields
} from './tile-resolve.js';
import {
  representativeWaitReason,
  waitHeadline,
  waitKindRow
} from './wait-vocabulary.js';

export { latestTerminalAttempt, resolvesConflict };

/**
 * @import { DependencyChip, DependencyChips, MiniItem } from './lanes.js'
 */

/**
 * Lower bound on a repo's concurrency cap, mirroring the server's `MIN_SLOTS`
 * (`server/worker/queue-store.js`). The server rejects an out-of-bound value
 * rather than clamping it, so the input carries the bound.
 */
export const MIN_SLOTS = 1;

/** @typedef {{kind: 'serial', index: 1|2|3|4|5}|{kind: 'parallel'}} LaneOrigin */

/**
 * Read recorded dispatch origin; missing material never implies parallel.
 *
 * @param {{serial_lane_id?: unknown}|null|undefined} record
 * @returns {{lane_origin?: LaneOrigin}}
 */
function laneOriginFields(record) {
  if (!record || !Object.hasOwn(record, 'serial_lane_id')) {
    return {};
  }
  if (record.serial_lane_id === null) {
    return { lane_origin: { kind: 'parallel' } };
  }
  if (
    typeof record.serial_lane_id === 'string' &&
    /^s[1-5]$/.test(record.serial_lane_id)
  ) {
    return {
      lane_origin: {
        kind: 'serial',
        index: /** @type {1|2|3|4|5} */ (Number(record.serial_lane_id.slice(1)))
      }
    };
  }
  return {};
}

/**
 * Lane origin of one PR wait row (UI-us7l §3): the durable `pr_wait` entry's own
 * `serial_lane_id` first, else the bead's last implementation attempt. The
 * durable entry wins because merge cleanup releases the attempt's lane binding
 * (`releaseLandedLineageLanes`) while the entry keeps its lane. Exported so the
 * Worker tab's PR wait projection reads the same judgment for an entry whose
 * bead is claimed by a running conflict-resolution tile — there the lane item
 * is the tile and its attempt is not the PR's. External entries carry nothing.
 *
 * @param {any} entry - durable `pr_wait` entry
 * @param {Map<string, any>} last_impl_by_bead - `latestImplementationAttempts` result
 * @returns {{lane_origin?: LaneOrigin}}
 */
export function prWaitLaneOriginFields(entry, last_impl_by_bead) {
  if (!entry || typeof entry !== 'object' || entry.external === true) {
    return {};
  }
  return laneOriginFields(
    Object.hasOwn(entry, 'serial_lane_id')
      ? entry
      : last_impl_by_bead.get(entry.bead_id)
  );
}

/**
 * 대기 진입 유예의 기본 길이. 서버 `QUEUE_GRACE_MS`(`server/worker/scheduler.js`)의
 * 기본값을 이름 그대로 비춘다 — 클라이언트는 `server/**`에서 import할 수 없다.
 * 실제 길이는 서버 전역 타이밍 설정 `queue_grace_seconds`이고 앱이 그 스냅샷을
 * {@link bindQueueGraceSource}로 연결한다. 이 상수는 값이 아직 없을 때(구 서버·
 * 구독 전)의 대체값으로만 남는다 (UI-ny0h §3.5).
 */
export const QUEUE_GRACE_MS = 20_000;

/** @type {(() => number|null)|null} */
let queue_grace_seconds_source = null;

/**
 * Bind the queue grace source: 서버가 쓰는 유예 초(queue_grace_seconds)를 읽는
 * 함수를 연결한다 (`null`이면 연결을 끊는다).
 *
 * @param {(() => number|null)|null} source - 초 단위 값, 없으면 null.
 */
export function bindQueueGraceSource(source) {
  queue_grace_seconds_source = source;
}

/**
 * Current grace in ms: 지금 화면이 쓸 유예 길이이고, 연결된 값이 없으면
 * QUEUE_GRACE_MS 대체값이다.
 *
 * @returns {number}
 */
export function queueGraceMs() {
  const seconds = queue_grace_seconds_source?.();
  return typeof seconds === 'number' && Number.isFinite(seconds) && seconds >= 0
    ? seconds * 1000
    : QUEUE_GRACE_MS;
}

/**
 * 실행가능 레인 정렬 (UI-eey2 §5). `updated_flat`만 섹션을 만들지 않는다 —
 * 레포 묶음이 방해될 때의 탈출구이므로, 묶음 자체가 없어야 한다.
 *
 * @type {ReadonlyArray<{ value: 'repo_spec'|'repo_updated'|'updated_flat', label: string }>}
 */
export const CANDIDATE_SORT_OPTIONS = [
  { value: 'repo_spec', label: '레포 · spec 우선' },
  { value: 'repo_updated', label: '레포 · 최신 수정' },
  { value: 'updated_flat', label: '최신 수정(레포 무시)' }
];

/**
 * Candidate readiness segment shared by Worker and Monitor (UI-ff10 §5).
 * `queue_placeable` is the only judgment input, so this control and the queue
 * placement action always answer the same question.
 *
 * @type {ReadonlyArray<{ value: 'all'|'ready'|'not_ready', label: string }>}
 */
export const READINESS_FILTER_OPTIONS = [
  { value: 'all', label: '전체' },
  { value: 'ready', label: '착수 가능' },
  { value: 'not_ready', label: '준비 필요' }
];

/**
 * 후보 route 필터의 네 값 (UI-q1tg §3.2). 준비도와 달리 **다중 선택**이고 빈
 * 배열이 "전체"이므로, 저장값 없는 사용자는 지금 화면 그대로다.
 *
 * @type {ReadonlyArray<{ value: 'quick_fix'|'spec_backed'|'full_plan'|'shared_spec'|'shared_plan'|'unset', label: string }>}
 */
export const ROUTE_FILTER_OPTIONS = [
  { value: 'quick_fix', label: 'quick_fix' },
  { value: 'spec_backed', label: 'spec_backed' },
  { value: 'full_plan', label: 'full_plan' },
  { value: 'shared_spec', label: '공유 스펙' },
  { value: 'shared_plan', label: 'plan' },
  { value: 'unset', label: 'unset' }
];

/**
 * The stored route 필터, 계약 안의 값만 남겨 정규화한 것 (UI-q1tg §3.2).
 * 배열이 아니거나 모르는 값이 섞이면 그것만 버린다 — 저장값 하나가 후보 레인을
 * 통째로 비우는 실패 방향을 만들지 않는다. 중복도 접는다.
 *
 * @param {unknown} value
 * @returns {string[]}
 */
export function normalizeRouteFilter(value) {
  if (!Array.isArray(value)) {
    return [];
  }
  /** @type {Set<string>} */
  const allowed = new Set(ROUTE_FILTER_OPTIONS.map((option) => option.value));
  /** @type {string[]} */
  const routes = [];
  for (const entry of value) {
    if (
      typeof entry === 'string' &&
      allowed.has(entry) &&
      !routes.includes(entry)
    ) {
      routes.push(entry);
    }
  }
  return routes;
}

/**
 * The route 필터 칩 하나를 켜고 끈 결과 (UI-q1tg §3.2). 다중 선택이므로 클릭은
 * 교체가 아니라 토글이고, 마지막 하나를 끄면 빈 배열 = "전체"로 돌아간다. 두 탭이
 * 이 함수 하나를 부르므로 같은 클릭이 같은 결과를 낸다.
 *
 * @param {string[]} routes
 * @param {string} value
 * @returns {string[]}
 */
export function toggleRouteFilter(routes, value) {
  const current = normalizeRouteFilter(routes);
  return current.includes(value)
    ? current.filter((entry) => entry !== value)
    : normalizeRouteFilter([...current, value]);
}

/**
 * The five 우선순위 필터 chips (UI-p7s2 §6). 다중 선택이고 빈 배열이 "전체"다.
 *
 * @type {ReadonlyArray<{ value: number, label: string }>}
 */
export const PRIORITY_FILTER_OPTIONS = [
  { value: 0, label: 'P0' },
  { value: 1, label: 'P1' },
  { value: 2, label: 'P2' },
  { value: 3, label: 'P3' },
  { value: 4, label: 'P4' }
];

/**
 * The 타입 필터 vocabulary (UI-p7s2 §6). Board 필터 바가 쓰던 다섯 값 그대로이고, 빈
 * 문자열이 "전체"다.
 *
 * @type {ReadonlyArray<{ value: string, label: string }>}
 */
export const TYPE_FILTER_OPTIONS = [
  { value: '', label: '타입' },
  { value: 'bug', label: 'bug' },
  { value: 'feature', label: 'feature' },
  { value: 'task', label: 'task' },
  { value: 'epic', label: 'epic' },
  { value: 'chore', label: 'chore' }
];

/**
 * Normalize the stored 우선순위 필터 down to the contract's values (UI-p7s2 §6). route
 * 필터와 같은 규칙이다 — 모르는 값은 그 값만 버리고 중복은 접는다.
 *
 * @param {unknown} value
 * @returns {number[]}
 */
export function normalizePriorityFilter(value) {
  if (!Array.isArray(value)) {
    return [];
  }
  /** @type {Set<number>} */
  const allowed = new Set(
    PRIORITY_FILTER_OPTIONS.map((option) => option.value)
  );
  /** @type {number[]} */
  const priorities = [];
  for (const entry of value) {
    if (
      typeof entry === 'number' &&
      allowed.has(entry) &&
      !priorities.includes(entry)
    ) {
      priorities.push(entry);
    }
  }
  return priorities;
}

/**
 * Result of toggling one 우선순위 chip (UI-p7s2 §6). route 칩과 같은 토글 규칙이다.
 *
 * @param {number[]} priorities
 * @param {number} value
 * @returns {number[]}
 */
export function togglePriorityFilter(priorities, value) {
  const current = normalizePriorityFilter(priorities);
  return current.includes(value)
    ? current.filter((entry) => entry !== value)
    : normalizePriorityFilter([...current, value]);
}

/**
 * The stored 타입 필터. 어휘 밖의 값은 "전체"로 접는다 (UI-p7s2 §6).
 *
 * @param {unknown} value
 * @returns {string}
 */
export function normalizeTypeFilter(value) {
  return typeof value === 'string' &&
    TYPE_FILTER_OPTIONS.some((option) => option.value === value)
    ? value
    : '';
}

/**
 * The stored 라벨 필터. 문자열이 아닌 항목만 버리고 중복은 접는다 — 라벨은 열린
 * 어휘라 "모르는 값"이라는 판정 자체가 없다 (UI-p7s2 §6).
 *
 * @param {unknown} value
 * @returns {string[]}
 */
export function normalizeLabelFilter(value) {
  if (!Array.isArray(value)) {
    return [];
  }
  /** @type {string[]} */
  const labels = [];
  for (const entry of value) {
    if (
      typeof entry === 'string' &&
      entry.length > 0 &&
      !labels.includes(entry)
    ) {
      labels.push(entry);
    }
  }
  return labels;
}

/**
 * Result of toggling one 라벨 checkbox (UI-p7s2 §6).
 *
 * @param {string[]} labels
 * @param {string} value
 * @returns {string[]}
 */
export function toggleLabelFilter(labels, value) {
  const current = normalizeLabelFilter(labels);
  return current.includes(value)
    ? current.filter((entry) => entry !== value)
    : normalizeLabelFilter([...current, value]);
}

/**
 * @typedef {{ show_blocked: boolean, readiness: 'all'|'ready'|'not_ready', routes: string[], priorities?: number[], type?: string, labels?: string[] }} CandidateFilter
 */

/**
 * 모니터의 blocked 기본값은 **표시**다 (Worker는 숨김, 사용자 결정 2026-08-24):
 * 레포 간 계획을 세우려면 막힌 후보가 보여야 한다.
 *
 * @type {CandidateFilter}
 */
export const CANDIDATE_FILTER_DEFAULT = {
  show_blocked: true,
  readiness: 'all',
  // 빈 배열은 "전체"다 (§3.2): route 필터를 한 번도 만지지 않은 사용자에게 이
  // 축은 아무것도 감추지 않는다.
  routes: [],
  // 우선순위·타입·라벨 세 축도 같은 규칙이다 (UI-p7s2 §6).
  priorities: [],
  type: '',
  labels: []
};

/**
 * Display names for a completion kind. 여기 없는 종류는 서버가 준 문자열
 * 그대로 싣는다 — 모르는 종료를 "정상"으로 칠하지 않는다.
 *
 * @type {Record<string, string>}
 */
const DONE_KIND_LABELS = {
  auto_merge: '자동 머지',
  merged: '머지',
  merge: '머지',
  pr_stop: 'PR 중단',
  stopped: '중단',
  failed: '실패',
  refuted: '반증',
  no_delta: '무-delta'
};

/**
 * @typedef {Object} InteractiveSessionView
 * @property {string} key
 * @property {'resolve'|'inquiry'|'external_resume'|'session_lane'|'spec_authoring'} kind
 * @property {'claude'|'codex'} provider
 * @property {string|null} session_id
 * @property {'fork'|'fresh'|'resume'|null} mode
 * @property {'attempt'|'session_ref'|'fresh'|'recovered'|null} source
 * @property {string|null} fallback_reason
 * @property {string|null} attempt_id
 * @property {string} tmux_session
 * @property {string} tmux_window
 * @property {'starting'|'live'|'exiting'} state
 * @property {string|null} [settled_by]
 * @property {number|null} settled_at
 * @property {number} launched_at
 * @property {string|null} discord_url
 * @property {import('../../protocol.js').SharedResolution} [shared_resolution]
 * @property {boolean} [related]
 * @property {import('../../protocol.js').DiscordConnection} [discord_state]
 * @property {boolean} [discord_pending] - The server's `discord_pending`
 * (UI-vviq): live, no thread yet, and the bridge beats. Absent reads as false.
 * @property {boolean} closing
 * @property {'running'|'question'|'limit'|'idle'|null} turn_state
 * @property {number|null} turn_state_since
 * @property {{ text: string, at: number|null }|null} last_message
 * @property {string} [codex_limit_reason]
 * @property {{ processed_message_at: number|null, result: { kind: string }|null, reentry?: true|'unconfirmed' }|null} [conversation]
 * - The server's same-session conversation state (UI-nuwy §3.3), read only
 * by the badge tail.
 * @property {import('../../../server/worker/startup-wait.js').StartupWait|null} [startup_wait]
 * - The server's startup-screen wait of either runner (UI-ahzh §3.3,
 * UI-e5cq §3.4), read by the session-lane slot-3 line and every other kind's
 * badge tail; null without material.
 */

/**
 * @typedef {MiniItem & {
 *   root_dir: string,
 *   workspace_name: string,
 *   expected_revision: number,
 *   kind?: 'session',
 *   non_occupying?: boolean,
 *   attempt_id?: string|null,
 *   run_state?: 'running'|'paused'|'failed'|'parked'|'retry_wait'|'waiting'|'provider_hold',
 *   deploy_wait?: NonNullable<ReturnType<typeof quickfixDeployProgress>>,
 *   deploy_pressure?: import('../../../types/worker-resources.js').ResourceWait,
 *   deployment?: import('./merge-live-progress.js').DirectDeployment,
 *   status_label?: string,
 *   continuity?: import('./running-grid.js').WindowState,
 *   human_resume?: import('./running-grid.js').HumanResume,
 *   resume_refused?: string,
 *   discord_delivery?: {state:string,url?:string},
 *   can_pause?: boolean,
 *   can_resume?: boolean,
 *   user_paused?: boolean,
 *   paused_refusal?: string,
 *   paused_handback?: 'allowed'|'refused',
 *   hub_handoff_accounts?: string[],
 *   started_at?: number|null,
 *   last_event_at?: number|null,
 *   last_activity?: Record<string, any>|null,
 *   legs?: Array<Record<string, any>>,
 *   runner?: string|null,
 *   model?: string|null,
 *   effort?: string|null,
 *   speed?: string|null,
 *   resumed_from?: string|null,
 *   continuation_mode?: 'session'|'fresh'|null,
 *   failure?: import('./running-grid.js').FailureTile|null,
 *   hold?: import('./running-grid.js').HoldTile|null,
 *   wait?: import('./running-grid.js').WaitTile|null,
 *   retry?: import('./running-grid.js').RetryTile|null,
 *   conflict_resolution?: boolean,
 *   verify_repair?: boolean,
 *   verify_failure?: string,
 *   continuation_label?: string,
 *   base_exception?: string|null,
 *   landing?: { step: string, label: string, index: number, total: number, percent: number, active: boolean, failed: boolean },
 *   added_at?: number,
 *   queue_position?: number,
 *   queue_index?: number,
 *   queue_length?: number,
 *   place_index?: number,
 *   lane_origin?: LaneOrigin,
 *   place_lanes?: Array<{ id: 's1'|'s2'|'s3'|'s4'|'s5', index: number, length: number, occupied_by: string[] }>,
 *   blocked?: boolean,
 *   blocked_by?: string[],
 *   blockers?: import('../monitor/blockers.js').BlockerDisplay[],
 *   done_kind?: string|null,
 *   spec_id?: string,
 *   published?: boolean,
 *   labels?: string[],
 *   chip_metadata?: Record<string, any>,
 *   dependents_info?: import('./queue-blockers.js').DependentsInfo,
 *   overlap_chips?: OverlapChip[],
 *   scope_state?: 'declared'|'missing',
 *   session_refs?: import('../../../server/worker/session-ref.js').SessionRefView[],
 *   direct_session?: {continue:string[],finish:string[]}|null,
 *   session_return?: string,
 *   has_external_wait?:boolean,
 *   handoff_pending?:boolean,
 *   direct_handoff_blocked?: boolean,
 *   interactive_sessions?: InteractiveSessionView[],
 *   external_wait?: import('../../protocol.js').ExternalWaitObservation,
 *   watch_id?: string|null,
 *   gate_id?: string,
 *   gate_open?: boolean,
 *   consumer_id?: string|null,
 *   recent_complete?: boolean,
 *   issue_type?: string,
 *   deferred?: boolean,
 *   hygiene_kind?: string,
 *   filter_match?: boolean,
 *   human_wait?: import('./human-wait.js').HumanWaitDisplay
 * }} LaneItem
 */

/**
 * One 겹침 상대 (UI-qm12 §5.2). 표시 전용 파생값이다 — 스케줄러도 admission도
 * 선언 scope를 읽지 않는다. 칩 모양은 Worker 템플릿이 소유하므로 형태도
 * 거기서 온다.
 *
 * @typedef {import('./lanes.js').OverlapChip} OverlapChip
 */

/**
 * @typedef {Object} MonitorOccupant
 * @property {string} id
 * @property {string} title
 * @property {string} badge
 * @property {ReturnType<typeof discardProjection>} [discard]
 * @property {boolean} [filter_match] - 우선순위·타입·라벨 필터와의 일치
 * (UI-p7s2 §6). 점유 ghost 행도 직렬 레인의 항목이므로 다른 레인 항목과 같은
 * 판정을 받는다.
 */

/**
 * Shared occupancy row, including its mutation workspace and revision.
 *
 * @param {MonitorOccupant} occupant
 * @param {LaneItem['lane']} lane
 * @param {Pick<LaneQueueGroup, 'root_dir'|'revision'>} group
 * @returns {LaneItem}
 */
export function occupantRowInput(occupant, lane, group) {
  return {
    id: occupant.id,
    title: occupant.title,
    lane,
    root_dir: group.root_dir,
    workspace_name: '',
    expected_revision: group.revision,
    draggable: false,
    ghost: true,
    badges: [occupant.badge],
    alert: false,
    ...(occupant.discard ? { discard: occupant.discard } : {})
  };
}

/**
 * @typedef {Object} MonitorSerialSublane
 * @property {'s1'|'s2'|'s3'|'s4'|'s5'} id
 * @property {number} index
 * @property {LaneItem[]} items
 * @property {string[]} occupied_by
 * @property {MonitorOccupant[]} occupants - `occupied_by`와 실행 중 타일로
 * 빠진 entry의 표시 투영 (Worker 탭 ghost 행과 같은 형태). 제목은
 * 실행중/PR 대기 항목에서 찾고, 없으면 id다.
 * @property {number} corrections
 * @property {boolean} cycle
 * @property {number} raw_length - 서버 배열의 entry 수. DOM에는 실행중으로 빠진
 * 버드가 없으므로, 드롭 말미 인덱스는 이 값이어야 서버 인덱스와 맞는다 (§6).
 * @property {boolean} [empty] - 설정만 있고 비어 있는 레인 (§6): 평소엔 한 줄
 * 힌트로 접히고 드래그 중에만 드롭 타깃 pane으로 펼쳐진다 (표시는 CSS 소유).
 * @property {Array<{ root_dir: string, workspace_name: string, lane: string }>} [cross_wait_peers]
 */

/**
 * @typedef {Object} LaneQueueGroup
 * @property {string} root_dir
 * @property {string} name
 * @property {boolean} auto_advance
 * @property {boolean} auto_merge
 * @property {number} slots
 * @property {number} revision
 * @property {Record<string, any>} runner_catalog
 * @property {LaneItem[]} items
 * @property {{ parallel: LaneItem[], serial: MonitorSerialSublane[] }} sublanes
 * @property {MonitorOccupant[]} [parallel_occupants] - Running parallel-slot users.
 * @property {number} serial_lane_count
 * @property {MonitorSerialSublane[]} [configured_serial] - Every serial lane
 * below {@link serial_lane_count}, an empty one included, plus a lane past it
 * that still holds members (UI-5cmo §3.1). `sublanes.serial` leaves out the one
 * empty configured lane the Worker tab hides; the monitor repo group draws
 * this list, so its lanes and the placement plan's configured lane count read
 * the same snapshot value.
 * @property {number} raw_queue_length - 병렬 큐 서버 배열의 entry 수 (§6).
 * @property {number} live_count - 슬롯을 점유하는 실행 중 attempt 수 (UI-4tud
 * §4.3). 세션 타일·일시정지·실패 타일은 세지 않는다.
 * @property {boolean} over_cap - {@link live_count}가 {@link slots}를 넘었다.
 * 수동 ▶가 의도적으로 넘길 수 있으므로 막지 않고 드러낸다.
 * @property {LaneMergeQueue} merge - 순차 머지 큐의 위치·해소·이어하기·권한과
 * 드라이버의 라이브 기억 (UI-5v7d). 두 탭의 PR 대기 줄 공유 투영이 읽는다
 * (UI-f2sy §4).
 * @property {string|Array<{ provider: 'claude'|'codex'|'agy', label: string, tooltip: string }>|null} token_total
 * - 이 레포 완료 레인의 토큰 합계. 아무 행도 보고하지 않았으면 `null`이다.
 * @property {Array<Record<string, any>>} cleanup_failures - durable 정리 실패
 * 기록 (worker-phase2 §6). 각 기록의 `pair`는 타임라인이 그리는 짝의
 * `tileResolveFields` 판정이다 (UI-18a5 §3.2).
 * @property {string|null} declared_base - 워크스페이스가 선언한 base (UI-j6wa
 * §3). 선언을 읽지 못했거나 구서버면 `null`이다 (fail-quiet).
 * @property {Array<Record<string, any>>} repo_operations - 서버가 이미 투영한
 * 저장소 작업 카드 (master spec §10). 스냅샷에 제목이 있으면 subjects에 붙인다.
 * @property {Array<Record<string, any>>} session_inquiries - 세션 소유 사람
 * 필요 행 (UI-gske §3.4). 서버 투영을 그대로 나르고, 「저장소 작업」 서랍과 띠
 * 건수가 읽는다. 키가 없는 구서버 스냅샷은 빈 배열이다 (fail-quiet).
 */

/**
 * 한 레포의 순차 머지 큐 (UI-5v7d). 멤버십과 순서는 durable하고, 활성 항목과
 * 스킵 사유는 드라이버의 라이브 기억이다.
 *
 * @typedef {Object} LaneMergeQueue
 * @property {Map<string, number>} positions - bead_id → 1부터의 큐 순번.
 * @property {Map<string, any>} resolutions - bead_id → 충돌 해소 투영.
 * @property {Map<string, any>} continuations - bead_id → `continuation_action`.
 * @property {Map<string, any>} authorities - bead_id → 머지 권한 기록.
 * @property {{ active: string|null, failures: Record<string, string>, waiting: { bead_id: string, reason: string }|null }} state
 * @property {string[]} auto_excluded - 자동 편입이 지금 건너뛸 PR 대기 행
 * (UI-yk55 §3.2): 기록된 head가 지금 관측된 head와 같은 것만 센다.
 * @property {boolean} running - Whether the queue holds at least one entry.
 */

/**
 * @typedef {Object} MonitorRunnableSection
 * @property {string} root_dir
 * @property {string} name
 * @property {LaneItem[]} items
 */

/**
 * @typedef {Object} LaneModel
 * @property {LaneItem[]} runnable - Filter/sort 적용 후의 평면 목록.
 * @property {LaneItem[]} runnable_all - Filter 이전의 실행가능 목록. 의존성
 * 패널의 후보 모집단은 여기서 나온다 (UI-j92s §6.1): 필터는 보기를 좁힐 뿐
 * 의존을 걸 수 있는 이슈를 줄이지 않는다.
 * @property {{ blocked: number, readiness: number, route: number, priority: number, type: number, label: number }} runnable_hidden -
 * `blocked`는 blocked 토글이, `readiness`는 준비도 필터가, `route`는 route
 * 필터가, `priority`·`type`·`label`은 UI-p7s2 §6의 세 축이 각각 걸러 낸 카드
 * 수다. 세는 대상은 후보 레인과 보류 선반이다(UI-p7s2 §6) — 다른 레인은
 * 숨기지 않고 흐린다. 필터 바가 이 수를 자기 조작 옆에 적어 좁힌
 * 대가를 드러낸다.
 * @property {LaneItem[]} deferred_all - 필터 이전의 보류 선반 목록 (UI-p7s2 §6).
 * 라벨 옵션은 여기서 모은다 — 필터 뒤 목록에서 모으면 고른 라벨이 나머지 옵션을
 * 지운다.
 * @property {LaneItem[]} deferred - 보류 선반의 관측 행 (UI-p7s2 §3). 후보와
 * 같은 우선순위·타입·라벨 필터·검색을 받고 그 숨김 개수에 들되 준비도·route
 * 필터에는 들어가지 않고, 정렬은 어댑터가 정한 `updated_at` 내림차순 그대로다. 모니터 스냅샷에는 재료가
 * 없으므로 빈 배열이다 (fail-quiet).
 * @property {LaneItem[]} hygiene_all - Inspection rows before field filters.
 * @property {LaneItem[]} hygiene - Worker-only inspection shelf; excluded from
 * candidate counts, sorting and hidden counts.
 * @property {MonitorRunnableSection[]} runnable_sections - `updated_flat`에서는
 * 빈 배열이다 (섹션 자체를 만들지 않는다).
 * @property {boolean} runnable_flat
 * @property {LaneItem[]} queue
 * @property {LaneQueueGroup[]} queue_groups - 대기 레인의 레포 섹션. 큐가
 * 비어 있어도 그 레포에 후보가 있으면 남는다 — 데스크톱의 유일한 적재 수단이
 * 드래그이므로 같은 레포 드롭 타깃이 있어야 한다 (§6).
 * @property {Map<string, LaneQueueGroup>} groups_by_root - root_dir → 그 저장소의
 * 그룹. `groups` 모드와 무관하게 모든 저장소가 실린다 — PR 대기 줄의 공유 투영이
 * 대기 레인에 서지 않는 저장소의 머지 재료도 읽어야 하기 때문이다 (UI-f2sy §4).
 * @property {LaneItem[]} running
 * @property {LaneItem[]} pr_wait
 * @property {LaneItem[]} done
 * @property {LaneItem[]} parallel_rows - 병렬 통합 큐 (UI-e6hw §4.1): 모든
 * visible 레포의 병렬 큐 행을 레포명 → 자기 레포 큐 순서로 이은 평면 목록.
 * @property {Record<string, number>} parallel_raw_length - root_dir → 병렬 큐
 * 서버 배열의 entry 수 (§5.1). 통합 pane은 단일 `data-lane-length`를 가질 수
 * 없으므로 드롭 좌표는 이 값에서만 나온다.
 * @property {Record<string, string>} owner_of - bead_id → root_dir.
 */

/**
 * The occupant row's badge by the occupying attempt's state (UI-ey6v §3.2). Any
 * other value says only `점유`: a bead with no evidence of running is never
 * called 실행 중.
 *
 * @type {ReadonlyMap<string, string>}
 */
const OCCUPANT_BADGES = new Map([
  ['running', '실행 중 · 점유'],
  ['paused', '일시정지 · 점유'],
  ['failed', '실패 · 점유 유지'],
  ['orphaned', '실패 · 점유 유지'],
  ['parked', '확인 필요 · 점유'],
  ['retry_wait', '재시도 대기 · 점유'],
  ['waiting', '대기 · 점유'],
  ['provider_hold', '공급자 보류 · 점유']
]);

/**
 * Status of a bead's last implementation attempt, or null when it has none.
 *
 * 레인 점유는 실행중 레인보다 오래 산다 (`activeLaneLineages`): ✕로 닫힌 실패,
 * supersede된 실패, 이미 완료로 정리된 실패는 실행중 타일에서 빠지지만 그것이 Bead의
 * 최신 구현 attempt인 동안 lineage는 레인을 계속 붙잡는다. 그 상태를 실행중 레인
 * 목록에서만 읽으면 실패가 '실행 중'이 된다.
 *
 * head review·repair attempt는 제외한다 — 점유는 구현 attempt의 질문이다.
 *
 * 서버의 점유 판정은 삽입 순서를 읽지만 (`attemptHoldsSerialLane`) 스냅샷의 키 순서는
 * 삽입 순서가 아니다: `trimQueueProjection`이 이관된 옛 기록을 살아 있는 기록 뒤에
 * 덧붙인다. 그래서 여기서는 시각 순서를 읽는다 — 두 순서는 시계가 되돌아갈 때만
 * 갈리고, 그때 틀리는 것은 배지 문구뿐이며 점유 자체는 서버 `lane_states` 값이다.
 *
 * @param {Record<string, any>} attempts
 * @param {string} bead_id
 * @returns {string|null}
 */
export function lastImplementationStatus(attempts, bead_id) {
  const attempt = latestImplementationAttempts(attempts).get(bead_id);
  return typeof attempt?.status === 'string' ? attempt.status : null;
}

/**
 * `queue` 스냅샷의 실행중 레인 구성원 (UI-6g3t §6.1). 레인을 세우는 판정
 * ({@link activeByBead})을 그대로 부르므로 배치 판정(`placement.js`)과 이 레인이
 * 같은 사실을 본다 — 술어를 다시 쓰면 두 화면이 서로 다른 "실행 중"을 말한다.
 *
 * @param {any} queue - `worker-queue` 스냅샷.
 * @returns {Set<string>}
 */
export function runningLaneBeadIds(queue) {
  const snapshot = objectOf(queue);
  /** @type {Map<string, number>} */
  const done_at_by_bead = new Map();
  for (const entry of Array.isArray(snapshot.done) ? snapshot.done : []) {
    if (
      entry &&
      typeof entry.bead_id === 'string' &&
      typeof entry.added_at === 'number'
    ) {
      done_at_by_bead.set(entry.bead_id, entry.added_at);
    }
  }
  const running = new Set(
    activeByBead(objectOf(snapshot.attempts), done_at_by_bead, {
      session_ownership: sessionOwnershipMap(snapshot.session_ownership),
      admission: objectOf(snapshot.admission),
      bead_blocked_by: objectOf(snapshot.bead_blocked_by)
    }).keys()
  );
  if (Array.isArray(snapshot.direct_prerequisites)) {
    for (const wait of snapshot.direct_prerequisites) {
      running.delete(wait.bead_id);
    }
  }
  return running;
}

/**
 * Well-formed blocker ids out of one `{ id }` list; anything else drops out.
 *
 * @param {unknown} list
 * @returns {string[]}
 */
function blockerIdsOf(list) {
  return (Array.isArray(list) ? list : [])
    .map((/** @type {any} */ blocker) => blocker?.id)
    .filter(
      (/** @type {unknown} */ id) => typeof id === 'string' && id.length > 0
    );
}

/**
 * The blockers a `prerequisite_unmet` admission record proved (UI-d3i1 §5.4).
 *
 * @param {Record<string, any>} admission
 * @param {string} bead_id
 * @returns {string[]}
 */
function provenBlockerIds(admission, bead_id) {
  const record = admission[bead_id];
  return record && record.reason === 'prerequisite_unmet'
    ? blockerIdsOf(record.blockers)
    : [];
}

/**
 * Whether a prerequisite wait stands as a 실행 중 tile rather than a waiting row
 * (UI-ey6v §3.3): the attempt committed work before it stopped, and a blocker is
 * still open. Every consumer asks this one function, so 레인·`claimed`·동결 선행
 * 재료 cannot disagree.
 *
 * The commit evidence is the `attemptHasPreservedWork` comparison: no `base_oid`
 * reads as different, no `head_oid` is an old record and stays a row. The open
 * blockers are what the 4a chip draws ({@link buildLanes} `blockedByFields`): a
 * `bead_blocked_by` key owns the answer; without one (모름) the frozen list and
 * the admission's proven list stand as open.
 *
 * @param {any} attempt
 * @param {{ admission?: Record<string, any>, bead_blocked_by?: Record<string, any> }} input
 * @returns {boolean}
 */
function prerequisiteWaitDrawsTile(attempt, input) {
  const base =
    typeof attempt.base_oid === 'string' && attempt.base_oid.length > 0
      ? attempt.base_oid
      : null;
  if (
    typeof attempt.head_oid !== 'string' ||
    attempt.head_oid.length === 0 ||
    attempt.head_oid === base
  ) {
    return false;
  }
  const bead_blocked_by = objectOf(input.bead_blocked_by);
  if (Object.hasOwn(bead_blocked_by, attempt.bead_id)) {
    const open = bead_blocked_by[attempt.bead_id];
    return (
      Array.isArray(open) &&
      open.some((id) => typeof id === 'string' && id.length > 0)
    );
  }
  return (
    blockerIdsOf(attempt.cause_detail?.blockers).length > 0 ||
    provenBlockerIds(objectOf(input.admission), attempt.bead_id).length > 0
  );
}

/**
 * The paused row's ended-conversation material (UI-6kj0 §3.4): the server stamps the ended
 * conversation on the attempt (`cause_detail.conversation`), so the card reads
 * a refused handoff and a closed `이 대화에서 마무리` window from there.
 *
 * @param {any} attempt
 * @returns {{ paused_refusal?: string, paused_handback?: 'allowed'|'refused' }}
 */
function pausedConversationEnd(attempt) {
  const ended = attempt.cause_detail?.conversation;
  if (!ended || typeof ended !== 'object') {
    return {};
  }
  return {
    ...(typeof ended.refusal === 'string' && ended.refusal.length > 0
      ? { paused_refusal: ended.refusal }
      : {}),
    ...(ended.ended_by === 'takeover'
      ? {
          paused_handback: /** @type {'allowed'|'refused'} */ (
            ended.handback_allowed === true ? 'allowed' : 'refused'
          )
        }
      : {})
  };
}

/**
 * Fold one repo's UNFINISHED attempts onto the beads they belong to.
 *
 * 실행중 레인은 `running` attempt만이 아니라 leaf paused와 아직 처리되지 않은
 * 실패까지 받는다 — 재개·실패 정리 액션에 도달할 경로가 그 레인뿐이다.
 *
 * 세션이 넘겨받은 실패(`session_ownership`, UI-68r5 §3.4)는 좌석을 내주므로
 * 여기서 타일이 되지 않는다 — 그 Bead는 세션 타일 하나로 그려진다.
 *
 * @param {Record<string, any>} attempts
 * @param {Map<string, number>} done_at_by_bead
 * @param {{ discard_operations?: Record<string, any>, observations?: Record<string, any>, bead_timelines?: Record<string, any>, provider_hold?: Record<string, any>, auto_resume_pending?: any[], account_catalog?: Record<string, any>, admission?: Record<string, any>, bead_blocked_by?: Record<string, any>, runner_catalog?: any, attempt_summary?: Record<string, any>, session_ownership?: Map<string, import('../../utils/active-attempts.js').SessionOwnershipMaterial> }} [input]
 * @returns {Map<string, any>}
 */
export function activeByBead(attempts, done_at_by_bead, input = {}) {
  const { winners, resumed_from_ids } = activeAttemptStates(
    attempts,
    done_at_by_bead,
    input.session_ownership
  );

  /** @type {Map<string, any>} */
  const map = new Map();
  for (const [bead_id, state] of winners) {
    const a = state.attempt;
    const run_state = state.run_state;
    // A provider pause is a held-tile leaf, not a user pause. Let the dedicated
    // fold below project its target, probe, and recovery facts.
    if (isProviderHoldAttempt(a)) {
      continue;
    }
    const started_at = state.started_at;
    const has_session =
      typeof a.session_id === 'string' && a.session_id.length > 0;
    // 정산 재개는 서버에서 세션 ID도 워크트리도 요구하지 않으므로 (UI-8h1x
    // §3.2·§3.3b) `has_session`은 세션 재실행일 때만 조건이다. 반대로
    // `resumed_from_ids` 검사는 세션 유무와 무관한 중복 방지라 두 경우 모두
    // 유지한다.
    const resume_kind = resumeKindOf(a.quickfix_landing);
    const session_required =
      resume_kind === 'session' &&
      !(run_state === 'failed' && isRunnerMismatchFailure(a));
    const resume_eligible =
      run_state !== 'running' &&
      (has_session || !session_required) &&
      !resumed_from_ids.has(a.attempt_id);
    const resume_reason =
      !has_session && session_required
        ? 'session_id 없는 구 attempt — 작업 재개 불가'
        : resumed_from_ids.has(a.attempt_id)
          ? '이미 이어받은 attempt (child attempt 존재) — 작업 재개 불가'
          : null;
    const observed = objectOf(input.observations?.[bead_id]);
    const observed_pr = objectOf(observed.pr);
    const merged =
      (typeof a.merge_sha === 'string' && a.merge_sha.length > 0) ||
      observed_pr.state === 'MERGED';
    const discard = discardProjection(input.discard_operations, bead_id, {
      attempt_id: a.attempt_id,
      merged
    });
    const failure =
      run_state === 'failed'
        ? failureProjection(a, {
            resume_eligible,
            resume_reason,
            confirmation: discard.confirmation,
            history: input.bead_timelines?.[bead_id]
          })
        : null;
    map.set(bead_id, {
      ...liveAttemptFields(
        a,
        attempts,
        run_state,
        input.runner_catalog,
        input.attempt_summary
      ),
      started_at,
      ...(failure ? { failure } : {}),
      // 일시정지 행 (UI-6kj0 §3.1): the server's click routing reads the same
      // shared predicate, so the card and the click never disagree.
      ...(run_state === 'paused' && isUserPausedAttempt(a)
        ? { user_paused: true, ...pausedConversationEnd(a) }
        : {}),
      can_pause:
        run_state === 'running' &&
        has_session &&
        (a.exec !== 'session' || !!a.continuity) &&
        !['pausing', 'closing'].includes(a.continuity?.phase),
      can_resume: resume_eligible
    });
  }

  // 사람(파킹) 또는 시계(backoff)를 기다리는 attempt (UI-5ym8 §3.1·§3.3).
  // `activeAttemptStates`는 실행·일시정지·실패만 안다 — 그 판정은 점유(그리고
  // 서버의 `counts.running`)가 쓰는 것이고, 이 둘은 슬롯을 잡지 않으므로 거기
  // 넣으면 기다리는 bead가 '실행 중'으로 세어진다. 그래서 타일은 여기서 난다.
  for (const [bead_id, held] of heldAttemptStates(attempts, done_at_by_bead)) {
    // 같은 bead에 살아 있는 attempt가 이미 있으면 그것이 이긴다: 사람이 파킹을
    // 재시도해 새 세션이 도는 동안 옛 파킹 기록이 카드를 빼앗지 않는다.
    if (map.has(bead_id)) {
      continue;
    }
    // 선행을 기다리는 attempt는 실행 흔적이 아니라 큐 순서 정보다 (직렬 레인
    // 순서 고정 스펙 §5.1): 세션은 착수하지 않고 끝났으므로 실행 중 그리드가
    // 아니라 그 bead의 대기 행(병렬 큐·직렬 레인 entry)이 대표한다. recovery는
    // 세션 해결·폐기 조작을 가진 타일이다. 예외는 구현 도중에 선행을 만난
    // attempt다 (UI-ey6v §3.3): 선행이 열린 동안 타일로 선다.
    if (
      held.run_state === 'waiting' &&
      held.attempt?.cause === 'prerequisite_unmet' &&
      !prerequisiteWaitDrawsTile(held.attempt, input)
    ) {
      continue;
    }
    const a = held.attempt;
    const discard = discardProjection(input.discard_operations, bead_id, {
      attempt_id: a.attempt_id
    });
    const retry = retryProjection(a);
    const hold =
      held.run_state === 'provider_hold'
        ? providerHoldProjection(a, {
            provider_hold: input.provider_hold,
            auto_resume_pending: input.auto_resume_pending,
            account_catalog: input.account_catalog,
            attempts,
            history: input.bead_timelines?.[bead_id]
          })
        : null;
    map.set(bead_id, {
      ...liveAttemptFields(
        a,
        attempts,
        held.run_state,
        input.runner_catalog,
        input.attempt_summary
      ),
      started_at: typeof a.started_at === 'number' ? a.started_at : null,
      ...(held.run_state === 'parked'
        ? {
            failure: failureProjection(a, {
              // 파킹 출구는 `↻` 재개가 아니라 같은 세션과의 대화다 (UI-nuwy
              // §3.2): 대화가 인계하면 Worker가 그 세션을 이어간다.
              resume_eligible: false,
              resume_reason: '확인 필요 — [이어하기]로 같은 세션과 대화합니다',
              confirmation: discard.confirmation,
              history: input.bead_timelines?.[bead_id]
            })
          }
        : {}),
      // 선행 대기는 `failure` 투영을 쓰지 않는다 (선행 대기 계층 §5.1): 실패
      // 팝오버가 묻는 것 — 실패 코드·착지 단계·재개 행 — 중 이 결말이 답할 수
      // 있는 질문이 하나도 없고, 정산은 시작되지도 않았다.
      ...(held.run_state === 'waiting' ? { wait: waitProjection(a) } : {}),
      ...(hold ? { hold } : {}),
      ...(retry ? { retry } : {}),
      can_pause: false,
      // The resume handler owns transcript fallback, so a provider-held
      // attempt keeps its exit even when the old record has no session id.
      can_resume: held.run_state === 'provider_hold'
    });
  }
  return map;
}

/**
 * The fields every 실행중 항목 carries whatever its state is. Extracted so the
 * running/paused/failed loop and the parked/retry_wait loop cannot end up
 * describing the same attempt with two different sets of facts.
 *
 * @param {any} a
 * @param {Record<string, any>} attempts
 * @param {'running'|'paused'|'failed'|'parked'|'retry_wait'|'waiting'|'provider_hold'} run_state
 * @param {any} [runner_catalog] - Unit prices; without it only a reported cost prices a leg.
 * @param {Record<string, any>} [attempt_summary]
 */
function liveAttemptFields(
  a,
  attempts,
  run_state,
  runner_catalog = null,
  attempt_summary = {}
) {
  return {
    attempt_id: typeof a.attempt_id === 'string' ? a.attempt_id : '',
    run_state,
    ...(a.continuity ? { continuity: a.continuity } : {}),
    ...humanResumeFields(a),
    ...(a.discord_delivery ? { discord_delivery: a.discord_delivery } : {}),
    last_event_at: typeof a.last_event_at === 'number' ? a.last_event_at : null,
    hub_handoff_accounts: a.hub_handoff_accounts,
    last_activity:
      a.last_activity && typeof a.last_activity === 'object'
        ? a.last_activity
        : null,
    legs: observedLegs(a, runner_catalog),
    runner: typeof a.runner === 'string' ? a.runner : null,
    model: typeof a.model === 'string' ? a.model : null,
    effort: typeof a.effort === 'string' ? a.effort : null,
    speed: typeof a.speed === 'string' ? a.speed : null,
    resumed_from: typeof a.resumed_from === 'string' ? a.resumed_from : null,
    continuation_mode:
      a.continuation_mode === 'session' || a.continuation_mode === 'fresh'
        ? a.continuation_mode
        : null,
    status: typeof a.status === 'string' ? a.status : null,
    // 세션 레인 attempt (UI-lbm5 §4.6): 칩·조작·진행 줄이 이 사실 하나를 읽는다.
    ...(a.exec === 'session' ? { exec: /** @type {const} */ ('session') } : {}),
    ...(run_state !== 'running'
      ? {}
      : a.session_unconfirmed || a.hub_unconfirmed
        ? { status_label: '세션 연결 확인 필요' }
        : a.runner === 'codex' && a.result_unconfirmed_notified
          ? { status_label: '결과 확인 필요' }
          : attempts[a.resumed_from]?.cause_detail?.recovery
            ? { status_label: '복구 중' }
            : {}),
    usage: Object.hasOwn(attempt_summary, a.bead_id)
      ? attempt_summary[a.bead_id].usage
      : sumAttemptUsage(attempts, a.bead_id, runner_catalog)
  };
}

/**
 * What the server offers a person to continue (UI-npf7), passed on unjudged.
 * Only a closed stop keeps why its resume did not start on the attempt; an
 * open one says it in `continuity.reason`.
 *
 * @param {any} source - An attempt summary, or a live row made from one.
 * @returns {{ human_resume?: import('./running-grid.js').HumanResume, resume_refused?: string }}
 */
function humanResumeFields({ human_resume, resume_refused }) {
  return human_resume
    ? {
        human_resume,
        ...(human_resume.window === 'closed' && resume_refused
          ? { resume_refused }
          : {})
      }
    : {};
}

/**
 * Merge external delegation rows with Codex native children and attach each
 * row's own display price. The shared usage projection separately includes the
 * same verified native values in the parent-child total.
 *
 * @param {any} source - Attempt or direct-session observation.
 * @param {any} catalog - Current runtime catalog.
 */
function observedLegs(source, catalog) {
  /** @type {any[]} */
  const rows = Array.isArray(source?.legs) ? source.legs.slice() : [];
  const projected_children =
    projectAttemptUsage(
      {
        ...source,
        attempt_id: source?.attempt_id || '__observed__',
        bead_id: '__observed__'
      },
      catalog
    )?.roles.subagent?.codex?.legs || [];
  for (const child of Array.isArray(source?.codex_children)
    ? source.codex_children
    : []) {
    const child_legs = projected_children.filter(
      (/** @type {any} */ leg) => leg.session_id === child.thread_id
    );
    /** @type {Record<string, number>} */
    const child_usage = {};
    for (const leg of child_legs) {
      for (const field of [
        ...SUM_FIELDS,
        'reasoning_output_tokens',
        'total_tokens'
      ]) {
        const value = /** @type {Record<string, any>} */ (leg.usage || {})[
          field
        ];
        if (Number.isFinite(value)) {
          child_usage[field] = (child_usage[field] || 0) + Number(value);
        }
      }
    }
    const priced = child_legs.filter((leg) => Number.isFinite(leg.price_usd));
    const price_basis = child_legs.some(
      (leg) => leg.price_basis === 'estimated'
    )
      ? 'estimated'
      : child_legs.some((leg) => leg.price_basis === 'computed')
        ? 'computed'
        : child_legs.some((leg) => leg.price_basis === 'reported')
          ? 'reported'
          : child_legs.some((leg) => leg.price_basis === 'none')
            ? 'none'
            : undefined;
    const name =
      typeof child.agent_path === 'string'
        ? child.agent_path.split('/').filter(Boolean).pop()
        : null;
    rows.push({
      label: [name || 'native child', child.model, child.effort]
        .filter(Boolean)
        .join(' · '),
      state:
        child.status === 'running'
          ? 'live'
          : child.status === 'done'
            ? 'done'
            : child.status === 'interrupted'
              ? 'interrupted'
              : 'failed',
      model: child.model ?? null,
      usage: child_legs.length > 0 ? child_usage : (child.usage ?? null),
      last_activity: child.last_activity,
      last_event_at: child.last_event_at,
      native: true,
      usage_included: child_legs.some((leg) => leg.included === true),
      ...(priced.length > 0
        ? {
            price_usd: priced.reduce(
              (total, leg) => total + Number(leg.price_usd),
              0
            )
          }
        : {}),
      ...(price_basis ? { price_basis } : {})
    });
  }
  return rows.map((/** @type {any} */ row) => {
    if (!row?.usage) {
      return row;
    }
    const normalized = {
      input_tokens: row.usage.input_tokens,
      cache_read_input_tokens:
        row.usage.cache_read_input_tokens ?? row.usage.cached_input_tokens,
      cache_creation_input_tokens:
        row.usage.cache_creation_input_tokens ??
        row.usage.cache_write_input_tokens,
      output_tokens: row.usage.output_tokens,
      reasoning_output_tokens: row.usage.reasoning_output_tokens,
      total_tokens: row.usage.total_tokens,
      total_cost_usd: row.usage.total_cost_usd
    };
    if (row.native) {
      return { ...row, usage: normalized };
    }
    const price = priceUsage(normalized, row.model, catalog);
    return {
      ...row,
      usage: normalized,
      price_usd: price.usd,
      price_basis: price.basis
    };
  });
}

/**
 * @param {any} observation - Current direct-session observation.
 * @param {any} catalog - Current runtime catalog.
 */
function directSessionUsage(observation, catalog) {
  if (!observation || typeof observation !== 'object') {
    return null;
  }
  return sumAttemptUsage(
    {
      direct: {
        attempt_id: `session:${observation.session_id || ''}`,
        bead_id: '__direct__',
        runner: observation.provider,
        model:
          observation.provider === 'codex' &&
          (!Array.isArray(observation.usage_legs) ||
            observation.usage_legs.length === 0)
            ? null
            : observation.model,
        usage: observation.usage,
        usage_segments: Array.isArray(observation.usage_legs)
          ? observation.usage_legs.filter(
              (/** @type {any} */ leg) => leg.role === 'orchestrator'
            )
          : [],
        usage_legs: Array.isArray(observation.usage_legs)
          ? observation.usage_legs.filter(
              (/** @type {any} */ leg) => leg.role !== 'orchestrator'
            )
          : [],
        codex_children:
          observation.provider === 'codex' &&
          Array.isArray(observation.delegations)
            ? observation.delegations
            : []
      }
    },
    '__direct__',
    catalog
  );
}

/**
 * The decision material of an attempt that ENDED without landing — a failure or
 * a park (UI-5ym8 §8). Both travel through the same projection because both
 * answer the same question ("무엇이 이 시도를 끝냈나"); only the badge and the
 * buttons differ, and those are the renderer's call.
 *
 * `summary` is hoisted out of `cause_detail` rather than left inside it: it is
 * the ONE line the parked tile body and the failure popover's first row both
 * read, and records written before §6 simply have none (fail-quiet).
 *
 * `timeline`/`log_path`/`log_expired`/`log_unreadable` come from the snapshot's `bead_timelines`
 * decoration (record-timeline-retention §9), NOT from anything the renderer
 * reads: ADR 14 makes this projection the only place a card's materials are
 * assembled. The events arrive oldest first and are turned around here, because
 * "무엇이 방금 일어났나" is the question the popover asks and the ordering
 * decision belongs to the one assembler rather than to each surface.
 *
 * @param {any} a
 * @param {{ resume_eligible: boolean, resume_reason: string|null, confirmation: 'merged'|'unmerged', history?: any }} ctx
 * @returns {import('./running-grid.js').FailureTile}
 */
function failureProjection(a, ctx) {
  const cause_detail =
    a.cause_detail && typeof a.cause_detail === 'object'
      ? a.cause_detail
      : null;
  return {
    ...(a.attempt_failure_resume_pending === true
      ? { attempt_failure_resume_pending: true }
      : {}),
    cause: typeof a.cause === 'string' ? a.cause : null,
    cause_detail,
    ...(ctx.history?.hub_stop_reason === 'no_result'
      ? { hub_stop_missing: true }
      : {}),
    ...(ctx.history?.recovery_launches
      ? { recovery_launches: ctx.history.recovery_launches }
      : {}),
    summary:
      a.restored_window === 'blocked'
        ? restoredWindowSentence(a.restored_window_reason)
        : cause_detail && typeof cause_detail.summary === 'string'
          ? cause_detail.summary
          : null,
    bead_id: typeof a.bead_id === 'string' ? a.bead_id : '',
    finished_at: typeof a.finished_at === 'number' ? a.finished_at : null,
    runner: typeof a.runner === 'string' ? a.runner : null,
    model: typeof a.model === 'string' ? a.model : null,
    effort: typeof a.effort === 'string' ? a.effort : null,
    observed_effort:
      typeof a.observed_effort === 'string' ? a.observed_effort : null,
    speed: typeof a.speed === 'string' ? a.speed : null,
    attempt_id: typeof a.attempt_id === 'string' ? a.attempt_id : '',
    usage: a.usage && typeof a.usage === 'object' ? a.usage : null,
    halted_auto_advance: a.halted_auto_advance === true,
    quickfix_lane: a.quickfix_lane === true,
    quickfix_landing:
      a.quickfix_landing && typeof a.quickfix_landing === 'object'
        ? a.quickfix_landing
        : null,
    retry: retryProjection(a),
    resume_eligible: ctx.resume_eligible,
    resume_reason: ctx.resume_reason,
    ...(typeof a.resume_refused === 'string' &&
    a.resume_refused.startsWith('route_changed:')
      ? {
          resume_refused_sentence: RESUME_REFUSALS.route_changed(
            routeChangeOf(a.resume_refused)
          )
        }
      : {}),
    // 이 자식이 어떤 재개 의미로 시작됐는지 (UI-qce9 §5.3): 팝오버의 원인
    // 문장이 '새 세션으로 대체'를 말해도 되는지가 여기서 갈린다. 그 선택이
    // 없는 기록에는 키를 만들지 않는다 (fail-quiet).
    ...(a.continuation_choice === 'prior_attempt'
      ? { continuation_choice: 'prior_attempt' }
      : {}),
    landed: quickFixLanded(a),
    confirmation: ctx.confirmation,
    ...timelineFields(ctx.history)
  };
}

/**
 * @param {string} resume_refused
 * @returns {{ prior_lane: string, current_route: string }|null}
 */
function routeChangeOf(resume_refused) {
  const [prior_lane, current_route] = resume_refused
    .slice('route_changed:'.length)
    .split('→');
  return prior_lane && current_route ? { prior_lane, current_route } : null;
}

/**
 * The §9 history material of one bead, folded into the failure/park projection.
 *
 * Every key is OMITTED when its material is missing rather than carried as an
 * empty value: the popover and the parked tile decide whether to draw a row by
 * asking whether the key is there, and an empty array would make them draw an
 * empty 이력 block for every bead whose timeline predates this spec.
 *
 * @param {any} history - One `bead_timelines` entry, or undefined.
 * @returns {{ timeline?: import('./running-grid.js').TimelineRow[], log_path?: string, log_expired?: boolean, log_unreadable?: boolean, incidents?: import('./running-grid.js').IncidentRow[], operation?: import('./running-grid.js').FailureOperation, recovery_line?: { summary: string, code?: string } }}
 */
function timelineFields(history) {
  if (!history || typeof history !== 'object') {
    return {};
  }
  const events = Array.isArray(history.events) ? history.events : [];
  /** @type {import('./running-grid.js').TimelineRow[]} */
  const rows = [];
  for (const event of events) {
    if (
      !event ||
      typeof event !== 'object' ||
      typeof event.summary !== 'string' ||
      event.summary.length === 0
    ) {
      continue;
    }
    rows.push({
      event_id: typeof event.event_id === 'string' ? event.event_id : '',
      kind: typeof event.kind === 'string' ? event.kind : '',
      summary: event.summary,
      at: typeof event.at === 'number' ? event.at : null
    });
  }
  rows.reverse();
  const log_path =
    typeof history.log_path === 'string' && history.log_path.length > 0
      ? history.log_path
      : null;
  const incidents = incidentRows(history.incidents);
  const operation = failureOperation(history.failure_operation);
  const recovery = history.failure_recovery;
  return {
    ...(rows.length > 0 ? { timeline: rows } : {}),
    ...(log_path === null ? {} : { log_path }),
    ...(history.log_expired === true ? { log_expired: true } : {}),
    ...(history.log_unreadable === true ? { log_unreadable: true } : {}),
    ...(incidents.length > 0 ? { incidents } : {}),
    ...(operation === null ? {} : { operation }),
    ...(recovery &&
    typeof recovery === 'object' &&
    typeof recovery.summary === 'string' &&
    recovery.summary.length > 0
      ? {
          recovery_line: {
            summary: recovery.summary,
            ...(typeof recovery.code === 'string' && recovery.code.length > 0
              ? { code: recovery.code }
              : {})
          }
        }
      : {})
  };
}

/**
 * The failed tile's 경위 lines as the server grouped and picked them
 * (UI-lx9o §4.2), kept oldest first: the server already chose the order.
 *
 * @param {unknown} lines
 * @returns {import('./running-grid.js').IncidentRow[]}
 */
function incidentRows(lines) {
  /** @type {import('./running-grid.js').IncidentRow[]} */
  const rows = [];
  for (const line of Array.isArray(lines) ? lines : []) {
    if (
      !line ||
      typeof line !== 'object' ||
      typeof line.summary !== 'string' ||
      line.summary.length === 0
    ) {
      continue;
    }
    rows.push({
      event_id: typeof line.event_id === 'string' ? line.event_id : '',
      kind: typeof line.kind === 'string' ? line.kind : '',
      summary: line.summary,
      at: typeof line.at === 'number' ? line.at : null,
      ...(line.failure === true ? { failure: true } : {})
    });
  }
  return rows;
}

/**
 * The failure incident's repo-operation facts (UI-lx9o §4.3); null when the
 * record has none, and each absent fact stays an absent key.
 *
 * @param {unknown} value
 * @returns {import('./running-grid.js').FailureOperation|null}
 */
function failureOperation(value) {
  if (!value || typeof value !== 'object') {
    return null;
  }
  const facts = /** @type {Record<string, unknown>} */ (value);
  const kind = facts.kind;
  if (kind !== 'deploy' && kind !== 'verify' && kind !== 'job') {
    return null;
  }
  return {
    kind,
    ...(Number.isInteger(facts.exit_code)
      ? { exit_code: /** @type {number} */ (facts.exit_code) }
      : {}),
    ...(typeof facts.summary === 'string' && facts.summary.length > 0
      ? { summary: facts.summary }
      : {}),
    ...(facts.retry_exhausted === true ? { retry_exhausted: true } : {}),
    ...(facts.retry_same_error === true ? { retry_same_error: true } : {})
  };
}

/**
 * Decision material for prerequisite and recovery waits. Recovery
 * retains the original cause without acquiring a failure projection.
 *
 * `blockers` is the server's proven list (§4.4), kept in its `{id, rig, status}`
 * shape so the 4a chip reads the same fact the settlement recorded. Records
 * written without it simply carry none (fail-quiet).
 *
 * @param {any} a
 * @returns {import('./running-grid.js').WaitTile}
 */
function waitProjection(a) {
  const cause_detail =
    a.cause_detail && typeof a.cause_detail === 'object'
      ? a.cause_detail
      : null;
  const raw = Array.isArray(cause_detail?.blockers)
    ? cause_detail.blockers
    : [];
  const recovery = cause_detail?.recovery;
  /** @type {Array<{ id: string, rig: string|null, status: string }>} */
  const blockers = [];
  for (const blocker of raw) {
    if (
      !blocker ||
      typeof blocker !== 'object' ||
      typeof blocker.id !== 'string' ||
      blocker.id.length === 0
    ) {
      continue;
    }
    blockers.push({
      id: blocker.id,
      rig: typeof blocker.rig === 'string' ? blocker.rig : null,
      status: typeof blocker.status === 'string' ? blocker.status : ''
    });
  }
  return {
    ...(recovery ? { cause: a.cause } : {}),
    ...(recovery
      ? {
          recovery: {
            classification: recovery.classification,
            disposition: recovery.disposition,
            reason: recovery.reason,
            no_progress: recovery.no_progress
              ? {
                  count: recovery.no_progress.count,
                  key: recovery.no_progress.key
                }
              : null,
            label: waitKindRow({ kind: 'recovery' })?.label || '',
            sentence:
              typeof cause_detail.summary === 'string' &&
              cause_detail.summary.trim()
                ? cause_detail.summary
                    .split(/\r?\n/, 1)[0]
                    .replace(/^.*?blocker:\s*/, '')
                    .trim()
                : recoveryWaitSentence(recovery.reason) || recovery.reason
          }
        }
      : {}),
    summary:
      cause_detail && typeof cause_detail.summary === 'string'
        ? cause_detail.summary
        : null,
    blockers,
    since: typeof a.finished_at === 'number' ? a.finished_at : null
  };
}

/**
 * Whether a paused attempt is waiting on provider recovery rather than a user.
 *
 * @param {any} attempt
 * @returns {boolean}
 */
function isProviderHoldAttempt(attempt) {
  return (
    attempt?.status === 'paused' &&
    typeof attempt.cause === 'string' &&
    attempt.cause.startsWith('provider_outage:')
  );
}

/**
 * Find the durable provider target bound to one attempt, under any runner, with
 * the runner whose hold names it: a session held by its delegated leaf's limit
 * waits on the leaf runner's target (UI-gggh §3.5), so the lookup scans every
 * runner's `attempt_ids`, and that target's account belongs to the leaf runner.
 *
 * @param {any} attempt
 * @param {unknown} provider_hold
 * @returns {{ runner: string, target: any }|null}
 */
function providerTargetOf(attempt, provider_hold) {
  for (const [runner, hold] of Object.entries(objectOf(provider_hold))) {
    if (!hold || !Array.isArray(hold.targets)) {
      continue;
    }
    const target = hold.targets.find(
      (/** @type {any} */ target) =>
        Array.isArray(target?.attempt_ids) &&
        target.attempt_ids.includes(attempt.attempt_id)
    );
    if (target) {
      return { runner, target };
    }
  }
  return null;
}

/**
 * Use only an unambiguous public number for each side of the switch.
 *
 * @param {Record<string, any>|null} attempt
 * @param {unknown} catalog
 */
function accountSwitchLabel(attempt, catalog) {
  const from = attempt?.account_switched_from;
  const runner = attempt?.runner;
  if (!from || !attempt || (runner !== 'codex' && runner !== 'claude')) {
    return '';
  }
  const to = attempt[runner + '_account'];
  if (!to || to === from) {
    return '';
  }
  const rows = objectOf(catalog)[runner];
  const name = runner === 'codex' ? 'Codex' : 'Claude';
  const label = name + ' 계정 전환';
  if (!Array.isArray(rows)) {
    return label;
  }
  const numbers = [from, to].map((key) => {
    const matches = rows.filter(
      (row) => (runner === 'codex' ? row?.key : row?.email) === key
    );
    return matches.length === 1 ? matches[0].number : null;
  });
  return numbers.every((n) => Number.isSafeInteger(n) && n > 0) &&
    numbers[0] !== numbers[1]
    ? `${label} · ${numbers[0]}번 → ${numbers[1]}번`
    : label;
}

/**
 * Name one account key the way every notice does (UI-32oq §4.3): the email,
 * widened by alias or plan, or the key itself when the runner's list is absent.
 *
 * @param {string} runner
 * @param {string} account
 * @param {unknown} account_catalog
 * @returns {string}
 */
function accountNameOf(runner, account, account_catalog) {
  const rows = objectOf(account_catalog)[runner];
  return accountDisplayName(
    Array.isArray(rows) ? rows : null,
    account,
    account
  );
}

/**
 * Read where this hold stands with automatic recovery. A pending receipt wins
 * because it is the live intent; a recorded refusal beats the cap because it
 * says what actually happened to the attempt's automatic resume. `disarmed`
 * comes only from what the server wrote — the renderer never re-judges the
 * cap from the lineage (UI-87gn §3.5).
 *
 * @param {any} attempt
 * @param {any} target
 * @param {string} last_error
 * @param {{ auto_resume_pending?: any[] }} input
 * @returns {'pending'|'disarmed'|`refused:${string}`|null}
 */
function providerAutoResumeState(attempt, target, last_error, input) {
  const pending = Array.isArray(input.auto_resume_pending)
    ? input.auto_resume_pending
    : [];
  if (
    pending.some(
      (/** @type {any} */ receipt) => receipt?.attempt_id === attempt.attempt_id
    )
  ) {
    return 'pending';
  }
  const refused = attempt.auto_resume_refused;
  if (typeof refused === 'string' && refused.length > 0) {
    return `refused:${refused}`;
  }
  return last_error.startsWith('auto_resume_disarmed:') ||
    target?.auto_switch === 'cap'
    ? 'disarmed'
    : null;
}

/** @type {ReadonlyArray<string>} */
const AUTO_RESUME_REFUSAL_KINDS = Object.freeze([
  'transient',
  'wait',
  'closed',
  'permanent'
]);

/**
 * The last automatic resume refusal of a provider-held attempt (2026-10-01
 * stall-reconcile D5), or null when the attempt carries no well-formed
 * `auto_resume_refusal` — a record refused before the field existed waits for
 * the server's first sweep to gain it, and keeps today's badge until then.
 *
 * @param {any} attempt
 * @returns {{ kind: 'transient'|'wait'|'closed'|'permanent', next_at: number|null, reason: string }|null}
 */
function autoResumeRefusalOf(attempt) {
  const record = attempt.auto_resume_refusal;
  if (
    !record ||
    typeof record !== 'object' ||
    !AUTO_RESUME_REFUSAL_KINDS.includes(record.kind)
  ) {
    return null;
  }
  return {
    kind: record.kind,
    next_at: typeof record.next_at === 'number' ? record.next_at : null,
    reason:
      typeof attempt.auto_resume_refused === 'string'
        ? attempt.auto_resume_refused
        : ''
  };
}

/**
 * Project one provider-held attempt from its attempt and queue gate records.
 *
 * @param {any} attempt
 * @param {{ provider_hold?: Record<string, any>, auto_resume_pending?: any[], account_catalog?: Record<string, any>, attempts: Record<string, any>, history?: any }} input
 * @returns {import('./running-grid.js').HoldTile}
 */
function providerHoldProjection(attempt, input) {
  const detail = attempt.cause.slice('provider_outage:'.length);
  const cause_detail =
    attempt.cause_detail && typeof attempt.cause_detail === 'object'
      ? attempt.cause_detail
      : null;
  const held = providerTargetOf(attempt, input.provider_hold);
  const target = held === null ? null : held.target;
  const model =
    typeof target?.model === 'string' && target.model.length > 0
      ? target.model
      : typeof attempt.model === 'string' && attempt.model.length > 0
        ? attempt.model
        : null;
  const account =
    typeof target?.account === 'string' && target.account.length > 0
      ? target.account
      : typeof attempt.claude_account === 'string' &&
          attempt.claude_account.length > 0
        ? attempt.claude_account
        : null;
  const last_error =
    typeof target?.last_error === 'string' ? target.last_error : '';
  const auto_resume = providerAutoResumeState(attempt, target, last_error, {
    auto_resume_pending: input.auto_resume_pending
  });
  const resets_at =
    typeof target?.resets_at === 'number'
      ? target.resets_at
      : typeof cause_detail?.resets_at === 'number'
        ? cause_detail.resets_at
        : null;
  const next_probe_at =
    typeof target?.next_probe_at === 'number' ? target.next_probe_at : null;
  // A target's account is named from the list of the runner whose hold names
  // it; the `claude_account` fallback is a Claude email (UI-32oq §4.3).
  const account_runner =
    held !== null &&
    typeof target?.account === 'string' &&
    target.account.length > 0
      ? held.runner
      : 'claude';
  // The tile's `account_alias` is the field the hold popup draws (`alias ||
  // account`), so it carries this shared display name — `email (alias)`, not
  // the bare alias — while `account` keeps the key.
  const account_name =
    account === null
      ? null
      : accountNameOf(account_runner, account, input.account_catalog);
  const credential_account =
    attempt.runner === 'claude' &&
    held?.runner === 'claude' &&
    detail === 'credential' &&
    target?.detail === 'credential' &&
    account !== null &&
    account === target.account &&
    account === attempt.claude_account
      ? account
      : null;
  const claude_accounts = objectOf(input.account_catalog).claude;
  const matched_rows =
    credential_account && Array.isArray(claude_accounts)
      ? claude_accounts.filter((row) => row?.email === credential_account)
      : [];
  const number = matched_rows.length === 1 ? matched_rows[0].number : null;
  const relogin =
    credential_account === null
      ? null
      : {
          summary: `${Number.isSafeInteger(number) && number > 0 ? `계정 ${number}` : account_name} 로그인 풀림 · 재로그인 필요`,
          account_key:
            Number.isSafeInteger(number) && number > 0
              ? credential_account
              : null
        };
  const history = timelineFields(input.history);
  // 활성 보류가 있으면 프로브가 판정하므로 배지는 지금 그대로다 (D5). 서버
  // sweep과 같은 술어 — 서 있는 보류가 이 attempt를 묶거나 그 러너 전체를
  // 막는가 — 를 읽는다. 보류는 서버 전역이라 다른 계정의 한도는 이 attempt의
  // 것이 아니다 (UI-3v1h §5.4).
  const runner_targets = objectOf(
    objectOf(input.provider_hold)[
      typeof attempt.runner === 'string' ? attempt.runner : ''
    ]
  ).targets;
  const runner_held =
    target !== null ||
    (Array.isArray(runner_targets) &&
      runner_targets.some(
        (/** @type {any} */ candidate) =>
          candidate && providerTargetScope(candidate) !== 'account'
      ));
  // A `no_progress` refusal is the cap, not a launch a probe could still
  // release (UI-87gn §3.5): another runner-wide hold does not resume this
  // attempt, so its action-required badge shows through `runner_held`.
  const auto_resume_refusal =
    runner_held && attempt.auto_resume_refused !== 'no_progress'
      ? null
      : autoResumeRefusalOf(attempt);
  return {
    kind:
      target?.kind === 'usage_limit' ||
      detail === 'usage_limit' ||
      detail === EARLY_PROVIDER_WAIT
        ? 'usage_limit'
        : 'outage',
    detail,
    ...(relogin ? { relogin } : {}),
    ...(typeof cause_detail?.message === 'string'
      ? { message: cause_detail.message }
      : {}),
    ...(typeof cause_detail?.summary === 'string'
      ? { summary: cause_detail.summary }
      : {}),
    ...(model || account
      ? {
          target: {
            ...(model ? { model } : {}),
            ...(account ? { account } : {}),
            ...(account_name ? { account_alias: account_name } : {})
          }
        }
      : {}),
    ...(resets_at === null ? {} : { resets_at }),
    ...(target?.auto_switch === 'none' &&
    typeof target.switch_ready_at === 'number'
      ? { switch_ready_at: target.switch_ready_at }
      : {}),
    ...(target?.auto_switch === 'none' &&
    typeof target.switch_ready_account === 'string'
      ? {
          switch_ready_account: accountNameOf(
            held === null ? 'claude' : held.runner,
            target.switch_ready_account,
            input.account_catalog
          )
        }
      : {}),
    ...(auto_resume === null ? {} : { auto_resume }),
    // `cap` is already what `auto_resume: 'disarmed'` says, so only the two
    // reasons no other field reports reach the popover (§8.3).
    ...(target?.auto_switch === 'none' || target?.auto_switch === 'disabled'
      ? { auto_switch: target.auto_switch }
      : {}),
    ...(next_probe_at === null ? {} : { next_probe_at }),
    ...(typeof attempt.live_preempt_last_skip?.at === 'number'
      ? { live_preempt_skipped_at: attempt.live_preempt_last_skip.at }
      : {}),
    ...(auto_resume_refusal ? { auto_resume_refusal } : {}),
    ...(history.log_path ? { log_path: history.log_path } : {})
  };
}

/**
 * The backoff facts of one attempt (UI-5ym8 §6), or null when it carries none.
 * A record written before §6 has no `retry` key at all, so the 재시도 대기 badge
 * and the popover's 이력 row simply do not render.
 *
 * @param {any} attempt
 * @returns {import('./running-grid.js').RetryTile|null}
 */
function retryProjection(attempt) {
  const retry =
    attempt && attempt.retry && typeof attempt.retry === 'object'
      ? attempt.retry
      : null;
  if (!retry) {
    return null;
  }
  return {
    cause: typeof retry.cause === 'string' ? retry.cause : null,
    attempts: typeof retry.attempts === 'number' ? retry.attempts : 0,
    max: typeof retry.max === 'number' ? retry.max : 0,
    next_at: typeof retry.next_at === 'number' ? retry.next_at : null,
    ...(retry.deferred_reason
      ? { deferred_reason: retry.deferred_reason }
      : {}),
    ...(retry.delivery_state
      ? {
          delivery_state: retry.delivery_state,
          delivery_reason: retry.delivery_reason
        }
      : {})
  };
}

/**
 * The waiting row's 게이트 재료 (UI-01wh §3.1) — 표시 전용 파생값.
 *
 * @typedef {Object} LaneGate
 * @property {'provider_outage'|'provider_usage'} kind - Provider gate blocking this row.
 * @property {string} label - 슬롯 4a 칩에 그대로 그려지는 한 줄.
 * @property {string} title - hover 툴팁이자 사유 팝업 본문의 첫 줄.
 * @property {number|null} since - Provider hold CAS timestamp.
 * @property {number|null} next_at - outage는 다음 프로브,
 * usage는 리셋 시각. 재료가 없으면 null이다.
 * @property {string|null} runner - provider 게이트일 때 그 보류의 러너 이름이고
 * `↻ 지금 프로브`의 op 인자다. 큐 게이트에는 없어 null이다.
 * @property {boolean} probe_ready - provider 게이트에 프로브 대상 target이 하나
 * 이상 있는가 (UI-o5ll §3.4) — 서버의 `probe_ineligible`과 같은 술어다.
 * @property {string[]} lines - `chip-popover`가 그대로 그리는 문장들이고 마지막
 * 항목은 언제나 출구 안내다.
 */

/**
 * Which rows one provider target blocks — the server gate's scope rule
 * (UI-3v1h §5.1, `provider-holds.js providerTargetScope`): `usage_limit` and a
 * `credential` outage naming its account block that account, any other outage
 * the whole runner, and an account-less `usage_limit` is `unresolved`.
 *
 * @param {any} target
 * @returns {'account'|'runner'|'unresolved'}
 */
function providerTargetScope(target) {
  if (target.kind === 'usage_limit') {
    return typeof target.account === 'string' ? 'account' : 'unresolved';
  }
  return target.detail === 'credential' && typeof target.account === 'string'
    ? 'account'
    : 'runner';
}

/**
 * The provider gate standing against ONE row's resolved runner and account
 * (§3.1). A runner-scoped outage blocks the whole runner; an account-scoped
 * target (`usage_limit`, a `credential` outage with its account) blocks only
 * its account, and an unresolvable account draws nothing — the server's
 * admission is the truth and this chip only states it in advance, so it may
 * only err by saying less.
 * Account switching may choose another account at launch, so only admission
 * records can assert an account usage gate when a nonempty switch policy stands.
 *
 * @param {string|null} runner - 이 행이 launch될 러너 이름, 못 도출하면 null.
 * @param {string|null} account - 이 행이 쓸 계정 email, 모르면 null.
 * @param {Record<string, any>} provider_hold
 * @param {Record<string, any>} account_catalog
 * @param {Record<string, any>} provider_limit_policy
 * @returns {LaneGate|null}
 */
function providerGate(
  runner,
  account,
  provider_hold,
  account_catalog,
  provider_limit_policy
) {
  if (runner === null) {
    return null;
  }
  const entry = objectOf(objectOf(provider_hold)[runner]);
  const targets = Array.isArray(entry.targets) ? entry.targets : [];
  const policy = objectOf(provider_limit_policy[runner]);
  const switches =
    policy.mode === 'switch' &&
    Array.isArray(policy.accounts) &&
    policy.accounts.length > 0;
  const outage = targets.find(
    (/** @type {any} */ target) =>
      target &&
      target.kind === 'outage' &&
      providerTargetScope(target) === 'runner'
  );
  const scoped = outage
    ? null
    : targets.find(
        (/** @type {any} */ target) =>
          target &&
          (target.kind === 'usage_limit' || target.kind === 'outage') &&
          !(
            switches &&
            target.kind === 'usage_limit' &&
            providerTargetScope(target) === 'account'
          ) &&
          (providerTargetScope(target) === 'unresolved' ||
            (account !== null && target.account === account))
      );
  const target = outage || scoped || null;
  if (!target) {
    return null;
  }
  return providerGateOf(runner, entry, target, account_catalog);
}

/**
 * Compose one provider gate from the hold entry and the ONE target standing
 * against this row. 두 재료 경로(자체 판정 `providerGate`와 서버 기록
 * `providerGateFromRecord`)가 같은 문장을 말하도록 라벨·팝업 줄을 한 자리에서
 * 만든다 — 칩 라벨은 타일 배지와 같은 `providerHoldBadgeText`다.
 *
 * @param {string} runner - `provider_hold`의 키이자 프로브 op의 인자다.
 * @param {Record<string, any>} entry - `provider_hold[runner]` 레코드.
 * @param {any} target - 이 행을 막는 하나, kind는 outage 또는 usage_limit이다.
 * @param {Record<string, any>} account_catalog
 * @param {string[]} [extra_lines] - 출구 문장 바로 앞에 덧붙는 lines 항목들.
 * @returns {LaneGate}
 */
function providerGateOf(runner, entry, target, account_catalog, extra_lines) {
  const targets = Array.isArray(entry.targets) ? entry.targets : [];
  const outage = target.kind === 'outage';
  const target_account =
    typeof target.account === 'string' ? target.account : null;
  // The shared display name (UI-32oq §4.3); the key stays in `account`.
  const account_name =
    target_account === null
      ? null
      : accountNameOf(runner, target_account, account_catalog);
  const tile = {
    kind: outage ? 'outage' : 'usage_limit',
    ...(typeof target.resets_at === 'number'
      ? { resets_at: target.resets_at }
      : {}),
    ...(typeof target.switch_ready_at === 'number'
      ? { switch_ready_at: target.switch_ready_at }
      : {}),
    ...(typeof target.next_probe_at === 'number'
      ? { next_probe_at: target.next_probe_at }
      : {}),
    target: {
      ...(typeof target.model === 'string' ? { model: target.model } : {}),
      ...(target_account ? { account: target_account } : {}),
      ...(account_name ? { account_alias: account_name } : {})
    },
    ...(typeof target.auto_switch === 'string'
      ? { auto_switch: target.auto_switch }
      : {})
  };
  const label = providerHoldBadgeText(
    /** @type {import('./running-grid.js').HoldTile} */ (
      /** @type {unknown} */ (tile)
    )
  );
  const who = [target.model, account_name]
    .filter((value) => typeof value === 'string' && value.length > 0)
    .join(' · ');
  const last_error =
    typeof target.last_error === 'string' && target.last_error.length > 0
      ? target.last_error
      : typeof target.detail === 'string' && target.detail.length > 0
        ? target.detail
        : null;
  const when = outage
    ? formatClockLocal(target.next_probe_at)
    : formatClockLocal(target.resets_at);
  const auto_switch = autoSwitchText(target.auto_switch, {
    switch_ready_at: target.switch_ready_at,
    switch_ready_account:
      typeof target.switch_ready_account === 'string'
        ? accountNameOf(runner, target.switch_ready_account, account_catalog)
        : target.switch_ready_account
  });
  // 보류가 선 시각은 러너 단위 레코드의 것이다 — target별 시각은 따로 없다.
  const since_clock = formatClockLocal(entry.since);
  // `account:null`인 usage_limit은 프로브를 예약하지 않으므로 (공급자 스펙 §6 F3)
  // 자동 해제가 없다 — 출구 문장이 그 사실 하나로 갈린다.
  const probeless = !outage && target_account === null;
  return {
    kind: outage ? 'provider_outage' : 'provider_usage',
    label,
    // 툴팁과 팝업 첫 줄은 같은 문장이다 (§3.2) — 칩 문구가 그 원인 문장이다.
    title: label,
    since: typeof entry.since === 'number' ? entry.since : null,
    runner,
    // 서버가 프로브를 예약하지 않는 target(`usage_limit` && `account === null`,
    // 공급자 스펙 §6 F3)뿐이면 누를 수 없는 버튼이므로 false다.
    probe_ready: targets.some(
      (/** @type {any} */ candidate) =>
        candidate &&
        !(
          candidate.kind === 'usage_limit' &&
          typeof candidate.account !== 'string'
        )
    ),
    next_at: outage
      ? typeof target.next_probe_at === 'number'
        ? target.next_probe_at
        : null
      : providerReadyAt(target),
    lines: [
      label,
      ...(since_clock ? [`시작 ${since_clock}`] : []),
      ...(who ? [who] : []),
      ...(last_error ? [last_error] : []),
      ...(when ? [`${outage ? '다음 프로브' : '리셋'} ${when}`] : []),
      ...(auto_switch ? [auto_switch] : []),
      ...(Array.isArray(extra_lines) ? extra_lines : []),
      probeless
        ? '출구: [지금 시작](이 행만, 게이트 무시) — 이 target은 프로브가 없고, 묶인 attempt의 ⋯ 다른 작업에서 [Worker에 작업 재개 요청]을 선택하면 지운다(§6 F3)'
        : '출구: [지금 시작](이 행만, 게이트 무시) — target은 프로브 성공 시 자동 해제'
    ]
  };
}

/**
 * The provider gate the SERVER already decided for this row (§3.3). The
 * admission record beats the front-end prediction: the dispatch pass read the
 * same three-layer ladder and actually turned this row away, so a disagreement
 * (catalog failure, lookup lag) is the prediction being wrong.
 *
 * `null` when there is no such record, when that runner's hold is gone, or when
 * the record no longer describes this row — the caller then predicts with
 * `providerGate`.
 *
 * @param {Record<string, any>} record - 이 bead의 admission 기록, 없으면 빈 객체.
 * @param {string|null} runner - 이 행이 지금 해석하는 러너, 못 도출하면 null.
 * @param {string|null} account - 이 행이 지금 해석하는 계정, 없으면 null.
 * @param {string|null} declared - 핀·저장소 기본이 정한 계정, 둘 다 없으면 null.
 * @param {Record<string, any>} provider_hold
 * @param {Record<string, any>} account_catalog
 * @returns {LaneGate|null}
 */
function providerGateFromRecord(
  record,
  runner,
  account,
  declared,
  provider_hold,
  account_catalog
) {
  if (runner === null || objectOf(record).reason !== 'provider_gate') {
    return null;
  }
  const gate = objectOf(objectOf(record).gate);
  const outage = gate.kind === 'outage';
  // 기록은 자기 러너의 행에만 유효하다: 러너를 바꾼 뒤 자동 진행이 꺼져 서버가
  // 다시 판정하지 못한 행에 옛 러너의 칩을 달면 없는 사실을 말하는 것이 된다.
  if (gate.runner !== runner || (!outage && gate.kind !== 'usage_limit')) {
    return null;
  }
  const unresolved = gate.unresolved === true;
  const gate_account = typeof gate.account === 'string' ? gate.account : null;
  // 러너 전체 `outage`는 계정과 무관하게 러너 전체를 막으므로 언제나 유효하다.
  // 계정 단위 target(`usage_limit`, 계정을 가진 `credential` outage)은
  // "이 행이 지금 해석하는 계정이 기록과 같다"가 유효 조건이다.
  //
  // 미해석 기록의 유효 조건은 `resolvedAccountOf`가 아니라 **선언 두 층**이
  // 비어 있는가다 (impl review r1). 서버가 미해석을 기록하는 이유에는 카탈로그
  // 조회 실패가 있고, 그때 프론트 스냅샷에는 활성 계정이 그대로 남아 두 층이
  // 어긋난다 — 해석값으로 판정하면 서버가 막은 행에서 칩과 두 출구가 모두
  // 사라진다(§2가 금지하는 상태). 선언 두 층은 서버와 프론트가 같은 스냅샷 값을
  // 읽으므로 거기서 어긋나야 비로소 진짜 설정 변경이고, 활성 로그인 층만으로
  // 설명되는 차이는 조회 시차라서 §3.3대로 기록이 이긴다.
  //
  // 범위는 서버 게이트와 같은 `providerTargetScope`가 정한다 (UI-3v1h §5.1).
  // 러너 전체 outage가 서 있으면 그것이 먼저다 — 어느 행이든 막는다.
  const entry = objectOf(objectOf(provider_hold)[runner]);
  const targets = Array.isArray(entry.targets) ? entry.targets : [];
  const runner_wide = outage
    ? targets.find(
        (/** @type {any} */ candidate) =>
          candidate &&
          candidate.kind === 'outage' &&
          providerTargetScope(candidate) === 'runner'
      )
    : undefined;
  const stands = runner_wide
    ? true
    : unresolved
      ? declared === null
      : gate_account !== null && account === gate_account;
  if (!stands) {
    return null;
  }
  const target =
    runner_wide ||
    targets.find((/** @type {any} */ candidate) => {
      if (
        !candidate ||
        candidate.kind !== (outage ? 'outage' : 'usage_limit')
      ) {
        return false;
      }
      return (
        providerTargetScope(candidate) !== 'runner' &&
        (unresolved || candidate.account === gate_account)
      );
    });
  // hold가 이미 풀렸거나 그 target이 사라진 기록은 그릴 재료가 없다 (fail-quiet,
  // 서버 정리와 겹치는 방어다).
  if (!target) {
    return null;
  }
  return providerGateOf(
    runner,
    entry,
    target,
    account_catalog,
    unresolved
      ? [
          // 카탈로그 조회 실패로도 미해석이 되므로 "계정이 없다"고 단정하지
          // 않는다 — 서버가 정하지 못했다는 사실만 말한다 (impl review r1).
          `계정: 미해석 — 서버가 핀·저장소 기본·활성 로그인 어디에서도 ${runner} 계정을 정하지 못함`
        ]
      : []
  );
}

/**
 * The account this row DECLARES — the two layers a person wrote down: the bead
 * pin, then the repo default. `null` when neither says anything, which is the
 * state where the third layer (the machine's active login) decides.
 *
 * Kept apart from {@link resolvedAccountOf} because the two layers are the
 * deterministic ones: the server reads the same snapshot values, so a
 * disagreement HERE is a real settings change, while a disagreement that only
 * the catalog layer can explain is a stale or failed lookup on one side.
 *
 * @param {Record<string, any>} metadata
 * @param {string} runner
 * @param {Record<string, any>} [workspace_defaults]
 * @returns {string|null}
 */
function declaredAccountOf(metadata, runner, workspace_defaults) {
  const pin = metadata[`${runner}_account`];
  if (typeof pin === 'string' && pin.length > 0) {
    return pin;
  }
  // 저장소 기본 계정은 핀과 같은 값 공간이다 (`workspace-accounts.js` — Claude는
  // 이메일, Codex는 durable key). 서버가 못 읽었거나 선언이 없으면 이 층은
  // 스냅샷에 실리지 않고, 판정은 예전처럼 활성 계정으로 떨어진다.
  const workspace_default = objectOf(workspace_defaults)[`${runner}_account`];
  if (typeof workspace_default === 'string' && workspace_default.length > 0) {
    return workspace_default;
  }
  return null;
}

/**
 * The account this row would launch on: its own pin first, then the repo's
 * default account, then the machine's active login for that runner. `null` when
 * none of the three says anything — the caller then draws no usage-limit gate
 * (fail-quiet).
 *
 * The middle layer is the one the server reads at launch
 * (`scheduler.js effectiveAccount`, `workspace_default`), so leaving it out
 * drew the limit chip against an account the launch would never have spent.
 *
 * @param {Record<string, any>} metadata
 * @param {string} runner
 * @param {Record<string, any>} account_catalog
 * @param {Record<string, any>} [workspace_defaults]
 * @returns {string|null}
 */
function resolvedAccountOf(
  metadata,
  runner,
  account_catalog,
  workspace_defaults
) {
  const declared = declaredAccountOf(metadata, runner, workspace_defaults);
  if (declared !== null) {
    return declared;
  }
  const rows = objectOf(account_catalog)[runner];
  if (!Array.isArray(rows)) {
    return null;
  }
  // 스냅샷의 계정 행은 `active`로 지금 로그인된 계정을 표시한다 (worker-handlers
  // 가 `active_key`로 찍는다). 핀이 없는 launch가 쓰는 계정이 그것이다. 계정의
  // 정체성은 target과 같은 값이어야 한다 — Claude는 이메일, Codex는 durable key.
  const active = rows.find((/** @type {any} */ row) => row?.active === true);
  if (!active) {
    return null;
  }
  const identity = runner === 'codex' ? active.key : active.email;
  return typeof identity === 'string' && identity.length > 0 ? identity : null;
}

/**
 * Attempt statuses that keep a bead in the 실행중 레인 WITHOUT it running
 * (UI-5ym8 §6). `parked` waits for a person's decision and `retry_wait` waits
 * for the backoff clock; neither is a failure, so neither halts the queue, and
 * neither occupies a slot — but both need a tile, because the tile is the only
 * place the 재시도·폐기 actions exist.
 *
 * `waiting` joins them (선행 대기 계층 §5.1): the session refused to start on an
 * unmet prerequisite, so nothing is running and nothing failed. It differs from
 * the other two in having no exit of its own — the blocker closing brings the
 * bead back as an ordinary candidate — but it still needs a tile, because
 * otherwise the bead vanishes from the board while it waits.
 *
 * `superseded` is deliberately NOT here: it records an attempt that a later
 * retry replaced, so it is history and leaves the grid the way a dismissed
 * failure does.
 *
 * @type {Set<string>}
 */
const HELD_STATUSES = new Set(['parked', 'retry_wait', 'waiting']);

/**
 * The parked/retry_wait attempts of one repo, folded onto their beads.
 *
 * The admission rules mirror the unhandled-failure ones exactly (last
 * implementation attempt · not dismissed · not resolved by a done entry), so a
 * park a person already cleared does not come back as a card.
 *
 * @param {Record<string, any>} attempts
 * @param {Map<string, number>} done_at_by_bead
 * @returns {Map<string, { attempt: any, run_state: 'parked'|'retry_wait'|'waiting'|'provider_hold' }>}
 */
function heldAttemptStates(attempts, done_at_by_bead) {
  const values = /** @type {any[]} */ (Object.values(attempts || {}));
  /** @type {Set<string>} */
  const resumed_from_ids = new Set(
    values
      .map((attempt) => attempt?.resumed_from)
      .filter((attempt_id) => typeof attempt_id === 'string')
  );
  const last_impl_by_bead = latestImplementationAttempts(attempts);
  /** @type {Map<string, { attempt: any, run_state: 'parked'|'retry_wait'|'waiting'|'provider_hold' }>} */
  const held = new Map();
  for (const a of values) {
    const provider_hold = isProviderHoldAttempt(a);
    if (
      !a ||
      typeof a.bead_id !== 'string' ||
      a.bead_id.length === 0 ||
      !isImplementationAttempt(a) ||
      (!HELD_STATUSES.has(a.status) && !provider_hold) ||
      last_impl_by_bead.get(a.bead_id) !== a ||
      typeof a.dismissed_at === 'number' ||
      (provider_hold && resumed_from_ids.has(a.attempt_id))
    ) {
      continue;
    }
    const done_at = done_at_by_bead.get(a.bead_id);
    if (
      typeof done_at === 'number' &&
      done_at > 0 &&
      typeof a.finished_at === 'number' &&
      done_at >= a.finished_at
    ) {
      continue;
    }
    held.set(a.bead_id, {
      attempt: a,
      run_state: provider_hold
        ? 'provider_hold'
        : a.status === 'waiting' &&
            a.cause === 'base_moved' &&
            !a.cause_detail?.recovery &&
            typeof a.retry?.next_at === 'number'
          ? 'retry_wait'
          : a.status
    });
  }
  return held;
}

/**
 * The `⏏ 내려옴` chip material of one bead (2026-10-01 stall-reconcile D8):
 * the server projects `withdrawn_beads[bead_id]` while the bead's latest
 * implementation attempt is a withdrawn one and drops it on a new attempt or a
 * discard. Only candidate cards and waiting rows read it — a closed bead never
 * stands there. Each fact is kept or nulled on its own, so a thin entry still
 * draws the chip; the worktree path survives only while the server finds the
 * directory.
 *
 * @param {Record<string, any>} withdrawn_beads
 * @param {string} bead_id
 * @returns {{ withdrawn?: import('./lanes.js').WithdrawnMark }}
 */
function withdrawnFields(withdrawn_beads, bead_id) {
  const entry = withdrawn_beads[bead_id];
  if (!entry || typeof entry !== 'object') {
    return {};
  }
  /**
   * @param {unknown} value
   * @returns {string|null}
   */
  const text = (value) =>
    typeof value === 'string' && value.length > 0 ? value : null;
  return {
    withdrawn: {
      at: typeof entry.at === 'number' ? entry.at : null,
      from_status: text(entry.from_status),
      from_cause: text(entry.from_cause),
      worktree_path:
        entry.worktree_present === true ? text(entry.worktree_path) : null,
      branch: text(entry.branch),
      has_session: entry.has_session === true
    }
  };
}

/**
 * Keep an active discard reachable after the withdrawn attempt is finalized.
 *
 * @param {Record<string, any>} withdrawn_beads
 * @param {Record<string, any>} operations
 * @param {string} bead_id
 * @returns {Pick<LaneItem, 'discard'>}
 */
function withdrawnDiscardFields(withdrawn_beads, operations, bead_id) {
  const attempt_id = withdrawn_beads[bead_id]?.attempt_id;
  const discard = discardProjection(operations, bead_id, { attempt_id });
  return discard.attempt_id || discard.operation ? { discard } : {};
}

/**
 * The ⛔ chip an admission record renders as.
 *
 * @param {Record<string, any>} admission
 * @param {string} bead_id
 * @param {number} now - The reference clock of the record time tail.
 * @returns {string}
 */
function admissionBadge(admission, bead_id, now) {
  const record = admission[bead_id];
  if (!record) {
    return '';
  }
  // 유일한 비-차단 관측이다 (UI-dlim §3.4): 그 bead는 admit돼 실행되므로 ⛔
  // 거절 표시를 달아서는 안 되고, 디스패치가 세션에 요구하는 세션 내 재리뷰를
  // 알릴 뿐이다.
  if (record.stale === true) {
    return '';
  }
  const reason = typeof record.reason === 'string' ? record.reason : '';
  if (reason === 'prior_window_active') {
    return record.window
      ? ['이전 창 정리 대기', ...priorWindowDelayLines(record.window)].join(
          ' · '
        )
      : '이전 창 정리 대기';
  }
  // 유예는 거절이 아니라 곧 스스로 풀리는 진단이므로 `⛔` danger 뱃지를 달지
  // 않는다 (UI-q1tg §3.3). 표시는 남은 초를 세는 `⏳` 칩이 소유하고 그 판정은 이
  // 레코드가 아니라 `added_at`이므로, 만료된 레코드가 남아도 행에 `0초`가 서지
  // 않는다.
  if (reason === 'grace_period' || reason === 'cpu_wait') {
    return '';
  }
  // 직렬 레인 선두가 아니라는 거절도 뱃지를 만들지 않는다 (직렬 레인 순서 고정
  // 스펙 §8.3): 행의 순번이 이미 말하는 사실이라 `⛔ serial_lane_not_head` 원문을
  // 그리면 순번을 두 번 말하는 것이 된다.
  if (reason === 'serial_lane_not_head') {
    return '';
  }
  // 공급자 게이트 거절은 슬롯 4a 게이트 칩 한 층에만 선다 (UI-1l3a §3.3, ADR
  // UI-3pu9의 UI-8gem 승계 조항): 같은 사실을 배지로 한 번 더 말하면 행이 두 번
  // 막힌 것처럼 읽히고, 출구(`↻ 지금 프로브`·`[지금 시작]`)는 칩이 소유한다.
  if (reason === 'provider_gate') {
    return '';
  }
  // 선행 대기도 뱃지를 만들지 않는다 (UI-0bvr §4.1): 같은 admission 기록을
  // 서버의 `prerequisite` 사유가 이미 읽어 슬롯 1 대기 판정 배지를 세우므로, 이
  // 투영까지 그리면 한 카드가 같은 사실을 두 번 말한다. 빈 문자열이어야 하고
  // 갈래 삭제여서는 안 된다 — 지우면 아래 `⛔ prerequisite_unmet`으로 떨어진다.
  if (reason === 'prerequisite_unmet') {
    return '';
  }
  // 일시 사유는 기록 시각을 함께 보인다 (2026-10-01 stall-reconcile D4): 서버가
  // 다음 bd 읽기 성공에 지우지만, 그 전까지는 언제의 사정인지가 읽혀야 한다.
  // 분류표는 서버 한 곳이 소유한다. 시각이 없는 기록은 지금 그대로다.
  if (TRANSIENT_ADMISSION_REASONS.includes(reason)) {
    const clock = formatClockLocal(record.at, now);
    return clock ? `⛔ ${reason} · ${clock}` : `⛔ ${reason}`;
  }
  // Worker 자신의 선점은 스스로 풀리므로, 이 거절이 남는 이슈는 사람이나 다른
  // 세션이 맡은 것이다 (UI-rh8q).
  if (reason === 'not_ready:in_progress') {
    return '⛔ 다른 담당이 진행 중';
  }
  const sep = reason.indexOf(':');
  if (sep > 0 && sep < reason.length - 1) {
    return `⛔ ${reason.slice(0, sep)} (${reason.slice(sep + 1)})`;
  }
  return `⛔ ${reason}`;
}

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
 * @param {unknown} root_dir
 * @returns {string|undefined}
 */
function workspaceNameFromRoot(root_dir) {
  if (typeof root_dir !== 'string' || root_dir.length === 0) {
    return undefined;
  }
  const trimmed = root_dir.replace(/\/+$/, '');
  const cut = trimmed.lastIndexOf('/');
  const name = trimmed.slice(cut + 1);
  return name.length > 0 ? name : undefined;
}

/**
 * Resolve effective candidate and waiting-row settings with per-axis pin marks.
 *
 * @param {Record<string, any>} state - The repo's `workspaces_state` row.
 * @param {Record<string, string>|null|undefined} exec_pins
 * @param {string|null} route
 * @returns {import('./lanes.js').LaneExecChips|null}
 */
function execChipsFor(state, exec_pins, route) {
  const execution_defaults = state.execution_defaults;
  const runner_catalog = state.runner_catalog;
  const session_defaults = execGlobalValues(state);
  if (!execution_defaults || !runner_catalog) {
    return null;
  }
  /**
   * @param {string|null} controller_runtime
   */
  const resolve = (controller_runtime) =>
    resolveExecutionSettings({
      pin: exec_pins,
      global: session_defaults,
      execution_defaults,
      runner_catalog,
      route,
      controller_runtime
    });
  /** @type {Record<string, import('../../utils/execution-defaults.js').ExecutionValue>} */
  let rows;
  /** @type {string|null} */
  let controller_runtime;
  try {
    rows = resolve(null);
    controller_runtime = modelRunnerOf(
      runner_catalog,
      rows.orchestration_model.value ?? ''
    );
    if (controller_runtime !== null) {
      rows = resolve(controller_runtime);
    }
  } catch {
    return null;
  }
  /**
   * @param {import('../../utils/exec-settings-chip.js').ExecChip|null} chip
   * @param {string[]} keys
   * @returns {import('./lanes.js').LaneExecChip|null}
   */
  const markPin = (chip, keys) => {
    if (!chip) {
      return null;
    }
    const pinned = keys.some((key) => rows[key].source === 'pin');
    return {
      ...chip,
      pinned,
      title: chip.title + (pinned ? '\n이슈 핀 — 레포 기본값과 다름' : '')
    };
  };
  const orchestration = markPin(formatOrchestrationChip(rows, runner_catalog), [
    'orchestration_model',
    'orchestration_effort',
    'orchestration_speed'
  ]);
  const worker = markPin(formatWorkerChip(rows, controller_runtime), [
    'impl_dispatch',
    'impl_runtime',
    'impl_model',
    'impl_effort',
    'impl_speed'
  ]);
  return orchestration || worker ? { orchestration, worker } : null;
}

/**
 * The `🔓 <ID>` 칩 한 벌 (UI-d13v §5.3, 상한 제거는 UI-8x90 §4.2). 7일 창은
 * {@link releasedChip}이 닫고, 여기서는 `closed_at` desc 정렬만 정한다 — 칩 수를
 * 제한하는 것은 그 창 하나뿐이다. 재료가 없거나 전부 창 밖이면 `null`이다
 * (fail-quiet).
 *
 * @param {string} bead_id
 * @param {any} release_info
 * @param {number} now
 * @returns {import('./lanes.js').ReleasedChip[]|null}
 */
export function releasedChipsFor(bead_id, release_info, now) {
  const released_by =
    release_info &&
    typeof release_info === 'object' &&
    Array.isArray(release_info.released_by)
      ? release_info.released_by
      : [];
  const ordered = released_by
    .filter(
      (/** @type {any} */ entry) =>
        entry && typeof entry === 'object' && typeof entry.id === 'string'
    )
    .slice()
    .sort(
      (/** @type {any} */ a, /** @type {any} */ b) =>
        (typeof b.closed_at === 'number' ? b.closed_at : 0) -
        (typeof a.closed_at === 'number' ? a.closed_at : 0)
    );
  /** @type {import('./lanes.js').ReleasedChip[]} */
  const chips = [];
  for (const entry of ordered) {
    const workspace_name =
      typeof entry.workspace_name === 'string' &&
      entry.workspace_name.length > 0
        ? entry.workspace_name
        : workspaceNameFromRoot(entry.root_dir);
    const chip = releasedChip(
      bead_id,
      { ...entry, ...(workspace_name ? { workspace_name } : {}) },
      now
    );
    if (chip) {
      chips.push(chip);
    }
  }
  return chips.length === 0 ? null : chips;
}

/**
 * The base-exception badge text for one attempt, or null when there is no
 * exception to report (UI-j6wa §3).
 *
 * Both unknowns are fail-quiet rather than alarming: a `declared_base` of null
 * means the server could not read the declaration, and a legacy attempt carries
 * no `target_base` at all. Comparing against either would badge on ignorance,
 * and this badge only ever means "this attempt targets something else".
 *
 * @param {string|null|undefined} declared_base
 * @param {string|null|undefined} target_base
 * @returns {string|null}
 */
export function baseException(declared_base, target_base) {
  if (typeof declared_base !== 'string' || declared_base.length === 0) {
    return null;
  }
  if (typeof target_base !== 'string' || target_base.length === 0) {
    return null;
  }
  return target_base === declared_base ? null : `→ ${target_base}`;
}

/**
 * The three workflow routes an execution resolution accepts
 * (worker-card-exec-chips §2.2). Anything else — an unknown string, a missing
 * key — resolves as no route.
 *
 * @type {ReadonlySet<string>}
 */
const WORKFLOW_ROUTES = new Set(['quick_fix', 'spec_backed', 'full_plan']);

/**
 * @param {unknown} value
 * @returns {value is string}
 */
function isWorkflowRoute(value) {
  return typeof value === 'string' && WORKFLOW_ROUTES.has(value);
}

/**
 * The 전역 실행 값 layer of a repo: the workspace's session defaults with the
 * snapshot's orchestration triple on top (Worker `exec_global_values`).
 *
 * @param {Record<string, any>} state - The repo's `workspaces_state` row.
 * @returns {Record<string, any>}
 */
function execGlobalValues(state) {
  /** @type {Record<string, any>} */
  const values = { ...objectOf(state.session_defaults) };
  for (const key of [
    'orchestration_model',
    'orchestration_effort',
    'orchestration_speed',
    // The route-scoped triple travels in the same layer; the resolver reads it
    // only for a `route=quick_fix` bead, so a general bead is unaffected.
    'quick_fix_orchestration_model',
    'quick_fix_orchestration_effort',
    'quick_fix_orchestration_speed'
  ]) {
    const value = state[key];
    if (typeof value === 'string') {
      values[key] = value;
    }
  }
  return values;
}

/**
 * The 실행 중 타일의 worker(구현 위임) 칩 (Worker `attemptExecChips`,
 * worker-card-exec-chips §2.2). 그 attempt가 **기록한** runner가
 * `impl_runtime: inherit`이 따를 controller이므로, 후보·대기 행처럼
 * orchestration 모델에서 controller를 되유추하지 않고 그 값을 그대로 쓴다.
 * 오버레이가 이 bead의 metadata를 모르면(구독 열 밖·Monitor 스냅샷) 칩이
 * 서지 않는다 — 틀린 칩보다 없는 칩.
 *
 * @param {Record<string, any>} state - The repo's `workspaces_state` row.
 * @param {Record<string, any>|null|undefined} overlay - The bead's `bead_overlay` entry.
 * @param {string|null} controller_runtime - The attempt's own runner.
 * @returns {import('../../utils/exec-settings-chip.js').ExecChip|null}
 */
function attemptWorkerChip(state, overlay, controller_runtime) {
  if (!overlay || !Object.hasOwn(overlay, 'metadata')) {
    return null;
  }
  const metadata = objectOf(overlay.metadata);
  try {
    return formatWorkerChip(
      resolveExecutionSettings({
        pin: metadata,
        global: execGlobalValues(state),
        execution_defaults: state.execution_defaults ?? null,
        runner_catalog: state.runner_catalog ?? null,
        route: isWorkflowRoute(overlay.route)
          ? overlay.route
          : isWorkflowRoute(metadata.route)
            ? metadata.route
            : null,
        controller_runtime
      }),
      controller_runtime
    );
  } catch {
    return null;
  }
}

/**
 * Display the last implementation attempt's recorded execution facts (UI-j10d).
 *
 * @param {any} attempt
 * @returns {import('../../utils/exec-settings-chip.js').ExecChips|null}
 */
function attemptExecChips(attempt) {
  if (!attempt) {
    return null;
  }
  const orchestration = formatAttemptOrchestrationChip(attempt);
  const worker = formatImplActorChip(attempt.impl_actor);
  return orchestration || worker ? { orchestration, worker } : null;
}

/**
 * The one route 판정 both the route 칩과 route 필터가 쓴다 (UI-q1tg §3.2). 값이
 * 두 벌이면 칩이 `unset`이라고 말하는 행이 `unset` 필터에 안 잡히는 상태가 생기
 * 므로, 분류는 여기 하나다.
 *
 * - `null` — 재료가 아직 안 왔다. 칩은 그리지 않는다 (fail-quiet).
 * - `'unset'` — 재료는 왔는데 route가 없거나 `route_source === 'derived'`다.
 * - 그 밖 — 그 route 문자열 그대로다.
 *
 * @param {unknown} workflow
 * @returns {string|null}
 */
export function routeChipValue(workflow) {
  if (!workflow) {
    return null;
  }
  const wf = objectOf(workflow);
  const chips = objectOf(wf.chips);
  const route =
    typeof chips.route === 'string' && chips.route.length > 0
      ? chips.route
      : typeof wf.route === 'string' && wf.route.length > 0
        ? wf.route
        : '';
  const derived =
    chips.route_source === 'derived' || wf.route_source === 'derived';
  return route.length === 0 || derived ? 'unset' : route;
}

/**
 * The route 필터가 한 항목을 넣는 칸 (UI-q1tg §3.2). {@link routeChipValue}
 * 하나로 판정하므로 칩과 필터가 같은 답을 낸다. 재료가 안 온 행만 `unset`으로
 * 떨어뜨린다 — 칩은 그 행에 아무것도 그리지 않지만, 어느 칸에도 넣지 않으면
 * 필터가 켜진 순간 그 행이 근거 없이 사라진다.
 *
 * @param {LaneItem} item
 * @returns {string}
 */
function routeFilterValueOf(item) {
  return routeChipValue(item.workflow) ?? 'unset';
}

/**
 * The 완료 레인 토큰 KPI (UI-58y2 §툴바, UI-tq13 §5): 행이 이미 들고 있는
 * usage의 합이라 새 데이터 소스가 없다. 보고된 0과 아예 보고되지 않은 usage는
 * 다른 사실이므로, 아무 행도 보고하지 않았으면 `null`이다.
 *
 * @param {LaneItem[]} rows
 * @returns {string|Array<{ provider: 'claude'|'codex'|'agy', label: string, tooltip: string }>|null}
 */
function doneTokenTotal(rows) {
  /** @type {Record<string, number>} */
  const token_sum = {};
  for (const field of SUM_FIELDS) {
    token_sum[field] = 0;
  }
  let token_reported = false;
  // 비용은 합산 대상 전부가 보고했을 때만 붙인다 (UI-j6wa §2): 일부만 보고한
  // 합계에 $를 붙이면 토큰과 돈이 서로 다른 모집단을 말한다.
  let cost_sum = 0;
  let summed_rows = 0;
  let cost_rows = 0;
  for (const row of rows) {
    const usage = /** @type {any} */ (row.usage);
    if (!usage || typeof usage !== 'object') {
      continue;
    }
    let row_reported = false;
    for (const field of SUM_FIELDS) {
      if (Number.isFinite(usage[field])) {
        token_sum[field] += usage[field];
        token_reported = true;
        row_reported = true;
      }
    }
    if (row_reported) {
      summed_rows += 1;
      if (Number.isFinite(usage.total_cost_usd)) {
        cost_sum += usage.total_cost_usd;
        cost_rows += 1;
      }
    }
  }
  if (summed_rows > 0 && cost_rows === summed_rows) {
    token_sum.total_cost_usd = cost_sum;
  }
  const projections = rows
    .map((row) => /** @type {any} */ (row.usage))
    .filter((usage) => usage && typeof usage === 'object' && usage.providers);
  if (projections.length > 0) {
    return providerUsageBadges(mergeUsageProjections(projections));
  }
  return token_reported ? formatUsageTotalWithCost(token_sum) : null;
}

/**
 * @param {string} bead_id
 * @param {Array<Record<string, any>>} states
 * @returns {string}
 */
function scopeLocationLabel(bead_id, states) {
  const scope = classifyBlockerPrefix(bead_id, states);
  return scope === 'internal'
    ? '미적재'
    : scope === 'external'
      ? '외부'
      : '위치 미확인';
}

/**
 * Location 큐 안의 노드는 자기 레포 큐 순번을 보이고,
 * 그 밖에는 현행 `blockerLocationLabel`/`scopeLocationLabel` 값을 그대로 쓴다 —
 * 같은 사실에 새 문자열을 발명하지 않는다.
 *
 * @param {string} bead_id
 * @param {Map<string, import('../monitor/blockers.js').BlockerLocation>} locations
 * @param {Array<Record<string, any>>} states
 * @returns {string}
 */
function rowLocationLabel(bead_id, locations, states) {
  const location = locations.get(bead_id);
  if (!location) {
    return scopeLocationLabel(bead_id, states);
  }
  if (typeof location.position === 'number') {
    if (location.lane === 'parallel') {
      return `#${location.position}`;
    }
    if (/^s[1-5]$/.test(location.lane)) {
      return `${location.lane} #${location.position}`;
    }
  }
  return blockerLocationLabel(location);
}

/**
 * Where a runnable candidate's declared scope was read from (UI-ruwu §4). The
 * wire row's admission `spec_id` is blank for a quick_fix or an unpublished
 * spec, and the row sheds the server's `scope_spec_id`, so the source the
 * server actually read is the candidate's `bead_scope.artifacts` entry (same
 * artifact set `[scope_spec_id, plan_path?]`). A field that entry does not
 * carry falls back to the row's own `spec_id` / `plan_path`.
 *
 * @param {LaneItem} item
 * @param {Map<string, Record<string, any>>} bead_scope_by_root
 * @param {Map<string, import('../../utils/scope-overlap.js').ScopeSource>} runnable_source_by_bead
 * @returns {import('../../utils/scope-overlap.js').ScopeSource}
 */
function runnableSourceOf(item, bead_scope_by_root, runnable_source_by_bead) {
  if (item.plan_group?.shared_spec_version) {
    return { spec_path: '', plan_path: '' };
  }
  const own = runnable_source_by_bead.get(item.id) || {};
  const record = bead_scope_by_root.get(item.root_dir);
  const entry = record ? record[item.id] : undefined;
  const read = scopeSourceOf(entry ? entry.artifacts : undefined);
  return {
    spec_path: read.spec_path || own.spec_path || '',
    plan_path: read.plan_path || own.plan_path || ''
  };
}

/**
 * The declared scope of ONE comparison-set item, and what that declaration says
 * about itself (UI-qm12 §5.2). 큐·실행 중 버드는 스냅샷 장식 `bead_scope`에서,
 * 실행가능 항목은 자기 행이 실어 온 `scope`에서 읽는다 — 같은 버드가 큐에
 * 적재되는 순간 판정이 달라지면 안 되므로 서버가 같은 원천을 읽는다.
 *
 * 두 분기 모두 세 상태를 같은 뜻으로 읽는다: 값 없음 = 판정 불가, 빈 배열 =
 * 선언은 읽었는데 비었다(`missing`), 항목 n개 = `declared`.
 *
 * `source` is the spec and plan the declaration was read from (UI-ruwu §4):
 * a queued bead's `bead_scope.artifacts`, a runnable candidate's own
 * `bead_scope.artifacts` entry ({@link runnableSourceOf}). Two beads of one
 * plan share it, which is what the `⧉` pair loop keys the suppression on.
 *
 * @param {LaneItem} item
 * @param {Map<string, Record<string, any>>} bead_scope_by_root
 * @param {Map<string, string[]>} runnable_scope_by_bead
 * @param {Map<string, import('../../utils/scope-overlap.js').ScopeSource>} runnable_source_by_bead
 * @returns {{ scope: string[], state: 'declared'|'missing'|undefined, source: import('../../utils/scope-overlap.js').ScopeSource }}
 */
function declaredScopeOf(
  item,
  bead_scope_by_root,
  runnable_scope_by_bead,
  runnable_source_by_bead
) {
  if (item.lane === 'runnable') {
    const scope = runnable_scope_by_bead.get(item.id);
    const source = runnableSourceOf(
      item,
      bead_scope_by_root,
      runnable_source_by_bead
    );
    if (!scope) {
      return { scope: [], state: undefined, source };
    }
    if (scope.length === 0) {
      // 행이 `scope` 필드를 실었다 = 서버가 원천(아티팩트 front-matter 또는
      // description `## scope`)을 읽는 데 성공했다는 뜻이므로, 빈 선언은 route와
      // `spec_id`에 무관하게 판정 불가를 드러낸다 (UI-f1qy §5). 필드 부재는 위
      // `!scope`에서 이미 아무 말도 하지 않고 빠진다.
      return { scope: [], state: 'missing', source };
    }
    return { scope, state: 'declared', source };
  }
  const record = bead_scope_by_root.get(item.root_dir);
  const entry = record ? record[item.id] : undefined;
  // 항목 없음 = 아직 안 읽음·스펙 없음, `null` = 읽기 실패 (§4.3) — 둘 다
  // 아무 말도 하지 않는다.
  if (!entry || !Array.isArray(entry.scope)) {
    return { scope: [], state: undefined, source: {} };
  }
  const scope = entry.scope.filter(
    (/** @type {unknown} */ path) => typeof path === 'string' && path.length > 0
  );
  return {
    scope,
    state: scope.length === 0 ? 'missing' : 'declared',
    source: scopeSourceOf(entry.artifacts)
  };
}

/**
 * @typedef {Object} ScopeBead
 * @property {LaneItem[]} cards - 이 bead가 지금 서 있는 **모든** 표시 카드.
 * @property {string[]} scope
 * @property {import('../../utils/scope-overlap.js').ScopeSource} source
 */

/**
 * Derive the 겹침 칩 (UI-qm12 §5.2, 대상 확대는 UI-anna §4.4): 레포별 (실행 중
 * ∪ 병렬 큐 ∪ 직렬 레인 ∪ 실행가능 ∪ PR 대기) 안에서 양쪽 모두 scope를 선언한
 * 쌍만 비교한다. 완료는 비교 집합이 아니고 레포 간 비교는 정의되지 않는다
 * (scope는 레포 상대 경로다).
 *
 * 비교 단위는 카드가 아니라 **bead**다: head review·repair 세션 타일은
 * `non_occupying`이라 그 bead가 PR 대기 레인에도 그대로 서 있고, 카드끼리
 * 비교하면 자기 자신과 겹친다는 칩이 서고 제3의 카드에는 같은 상대가 두 번
 * 적힌다. 그래서 레포별 집합은 bead ID로 dedupe하고, 판정 결과(`overlap_chips`
 * · `scope_state`)는 그 ID의 모든 표시 카드에 복사한다.
 *
 * @param {LaneModel} model
 * @param {Map<string, Record<string, any>>} bead_scope_by_root
 * @param {Map<string, string[]>} runnable_scope_by_bead
 * @param {Map<string, import('../../utils/scope-overlap.js').ScopeSource>} runnable_source_by_bead
 * @param {Map<string, import('../monitor/blockers.js').BlockerLocation>} locations
 * @param {Array<Record<string, any>>} states
 * @param {Map<string, Record<string, any>>} relations_by_root
 */
function applyScopeOverlaps(
  model,
  bead_scope_by_root,
  runnable_scope_by_bead,
  runnable_source_by_bead,
  locations,
  states,
  relations_by_root
) {
  /** @type {Map<string, ScopeBead>} */
  const bead_by_key = new Map();
  for (const item of [
    ...model.running,
    ...model.queue,
    ...model.runnable,
    ...model.pr_wait
  ]) {
    if (!bead_scope_by_root.has(item.root_dir)) {
      continue;
    }
    const key = `${item.root_dir}\u0000${item.id}`;
    const seen = bead_by_key.get(key);
    if (seen) {
      seen.cards.push(item);
      continue;
    }
    const { scope, state, source } = declaredScopeOf(
      item,
      bead_scope_by_root,
      runnable_scope_by_bead,
      runnable_source_by_bead
    );
    if (state !== undefined) {
      item.scope_state = state;
    }
    bead_by_key.set(key, { cards: [item], scope, source });
  }

  /** @type {Map<string, ScopeBead[]>} */
  const declared_by_root = new Map();
  for (const bead of bead_by_key.values()) {
    // 첫 카드가 판정을 받았으므로 같은 bead의 나머지 카드에 그대로 복사한다.
    const state = bead.cards[0].scope_state;
    if (state !== undefined) {
      for (const card of bead.cards) {
        card.scope_state = state;
      }
    }
    if (bead.scope.length === 0) {
      continue;
    }
    const root_dir = bead.cards[0].root_dir;
    const bucket = declared_by_root.get(root_dir);
    if (bucket) {
      bucket.push(bead);
    } else {
      declared_by_root.set(root_dir, [bead]);
    }
  }

  /**
   * @param {ScopeBead} bead
   * @param {ScopeBead} counterpart
   * @param {import('../../utils/scope-overlap.js').OverlapDisplay} display
   */
  const pushChip = (bead, counterpart, display) => {
    const other = counterpart.cards[0];
    /** @type {OverlapChip} */
    const chip = {
      id: other.id,
      title: other.title,
      location_label: rowLocationLabel(other.id, locations, states),
      ...display,
      // 겹침은 레포 안에서만 정의되지만 (UI-qm12 §5.2) 그 레포가 지금 활성
      // workspace라는 보장은 없다 — 칩 클릭이 이슈 상세가 된 뒤로 (UI-8x90 §4.3)
      // 소유 레포를 싣지 않으면 Monitor에서 현재 레포로 잘못 열린다.
      ...(typeof other.root_dir === 'string' && other.root_dir.length > 0
        ? { root_dir: other.root_dir }
        : {})
    };
    for (const card of bead.cards) {
      if (card.overlap_chips) {
        card.overlap_chips.push(chip);
      } else {
        card.overlap_chips = [chip];
      }
    }
  };

  for (const [root, entries] of declared_by_root) {
    for (let left = 0; left < entries.length; left += 1) {
      for (let right = left + 1; right < entries.length; right += 1) {
        // 한 plan의 이슈들은 설계상 같은 scope를 나누어 가지므로 서로 겹침이
        // 아니다 (UI-ruwu §4).
        if (sharesScopeSource(entries[left].source, entries[right].source)) {
          continue;
        }
        const display = pairDisplay(
          entries[left].cards[0].id,
          entries[right].cards[0].id,
          entries[left].scope,
          entries[right].scope,
          relations_by_root.get(root)
        );
        if (display.prefixes.length === 0) {
          continue;
        }
        pushChip(entries[left], entries[right], display);
        pushChip(entries[right], entries[left], display);
      }
    }
  }
}

/**
 * Where a dependency chip's click should land, and whether it may be a button
 * at all (UI-8x90 §4.2·§4.4). One ladder for all four chip kinds: 모델이 아는
 * 위치가 먼저고, 레인에 없는 같은 레포 상대는 카드 자신의 레포에 있으며, 셋 다
 * 없는 — 소유 레포를 모르는 타 레포 — 상대는 누를 수 없다.
 *
 * `root_dir` 없이 여는 것은 "현재 활성 레포에서 이 ID를 연다"는 뜻이라, 모니터가
 * 다른 레포를 보고 있으면 같은 ID의 남의 이슈를 연다. 같은 레포 상대에게만 그
 * 생략이 안전하고, 거기서도 카드의 `root_dir`을 실을 수 있으면 싣는다.
 *
 * `locations`는 아직 없을 수 있다 — 해제 칩은 위치 사전이 만들어지기 전, 후보 행을
 * 조립하는 자리에서 붙는다. 그 자리에서는 타 레포 owner를 서버 `release_info`가
 * 이미 실어 왔으므로 사다리의 첫 칸만 비는 셈이다.
 *
 * `owner_roots`는 서버 `blocker_workspaces`다 (UI-yue8 §6.2). 레인에 서 있지 않아
 * `locations`가 모르는 타 레포 상대라도 서버가 owner를 증명했으면 그 칩은 열려야
 * 한다 — 이름은 `<workspace>/<ID>`로 보이는데 클릭만 죽어 있으면 같은 사실을 두
 * 어휘로 말하는 것이다.
 *
 * @param {{ id: string, root_dir?: string }} card
 * @param {string} other_id
 * @param {Map<string, import('../monitor/blockers.js').BlockerLocation>} [locations]
 * @param {Record<string, string>} [owner_roots]
 * @returns {{ openable?: true, root_dir?: string }}
 */
function openTarget(card, other_id, locations, owner_roots) {
  const located = locations ? locations.get(other_id)?.root_dir : undefined;
  const owned = owner_roots ? owner_roots[other_id] : undefined;
  const same_repo = !isForeignBlocker(card.id, other_id);
  const own = typeof card.root_dir === 'string' ? card.root_dir : '';
  const root_dir =
    typeof located === 'string' && located.length > 0
      ? located
      : typeof owned === 'string' && owned.length > 0
        ? owned
        : same_repo && own.length > 0
          ? own
          : '';
  if (root_dir.length > 0) {
    return { openable: true, root_dir };
  }
  return same_repo ? { openable: true } : {};
}

/**
 * The `→` 칩 재료 for one card (UI-8x90 §4.4): 큐 장식과 후보 행 장식의 합집합,
 * 그리고 각 ID의 `root_dir` 결정.
 *
 * 두 원천을 합치는 이유는 재료의 성질이 다르기 때문이다 — `bead_dependents`의 빈
 * 배열은 "보이는 스냅샷 안에는 없다"이고, `dependents_info`는 후보 행에만 실린다.
 * 어느 쪽도 다른 쪽의 사실을 지우지 않는다.
 *
 * `root_dir`은 네 단계다: (1) 서버가 실어 준 owner; (2) 같은 레포 접두사면 **카드
 * 자신의** `root_dir` — 레인에 없는 열린 후속은 `locations`에 없으므로, 이 단계가
 * 없으면 다른 레포가 활성인 상태에서 현재 레포로 잘못 연다; (3) 그 외 타 레포는
 * `locations`; (4) 셋 다 없으면 값이 없고 칩은 열리지 않는다.
 *
 * @param {{ ids: Set<string>, root_dirs: Record<string, string> }|undefined} decoration
 * @param {import('./queue-blockers.js').DependentsInfo|undefined} info
 * @param {LaneItem} item
 * @param {Map<string, import('../monitor/blockers.js').BlockerLocation>} locations
 * @returns {import('./queue-blockers.js').DependentsInfo}
 */
function unionDependents(decoration, info, item, locations) {
  /** @type {Set<string>} */
  const ids = new Set(decoration ? decoration.ids : []);
  for (const id of info && Array.isArray(info.ids) ? info.ids : []) {
    if (typeof id === 'string' && id.length > 0) {
      ids.add(id);
    }
  }
  if (ids.size === 0) {
    return { ids: [] };
  }
  /** @type {Record<string, string>} */
  const root_dirs = {};
  const server_owners = {
    ...(decoration ? decoration.root_dirs : {}),
    ...(info && info.root_dirs && typeof info.root_dirs === 'object'
      ? info.root_dirs
      : {})
  };
  for (const id of ids) {
    const owner = server_owners[id];
    if (typeof owner === 'string' && owner.length > 0) {
      root_dirs[id] = owner;
      continue;
    }
    if (!isForeignBlocker(item.id, id)) {
      if (item.root_dir.length > 0) {
        root_dirs[id] = item.root_dir;
      }
      continue;
    }
    const located = locations.get(id)?.root_dir;
    if (typeof located === 'string' && located.length > 0) {
      root_dirs[id] = located;
    }
  }
  return { ids: [...ids], root_dirs };
}

/**
 * A timestamp that is either real or absent (UI-yrzu §5). {@link timeOf}
 * answers `0` on a parse failure, which a fallback chain would read as a valid
 * 1970 timestamp — 세션 항목의 `started_at`/`updated_at`만 이 함수를 쓴다.
 *
 * @param {unknown} value
 * @returns {number|null}
 */
export function validTime(value) {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/**
 * @param {unknown} value
 * @returns {number}
 */
function timeOf(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

/**
 * Tag every lane item with the 우선순위·타입·라벨 필터 verdict (UI-p7s2 §6).
 * 후보·보류는 이미 숨김으로 걸러졌으므로 여기서 받는 값은 언제나 `true`이고,
 * 실제로 읽히는 것은 대기·실행 중·PR 대기·완료 행의 `false`다 — 그 레인들은
 * 숨기면 직렬 순번과 슬롯 점유가 어긋나므로 흐림으로 그린다.
 *
 * 후보 섹션 항목은 모델이 이미 복사본으로 들고 있으므로 (`{ ...item }`) 원본과
 * 따로 달아야 한다 — 그 사본이 실제로 그려지는 카드다.
 *
 * @param {LaneModel} model
 * @param {(item: LaneItem) => boolean} matches
 */
function tagFilterMatches(model, matches) {
  const { buckets, occupant_buckets } = laneItemBuckets(model);
  for (const bucket of buckets) {
    for (const item of bucket) {
      item.filter_match = matches(item);
    }
  }
  for (const bucket of occupant_buckets) {
    for (const occupant of bucket) {
      occupant.filter_match = matches(
        /** @type {LaneItem} */ (/** @type {unknown} */ (occupant))
      );
    }
  }
}

/**
 * Every rendered lane item of one model, grouped so a per-item verdict
 * (`filter_match`) reaches the copies that actually get drawn.
 *
 * @param {LaneModel} model
 * @returns {{ buckets: LaneItem[][], occupant_buckets: MonitorOccupant[][] }}
 */
function laneItemBuckets(model) {
  /** @type {LaneItem[][]} */
  const buckets = [
    model.runnable,
    model.runnable_all,
    model.deferred,
    model.queue,
    model.running,
    model.pr_wait,
    model.done,
    model.parallel_rows
  ];
  for (const section of model.runnable_sections) {
    buckets.push(section.items);
  }
  /** @type {MonitorOccupant[][]} */
  const occupant_buckets = [];
  for (const group of model.queue_groups) {
    buckets.push(group.items, group.sublanes.parallel);
    for (const lane of group.sublanes.serial) {
      buckets.push(lane.items);
      // 점유 ghost 행은 대기 entries의 구성원이 아니라 별도 투영이라 위 버킷에
      // 들어오지 않는다. 그래도 직렬 레인에 그려지는 행이므로 같은 판정을 받는다.
      occupant_buckets.push(lane.occupants);
    }
  }
  return { buckets, occupant_buckets };
}

/** @typedef {{kind:'prerequisite'|'followup',source_id:string,source_root_dir?:string}} BeadOrigin */

/**
 * @param {unknown} value
 * @param {string} id
 */
export function validSourceId(value, id) {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value !== id &&
    value.trim() === value &&
    ![...value].some((char) => {
      const code = char.charCodeAt(0);
      return code <= 31 || (code >= 127 && code <= 159);
    })
  );
}

/**
 * A list may precede the queue verdict. Never borrow an owner from another
 * ID or revive a path the verdict can no longer confirm.
 *
 * @param {{id:string, worker_created_from?:string, worker_created_from_root_dir?:string, from_id?:string}} item
 * @param {BeadOrigin|null} [verdict]
 * @returns {BeadOrigin|null}
 */
export function cardOrigin(item, verdict) {
  const created = validSourceId(item.worker_created_from, item.id)
    ? item.worker_created_from
    : undefined;
  const source_id = verdict?.source_id ?? created ?? item.from_id;
  if (!source_id || !validSourceId(source_id, item.id)) {
    return null;
  }
  const root =
    source_id === created ? item.worker_created_from_root_dir : undefined;
  const target = verdict ? verdict.source_root_dir : root;
  return {
    kind: verdict?.kind ?? 'followup',
    source_id,
    ...(target && (!root || target === root) ? { source_root_dir: target } : {})
  };
}

/**
 * The keys of the Bead attribute material every lane item carries (UI-refs
 * §3.3) — the slot-1 attribute chips read nothing else. Exported so a
 * projection that builds a new row object from a lane item (`pr-wait-row.js`)
 * copies exactly this set.
 *
 * @type {ReadonlyArray<'labels'|'chip_metadata'|'complex_reason'|'worker_ineligible'|'session_preferred'|'session_preferred_reason'|'exec_lane'|'bead_origin'>}
 */
export const BEAD_ATTRIBUTE_KEYS = [
  'labels',
  'chip_metadata',
  'complex_reason',
  'worker_ineligible',
  'session_preferred',
  'session_preferred_reason',
  'exec_lane',
  'bead_origin'
];

/**
 * The Bead attribute fields of one lane item (UI-refs §3.3), judged by the
 * same shared predicates the candidate projection and the server use
 * (`isWorkerIneligible`·`sessionPreferredReason`·`execLaneOf`·`complexReason`).
 *
 * `worker-ineligible` is a label alone, so it is judged whenever the labels are
 * known. The other three read metadata too: with `metadata === null` (the
 * overlay has not observed it) they are not judged at all — judging them
 * against an absent object would answer "not session-preferred, runs as a
 * worker" for a Bead whose `세션 실행` is merely unobserved. A field is set only
 * when it holds a fact, never cleared (fail-quiet).
 *
 * @param {unknown} labels
 * @param {Record<string, any>|null} metadata
 * @returns {{ worker_ineligible?: true, session_preferred?: true, session_preferred_reason?: string, exec_lane?: 'worker'|'session', complex_reason?: string }}
 */
export function beadAttributeFields(labels, metadata) {
  if (!Array.isArray(labels)) {
    return {};
  }
  /** @type {{ worker_ineligible?: true, session_preferred?: true, session_preferred_reason?: string, exec_lane?: 'worker'|'session', complex_reason?: string }} */
  const fields = {};
  const ineligible = isWorkerIneligible(labels);
  if (ineligible) {
    fields.worker_ineligible = true;
  }
  if (metadata === null) {
    return fields;
  }
  // 우선순위는 계약대로 여기서 접는다 (UI-49mc §4.1): ineligible이면 권장은 없다.
  const reason = ineligible ? '' : sessionPreferredReason(labels, metadata);
  if (reason) {
    fields.session_preferred = true;
    fields.session_preferred_reason = reason;
  }
  fields.exec_lane = execLaneOf(labels, metadata);
  const complex_reason = complexReason(labels, metadata);
  if (complex_reason.length > 0) {
    fields.complex_reason = complex_reason;
  }
  return fields;
}

/**
 * The execution pins one projected row observed, or `null` when the row carries
 * no `exec_pins` object at all. Both readers of that object ask here: the exec
 * chips (UI-eey2 §9.1) and the chip-binding state judgment (UI-wg68 §5.1),
 * which reads `applied_exec_preset`/`chip_preset_source` from the same object.
 * An ABSENT object is "unobserved", while an EMPTY one is "no pins" — the two
 * must not collapse, so the membership test stays.
 *
 * @param {any} entry
 * @returns {Record<string, string>|null}
 */
function chipPinsOf(entry) {
  return entry &&
    Object.hasOwn(entry, 'exec_pins') &&
    entry.exec_pins &&
    typeof entry.exec_pins === 'object'
    ? entry.exec_pins
    : null;
}

/**
 * Merge the aggregated snapshot into the five exclusive lanes and repo sections.
 *
 * `options.candidate_sort: 'as_given'`은 정렬을 이미 끝낸 호출자(Worker
 * 어댑터)의 값이다 (UI-4tud §4.3): 입력 순서를 그대로 두고 섹션도 만들지 않는다.
 * Hidden counts name rows revealed by relaxing exactly one filter.
 *
 * `options.candidate_chain`은 Worker 탭과 같은 정렬 체인(`CandidateSortState`)이다
 * (UI-f2sy §6.2). 값이 있으면 `candidate_sort` 문자열을 대신해 `applyCandidateSort`가
 * 순서를 정하고, `options.group_by_repo`가 `false`가 아니면 레포 섹션 안에서,
 * `false`면 저장소를 무시한 한 줄 목록에서 그 순서를 쓴다.
 *
 * `options.groups: 'all'`은 대기·직렬·후보가 모두 비어도 `workspaces_state` 행
 * 하나당 그룹을 남긴다 — 실행 중·PR 대기·완료·저장소 작업만 있는 스냅샷에서도
 * `slots`·`merge`·`repo_operations`가 살아 있어야 하기 때문이다.
 *
 * @param {Array<Record<string, any>>|null|undefined} workspaces
 * @param {Array<Record<string, any>>|null|undefined} [workspaces_state]
 * @param {{ timingSettingsStore?:{get?:()=>import("../../data/timing-settings-store.js").TimingSettingsState|null}, done_since?: number, running_sort?: 'started'|'repo', candidate_filter?: CandidateFilter, difficulty_filter?:Record<string,any>, candidate_sort?: 'repo_spec'|'repo_updated'|'updated_flat'|'as_given', candidate_chain?: import('./candidate-sort.js').CandidateSortState, group_by_repo?: boolean, groups?: 'nonempty'|'all', hygiene_shelf?: boolean }} [options]
 * @returns {LaneModel}
 */
export function buildLanes(workspaces, workspaces_state, options) {
  const list = Array.isArray(workspaces) ? workspaces : [];
  /** @type {Map<string, InteractiveSessionView[]>} */
  const interactive_by_bead = new Map();
  /** @type {Map<string, string>} */
  const refusal_by_bead = new Map();
  /** @type {Set<string>} */
  const landing_failure_beads = new Set();
  const states = Array.isArray(workspaces_state) ? workspaces_state : [];
  const done_since =
    options && typeof options.done_since === 'number'
      ? options.done_since
      : undefined;
  const candidate_filter = {
    ...CANDIDATE_FILTER_DEFAULT,
    ...(options && options.candidate_filter ? options.candidate_filter : {})
  };
  const candidate_sort =
    options && options.candidate_sort === 'as_given'
      ? /** @type {const} */ ('as_given')
      : options &&
          CANDIDATE_SORT_OPTIONS.some((o) => o.value === options.candidate_sort)
        ? /** @type {'repo_spec'|'repo_updated'|'updated_flat'} */ (
            options.candidate_sort
          )
        : 'repo_spec';
  const candidate_chain =
    options && options.candidate_chain
      ? normalizeCandidateSort(options.candidate_chain)
      : null;
  const candidate_flat = candidate_chain
    ? options?.group_by_repo === false
    : candidate_sort === 'updated_flat' || candidate_sort === 'as_given';
  const groups_mode = options && options.groups === 'all' ? 'all' : 'nonempty';
  // 해제 칩의 7일 창 기준 시각 (UI-d13v §5.3). 모델 조립당 한 번만 읽어 같은
  // 렌더 안의 모든 카드가 같은 창을 본다.
  const now = Date.now();

  /** @type {Map<string, Record<string, any>>} */
  const state_by_root = new Map();
  for (const s of states) {
    if (s && typeof s.root_dir === 'string') {
      state_by_root.set(s.root_dir, s);
    }
  }
  /** @type {Map<string, string>} */
  /** @type {LaneItem[]} */
  const runnable = [];
  /** @type {LaneItem[]} */
  const deferred = [];
  /** @type {LaneItem[]} */
  const running = [];
  /** @type {LaneItem[]} */
  const pr_wait = [];
  /** @type {LaneItem[]} */
  const queue = [];
  /** @type {LaneItem[]} */
  const done = [];
  /** @type {Array<{ id: string, root_dir: string, workspace_name: string }>} */
  const all_done_locations = [];
  /** @type {Map<string, LaneItem[]>} */
  const queue_by_root = new Map();
  /** @type {Map<string, MonitorSerialSublane[]>} */
  const serial_by_root = new Map();
  /** @type {Map<string, MonitorSerialSublane[]>} */
  const configured_serial_by_root = new Map();
  /** @type {Map<string, number>} */
  const serial_count_by_root = new Map();
  /** @type {Map<string, number>} */
  const raw_queue_length_by_root = new Map();
  // 레포별 그룹 값 (UI-4tud §4.3). 재료가 워크스페이스별이므로 레포별로 모아
  // `queue_groups[i]`·`groups_by_root`에 싣는다 — PR 대기 줄의 공유 투영이 두
  // 탭에서 읽는다 (UI-f2sy §4).
  /** @type {Map<string, LaneMergeQueue>} */
  const merge_by_root = new Map();
  /** @type {Map<string, Array<Record<string, any>>>} */
  const cleanup_failures_by_root = new Map();
  /** @type {Map<string, string|null>} */
  const declared_base_by_root = new Map();
  /** @type {Map<string, Array<Record<string, any>>>} */
  const repo_operations_by_root = new Map();
  /** @type {Map<string, Array<Record<string, any>>>} */
  const session_inquiries_by_root = new Map();
  // Board live store가 아는 이슈 필드 (§4.1): `${root_dir}\0${bead_id}` → 항목.
  /** @type {Map<string, Record<string, any>>} */
  const overlay_by_key = new Map();
  /** @type {Map<string, string[]>} */
  const labels_by_key = new Map();
  /** @type {Map<string, string[]>} */
  const blocked_by_map = new Map();
  /** @type {Map<string, Record<string, string>>} */
  const blocker_workspaces_by_root = new Map();
  /** @type {Map<string, string[]>} */
  const resolved_blockers_by_key = new Map();
  // 후속 칩의 큐 장식 재료 (UI-8x90 §6.2). `bead_blocked_by`와 달리 빈 배열이
  // "없다"가 아니라 "보이는 스냅샷 안에는 없다"이므로, 부착은 후보 행의
  // `dependents_info`와의 합집합으로만 한다 (§4.4).
  /** @type {Map<string, { ids: Set<string>, root_dirs: Record<string, string> }>} */
  const dependents_by_bead = new Map();
  // 막힌 대기 행을 판정할 저장소별 재료 (UI-01wh §3.1). 행 투영이 끝난 뒤
  // 한 번에 얹는다 — 러너·계정 해석에 오버레이 metadata가 필요하고 그것은
  // 이 루프보다 뒤에서 채워진다.
  /** @type {Map<string, { provider_hold: Record<string, any>, provider_limit_policy: Record<string, any>, account_catalog: Record<string, any>, workspace_account_defaults: Record<string, any>, admission: Record<string, any> }>} */
  const gate_input_by_root = new Map();
  // 선언 scope 사실 (UI-qm12 §5.2). 겹침은 레포 안에서만 정의되므로 레포별로
  // 모으고, 실행가능 항목의 scope는 큐 장식이 아니라 자기 행이 싣고 온다.
  /** @type {Map<string, Record<string, any>>} */
  const bead_scope_by_root = new Map();
  /** @type {Map<string, Record<string, any>>} */
  const relations_by_root = new Map();
  /** @type {Map<string, string[]>} */
  const runnable_scope_by_bead = new Map();
  /** @type {Map<string, import('../../utils/scope-overlap.js').ScopeSource>} */
  const runnable_source_by_bead = new Map();
  // plan 묶음 장식 (UI-ruwu §2): 레포별 `bead_plan_groups`. 후보·보류 행은 자기
  // 행이 `plan_group`을 싣고 오므로 이 표는 대기·실행·PR 대기·완료 행의 재료다.
  /** @type {Map<string, Record<string, any>>} */
  const plan_groups_by_root = new Map();
  // 살아 있는 외부 대기 레코드 (UI-l48z §4.1). 세션 타일 조립이 레코드 유무로
  // 필드를 정하므로 레인 루프보다 먼저 모은다; 뒤의 부착 루프도 같은 표를 읽는다.
  /** @type {Map<string, import('../../protocol.js').ExternalWaitObservation>} */
  const external_by_bead = new Map();
  for (const workspace of list) {
    for (const wait of workspace.external_waits || []) {
      if (
        isExternalWaitObservation(wait) &&
        wait.root_dir === workspace.root_dir &&
        ['hold', 'detached', 'completing'].includes(wait.stage)
      ) {
        external_by_bead.set(`${wait.root_dir}\u0000${wait.bead_id}`, wait);
      }
    }
  }

  /** @type {Map<string, import('../../protocol.js').WaitReason[]>} */
  const reasons_by_subject = new Map();
  for (const workspace of list) {
    if (!workspace || typeof workspace.root_dir !== 'string') {
      continue;
    }
    const root_dir = workspace.root_dir;
    const workspace_name = workspace.name || root_dir;
    for (const reason of workspace.wait_reasons || []) {
      if (reason.subject.root_dir !== root_dir) {
        continue;
      }
      const key = `${root_dir}\u0000${reason.subject.bead_id}`;
      const reasons = reasons_by_subject.get(key) || [];
      reasons.push(reason);
      reasons_by_subject.set(key, reasons);
    }
    const state = state_by_root.get(root_dir);
    const expected_revision =
      state && typeof state.revision === 'number'
        ? state.revision
        : typeof workspace.revision === 'number'
          ? workspace.revision
          : 0;
    const attempts = objectOf(workspace.attempts);
    const attempt_summary = objectOf(workspace.attempt_summary);
    // 실패·외부 작업 완료 대화의 인계 거절 사유 (UI-18a5 §3.4). 키가 없는
    // 구서버 스냅샷은 거절이 없는 것으로 읽는다 (fail-quiet).
    for (const [bead_id, refusal] of Object.entries(
      objectOf(/** @type {any} */ (workspace).conversation_refusals)
    )) {
      const reason = /** @type {any} */ (refusal)?.reason;
      if (typeof reason === 'string' && reason.length > 0) {
        refusal_by_bead.set(`${root_dir}\u0000${bead_id}`, reason);
      }
    }
    // 서버가 판정한 quick_fix 착지 배포 실패 (UI-1fss §4.2). 키가 없는 구서버
    // 스냅샷은 실패가 없는 것으로 읽는다 (fail-quiet).
    for (const bead_id of Object.keys(
      objectOf(/** @type {any} */ (workspace).landing_deploy_failures)
    )) {
      landing_failure_beads.add(`${root_dir}\u0000${bead_id}`);
    }
    for (const [key, source] of Object.entries(
      objectOf(workspace.interactive_sessions)
    )) {
      for (const row of conversationRows(source)) {
        const record = conversationForRow(source, row);
        const identity = `${root_dir}\u0000${row}`;
        const views = interactive_by_bead.get(identity) || [];
        views.push({
          key,
          ...(record.shared_resolution
            ? {
                shared_resolution: record.shared_resolution,
                related: record.related === true
              }
            : {}),
          kind: record.kind,
          provider: record.provider,
          session_id: record.session_id,
          mode: record.mode,
          source: record.source,
          fallback_reason: record.fallback_reason,
          attempt_id: record.attempt_id,
          tmux_session: record.tmux_session,
          tmux_window: record.tmux_window,
          state: record.state,
          settled_at: record.settled_at,
          settled_by: record.settled_by,
          launched_at: record.launched_at,
          discord_url: record.discord_url ?? null,
          discord_state: record.discord_state,
          discord_pending: record.discord_pending === true,
          turn_state: record.turn_state ?? null,
          turn_state_since: record.turn_state_since ?? null,
          last_message: record.last_message ?? null,
          ...(record.codex_limit_reason
            ? { codex_limit_reason: record.codex_limit_reason }
            : {}),
          conversation: record.conversation ?? null,
          startup_wait: normalizeStartupWait(record.startup_wait),
          closing: record.state === 'exiting' || record.settled_at != null
        });
        interactive_by_bead.set(identity, views);
      }
    }
    // The repo's own unit prices (preset-compare §1.3). Config, not code, owns
    // them, so two repos may price the same model differently.
    const runner_catalog =
      (state && /** @type {any} */ (state).runner_catalog) ||
      /** @type {any} */ (workspace).runner_catalog ||
      null;
    const titles = objectOf(workspace.bead_titles);
    const times = objectOf(workspace.bead_times);
    const observations = objectOf(workspace.pr_observations);
    const admission = objectOf(workspace.admission);
    const followup_status = objectOf(
      /** @type {any} */ (workspace).followup_status
    );
    // `⏏ 내려옴` 재료 (2026-10-01 stall-reconcile D8). 키가 없는 스냅샷은 내린
    // 이슈가 없는 것으로 읽는다 (fail-quiet).
    const withdrawn_beads = objectOf(workspace.withdrawn_beads);
    const blocker_workspaces = objectOf(workspace.blocker_workspaces);
    blocker_workspaces_by_root.set(root_dir, blocker_workspaces);
    const revise_parked = objectOf(workspace.revise_parked);
    const merge_state = objectOf(workspace.merge_queue_state);
    const cleanup_failed = objectOf(workspace.cleanup_failed);
    const discard_operations = objectOf(workspace.discard_operations);
    // 실패·파킹 타일이 읽는 bead별 최근 이력 + 로그 경로
    // (record-timeline-retention §9). ADR 14대로 재료는 여기서 실어 나르고
    // 렌더러는 아무것도 읽지 않는다.
    const bead_timelines = objectOf(workspace.bead_timelines);
    const bead_blocked_by = objectOf(workspace.bead_blocked_by);
    // 키 자체가 없는 구서버 스냅샷은 겹침 계산을 통째로 건너뛴다 (§5.2) —
    // 빈 객체와 "서버가 사실을 보내지 않는다"는 다른 말이다.
    if (Object.hasOwn(workspace, 'bead_scope')) {
      bead_scope_by_root.set(root_dir, objectOf(workspace.bead_scope));
      relations_by_root.set(root_dir, objectOf(workspace.placement_relations));
    }
    // 키가 없는 구서버 스냅샷은 묶음이 없는 것으로 읽는다 (fail-quiet).
    if (Object.hasOwn(workspace, 'bead_plan_groups')) {
      plan_groups_by_root.set(root_dir, objectOf(workspace.bead_plan_groups));
    }
    // 대기·PR 대기·실행중 행의 route 칩 재료 (UI-yrzu §7.2).
    const bead_workflow = objectOf(workspace.bead_workflow);
    const repo_operations = Array.isArray(workspace.repo_operations)
      ? workspace.repo_operations
      : [];
    const pending_manual = Array.isArray(workspace.manual_deploy_requests)
      ? workspace.manual_deploy_requests
          .filter(
            (row) =>
              !row.execution_id &&
              row.state === 'queued' &&
              row.wait?.reason === 'resource_wait'
          )
          .map((row) => ({ ...row, kind: 'deploy', source: 'manual' }))
      : [];
    repo_operations_by_root.set(
      root_dir,
      [...repo_operations, ...pending_manual].map((operation) => {
        const operation_subjects = operation?.subjects;
        if (
          !Array.isArray(operation_subjects) ||
          operation_subjects.length === 0
        ) {
          return operation;
        }
        const subjects = operation_subjects.map((subject) => {
          const bead_id = subject?.bead_id;
          const title =
            typeof bead_id === 'string' && Object.hasOwn(titles, bead_id)
              ? titles[bead_id]
              : undefined;
          return typeof title === 'string' && title.trim()
            ? { ...subject, title }
            : subject;
        });
        return { ...operation, subjects };
      })
    );
    session_inquiries_by_root.set(
      root_dir,
      Object.values(objectOf(/** @type {any} */ (workspace).session_inquiries))
    );
    // 워크스페이스가 선언한 base (UI-j6wa §3). 서버 데코레이션이라 구버전
    // 서버에서는 아예 없고, 선언을 읽지 못하면 null로 온다 — 둘 다 fail-quiet.
    const declared_base =
      typeof workspace.declared_base === 'string'
        ? workspace.declared_base
        : null;
    declared_base_by_root.set(root_dir, declared_base);
    cleanup_failures_by_root.set(
      root_dir,
      Object.entries(cleanup_failed).map(([bead_id, rec]) => ({
        bead_id,
        ...(rec?.step === 'repo_operations'
          ? {
              deployment_retry: cleanupRetryView(
                workspace,
                bead_id,
                expected_revision
              )
            }
          : {}),
        ...(interactive_by_bead.has(`${root_dir}\u0000${bead_id}`)
          ? {
              interactive_sessions: interactive_by_bead.get(
                `${root_dir}\u0000${bead_id}`
              )
            }
          : {}),
        ...(rec?.deploy_operation_id
          ? {
              summary: rec.summary,
              deployment: repo_operations_by_root
                .get(root_dir)
                ?.find(
                  (operation) =>
                    operation.deployment &&
                    operation.operation_id === rec.deploy_operation_id
                )
            }
          : {}),
        step: rec && rec.step ? rec.step : '',
        reason: rec && rec.reason ? rec.reason : '',
        // 언제 멈췄나 — 타임라인이 이 값으로 정렬한다 (§4.2). 값이 없는 기록은
        // 위가 아니라 가장 오래된 끝으로 간다 (fail-quiet).
        at: rec && typeof rec.at === 'number' ? rec.at : null,
        detail: rec && typeof rec.detail === 'string' ? rec.detail : null,
        output_tail:
          rec && typeof rec.output_tail === 'string' && rec.output_tail
            ? rec.output_tail
            : undefined,
        log_path:
          rec && typeof rec.log_path === 'string' && rec.log_path
            ? rec.log_path
            : undefined,
        retry_count:
          rec &&
          typeof rec.retry_count === 'number' &&
          Number.isInteger(rec.retry_count) &&
          rec.retry_count > 0
            ? rec.retry_count
            : 0,
        // durable failure token은 그대로 나른다 — 클라이언트는 재분류하지 않는다.
        failure_code:
          rec && typeof rec.failure_code === 'string'
            ? rec.failure_code
            : undefined,
        // 저장소 작업 타임라인의 짝도 카드와 같은 판정 하나를 읽는다 (UI-18a5
        // §3.2): 멈춘 정리 행의 재료와 이 Bead의 대화형 세션·거절 기록을
        // `tileResolveFields`에 넘긴 답이다.
        pair: tileResolveFields({
          id: bead_id,
          failure_material: {
            cleanup: true,
            cleanup_retry: true,
            completion_phase: null
          },
          interactive_sessions:
            interactive_by_bead.get(`${root_dir}\u0000${bead_id}`) || [],
          conversation_refusal: refusal_by_bead.get(
            `${root_dir}\u0000${bead_id}`
          )
        })
      }))
    );
    // 이슈 필드 오버레이 (§4.1): `{ priority?, from_id?, metadata?, labels?,
    // route? }`. `labels`는 다섯 열 모두에서 실리고 복잡 판정이
    // `metadata`와 함께 읽는다 (UI-p7s2 §6, UI-7nhi §3). 키가 없는 bead는
    // 스냅샷 장식만으로 그린다.
    for (const [bead_id, entry] of Object.entries(
      objectOf(workspace.bead_overlay)
    )) {
      if (entry && typeof entry === 'object') {
        overlay_by_key.set(`${root_dir}\u0000${bead_id}`, entry);
      }
    }
    // 두 탭이 이미 받는 큐 스냅샷의 `bead_labels`가 오버레이 라벨의 대체 원천이다
    // — 모니터 오버레이는 라벨을 싣지 않으므로 같은 값을 두 번 보내지 않는다.
    for (const [bead_id, labels] of Object.entries(
      objectOf(workspace.bead_labels)
    )) {
      if (Array.isArray(labels)) {
        labels_by_key.set(`${root_dir}\u0000${bead_id}`, labels);
      }
    }
    /** @type {Map<string, any>} */
    const attempt_by_id = new Map();
    const last_impl_by_bead = latestImplementationAttempts(attempts);
    for (const attempt of Object.values(attempts)) {
      if (attempt && typeof attempt.attempt_id === 'string') {
        attempt_by_id.set(attempt.attempt_id, attempt);
      }
    }
    const merge_queue = Array.isArray(workspace.merge_queue)
      ? workspace.merge_queue
      : [];
    // 순차 머지 큐 (UI-5v7d, UI-4tud §4.3). 멤버십·순서는 durable하고, 활성
    // 항목과 스킵 사유는 드라이버의 라이브 기억이다.
    /** @type {Map<string, number>} */
    const merge_positions = new Map();
    /** @type {Map<string, any>} */
    const merge_resolutions = new Map();
    /** @type {Map<string, any>} */
    const merge_continuations = new Map();
    /** @type {Map<string, any>} */
    const merge_authorities = new Map();
    merge_queue.forEach((/** @type {any} */ entry, /** @type {number} */ i) => {
      if (entry && typeof entry.bead_id === 'string') {
        merge_positions.set(entry.bead_id, i + 1);
        merge_resolutions.set(entry.bead_id, entry.resolution);
        merge_continuations.set(
          entry.bead_id,
          entry.continuation_action || null
        );
        merge_authorities.set(entry.bead_id, entry.authority || null);
      }
    });
    // durable 제외 기록 (UI-yk55 §3): 계약 키가 없는 구버전 스냅샷은 빈 맵이다.
    const auto_merge_skips = objectOf(workspace.auto_merge_skips);
    /**
     * Whether a row's exclusion still holds (UI-yk55 §3.2): only when the
     * recorded head is the one now observed. head가 움직였으면 다음 스캔이
     * 기록을 지우고 다시 후보로 삼는다.
     *
     * @param {string} bead_id
     * @returns {string|null}
     */
    const autoSkipReason = (bead_id) => {
      const skip = auto_merge_skips[bead_id];
      if (!skip) {
        return null;
      }
      const head = objectOf(objectOf(observations[bead_id]).pr).head_sha;
      return head && head === skip.head_sha ? skip.reason || '' : null;
    };
    merge_by_root.set(root_dir, {
      positions: merge_positions,
      resolutions: merge_resolutions,
      continuations: merge_continuations,
      authorities: merge_authorities,
      state: {
        active:
          typeof merge_state.active === 'string' ? merge_state.active : null,
        failures: objectOf(merge_state.failures),
        waiting:
          merge_state.waiting &&
          typeof merge_state.waiting.bead_id === 'string' &&
          typeof merge_state.waiting.reason === 'string'
            ? merge_state.waiting
            : null
      },
      auto_excluded: (Array.isArray(workspace.pr_wait) ? workspace.pr_wait : [])
        .map((/** @type {any} */ entry) => entry && entry.bead_id)
        .filter(
          (/** @type {unknown} */ id) =>
            typeof id === 'string' && autoSkipReason(id) !== null
        ),
      running: merge_queue.length > 0
    });
    gate_input_by_root.set(root_dir, {
      provider_hold: objectOf(workspace.provider_hold),
      provider_limit_policy: objectOf(workspace.provider_limit_policy),
      account_catalog: objectOf(workspace.account_catalog),
      workspace_account_defaults: objectOf(
        workspace.workspace_account_defaults
      ),
      // 서버가 남긴 공급자 게이트 판정의 자리다 (UI-1l3a §3.3) — 게이트 부착은
      // 이 루프보다 뒤에서 도므로 재료를 여기서 같이 실어 보낸다.
      admission
    });
    const queue_lane = Array.isArray(workspace.queue) ? workspace.queue : [];
    const serial_lanes = (
      Array.isArray(workspace.serial_lanes) ? workspace.serial_lanes : []
    ).filter(
      (/** @type {any} */ lane) =>
        lane && /^s[1-5]$/.test(lane.id) && Array.isArray(lane.entries)
    );
    const lane_states = objectOf(workspace.lane_states);
    const serial_lane_count =
      typeof workspace.serial_lane_count === 'number'
        ? Math.max(0, Math.min(5, Math.floor(workspace.serial_lane_count)))
        : Math.min(5, serial_lanes.length);
    serial_count_by_root.set(root_dir, serial_lane_count);
    raw_queue_length_by_root.set(root_dir, queue_lane.length);
    /** @type {Map<string, any>} */
    const serial_by_id = new Map(serial_lanes.map((lane) => [lane.id, lane]));
    for (const [bead_id, entry] of Object.entries(
      objectOf(workspace.bead_dependents)
    )) {
      const ids = Array.isArray(/** @type {any} */ (entry)?.ids)
        ? /** @type {any} */ (entry).ids
        : [];
      const owners = objectOf(/** @type {any} */ (entry)?.root_dirs);
      const bucket = dependents_by_bead.get(bead_id) || {
        ids: new Set(),
        root_dirs: {}
      };
      for (const id of ids) {
        if (typeof id === 'string' && id.length > 0) {
          bucket.ids.add(id);
        }
      }
      for (const [id, owner] of Object.entries(owners)) {
        if (typeof owner === 'string' && owner.length > 0) {
          bucket.root_dirs[id] = owner;
        }
      }
      dependents_by_bead.set(bead_id, bucket);
    }
    for (const [bead_id, blockers] of Object.entries(bead_blocked_by)) {
      if (Array.isArray(blockers)) {
        blocked_by_map.set(
          bead_id,
          blockers.filter(
            (/** @type {unknown} */ id) =>
              typeof id === 'string' && id.length > 0
          )
        );
      }
    }
    const done_lane = Array.isArray(workspace.done) ? workspace.done : [];
    for (const entry of done_lane) {
      if (entry && typeof entry.bead_id === 'string') {
        all_done_locations.push({
          id: entry.bead_id,
          root_dir,
          workspace_name
        });
      }
    }
    /** @type {Map<string, number>} */
    const done_at_by_bead = new Map();
    for (const entry of done_lane) {
      if (
        entry &&
        typeof entry.bead_id === 'string' &&
        typeof entry.added_at === 'number'
      ) {
        done_at_by_bead.set(entry.bead_id, entry.added_at);
      }
    }

    /**
     * @param {string} bead_id
     */
    const base = (bead_id) => ({
      id: bead_id,
      title: titles[bead_id] || bead_id,
      root_dir,
      workspace_name,
      expected_revision,
      draggable: false,
      ...(objectOf(times[bead_id]).created_at
        ? { created_at: objectOf(times[bead_id]).created_at }
        : {}),
      ...(objectOf(times[bead_id]).updated_at
        ? { updated_at: objectOf(times[bead_id]).updated_at }
        : {})
    });

    /**
     * The 완료 행's PR link material — Worker 탭 완료 행과 같은 판정이다. 두
     * 값이 모두 있어야 링크가 되고, 하나라도 없으면 필드를 만들지 않는다
     * (fail-quiet).
     *
     * @param {string} bead_id
     * @returns {{ pr_number: number, pr_url: string }|{}}
     */
    const donePrFields = (bead_id) => {
      const pr = bead_workflow[bead_id]?.chips?.pr;
      return pr && typeof pr.number === 'number' && typeof pr.url === 'string'
        ? { pr_number: pr.number, pr_url: pr.url }
        : {};
    };

    /**
     * One bead's blockers, read from the snapshot decoration (UI-anna §4.3).
     * 대기 행과 같은 규칙이다: 키가 있으면 문자열만 걸러 배열로 싣고, 키가
     * 없으면 필드를 만들지 않는다 — 부재는 "blocker 없음"이 아니라 "모른다"이고,
     * 그 카드는 칩을 그리지 않는다(fail-quiet).
     *
     * @param {string} bead_id
     * @returns {{ blocked_by?: string[] }}
     */
    const decoratedBlockedBy = (bead_id) => {
      if (!Object.hasOwn(bead_blocked_by, bead_id)) {
        return {};
      }
      return {
        blocked_by: Array.isArray(bead_blocked_by[bead_id])
          ? bead_blocked_by[bead_id].filter(
              (/** @type {unknown} */ blocker_id) =>
                typeof blocker_id === 'string' && blocker_id.length > 0
            )
          : []
      };
    };

    /**
     * Slot 4's dependency-chip material (선행 대기 계층 §5.1). 현재 blocker
     * 키가 있으면 그 목록이 열린 선행을 소유하고, attempt의 동결 목록에서 빠진
     * ID는 해제 칩 재료로 따로 보존한다. 키가 없을 때만 동결 목록을 합친다.
     *
     * 강등된 선행 대기 행(스펙 §5.3)은 타일이 없으므로 `wait` 대신 그 bead의
     * 마지막 구현 attempt에서 뽑은 동결 목록을 `frozen_blockers`로 받는다 —
     * 판정식은 타일과 같다.
     *
     * @param {string} bead_id
     * @param {import('./running-grid.js').WaitTile|null|undefined} wait
     * @param {Array<{ id: string }>|null} [frozen_blockers]
     * @returns {{ blocked_by?: string[], wait?: import('./running-grid.js').WaitTile }}
     */
    const blockedByFields = (bead_id, wait, frozen_blockers = null) => {
      const decorated = decoratedBlockedBy(bead_id);
      if (wait?.recovery) {
        return { ...decorated, wait };
      }
      // 선행 대기 admission의 blockers도 같은 재료다 (UI-d3i1 §5.4): attempt가
      // 없는 큐 항목은 `wait`가 없고, 증명된 blocker는 그 record에만 있다.
      const frozen = blockerIdsOf(wait?.blockers || frozen_blockers);
      const proven_ids = provenBlockerIds(admission, bead_id);
      if (Object.hasOwn(bead_blocked_by, bead_id)) {
        const open = decorated.blocked_by || [];
        // attempt가 없는 admission 행에서는 증명된 blocker가 동결 목록의 자리를
        // 대신한다 (스펙 §5.3).
        const held_frozen = frozen.length > 0 ? frozen : proven_ids;
        const resolved = held_frozen.filter(
          (/** @type {string} */ id) => !open.includes(id)
        );
        if (resolved.length > 0) {
          resolved_blockers_by_key.set(`${root_dir}\u0000${bead_id}`, resolved);
        }
        return {
          blocked_by: open,
          ...(wait ? { wait } : {})
        };
      }
      const waited = [...frozen, ...proven_ids];
      if (waited.length === 0) {
        return wait ? { ...decorated, wait } : decorated;
      }
      /** @type {string[]} */
      const merged = [...(decorated.blocked_by || [])];
      for (const id of waited) {
        if (!merged.includes(id)) {
          merged.push(id);
        }
      }
      return {
        blocked_by: merged,
        ...(wait ? { wait } : {})
      };
    };

    // 강등된 선행 대기 행의 동결 선행 (스펙 §5.3): 타일이 없어진 자리에서 4b
    // `🔓` 칩의 재료가 되는 것은 그 attempt가 판정 시점에 증명한 목록 하나다.
    /** @type {Map<string, Array<{ id: string }>>} */
    const prerequisite_wait_blockers = new Map();
    for (const [bead_id, held] of heldAttemptStates(
      attempts,
      done_at_by_bead
    )) {
      if (
        held.run_state === 'waiting' &&
        held.attempt?.cause === 'prerequisite_unmet' &&
        !prerequisiteWaitDrawsTile(held.attempt, { admission, bead_blocked_by })
      ) {
        prerequisite_wait_blockers.set(
          bead_id,
          waitProjection(held.attempt).blockers
        );
      }
    }

    // Reserve direct seats before looking at possibly older attempts, sessions and PRs.
    /** @type {Map<string, import('../../utils/failure-sentences.js').DirectPrerequisite>} */
    const direct_waits = new Map();
    if (Array.isArray(workspace.direct_prerequisites)) {
      for (const wait of workspace.direct_prerequisites) {
        direct_waits.set(wait.bead_id, wait);
      }
    }
    /** @type {Set<string>} */
    const claimed = new Set();
    /** @type {Set<string>} */
    const running_claimed = new Set();
    const session_ownership = sessionOwnershipMap(
      /** @type {any} */ (workspace).session_ownership
    );
    // A failure a session took over draws as that session's tile only
    // (UI-68r5 §3.4): its serial-lane occupancy stays the server's lease, but
    // no occupant row repeats it.
    const human_wait = objectOf(Reflect.get(workspace, 'human_wait'));
    const session_wait_owners = objectOf(human_wait.sessions);
    const human_wait_records = objectOf(human_wait.records);
    const { yielded_bead_ids } = activeAttemptStates(
      attempts,
      done_at_by_bead,
      session_ownership
    );

    for (const [bead_id, live] of activeByBead(attempts, done_at_by_bead, {
      discard_operations,
      observations,
      bead_timelines,
      attempt_summary,
      provider_hold: objectOf(workspace.provider_hold),
      auto_resume_pending: Array.isArray(workspace.auto_resume_pending)
        ? workspace.auto_resume_pending
        : [],
      account_catalog: objectOf(workspace.account_catalog),
      runner_catalog,
      admission,
      bead_blocked_by,
      // The server's session ownership material (UI-68r5 §3.4): the same
      // third seat input its session exclusion and running count read.
      session_ownership
    })) {
      if (direct_waits.has(bead_id)) {
        continue;
      }
      claimed.add(bead_id);
      running_claimed.add(bead_id);
      // Worker 실행 중 타일 전용 필드 (UI-4tud §4.3). 재료가 없으면 키 자체를
      // 만들지 않는다 (fail-quiet) — Monitor 타일 표시는 그대로다.
      const attempt = attempt_by_id.get(live.attempt_id) || null;
      const overlay = overlay_by_key.get(`${root_dir}\u0000${bead_id}`);
      const base_exception = baseException(
        declared_base,
        attempt ? attempt.target_base : null
      );
      const conflict_resolution = attempt
        ? resolvesConflict(attempt, attempt_by_id)
        : false;
      const verify_hold = attempt && activeVerifyRepairHold(workspace, attempt);
      const continuation_label = [
        attempt?.auto_resume_kind === 'provider_wait' &&
        live.run_state === 'running'
          ? '공급자 대기 후 자동 재개'
          : '',
        accountSwitchLabel(attempt, workspace.account_catalog)
      ]
        .filter(Boolean)
        .join(' · ');
      // quick_fix 착지 진행 (`prWaitProgress`): 착지 중인 attempt만 그 줄을 얻고,
      // 나머지 타일에는 키가 없다.
      const quickfix_landing =
        attempt &&
        attempt.quickfix_lane === true &&
        attempt.quickfix_landing &&
        typeof attempt.quickfix_landing === 'object'
          ? attempt.quickfix_landing
          : null;
      const landing_reason =
        quickfix_landing &&
        typeof quickfix_landing.reason === 'string' &&
        quickfix_landing.reason.length > 0
          ? quickfix_landing.reason
          : null;
      const deploy_wait = quickfixDeployProgress(attempt, { card: true });
      const deployment = deploy_wait && attempt?.quickfix_deploy;
      const landing_input =
        quickfix_landing && !deploy_wait
          ? {
              bead_id,
              merge_sha: quickfix_landing.head_sha,
              cleanup_cursor: quickfix_landing.cursor,
              merge_progress:
                attempt?.status === 'running' && landing_reason === null
                  ? { step: quickfix_landing.cursor }
                  : null,
              cleanup_failed: landing_reason
                ? { step: quickfix_landing.cursor, reason: landing_reason }
                : null,
              repo_operations
            }
          : null;
      let landing = landing_input && prWaitProgress(landing_input);
      if (landing_input && landing?.operation?.state === 'running') {
        // PR ordering cannot identify a unique direct run. Reuse the exact
        // subject and cursor checks for each possible live operation.
        const matches = repo_operations.filter(
          (operation) =>
            operation?.state === 'running' &&
            prWaitProgress({ ...landing_input, repo_operations: [operation] })
              ?.operation?.state === 'running'
        );
        if (
          matches.length !== 1 ||
          matches[0].source === 'manual' ||
          (matches[0].kind === 'verify' &&
            matches[0].verify_stage === 'pre_merge') ||
          !landing.operation.id
        ) {
          landing = prWaitProgress({ ...landing_input, repo_operations: [] });
        }
      }
      // The issues that fix an open stop are its prerequisites (UI-npf7): the
      // closed ones read as released, and an undecorated snapshot still names
      // them all.
      const blocker_fields = deploy_wait
        ? {}
        : blockedByFields(
            bead_id,
            live.wait,
            (live.continuity?.fix_ids || []).map(
              (/** @type {string} */ id) => ({ id })
            )
          );
      running.push({
        ...base(bead_id),
        lane: 'running',
        ...blocker_fields,
        ...laneOriginFields(attempt),
        attempt_id: live.attempt_id,
        ...(attempt?.session_return
          ? { session_return: attempt.session_return }
          : {}),
        ...(human_wait_records[bead_id]?.attempt_id === live.attempt_id &&
        ['accepted', 'rejected'].includes(human_wait_records[bead_id].stage)
          ? { human_wait: human_wait_records[bead_id] }
          : {}),
        run_state: live.run_state,
        ...(deploy_wait ? { deploy_wait } : {}),
        ...(deployment?.execution_hold === 'deployment_unconfirmed'
          ? {
              held_deploy: repo_operations.find(
                (op) =>
                  op.operation_id === deployment.id &&
                  op.attempt_id === deployment.attempt_id
              )
            }
          : {}),
        ...(deployment &&
        !deployment.execution_hold &&
        !deployment.execution_ended &&
        !['queued', 'retry_pending'].includes(deployment.state)
          ? { deployment }
          : {}),
        ...(live.exec === 'session' ? { exec: 'session' } : {}),
        status: live.status || undefined,
        ...(live.status_label ? { status_label: live.status_label } : {}),
        ...(attempt?.restored_window === 'blocked' && !live.failure
          ? {
              wait_reasons: [
                {
                  kind:
                    live.run_state === 'retry_wait' ? 'retry_wait' : 'recovery',
                  subject: { root_dir, bead_id },
                  headline: restoredWindowSentence(
                    attempt.restored_window_reason
                  ),
                  release: '창과 실행 상태를 다시 확인합니다.',
                  verdict: 'action_required',
                  actions: [],
                  targets: [],
                  notify_plan: { on_complete: 'none', on_overdue: 'discord' }
                }
              ]
            }
          : {}),
        // 실행중 타일의 route 칩 재료 (UI-yrzu §7.2). 그 버드의 항목이 아직
        // 채워지지 않았으면 칩만 생략된다.
        workflow: /** @type {any} */ (bead_workflow[bead_id] || null),
        can_pause: live.can_pause,
        can_resume: live.can_resume,
        ...(live.continuity ? { continuity: live.continuity } : {}),
        ...humanResumeFields(live),
        ...(live.discord_delivery
          ? { discord_delivery: live.discord_delivery }
          : {}),
        ...(live.user_paused === true
          ? {
              user_paused: true,
              ...(live.paused_refusal
                ? { paused_refusal: live.paused_refusal }
                : {}),
              ...(live.paused_handback
                ? { paused_handback: live.paused_handback }
                : {})
            }
          : {}),
        started_at: live.started_at,
        last_event_at: live.last_event_at,
        ...(live.hub_handoff_accounts
          ? { hub_handoff_accounts: live.hub_handoff_accounts }
          : {}),
        last_activity: live.last_activity,
        legs: live.legs,
        runner: live.runner,
        model: live.model,
        effort: live.effort,
        speed: live.speed,
        resumed_from: live.resumed_from,
        continuation_mode: live.continuation_mode,
        usage: live.usage,
        failure: live.failure || null,
        hold: live.hold || null,
        // 선행 대기의 재료 (선행 대기 계층 §5.1). 실패와 별개 키이므로 타일이
        // 실패 팝오버를 얻지 않고, 없으면 held 본문이 그려지지 않는다.
        wait: deploy_wait ? null : blocker_fields.wait || live.wait || null,
        // backoff 사실은 실패와 별개 키다 (UI-5ym8 §6): `retry_wait` 타일의
        // 배지가 이것만으로 그려지고, `failed` 타일에서는 팝오버의 재시도 이력
        // 줄이 같은 값을 읽는다.
        retry: live.retry || null,
        exec_chips: {
          orchestration: formatAttemptOrchestrationChip(live),
          // worker 칩은 그 attempt가 기록한 runner를 controller로 삼아 푼다
          // (Worker `attemptExecChips`). 재료가 없는 스냅샷은 `null`이다.
          worker: attemptWorkerChip(
            objectOf(state),
            overlay,
            live.runner || null
          )
        },
        discard: deploy_wait
          ? undefined
          : discardProjection(discard_operations, bead_id, {
              attempt_id: live.attempt_id,
              merged:
                live.failure?.confirmation === 'merged' ||
                objectOf(observations[bead_id]).pr?.state === 'MERGED'
            }),
        ...(conflict_resolution ? { conflict_resolution: true } : {}),
        ...(attempt?.verify_repair ? { verify_repair: true } : {}),
        ...(verify_hold?.summary
          ? { verify_failure: verify_hold.summary }
          : {}),
        ...(continuation_label ? { continuation_label } : {}),
        ...(base_exception ? { base_exception } : {}),
        ...(landing ? { landing } : {}),
        badges: deploy_wait
          ? [deploy_wait.label]
          : live.run_state === 'paused'
            ? ['⏸ 일시정지']
            : live.run_state === 'failed'
              ? ['⚠ 실패']
              : live.run_state === 'parked'
                ? ['⏸ 확인 필요']
                : live.run_state === 'retry_wait'
                  ? ['↻ 재시도 대기']
                  : live.run_state === 'waiting'
                    ? live.wait?.recovery
                      ? live.wait.recovery.label
                        ? [`⏸ ${live.wait.recovery.label}`]
                        : []
                      : ['⛓ 선행 대기']
                    : live.run_state === 'provider_hold'
                      ? ['공급자 보류']
                      : [],
        // 경보는 실패의 것이다 (UI-5ym8 §2): 파킹도 backoff 대기도 큐를 세우지
        // 않으므로, 그것들을 붉게 물들이면 "타일이 서면 큐가 멈춘 것"이라는
        // 낡은 읽기를 다시 가르치게 된다.
        alert: live.run_state === 'failed'
      });
    }

    // 돌고 있는 리뷰 세션 (UI-d7fy §5.5). **비점유** 타일이다: `claimed`에
    // 넣지 않으므로 그 bead는 PR 대기 레인의 점유자로 그대로 남고, 여기에는
    // 지금 실제로 돌고 있는 리뷰 세션이 함께 보일 뿐이다. 점유
    // 계산(`activeByBead`)은 구현 attempt만 본다 — 그대로 둔다.
    for (const [bead_id, review] of reviewSessionAttemptStates(attempts)) {
      if (
        direct_waits.has(bead_id) ||
        running.some((item) => item.id === bead_id)
      ) {
        continue;
      }
      const a = review.attempt;
      running.push({
        ...base(bead_id),
        lane: 'running',
        kind: 'session',
        // 이 타일은 `non_occupying`이라 PR 대기 점유자와 함께 보인다 (§4.3):
        // 두 카드가 같은 bead의 같은 blocker를 말하는 것은 사실이 어긋나는
        // 것이 아니라 같은 사실이 두 자리에 서는 것이다.
        ...decoratedBlockedBy(bead_id),
        attempt_id: typeof a.attempt_id === 'string' ? a.attempt_id : '',
        run_state: /** @type {const} */ ('running'),
        status: 'running',
        non_occupying: true,
        workflow: /** @type {any} */ (bead_workflow[bead_id] || null),
        // 리뷰 세션은 사람이 재개·일시정지할 대상이 아니다: 큐가 그 lifecycle의
        // 주인이고, 여기서 손대면 CAS가 늦은 결과로 만들 수 있다.
        can_pause: false,
        can_resume: false,
        started_at: review.started_at,
        last_event_at:
          typeof a.last_event_at === 'number' ? a.last_event_at : null,
        last_activity:
          a.last_activity && typeof a.last_activity === 'object'
            ? a.last_activity
            : null,
        legs: observedLegs(a, runner_catalog),
        runner: typeof a.runner === 'string' ? a.runner : null,
        model: typeof a.model === 'string' ? a.model : null,
        effort: typeof a.effort === 'string' ? a.effort : null,
        speed: typeof a.speed === 'string' ? a.speed : null,
        resumed_from: null,
        continuation_mode: null,
        usage: sumAttemptUsage({ review: a }, a.bead_id, runner_catalog),
        exec_chips: {
          orchestration: formatAttemptOrchestrationChip(a),
          worker: null
        },
        // 이 bead는 머지 큐 안에 있다 — 폐기는 [취소] 뒤에야 열린다.
        discard: discardProjection(discard_operations, bead_id, {
          merge_queued: true
        }),
        badges: [review.origin === 'auto' ? 'self 리뷰 · 자동' : '리뷰'],
        alert: false
      });
    }

    // 세션이 `in_progress`로 잡은 이슈 (UI-yrzu §5). Worker 타일 직후, 같은
    // `claimed` 집합이다 — 서버가 이미 활성 attempt와 레인 멤버를 뺐지만
    // (§4.2), 스냅샷 사이의 경합은 클라이언트가 한 번 더 막는다.
    for (const entry of Array.isArray(workspace.session_active)
      ? workspace.session_active
      : []) {
      const bead_id = entry && entry.bead_id;
      if (
        typeof bead_id !== 'string' ||
        claimed.has(bead_id) ||
        direct_waits.has(bead_id)
      ) {
        continue;
      }
      claimed.add(bead_id);
      if (Array.isArray(entry.blocked_by) && entry.blocked_by.length > 0) {
        blocked_by_map.set(
          bead_id,
          entry.blocked_by.filter(
            (/** @type {unknown} */ id) =>
              typeof id === 'string' && id.length > 0
          )
        );
      }
      const session_wait = external_by_bead.get(
        `${workspace.root_dir}\u0000${bead_id}`
      );
      // 세션 소유 외부 대기 (UI-l48z §4.1): 세션이 살아 있지 않으므로 경과
      // 시계를 돌리지 않는다 — 경과는 잡 제출 기준 headline이 말한다.
      const external_record =
        session_wait && session_wait.owner_kind === 'session'
          ? session_wait
          : null;
      const human_wait_owner = session_wait_owners[bead_id];
      const human_wait_record = human_wait_records[bead_id];
      const show_human_wait =
        human_wait_record?.attempt_id === null &&
        (human_wait_record.stage === 'accepted' ||
          (human_wait_record.stage === 'rejected' &&
            human_wait_owner &&
            human_wait_record.execution_generation ===
              human_wait_owner.execution_generation &&
            human_wait_record.session_ref === human_wait_owner.session_ref));
      running.push({
        ...base(bead_id),
        title: entry.title || titles[bead_id] || bead_id,
        lane: 'running',
        kind: 'session',
        direct_session: workspace.direct_session,
        has_external_wait: entry.has_external_wait === true || !!session_wait,
        handoff_pending: entry.handoff_pending === true,
        direct_handoff_blocked:
          yielded_bead_ids.has(bead_id) ||
          queue_lane.some(
            (/** @type {any} */ row) => row.bead_id === bead_id
          ) ||
          serial_lanes.some((/** @type {any} */ lane) =>
            lane.entries.some(
              (/** @type {any} */ row) => row.bead_id === bead_id
            )
          ) ||
          !!session_wait ||
          entry.has_external_wait === true,
        ...(show_human_wait ? { human_wait: human_wait_record } : {}),
        status: entry.status === 'open' ? 'open' : 'in_progress',
        // 세션 타일의 경과는 시작 시각이 없으면 마지막 갱신 시각으로 물러나고,
        // 둘 다 없으면 경과·활동 줄이 통째로 생략된다 (§5·§10).
        ...(external_record
          ? { external_wait: external_record }
          : {
              started_at:
                validTime(entry.started_at) ??
                validTime(entry.updated_at) ??
                undefined,
              updated_at: validTime(entry.updated_at) ?? undefined
            }),
        workflow: /** @type {any} */ (entry.workflow || null),
        labels: Array.isArray(entry.labels) ? entry.labels : [],
        spec_id: typeof entry.spec_id === 'string' ? entry.spec_id : '',
        blocked: entry.blocked === true,
        ...(Array.isArray(entry.blocked_by)
          ? {
              blocked_by: entry.blocked_by.filter(
                (/** @type {unknown} */ blocker_id) =>
                  typeof blocker_id === 'string' && blocker_id.length > 0
              )
            }
          : {}),
        // attempt가 없으므로 운영할 것이 없다 (§6): 드래그도 일시정지도 폐기도
        // 이 타일의 사실이 아니다.
        draggable: false,
        can_pause: false,
        can_resume: false,
        exec_chips: null,
        usage: directSessionUsage(entry.session_observation, runner_catalog),
        legs: observedLegs(
          {
            legs: Array.isArray(entry.session_observation?.delegations)
              ? entry.session_observation.delegations.map(
                  (/** @type {any} */ delegation) => ({
                    label: [
                      delegation.agent_type ||
                        delegation.agent_path
                          ?.split('/')
                          .filter(Boolean)
                          .pop() ||
                        '위임',
                      delegation.forwarded?.runtime ??
                        entry.session_observation.provider,
                      delegation.forwarded?.model ?? delegation.model,
                      delegation.forwarded
                        ? delegation.forwarded.effort
                        : entry.session_observation.provider === 'codex'
                          ? delegation.effort
                          : null
                    ]
                      .filter(Boolean)
                      .join(' · '),
                    state:
                      delegation.status === 'running'
                        ? 'live'
                        : delegation.status === 'done'
                          ? 'done'
                          : delegation.status === 'interrupted'
                            ? 'interrupted'
                            : 'failed',
                    runtime: entry.session_observation.provider,
                    last_activity: delegation.last_activity,
                    last_event_at: delegation.last_event_at,
                    model: delegation.model ?? null,
                    usage: delegation.usage ?? null,
                    native: entry.session_observation.provider === 'codex'
                  })
                )
              : []
          },
          runner_catalog
        ),
        last_activity: entry.session_observation?.last_activity ?? null,
        // 세션 정체·transcript 좌표 (UI-4xzk §6.4). 서버가 같은 스캔에서
        // 투영하며, 키가 없거나 전 항목이 malformed면 빈 배열이다.
        session_refs: Array.isArray(entry.session_refs)
          ? entry.session_refs
          : [],
        // `[마무리]` (UI-lxxf §3.1): 술어는 한 곳이 정한다. 외부 대기는 레코드가
        // 아니라 Bead의 키가 판정하므로 투영 플래그와 붙은 레코드를 함께 본다.
        ...(entry.handoff_pending
          ? {}
          : sessionFinishFields(
              {
                direct_session: workspace.direct_session,
                session_refs: entry.session_refs,
                has_external_wait: entry.has_external_wait === true,
                external_wait: session_wait,
                finish_sent_at: entry.finish_sent_at
              },
              now
            )),
        badges: [],
        alert: false
      });
    }

    for (const entry of Array.isArray(workspace.pr_wait)
      ? workspace.pr_wait
      : []) {
      const bead_id = entry && entry.bead_id;
      if (
        typeof bead_id !== 'string' ||
        claimed.has(bead_id) ||
        direct_waits.has(bead_id)
      ) {
        continue;
      }
      claimed.add(bead_id);
      // 레인 소속과 좌표만 싣는다 (UI-f2sy §4): 배지·버튼·머지 큐 위치 같은 줄
      // 재료는 두 탭이 저장소마다 부르는 공유 투영 `pr-wait-row.js`가 만든다 —
      // 여기에 간이 재료를 두면 같은 줄을 두 벌이 다르게 말한다.
      pr_wait.push({
        ...base(bead_id),
        lane: 'pr_wait',
        ...(last_impl_by_bead.get(bead_id)?.discord_delivery
          ? {
              discord_delivery: last_impl_by_bead.get(bead_id)?.discord_delivery
            }
          : {}),
        ...(entry.merge_sha ? { merge_sha: entry.merge_sha } : {}),
        ...prWaitLaneOriginFields(entry, last_impl_by_bead),
        ...(last_impl_by_bead.get(bead_id)?.exec === 'session'
          ? { exec: 'session' }
          : {}),
        ...decoratedBlockedBy(bead_id),
        // 대기 행과 같은 route 칩 재료 (UI-yrzu §5·§7.2).
        workflow: /** @type {any} */ (bead_workflow[bead_id] || null)
      });
    }

    /**
     * Project one parallel or serial waiting row (UI-2gi1 §5).
     *
     * @param {any} entry
     * @param {'queue'|'s1'|'s2'|'s3'|'s4'|'s5'} lane
     * @param {number} queue_index
     * @param {number} queue_length
     * @returns {LaneItem|null}
     */
    const waitingItem = (entry, lane, queue_index, queue_length) => {
      const bead_id = entry && entry.bead_id;
      if (typeof bead_id !== 'string' || claimed.has(bead_id)) {
        return null;
      }
      claimed.add(bead_id);
      const direct = direct_waits.get(bead_id);
      const badge =
        direct &&
        representativeWaitReason(
          reasons_by_subject.get(`${root_dir}\u0000${bead_id}`)
        );
      const parked = !direct && revise_parked[bead_id];
      const projected_discard = discardProjection(discard_operations, bead_id);
      const discard = projected_discard.operation ? projected_discard : null;
      // 서버 투영의 `exec_pins`는 exec 칩의 재료이자 칩 바인딩 판정의 재료다
      // (UI-wg68 §5.1): 17핀 옆에 `applied_exec_preset`·`chip_preset_source`가
      // 실려 오므로 오버레이 metadata가 없는 행도 상태를 그릴 수 있다. 오버레이가
      // 오면 더 넓고 더 최신인 그쪽이 이 값을 덮는다.
      const chip_pins = chipPinsOf(entry);
      const exec_chips = chip_pins
        ? execChipsFor(
            objectOf(state),
            chip_pins,
            objectOf(bead_workflow[bead_id]).route || null
          )
        : null;
      /** @type {LaneItem} */
      const item = {
        ...base(bead_id),
        lane,
        // 유예 칩(`⏳`)과 `[지금 시작]`의 유일한 판정 재료 (UI-q1tg §3.3). 큐
        // 항목이 이미 갖고 있는 값을 읽기만 하고, 없으면 필드 자체가 없다.
        ...(direct ? { direct_prerequisite: true } : {}),
        ...(!direct && typeof entry.added_at === 'number'
          ? { added_at: entry.added_at }
          : {}),
        // 대기 행의 route 칩 재료 (UI-yrzu §5·§7.2). 서버는 이미 대기 레인
        // 멤버에게 `bead_workflow`를 실어 준다 — 없으면 칩만 생략된다.
        workflow: /** @type {any} */ (bead_workflow[bead_id] || null),
        // 데스크톱의 유일한 적재 수단이 드래그다 (§6) — 대기 행은 끌 수 있다.
        ...(exec_chips ? { exec_chips } : {}),
        ...(chip_pins ? { chip_metadata: chip_pins } : {}),
        draggable: !discard,
        discard: discard || undefined,
        // 출발 전까지 대기 행도 같은 칩을 단다 (D8) — 출발이 새 attempt를 만들면
        // 서버가 항목을 지운다.
        ...withdrawnFields(withdrawn_beads, bead_id),
        reason: direct
          ? directPrerequisiteSentence(
              direct,
              badge?.kind === 'prerequisite' ||
                badge?.kind === 'prerequisite_foreign'
            )
          : last_impl_by_bead.get(bead_id)?.restored_window_reason
            ? restoredWindowSentence(
                last_impl_by_bead.get(bead_id)?.restored_window_reason
              )
            : admissionBadge(admission, bead_id, now),
        ...(!direct && admission[bead_id]?.stale === true
          ? { rereview_required: true }
          : {}),
        seq: queue_index + 1,
        queue_position: queue_index + 1,
        queue_index,
        queue_length,
        badges: parked ? ['⏸ REVISE 파킹'] : [],
        alert: !!parked,
        revise_action: !!parked,
        revise_enabled: !!parked && !discard,
        revise_title: parked
          ? parked.notes_tail
            ? `REVISE findings (자세히는 카드 클릭 → 이슈 상세):\n${parked.notes_tail}`
            : 'notes의 REVISE finding을 스펙에 반영하는 처분 세션을 띄웁니다'
          : ''
      };
      const decorated = blockedByFields(
        bead_id,
        null,
        prerequisite_wait_blockers.get(bead_id) || null
      );
      if (Object.hasOwn(decorated, 'blocked_by')) {
        item.blocked_by = decorated.blocked_by;
      }
      return item;
    };

    for (let i = 0; i < queue_lane.length; i++) {
      const item = waitingItem(queue_lane[i], 'queue', i, queue_lane.length);
      if (!item) {
        continue;
      }
      queue.push(item);
      const bucket = queue_by_root.get(root_dir);
      if (bucket) {
        bucket.push(item);
      } else {
        queue_by_root.set(root_dir, [item]);
      }
    }

    /**
     * Display projection of an occupying bead. 점유자는 이 레인 DOM에 행으로 없고(실행중/PR 대기
     * 레인 소속) 여기서는 ghost 행으로만 보이므로 드롭 인덱스에 관여하지 않는다.
     *
     * @param {string} bead_id
     * @returns {MonitorOccupant}
     */
    const occupantOf = (bead_id) => {
      // 폐기 중인 Bead는 PR 대기 행이든 attempt 상태가 무엇이든 폐기를 먼저 본다
      // (UI-ey6v §3.2): PR 대기 항목은 폐기가 끝날 때까지 남는다.
      const discarding = Boolean(
        discardProjection(discard_operations, bead_id).operation
      );
      const in_pr_wait = pr_wait.find(
        (item) => item.id === bead_id && item.root_dir === root_dir
      );
      if (in_pr_wait) {
        return {
          id: bead_id,
          title: in_pr_wait.title,
          badge: discarding ? '폐기 중 · 점유' : 'PR 대기 · 점유'
        };
      }
      const live = running.find(
        (item) => item.id === bead_id && item.root_dir === root_dir
      );
      // 점유가 실행중 레인보다 오래 산다: ✕로 닫힌 실패는 타일에서 빠지지만 레인은 계속
      // 붙잡는다. 레인 목록만 보면 그 실패를 '실행 중'이라고 부르게 되므로, 타일이 없을
      // 때는 attempt 상태를 직접 읽는다.
      const status =
        live?.run_state || lastImplementationStatus(attempts, bead_id);
      const badge = discarding
        ? '폐기 중 · 점유'
        : (OCCUPANT_BADGES.get(status || '') ?? '점유');
      return {
        id: bead_id,
        title: live ? live.title : base(bead_id).title,
        badge,
        ...withdrawnDiscardFields(withdrawn_beads, discard_operations, bead_id)
      };
    };

    /** @type {MonitorSerialSublane[]} */
    const configured_serial = [];
    for (
      let lane_index = 0;
      lane_index < Math.max(serial_lane_count, serial_lanes.length);
      lane_index++
    ) {
      const id = /** @type {'s1'|'s2'|'s3'|'s4'|'s5'} */ (`s${lane_index + 1}`);
      const lane = serial_by_id.get(id);
      const entries = lane && Array.isArray(lane.entries) ? lane.entries : [];
      const lane_state = objectOf(lane_states[id]);
      // 세션이 넘겨받은 실패의 점유는 점유 행으로 그리지 않는다 (UI-68r5 §3.4) —
      // 그 Bead는 세션 타일 하나로만 선다. 레인 멤버십과 서버의 점유는 그대로다.
      const occupied_by = Array.isArray(lane_state.occupied_by)
        ? lane_state.occupied_by.filter(
            (/** @type {any} */ bead_id) =>
              typeof bead_id === 'string' && !yielded_bead_ids.has(bead_id)
          )
        : [];
      // 점유 lineage는 ghost 점유 행이 대표한다 (Worker 탭과 같은 문법) — 대기 행으로 또
      // 그리면 같은 일감이 한 레인에 두 번 선다. `claimed`가 실행중 레인만으로는 그것을
      // 막지 못한다: 처리된 실패(✕ dismiss·supersede·done)는 실행중에서 빠지지만 레인
      // 점유는 그것을 해제로 읽지 않는다. `claimed`에는 넣어야 그 bead가 뒤의 후보 레인으로
      // 새어나가지 않는다.
      const ghost_ids = new Set(
        occupied_by.filter((/** @type {string} */ id) => !direct_waits.has(id))
      );
      /** @type {LaneItem[]} */
      const items = [];
      for (let i = 0; i < entries.length; i++) {
        const entry_bead_id = entries[i] && entries[i].bead_id;
        // A held tile can still be the serial head without a server lease
        // (UI-2oef). Preserve its place without changing `occupied_by`.
        if (
          typeof entry_bead_id === 'string' &&
          (ghost_ids.has(entry_bead_id) ||
            (running_claimed.has(entry_bead_id) &&
              !yielded_bead_ids.has(entry_bead_id)))
        ) {
          ghost_ids.add(entry_bead_id);
          claimed.add(entry_bead_id);
          continue;
        }
        const item = waitingItem(entries[i], id, i, entries.length);
        if (!item) {
          continue;
        }
        items.push(item);
        queue.push(item);
      }
      // 설정 수 밖의 빈 레인은 어디에도 서지 않는다 — 넣을 수 없는 보관 칸이다.
      if (
        items.length === 0 &&
        ghost_ids.size === 0 &&
        lane_index >= serial_lane_count
      ) {
        continue;
      }
      configured_serial.push({
        id,
        index: lane_index,
        items,
        raw_length: entries.length,
        occupied_by,
        occupants: Array.from(ghost_ids, occupantOf),
        corrections: Array.isArray(lane_state.corrections)
          ? lane_state.corrections.length
          : 0,
        cycle: lane_state.cycle === true,
        ...(items.length === 0 && ghost_ids.size === 0 ? { empty: true } : {})
      });
    }
    configured_serial_by_root.set(root_dir, configured_serial);
    // 설정된 레인 수가 1이고 그마저 비었으면 Worker 탭은 힌트도 생략한다 (§6):
    // 드롭 타깃이 하나뿐인 병렬 pane과 구분할 것이 없다. 모니터 레포 묶음은 설정된
    // 레인을 모두 그리므로 `configured_serial`을 읽는다 (UI-5cmo §3.1).
    serial_by_root.set(
      root_dir,
      configured_serial.filter(
        (lane) => !(lane.empty === true && serial_lane_count <= 1)
      )
    );

    const place_lanes = Array.from(
      { length: serial_lane_count },
      (_, lane_index) => {
        const id = /** @type {'s1'|'s2'|'s3'|'s4'|'s5'} */ (
          `s${lane_index + 1}`
        );
        const lane = serial_by_id.get(id);
        const entries = lane && Array.isArray(lane.entries) ? lane.entries : [];
        const lane_state = objectOf(lane_states[id]);
        return {
          id,
          index: entries.length,
          length: entries.length,
          occupied_by: Array.isArray(lane_state.occupied_by)
            ? lane_state.occupied_by.filter(
                (/** @type {any} */ bead_id) => typeof bead_id === 'string'
              )
            : []
        };
      }
    );

    for (const entry of Array.isArray(workspace.runnable)
      ? workspace.runnable
      : []) {
      const bead_id = entry && entry.bead_id;
      if (typeof bead_id !== 'string' || claimed.has(bead_id)) {
        continue;
      }
      claimed.add(bead_id);
      const workflow =
        entry.workflow && typeof entry.workflow === 'object'
          ? entry.workflow
          : null;
      // 재개 창이 살아 있는 키 없는 `open` Bead는 후보가 아니라 실행 중 레인의
      // 세션 타일이다 (UI-a119 §3.3). 세션이 클레임하면 앞의 `session_active`
      // 규칙이 이어받고, 레코드가 정산되면 이 규칙이 풀려 후보로 돌아간다.
      const resume_window = (
        interactive_by_bead.get(`${root_dir}\u0000${bead_id}`) || []
      ).find(
        (view) =>
          view.kind === 'external_resume' &&
          view.state === 'live' &&
          view.settled_at === null
      );
      if (resume_window) {
        const updated_at = validTime(entry.updated_at);
        running.push({
          ...base(bead_id),
          title: entry.title || titles[bead_id] || bead_id,
          lane: 'running',
          kind: 'session',
          status: 'open',
          started_at: validTime(resume_window.launched_at) ?? undefined,
          ...(updated_at !== null ? { updated_at } : {}),
          workflow: /** @type {any} */ (workflow),
          labels: Array.isArray(entry.labels) ? entry.labels : [],
          spec_id: typeof entry.spec_id === 'string' ? entry.spec_id : '',
          blocked: entry.blocked === true,
          ...(Array.isArray(entry.blocked_by)
            ? {
                blocked_by: entry.blocked_by.filter(
                  (/** @type {unknown} */ blocker_id) =>
                    typeof blocker_id === 'string' && blocker_id.length > 0
                )
              }
            : {}),
          draggable: false,
          can_pause: false,
          can_resume: false,
          exec_chips: null,
          legs: [],
          last_activity: null,
          session_refs: [],
          badges: [],
          alert: false
        });
        continue;
      }
      const route =
        (workflow && typeof workflow.route === 'string' && workflow.route) ||
        (typeof entry.route === 'string' ? entry.route : null);
      const chip_pins = chipPinsOf(entry);
      const exec_chips = chip_pins
        ? execChipsFor(objectOf(state), chip_pins, route)
        : null;
      // 복잡 판정 (UI-7nhi §3): 서버가 라벨과 사유를 이미 합쳐 `complex_reason`
      // 문자열 하나로 보내므로 레인은 옮기기만 한다. Worker 카드와 같은 칩·같은
      // 툴팁이다.
      const complex_reason =
        typeof entry.complex_reason === 'string' ? entry.complex_reason : '';
      if (Array.isArray(entry.blocked_by) && entry.blocked_by.length > 0) {
        blocked_by_map.set(
          bead_id,
          entry.blocked_by.filter(
            (/** @type {unknown} */ id) =>
              typeof id === 'string' && id.length > 0
          )
        );
      }
      if (Array.isArray(entry.scope)) {
        runnable_scope_by_bead.set(
          bead_id,
          entry.scope.filter(
            (/** @type {unknown} */ path) =>
              typeof path === 'string' && path.length > 0
          )
        );
        runnable_source_by_bead.set(bead_id, {
          spec_path: typeof entry.spec_id === 'string' ? entry.spec_id : '',
          plan_path: typeof entry.plan_path === 'string' ? entry.plan_path : ''
        });
      }
      const has_placement_facts =
        Object.hasOwn(entry, 'route') &&
        Object.hasOwn(entry, 'spec_state') &&
        Object.hasOwn(entry, 'has_description') &&
        Object.hasOwn(entry, 'awaiting_user') &&
        Object.hasOwn(entry, 'worker_ineligible');
      // Both sources carry facts; only legacy server rows lack this bundle.
      const placement = has_placement_facts
        ? placementFromFacts(
            {
              route: typeof entry.route === 'string' ? entry.route : '',
              spec: entry.spec_state,
              has_description: entry.has_description === true,
              awaiting_user: entry.awaiting_user === true,
              worker_ineligible: entry.worker_ineligible === true
            },
            null
          )
        : null;
      // 구 서버 행에는 새 사실 묶음이 없다. 그때만 기존 허용 폴백을 보존한다.
      const eligible = placement ? placement.placeable : true;
      const worker_ineligible = placement
        ? placement.worker_ineligible
        : entry.worker_ineligible === true;
      // `worker-ineligible` places like any other row (UI-lbm5 §4.2): the
      // flag only says the row will run in the session lane.
      const queue_placeable = eligible;
      const placement_chip_facts = placement
        ? {
            route_ok: placement.route_ok,
            awaiting_user: placement.awaiting_user,
            missing_description: placement.missing_description,
            placement_spec: placement.spec,
            ...(entry.shared_error ? { shared_error: entry.shared_error } : {})
          }
        : null;
      /** @type {string[]} */
      const reason_parts = [];
      if (entry.blocked_without_ids === true) {
        reason_parts.push('🔒 blocked');
      }
      if (
        typeof entry.awaiting_user_reason === 'string' &&
        entry.awaiting_user_reason.length > 0
      ) {
        reason_parts.push(entry.awaiting_user_reason);
      }
      const admission_badge = admissionBadge(admission, bead_id, now);
      if (admission_badge) {
        reason_parts.push(admission_badge);
      }
      // 해제 칩은 후보 행만 얻는다 (UI-d13v §5.3): 대기·실행중·PR 대기 행은 이미
      // 출발해 "왜 이제 갈 수 있나"가 의미 없다. 후속 칩은 반대로 네 레인 전부가
      // 얻으므로 (UI-8x90 §4.4) 여기서는 재료만 실어 보내고 부착은 한 곳에서
      // 한다. 재료가 없는 Monitor 행은 그냥 서지 않는다 (fail-quiet).
      const released = releasedChipsFor(bead_id, entry.release_info, now)?.map(
        (chip) => ({
          ...chip,
          ...openTarget({ id: bead_id, root_dir }, chip.id)
        })
      );
      runnable.push({
        ...base(bead_id),
        ...(human_wait_records[bead_id]?.creator_bead_id &&
        ['accepted', 'rejected'].includes(human_wait_records[bead_id].stage)
          ? { human_wait: human_wait_records[bead_id] }
          : {}),
        followup_placement: followup_status[bead_id],
        title: entry.title || titles[bead_id] || bead_id,
        lane: 'runnable',
        draggable: entry.observation !== true && queue_placeable,
        queue_placeable,
        ...(placement_chip_facts || {}),
        ...(worker_ineligible ? { worker_ineligible: true } : {}),
        ...(typeof entry.session_preferred_reason === 'string' &&
        entry.session_preferred_reason.length > 0
          ? {
              session_preferred: true,
              session_preferred_reason: entry.session_preferred_reason
            }
          : {}),
        // 실행 방식 판정 (UI-lbm5 §4.1): 어댑터·서버 투영이 공유 술어로 낸 값을
        // 옮기기만 한다 — `세션 권장` 칩의 눌림 상태가 이것을 읽는다.
        ...(entry.exec_lane === 'session' || entry.exec_lane === 'worker'
          ? { exec_lane: entry.exec_lane }
          : {}),
        // 선행이 실행뿐 아니라 설계까지 막는다는 예외 라벨 (UI-svh6 §4.2).
        // 판정은 어댑터가 이미 접었으므로 레인은 값만 옮긴다 — 재료를 싣지 않는
        // 행에는 키 자체가 없다 (fail-quiet).
        ...(entry.spec_after_blocker === true
          ? { spec_after_blocker: true }
          : {}),
        ...(released ? { dependency_chips: { released } } : {}),
        // 정렬 체인의 `released` 키 재료 (UI-f2sy §6.2): 체인을 레인 항목에
        // 거는 Monitor 탭도 Worker 탭의 어댑터 행과 같은 사실로 순서를 낸다.
        ...(entry.release_info && typeof entry.release_info === 'object'
          ? { release_info: entry.release_info }
          : {}),
        ...(entry.dependents_info && typeof entry.dependents_info === 'object'
          ? { dependents_info: entry.dependents_info }
          : {}),
        ...(entry.plan_group && typeof entry.plan_group === 'object'
          ? { plan_group: entry.plan_group }
          : {}),
        ...withdrawnFields(withdrawn_beads, bead_id),
        reason: reason_parts.join(' · '),
        ...withdrawnDiscardFields(withdrawn_beads, discard_operations, bead_id),
        ...(admission[bead_id]?.stale === true
          ? { rereview_required: true }
          : {}),
        created_at: entry.created_at ?? undefined,
        updated_at: entry.updated_at ?? undefined,
        status: typeof entry.status === 'string' ? entry.status : undefined,
        labels: Array.isArray(entry.labels) ? entry.labels : [],
        // 타입·우선순위 필터의 재료 (UI-p7s2 §6). 어댑터 행이 bd 원본 필드를
        // 실어 오므로 레인은 옮기기만 한다 — 없으면 키를 만들지 않는다.
        ...(typeof entry.issue_type === 'string' && entry.issue_type.length > 0
          ? { issue_type: entry.issue_type }
          : {}),
        ...(typeof entry.priority === 'number'
          ? { priority: entry.priority }
          : {}),
        spec_id: typeof entry.spec_id === 'string' ? entry.spec_id : '',
        // 발행 판정은 서버 투영이 소유한다 (UI-vb7u §3) — 레인은 재계산하지
        // 않고 그 필드만 읽는다.
        published: entry.published === true,
        // Phase 1이 `workflow`를 실어 주므로 실행가능 카드도 Worker와 같은
        // stepper를 그린다. 없으면 route 칩만 남는다 (fail-quiet).
        workflow: /** @type {any} */ (
          workflow || (route ? { route, chips: { route } } : null)
        ),
        ...(exec_chips ? { exec_chips } : {}),
        ...(chip_pins ? { chip_metadata: chip_pins } : {}),
        ...(complex_reason.length > 0 ? { complex_reason } : {}),
        ...(typeof entry.hygiene_kind === 'string' &&
        entry.hygiene_kind.trim().length > 0
          ? { hygiene_kind: entry.hygiene_kind.trim() }
          : {}),
        blocked: entry.blocked === true,
        ...(Array.isArray(entry.blocked_by)
          ? {
              blocked_by: entry.blocked_by.filter(
                (/** @type {unknown} */ blocker_id) =>
                  typeof blocker_id === 'string' && blocker_id.length > 0
              )
            }
          : {}),
        place_index: queue_lane.length,
        place_lanes
      });
    }

    const done_relations = objectOf(workspace.done_relations);
    /** @param {string} bead_id */
    const doneBase = (bead_id) => ({
      ...base(bead_id),
      done_layout: /** @type {const} */ ('three_line'),
      dependency_chips: doneRelationshipChips(
        bead_id,
        done_relations[bead_id],
        now
      )
    });
    for (const entry of done_lane) {
      const bead_id = entry && entry.bead_id;
      if (typeof bead_id !== 'string' || claimed.has(bead_id)) {
        continue;
      }
      claimed.add(bead_id);
      if (
        done_since !== undefined &&
        typeof entry.added_at === 'number' &&
        entry.added_at < done_since
      ) {
        continue;
      }
      const terminal = latestTerminalAttempt(attempts, bead_id);
      const kind =
        terminal && typeof terminal.done_kind === 'string'
          ? terminal.done_kind
          : null;
      const done_exec_chips = attemptExecChips(terminal);
      done.push({
        ...doneBase(bead_id),
        lane: 'done',
        done: true,
        // 완료 행의 route 칩 재료 (UI-q1tg §3.4). Worker 채널은 완료 bead에도
        // `bead_workflow`를 싣는다 — 모니터 채널은 오버레이가 route를 싣고,
        // 아래 오버레이 루프가 그것을 이 자리에 채운다.
        workflow: /** @type {any} */ (bead_workflow[bead_id] || null),
        ...(done_exec_chips ? { exec_chips: done_exec_chips } : {}),
        ...(terminal?.exec === 'session' ? { exec: 'session' } : {}),
        usage: Object.hasOwn(attempt_summary, bead_id)
          ? attempt_summary[bead_id].usage
          : sumAttemptUsage(attempts, bead_id, runner_catalog),
        work_ms: Object.hasOwn(attempt_summary, bead_id)
          ? attempt_summary[bead_id].work_ms
          : sumAttemptWorkMs(attempts, bead_id),
        done_at:
          typeof entry.added_at === 'number' ? entry.added_at : undefined,
        done_kind: kind,
        // 완료 행의 PR 링크 (Worker 완료 행과 같은 재료·같은 모양): stepper와
        // 같은 workflow projection에서 오고, 캐시 미스이거나 bead가 `pr_url`을
        // 핀하지 않았으면 링크만 빠진다 (fail-quiet).
        ...donePrFields(bead_id),
        // 완료 종류 배지 + 이 bead에 섞인 head review·repair 시도 (UI-hk74 §7).
        badges: [
          ...(kind && DONE_KIND_LABELS[kind] ? [DONE_KIND_LABELS[kind]] : []),
          ...(attempt_summary[bead_id]?.review_badges ??
            reviewSessionAttemptBadges(attempts, bead_id))
        ]
      });
    }

    // 세션이 끝낸 일 (UI-4tud §4.1·§4.3). 재료를 만드는 것은 호출자이고
    // (`get-comments` 조회·캐시), 여기서는 완료 레인에 그대로 합쳐 아래에서
    // `done_at` 내림차순으로 다시 정렬한다. 모니터는 전체 기간을 받으므로 여기서 기간을 거른다.
    for (const row of Array.isArray(workspace.session_done)
      ? workspace.session_done
      : []) {
      const bead_id = row && (row.id || row.bead_id);
      if (typeof bead_id !== 'string' || claimed.has(bead_id)) {
        continue;
      }
      if (done_since !== undefined && row.done_at < done_since) {
        continue;
      }
      claimed.add(bead_id);
      done.push({
        ...doneBase(bead_id),
        ...(isWorkflowRoute(row.route)
          ? { workflow: { route: row.route, chips: { route: row.route } } }
          : {}),
        ...row,
        id: bead_id,
        root_dir,
        workspace_name,
        expected_revision,
        lane: 'done',
        done: true
      });
    }

    // 보류 선반 (UI-p7s2 §3.1). `claimed`를 읽지도 쓰지도 않는다 — deferred
    // bead는 어느 레인의 구성원도 아니고, 후보 레인의 배제 판정과도 무관하다.
    // 정렬은 어댑터가 이미 `updated_at` 내림차순으로 정했다.
    for (const entry of Array.isArray(workspace.deferred)
      ? workspace.deferred
      : []) {
      const bead_id = entry && entry.bead_id;
      if (typeof bead_id !== 'string' || bead_id.length === 0) {
        continue;
      }
      const deferred_workflow =
        entry.workflow && typeof entry.workflow === 'object'
          ? entry.workflow
          : null;
      const deferred_route =
        (deferred_workflow &&
          typeof deferred_workflow.route === 'string' &&
          deferred_workflow.route) ||
        (typeof entry.route === 'string' && entry.route.length > 0
          ? entry.route
          : null);
      const deferred_chip_pins = chipPinsOf(entry);
      const deferred_exec_chips = deferred_chip_pins
        ? execChipsFor(objectOf(state), deferred_chip_pins, deferred_route)
        : null;
      // 의존 칩은 후보와 같은 재료·같은 부착 경로다 (§3.2) — 선행 ID는 blocked
      // 칩 조립이 읽는 지도에 넣고, 해제·후속 재료는 후보 행과 같이 싣는다.
      const deferred_blocked_by = Array.isArray(entry.blocked_by)
        ? entry.blocked_by.filter(
            (/** @type {unknown} */ id) =>
              typeof id === 'string' && id.length > 0
          )
        : null;
      if (deferred_blocked_by && deferred_blocked_by.length > 0) {
        blocked_by_map.set(bead_id, deferred_blocked_by);
      }
      const deferred_released = releasedChipsFor(
        bead_id,
        entry.release_info,
        now
      )?.map((chip) => ({
        ...chip,
        ...openTarget({ id: bead_id, root_dir }, chip.id)
      }));
      deferred.push({
        ...base(bead_id),
        followup_placement: followup_status[bead_id],
        title: entry.title || titles[bead_id] || bead_id,
        // 보류 카드는 후보 카드와 같은 렌더러를 쓰므로 레인 토큰도 후보의 것이다
        // (ADR 0014) — 변형은 `variant: 'deferred'` 하나뿐이다.
        lane: 'candidate',
        reason: '',
        draggable: false,
        done: false,
        badges: [],
        alert: false,
        usage: null,
        deferred: true,
        ...(human_wait_records[bead_id]?.stage === 'confirmed'
          ? { human_wait: human_wait_records[bead_id] }
          : {}),
        // 자격을 묻지 않는 선반이다 — 준비도 칩도 `[↴ 대기로]`도 서지 않는다.
        queue_placeable: false,
        ...(deferred_blocked_by ? { blocked_by: deferred_blocked_by } : {}),
        ...(deferred_released
          ? { dependency_chips: { released: deferred_released } }
          : {}),
        ...(entry.dependents_info && typeof entry.dependents_info === 'object'
          ? { dependents_info: entry.dependents_info }
          : {}),
        ...(entry.plan_group && typeof entry.plan_group === 'object'
          ? { plan_group: entry.plan_group }
          : {}),
        // 보류 선반도 후보 카드 렌더러다 (ADR 0014) — 같은 칩을 단다 (D8).
        ...withdrawnFields(withdrawn_beads, bead_id),
        labels: Array.isArray(entry.labels) ? entry.labels : [],
        ...(typeof entry.issue_type === 'string' && entry.issue_type.length > 0
          ? { issue_type: entry.issue_type }
          : {}),
        ...(typeof entry.priority === 'number'
          ? { priority: entry.priority }
          : {}),
        ...(entry.created_at ? { created_at: entry.created_at } : {}),
        ...(entry.updated_at ? { updated_at: entry.updated_at } : {}),
        status: typeof entry.status === 'string' ? entry.status : undefined,
        spec_id: typeof entry.spec_id === 'string' ? entry.spec_id : '',
        published: entry.published === true,
        workflow: /** @type {any} */ (
          deferred_workflow ||
            (deferred_route
              ? { route: deferred_route, chips: { route: deferred_route } }
              : null)
        ),
        ...(deferred_exec_chips ? { exec_chips: deferred_exec_chips } : {})
      });
    }
  }

  // Board live store가 아는 이슈 필드를 모든 레인 행에 덧씌운다 (§4.1) — 지금
  // Worker의 `idToPriority`·`idToFromId`·`beadRec`·`beadExecChips`가 하는 일이다.
  // Candidate exec pins already came from their facts; running chips keep the attempt record.
  if (overlay_by_key.size > 0 || labels_by_key.size > 0) {
    for (const item of [
      ...runnable,
      ...deferred,
      ...queue,
      ...running,
      ...pr_wait,
      ...done
    ]) {
      const item_key = `${item.root_dir}\u0000${item.id}`;
      const overlay = overlay_by_key.get(item_key);
      const bead_labels =
        overlay && Array.isArray(overlay.labels)
          ? overlay.labels
          : labels_by_key.get(item_key);
      // 빈 배열도 옮긴다 — "라벨 없음"이 확인된 사실이고, 배열 부재만 모름이다.
      if (bead_labels && !Array.isArray(item.labels)) {
        item.labels = bead_labels;
      }
      // Bead 속성 필드 (UI-refs §3.3): 레인과 무관하게 모든 항목이 같은 공유
      // 판정으로 싣는다 — 슬롯 1 속성 칩이 어느 레인에서나 같은 재료를 읽는다.
      // metadata를 관측하지 못한 행은 라벨만으로 서는 판정만 받는다.
      const metadata_observed = !!overlay && Object.hasOwn(overlay, 'metadata');
      Object.assign(
        item,
        beadAttributeFields(
          item.labels,
          metadata_observed ? objectOf(overlay.metadata) : null
        )
      );
      if (!overlay) {
        continue;
      }
      if (typeof overlay.priority === 'number') {
        item.priority = overlay.priority;
      }
      // 타입·라벨 필터의 재료 (UI-p7s2 §6). 자기 재료를 이미 싣고 온 행(후보·
      // 보류·닫힘)은 덮지 않는다 — 오버레이는 서버 큐 스냅샷에서 온 행의 빈
      // 자리를 메우는 원천이다.
      if (
        typeof overlay.issue_type === 'string' &&
        overlay.issue_type.length > 0 &&
        typeof item.issue_type !== 'string'
      ) {
        item.issue_type = overlay.issue_type;
      }
      if (typeof overlay.from_id === 'string' && overlay.from_id.length > 0) {
        item.from_id = overlay.from_id;
      }
      if (
        typeof overlay.worker_created_from === 'string' &&
        overlay.worker_created_from.length > 0
      ) {
        item.worker_created_from = overlay.worker_created_from;
      }
      if (
        typeof overlay.worker_created_from_root_dir === 'string' &&
        overlay.worker_created_from_root_dir.length > 0
      ) {
        item.worker_created_from_root_dir =
          overlay.worker_created_from_root_dir;
      }
      // 모니터 채널에는 `bead_workflow`가 없다 (UI-q1tg §3.1) — 대기·완료 행
      // route의 유일한 재료가 오버레이다. 완료 행만이 아니라 route를 실어 보내는
      // 모든 행에 채운다: §3.1이 레인 멤버에게도 route를 싣는 이유가 그 행의 칩
      // 이므로, 완료 행만 읽으면 실은 값이 쓰이지 않는다. 이미 route를 아는
      // 행(Worker 채널·후보 행)은 덮어쓰지 않고, 나머지 workflow 필드도 보존한다
      // (fail-quiet).
      const item_workflow = objectOf(item.workflow);
      const item_chips = objectOf(item_workflow.chips);
      if (
        !item_chips.route &&
        !item_workflow.route &&
        typeof overlay.route === 'string' &&
        overlay.route.length > 0
      ) {
        item.workflow = /** @type {any} */ ({
          ...item_workflow,
          route: overlay.route,
          chips: { ...item_chips, route: overlay.route }
        });
      }
      if (!metadata_observed) {
        continue;
      }
      const metadata = objectOf(overlay.metadata);
      // 칩 바인딩 판정의 재료 (UI-wg68 §5.1): `applied_exec_preset`·
      // `chip_preset_source`와 17핀이 **한 객체에** 있어야 대칭 비교가 선다.
      // 오버레이 metadata가 그 객체의 첫 원천이다 — bead의 metadata 전부이므로
      // 가장 넓다. 없는 행은 아래 `exec_pins` 폴백이 받는다.
      item.chip_metadata = metadata;
      if (item.lane.startsWith('s') || item.lane === 'queue') {
        // 대기 행의 실행 방식 사실 (UI-lbm5 §4.6) — 레인 칩 재료라 대기 행에만
        // 선다. 판정은 위 속성 필드의 `exec_lane`(후보 카드와 같은 공유 술어)이다.
        if (item.exec_lane === 'session') {
          item.exec = 'session';
        }
        const chips = execChipsFor(
          objectOf(state_by_root.get(item.root_dir)),
          metadata,
          // 오버레이가 이 bead의 route를 알면 그쪽이 원천이다 — 큐 스냅샷의
          // `bead_workflow`는 레인 멤버에게만 실리고, 파생 route를 싣지 않는
          // 구서버도 있다 (fail-quiet).
          typeof overlay.route === 'string' && overlay.route.length > 0
            ? overlay.route
            : objectOf(item.workflow).route || metadata.route || null
        );
        if (chips) {
          item.exec_chips = chips;
        }
      }
    }
  }

  // 게이트 투영 (UI-01wh §3.1). 행 투영과 오버레이가 모두 끝난 뒤에 한 번 돈다:
  // 공급자 판정은 행의 **해석 러너**를 쓰고 그 재료가 오버레이 metadata이기
  // 때문이다. 대상은 병렬 큐의 모든 행과 직렬 레인의 첫 대기 행뿐이다 — 직렬
  // 뒤 행의 "지금 갈 수 있나"는 레인 순서가 답하고, 게이트 칩을 얹으면 같은
  // 사실이 레인 길이만큼 반복된다.
  /** @type {Set<string>} */
  const serial_head_seen = new Set();
  for (const item of queue) {
    const gate_input = gate_input_by_root.get(item.root_dir);
    if (!gate_input) {
      continue;
    }
    if (item.lane !== 'queue') {
      const lane_key = `${item.root_dir}\u0000${item.lane}`;
      if (serial_head_seen.has(lane_key)) {
        continue;
      }
      serial_head_seen.add(lane_key);
    }
    if (item.direct_prerequisite) {
      continue;
    }
    const record = gate_input.admission[item.id];
    if (record?.reason === 'cpu_wait' && Number.isSafeInteger(record.at)) {
      const seconds =
        options?.timingSettingsStore?.get?.()?.values.cpu_start_wait_seconds;
      const limit = typeof seconds === 'number' ? seconds : 1200;
      const deadline_at = Number.isSafeInteger(record.deadline_at)
        ? record.deadline_at
        : record.at + limit * 1000;
      if (deadline_at > now) {
        item.cpu_wait = { at: record.at, deadline_at };
      }
    }
    const state = objectOf(state_by_root.get(item.root_dir));
    const overlay = overlay_by_key.get(`${item.root_dir}\u0000${item.id}`);
    // 공급자 판정은 이 bead의 metadata를 **관측한** 뒤에만 한다 — exec 칩과
    // 같은 조건이다. 오버레이가 아직 없거나 metadata 키가 없으면 "핀 없음"이
    // 아니라 "모름"이고, 그때 기본 모델로 판정하면 codex 핀 행에 claude 장애
    // 칩과 우회 버튼이 잠깐 서는 오판이 난다. 큐 게이트 판정은 metadata를
    // 읽지 않으므로 그대로 한다.
    const metadata_observed = !!overlay && Object.hasOwn(overlay, 'metadata');
    const metadata = objectOf(overlay && overlay.metadata);
    const enriched_route =
      metadata_observed &&
      typeof overlay.route === 'string' &&
      overlay.route.length > 0
        ? overlay.route
        : objectOf(item.workflow).route;
    /** @type {Record<string, import('../../utils/execution-defaults.js').ExecutionValue>|null} */
    let rows = null;
    if (metadata_observed) {
      try {
        rows = resolveExecutionSettings({
          pin: metadata,
          global: execGlobalValues(state),
          execution_defaults: state.execution_defaults ?? null,
          runner_catalog: state.runner_catalog ?? null,
          route: isWorkflowRoute(enriched_route)
            ? enriched_route
            : isWorkflowRoute(metadata.route)
              ? metadata.route
              : null,
          controller_runtime: null
        });
      } catch {
        rows = null;
      }
    }
    const runner = rows
      ? resolvedRunnerOf(rows, state.runner_catalog ?? null)
      : null;
    const account =
      runner === null
        ? null
        : resolvedAccountOf(
            metadata,
            runner,
            gate_input.account_catalog,
            gate_input.workspace_account_defaults
          );
    // 선언 두 층만 따로 본다 (impl review r1): 서버 기록의 미해석 판정이 아직
    // 유효한지는 활성 로그인 층을 뺀 이 값으로 가른다.
    const declared =
      runner === null
        ? null
        : declaredAccountOf(
            metadata,
            runner,
            gate_input.workspace_account_defaults
          );
    // 서버 판정이 기록으로 남아 있으면 그것이 재료다 (UI-1l3a §3.3). 자체 판정은
    // 서버 pass가 아직 돌지 않은 행(방금 앉은 행, 자동 진행이 꺼진 저장소)의
    // 예측일 뿐이므로 뒤로 간다.
    const gate =
      providerGateFromRecord(
        objectOf(gate_input.admission[item.id]),
        runner,
        account,
        declared,
        gate_input.provider_hold,
        gate_input.account_catalog
      ) ||
      providerGate(
        runner,
        account,
        gate_input.provider_hold,
        gate_input.account_catalog,
        gate_input.provider_limit_policy
      );
    if (gate) {
      item.gate = gate;
    }
  }

  /** @type {Map<string, number>} */
  const repo_order = new Map();
  states.forEach((entry, index) => {
    if (entry && typeof entry.root_dir === 'string') {
      repo_order.set(entry.root_dir, index);
    }
  });
  const running_sort =
    options && options.running_sort === 'repo' ? 'repo' : 'started';
  running.sort((a, b) => {
    // Worker 타일 전체가 세션 타일 전체보다 앞이다 (UI-yrzu §5): 두 종류는
    // 다른 사실(attempt vs. bead 상태)을 말하므로 섞어 정렬하면 어느 쪽도
    // 훑을 수 없다. `repo` 정렬을 택해도 이 분할이 먼저다.
    const a_session = a.kind === 'session';
    const b_session = b.kind === 'session';
    if (a_session !== b_session) {
      return a_session ? 1 : -1;
    }
    if (a_session && b_session) {
      const diff = timeOf(b.updated_at) - timeOf(a.updated_at);
      return diff !== 0 ? diff : a.id.localeCompare(b.id);
    }
    if (running_sort === 'repo') {
      const a_repo = repo_order.get(a.root_dir) ?? Number.MAX_SAFE_INTEGER;
      const b_repo = repo_order.get(b.root_dir) ?? Number.MAX_SAFE_INTEGER;
      if (a_repo !== b_repo) {
        return a_repo - b_repo;
      }
    }
    const a_started =
      typeof a.started_at === 'number' && Number.isFinite(a.started_at)
        ? a.started_at
        : null;
    const b_started =
      typeof b.started_at === 'number' && Number.isFinite(b.started_at)
        ? b.started_at
        : null;
    if (a_started !== null && b_started !== null && a_started !== b_started) {
      return a_started - b_started;
    }
    if (a_started === null && b_started !== null) {
      return 1;
    }
    if (a_started !== null && b_started === null) {
      return -1;
    }
    return a.id.localeCompare(b.id);
  });
  done.sort((a, b) => (b.done_at ?? 0) - (a.done_at ?? 0));

  // 대기 섹션은 `workspaces_state`를 돌며 만든다 — 큐가 빈 레포에도 후보가
  // 있으면 같은 레포 드롭 타깃이 있어야 한다 (§6).
  const group_sources =
    states.length > 0
      ? states
      : list.map((w) => ({
          root_dir: w && w.root_dir,
          name: w && w.name,
          auto_advance: w && w.auto_advance,
          auto_merge: w && w.auto_merge,
          slots: w && w.slots,
          revision: w && w.revision,
          runner_catalog: w && w.runner_catalog
        }));

  // 자동 진행이 꺼진 저장소 (UI-3pu9 §4.1): 워크스페이스 상태가 `auto_advance`를
  // 정확히 `false`로 말할 때만 담는다. 값이 없거나 읽지 못하면 담지 않아 대기 행이
  // 지금처럼 그려진다 (fail-quiet).
  /** @type {Set<string>} */
  const manual_only_roots = new Set();
  for (const source of group_sources) {
    if (source && typeof source.root_dir === 'string') {
      if (source.auto_advance === false) {
        manual_only_roots.add(source.root_dir);
      }
    }
  }

  /** @type {Set<string>} */
  const roots_with_candidates = new Set(runnable.map((item) => item.root_dir));

  // 슬롯을 점유하는 실행 attempt 수 (§4.3). 세션 타일은 attempt가 아니므로
  // (UI-0a2m) 세지 않고, 일시정지·실패 타일도 슬롯을 놓아 준 상태다.
  /** @type {Map<string, number>} */
  const live_by_root = new Map();
  /** @type {Map<string, MonitorOccupant[]>} */
  const parallel_occupants_by_root = new Map();
  for (const item of running) {
    if (
      item.kind === 'session' ||
      item.non_occupying ||
      item.run_state !== 'running'
    ) {
      continue;
    }
    live_by_root.set(item.root_dir, (live_by_root.get(item.root_dir) || 0) + 1);
    if (item.lane_origin?.kind === 'parallel') {
      const occupants = parallel_occupants_by_root.get(item.root_dir) || [];
      occupants.push({
        id: item.id,
        title: item.title,
        badge: '실행 중 · 점유'
      });
      parallel_occupants_by_root.set(item.root_dir, occupants);
    }
  }
  /** @type {Map<string, LaneItem[]>} */
  const done_by_root = new Map();
  for (const item of done) {
    const bucket = done_by_root.get(item.root_dir);
    if (bucket) {
      bucket.push(item);
    } else {
      done_by_root.set(item.root_dir, [item]);
    }
  }
  /** @type {LaneMergeQueue} */
  const empty_merge = {
    positions: new Map(),
    resolutions: new Map(),
    continuations: new Map(),
    authorities: new Map(),
    state: { active: null, failures: {}, waiting: null },
    auto_excluded: [],
    running: false
  };

  /** @type {LaneQueueGroup[]} */
  const queue_groups = [];
  /** @type {Map<string, LaneQueueGroup>} */
  const groups_by_root = new Map();
  for (const source of group_sources) {
    if (!source || typeof source.root_dir !== 'string') {
      continue;
    }
    const parallel = queue_by_root.get(source.root_dir) || [];
    const serial = serial_by_root.get(source.root_dir) || [];
    const live_count = live_by_root.get(source.root_dir) || 0;
    const has_queue =
      parallel.length > 0 ||
      serial.some((lane) => lane.items.length > 0 || lane.occupants.length > 0);
    const slots =
      typeof source.slots === 'number' && source.slots >= MIN_SLOTS
        ? source.slots
        : MIN_SLOTS;
    /** @type {LaneQueueGroup} */
    const group = {
      live_count,
      over_cap: live_count > slots,
      merge: merge_by_root.get(source.root_dir) || empty_merge,
      token_total: doneTokenTotal(done_by_root.get(source.root_dir) || []),
      cleanup_failures: cleanup_failures_by_root.get(source.root_dir) || [],
      declared_base: declared_base_by_root.get(source.root_dir) ?? null,
      repo_operations: repo_operations_by_root.get(source.root_dir) || [],
      session_inquiries: session_inquiries_by_root.get(source.root_dir) || [],
      root_dir: source.root_dir,
      name: source.name || source.root_dir,
      auto_advance: source.auto_advance === true,
      auto_merge: source.auto_merge === true,
      slots,
      revision: typeof source.revision === 'number' ? source.revision : 0,
      runner_catalog: objectOf(source.runner_catalog),
      items: parallel,
      sublanes: { parallel, serial },
      parallel_occupants: parallel_occupants_by_root.get(source.root_dir) || [],
      serial_lane_count: serial_count_by_root.get(source.root_dir) || 0,
      configured_serial:
        configured_serial_by_root.get(source.root_dir) || serial,
      raw_queue_length: raw_queue_length_by_root.get(source.root_dir) || 0
    };
    // PR 대기 줄의 머지 재료는 대기 레인 표시와 무관하게 모든 저장소가 얻는다
    // (UI-f2sy §4) — PR 대기만 있는 저장소도 머지 큐 위치·자동 제외를 말한다.
    groups_by_root.set(source.root_dir, group);
    // `all`은 대기가 비어도 그룹을 남긴다 (§4.3): 실행 중·PR 대기·완료·저장소
    // 작업만 있는 스냅샷에서도 슬롯·머지 큐·저장소 작업이 살아 있어야 한다.
    if (
      groups_mode !== 'all' &&
      !has_queue &&
      live_count === 0 &&
      !roots_with_candidates.has(source.root_dir)
    ) {
      continue;
    }
    queue_groups.push(group);
  }

  /** @type {LaneModel} */
  const model = {
    runnable,
    runnable_all: runnable,
    runnable_hidden: {
      blocked: 0,
      readiness: 0,
      route: 0,
      priority: 0,
      type: 0,
      label: 0
    },
    deferred,
    deferred_all: deferred.slice(),
    hygiene: [],
    hygiene_all: [],
    runnable_sections: [],
    runnable_flat: candidate_flat,
    queue,
    queue_groups,
    groups_by_root,
    running,
    pr_wait,
    done,
    parallel_rows: [],
    parallel_raw_length: Object.fromEntries(raw_queue_length_by_root),
    owner_of: {}
  };

  const last_attempts = new Map(
    list.map((row) => [
      row.root_dir,
      latestImplementationAttempts(row.attempts)
    ])
  );
  for (const item of [
    ...model.runnable,
    ...model.deferred,
    ...model.queue,
    ...model.running,
    ...model.pr_wait,
    ...model.done
  ]) {
    item.interactive_sessions =
      interactive_by_bead.get(`${item.root_dir}\u0000${item.id}`) || [];
    const workspace = list.find((entry) => entry.root_dir === item.root_dir);
    const planned = workspace?.difficulty_assignments?.[item.id];
    const head = workspace?.pr_observations?.[item.id]?.pr?.head_sha;
    if (head && item.workflow?.review_selections) {
      item.workflow = {
        ...item.workflow,
        review_selections: item.workflow.review_selections.filter(
          (row) => row.gate !== 'implementation' || row.anchor === head
        )
      };
    }
    const started = ['running', 'done', 'pr_wait'].includes(item.lane);
    const run = item.attempt_id
      ? workspace?.attempts?.[item.attempt_id]
      : last_attempts.get(item.root_dir)?.get(item.id);
    if (started) {
      if (run?.difficulty) {
        item.difficulty = {
          ...run.difficulty,
          recorded: true,
          units: run.delegation_sessions?.map((/** @type {any} */ unit) => ({
            model: unit.model,
            effort: unit.effort
          })),
          observed_effort: run.observed_effort
        };
      } else if (planned) {
        item.difficulty = {
          grade: planned.grade,
          status: planned.status,
          rating_source: planned.rating_source
        };
      }
    } else if (planned) {
      item.difficulty = planned;
      if (
        planned.controller?.status === 'pending' ||
        planned.controller?.status === 'blocked'
      ) {
        item.exec_chips = undefined;
      } else if (planned.source === 'auto' || planned.source === 'mixed') {
        item.exec_chips =
          execChipsFor(
            objectOf(state_by_root.get(item.root_dir)),
            planned.values,
            planned.route
          ) || undefined;
      }
    }
    const cards =
      /** @type {Record<string,import('../../../server/worker/deploy-exclusion.js').DeployCard>|undefined} */ (
        workspace?.deploy_cards
      );
    if (
      cards ||
      item.deploy_wait ||
      (item.lane === 'pr_wait' && workspace?.repo_operations?.length)
    ) {
      const attempt = workspace?.attempts?.[item.attempt_id ?? ''];
      const id =
        attempt?.quickfix_deploy?.id ??
        attempt?.quickfix_landing?.deploy_wait?.operation_id ??
        attempt?.quickfix_landing?.deploy_operation_id;
      const pr =
        item.lane === 'pr_wait'
          ? workspace?.pr_wait?.find(
              (/** @type {any} */ entry) => entry?.bead_id === item.id
            )
          : null;
      const progress =
        pr &&
        prWaitProgress({
          bead_id: item.id,
          merge_sha: pr.merge_sha,
          cleanup_cursor: pr.cleanup_cursor,
          merge_progress: workspace?.pr_activity?.[item.id]?.merge_progress,
          cleanup_failed: workspace?.cleanup_failed?.[item.id],
          repo_operations: workspace?.repo_operations
        });
      const current =
        progress?.held_deploy?.operation_id ?? progress?.operation?.id;
      const waiting =
        (id || current) &&
        Array.isArray(workspace?.repo_operations) &&
        workspace.repo_operations.find(
          (/** @type {any} */ op) =>
            op.operation_id === (id || current) &&
            op.kind === 'deploy' &&
            ['queued', 'retry_pending'].includes(op.state) &&
            !op.execution_hold &&
            !op.superseded_by &&
            op.wait?.reason === 'resource_wait'
        );
      if (waiting) {
        item.deploy_pressure = waiting.wait;
      }
      const card = id
        ? cards?.[id]
        : item.lane === 'pr_wait'
          ? Object.values(cards ?? {}).find(
              (entry) =>
                !entry.target.quickfix_attempt_id &&
                (current
                  ? current === entry.target.operation_id
                  : !progress || !!entry.receipt) &&
                entry.target.bead_id === item.id &&
                entry.target.merged_sha === item.merge_sha
            )
          : undefined;
      if (
        card &&
        card.target.root_dir === item.root_dir &&
        (!card.action ||
          (card.target.bead_id === item.id &&
            (!card.target.quickfix_attempt_id ||
              card.target.quickfix_attempt_id === item.attempt_id)))
      ) {
        item.deploy_card = card;
        if (card.receipt && item.deploy_wait) {
          delete item.deployment;
          item.deploy_wait = {
            label:
              card.receipt.action === 'cancel' ? '배포 대기 취소' : '배포 생략',
            started_at: null
          };
        }
      } else if (
        item.deploy_wait &&
        !attempt?.quickfix_deploy &&
        attempt?.quickfix_landing?.deploy_wait?.state !== 'succeeded'
      ) {
        item.deploy_unknown = true;
      }
    }
    const targets =
      /** @type {any} */ (workspace)?.spec_authoring?.[item.id] || [];
    Object.assign(item, specAuthoringFields(targets, item));
    const self = targets.find(
      (/** @type {any} */ entry) =>
        entry.bead_id === item.id && entry.root_dir === item.root_dir
    );
    if (self) {
      item.spec_authoring_state = self.state;
    }
    const { direct_placement, bead_origins, show_bead_origin } =
      /** @type {any} */ (workspace ?? {});
    Object.assign(
      item,
      directPlacementFields(direct_placement?.[item.id] || [], item)
    );
    // Closed rows outside the lanes bring their own verdict.
    const origin = cardOrigin(
      item,
      bead_origins?.[item.id] ?? item.bead_origin
    );
    if (origin) {
      item.bead_origin = show_bead_origin === false ? null : origin;
    }
    const refusal = refusal_by_bead.get(`${item.root_dir}\u0000${item.id}`);
    if (refusal) {
      item.conversation_refusal = refusal;
    }
    if (landing_failure_beads.has(`${item.root_dir}\u0000${item.id}`)) {
      item.landing_deploy_failure = true;
    }
  }

  // plan 묶음은 한 경로로 모든 레인 행에 얹는다 (UI-ruwu §2): 행이 이미 자기
  // `plan_group`을 실었으면(후보·보류·세션 완료 행) 그것이 이기고, 나머지는 레포의
  // `bead_plan_groups` 장식에서 ID로 읽는다. Worker 탭과 Monitor 탭이 같은 길이다.
  for (const item of [
    ...model.runnable,
    ...model.deferred,
    ...model.queue,
    ...model.running,
    ...model.pr_wait,
    ...model.done
  ]) {
    if (item.plan_group) {
      continue;
    }
    const decorated = plan_groups_by_root.get(item.root_dir)?.[item.id];
    if (decorated && typeof decorated === 'object') {
      item.plan_group = decorated;
    }
  }

  // 대기 행만 `manual_only`를 진다 (UI-3pu9 §4.1) — `model.queue`는 병렬 행과
  // 직렬 레인 행 전부다. 유예 칩과 유예로 서는 `[지금 시작]`이 이 값을 읽는다.
  for (const item of model.queue) {
    item.manual_only = manual_only_roots.has(item.root_dir);
  }

  for (const item of [
    ...model.queue,
    ...model.runnable,
    ...model.deferred,
    ...model.running,
    ...model.pr_wait,
    ...model.done
  ]) {
    const key = `${item.root_dir}\u0000${item.id}`;
    if (item.deploy_wait) {
      continue;
    }
    const reasons = reasons_by_subject.get(key);
    if (reasons) {
      const queued = item.lane === 'queue' || /^s[1-5]$/.test(item.lane);
      const recovery_reason = reasons.find(
        (reason) => reason.kind === 'recovery'
      );
      if (item.wait?.recovery && recovery_reason) {
        item.wait.recovery.sentence = waitHeadline(recovery_reason);
        const row = waitKindRow(recovery_reason);
        if (row && recovery_reason.provider_wait) {
          item.wait.recovery.label = row.label;
          item.badges = [`${row.glyph} ${row.label}`];
        }
      }
      const restored = item.wait_reasons?.[0];
      item.wait_reasons = reasons.filter(
        (reason) =>
          !['prerequisite', 'prerequisite_foreign'].includes(reason.kind) ||
          queued ||
          item.run_state === 'waiting'
      );
      if (restored) {
        const existing = item.wait_reasons.find(
          (reason) => reason.kind === restored.kind
        );
        item.wait_reasons = [
          existing
            ? {
                ...existing,
                headline: restored.headline,
                release: restored.release,
                verdict: restored.verdict
              }
            : restored,
          ...item.wait_reasons.filter((reason) => reason !== existing)
        ];
      }
    }
    const wait = external_by_bead.get(key);
    if (wait) {
      item.external_wait = wait;
    }
  }

  // 이하는 스냅샷 한 번에만 유효한 표시 파생값이다.
  const locations = buildBlockerLocationMap(model);
  for (const entry of all_done_locations) {
    if (!locations.has(entry.id)) {
      locations.set(entry.id, {
        root_dir: entry.root_dir,
        workspace_name: entry.workspace_name,
        lane: 'done',
        state: 'done'
      });
    }
  }

  // 네 레인이 같은 경로로 blocker를 읽는다 (UI-anna §4.2). `describeBlocker`와
  // `buildBlockerLocationMap`은 실행중·PR 대기 위치를 이미 알고 있으므로 새
  // 문자열을 발명하지 않는다.
  for (const item of [
    ...model.queue,
    ...model.runnable,
    ...model.deferred,
    ...model.running,
    ...model.pr_wait
  ]) {
    if (!Object.hasOwn(item, 'blocked_by')) {
      continue;
    }
    const current_location = locations.get(item.id);
    const owner_roots = blocker_workspaces_by_root.get(item.root_dir) || {};
    item.blockers = (item.blocked_by || []).map((blocker_id) => {
      const workspace_name =
        locations.get(blocker_id)?.workspace_name ||
        workspaceNameFromRoot(owner_roots[blocker_id]);
      return {
        ...describeBlocker(blocker_id, current_location, locations, states),
        ...(workspace_name ? { workspace_name } : {})
      };
    });
  }

  // 카드는 blocked만 말한다: 역방향(후속) 칩은 걷어냈다 — 이미 출발한 이슈에게
  // "네가 누굴 막는다"를 알려도 그 이슈가 할 일이 없고, 막힌 쪽 카드에 같은
  // 사실이 blocked 칩으로 이미 서 있다. 후속 관계 자체는 의존성 패널이 그린다.
  //
  // 레인 배제는 없다 (UI-anna §4.1): 실행중에서 이 칩은 워커 admission을
  // 우회한 착수나 출발 뒤 추가된 간선을, PR 대기에서는 선행이 닫히기 전에
  // 머지하려는 상황을 드러낸다. 재료가 없는 카드는 그냥 칩이 없다(fail-quiet).
  for (const item of [
    ...model.queue,
    ...model.runnable,
    ...model.deferred,
    ...model.running,
    ...model.pr_wait
  ]) {
    // 모니터의 칩은 모두 누를 수 있다 (UI-u6zf §5.1): 모니터는 보이는 레포를
    // 모두 읽으므로 워커 탭과 달리 blocker의 위치를 언제나 안다. 그 클릭은
    // blocker 이슈로 이동하고(UI-lx45 §5), 타 레포면 `root_dir`이 전환 대상을
    // 말한다 — 위치도 서버 owner 맵도 모르는 타 레포 blocker만 열리지 않는다.
    const owner_roots = blocker_workspaces_by_root.get(item.root_dir) || {};
    /** @type {DependencyChip[]} */
    const predecessors = (item.blockers || []).map((blocker) => ({
      ...predecessorChip(item.id, blocker),
      ...openTarget(item, blocker.id, locations, owner_roots)
    }));
    // 해제 칩도 선행 칩과 같은 사다리로 연다 (UI-yue8 §8.4): 사다리 결과가 칩이
    // 스스로 정한 `root_dir`을 덮으므로, 위치를 잃은 같은 레포 상대도 카드의
    // 레포를 실어 다른 레포가 활성일 때 남의 이슈를 열지 않는다.
    const resolved = (
      resolved_blockers_by_key.get(`${item.root_dir}\u0000${item.id}`) || []
    ).map((blocker_id) => {
      const location = locations.get(blocker_id);
      const owner_root = location?.root_dir || owner_roots[blocker_id];
      return {
        ...resolvedBlockerChip(
          item.id,
          blocker_id,
          location?.workspace_name || workspaceNameFromRoot(owner_root),
          owner_root
        ),
        ...openTarget(item, blocker_id, locations, owner_roots)
      };
    });
    // 후속 칩도 같은 루프에서 붙는다 (UI-8x90 §4.4). 재료는 두 원천의
    // 합집합이다: 큐 장식 `bead_dependents`는 보이는 스냅샷 안의 것만 세고,
    // 후보 행의 `dependents_info`는 그 행에만 실린다 — 어느 쪽의 빈 값도 다른
    // 쪽의 사실을 지우지 않는다. 선행 칩과 각자 재료로 판정하므로 선행이 없다고
    // 후속이 함께 사라지지 않는다.
    const dependents = dependentsChip(
      item.id,
      unionDependents(
        dependents_by_bead.get(item.id),
        item.dependents_info,
        item,
        locations
      )
    );
    if (
      predecessors.length === 0 &&
      resolved.length === 0 &&
      dependents.length === 0
    ) {
      continue;
    }
    // 후보 행이 이미 `released` 칩을 싣고 있을 수 있다 (UI-d13v §5.3) — 이 부착이
    // 그것을 지우면 같은 슬롯의 다른 질문이 조용히 사라진다.
    /** @type {DependencyChips} */
    const chips = {
      ...(item.dependency_chips || {}),
      ...(predecessors.length > 0 ? { predecessors } : {}),
      ...(resolved.length > 0 ? { released: resolved } : {}),
      ...(dependents.length > 0 ? { dependents } : {})
    };
    item.dependency_chips = chips;
  }

  applyScopeOverlaps(
    model,
    bead_scope_by_root,
    runnable_scope_by_bead,
    runnable_source_by_bead,
    locations,
    states,
    relations_by_root
  );

  const cross_wait_cycles = detectSerialLaneHeadCycles(model.queue_groups);
  for (const group of model.queue_groups) {
    for (const lane of group.sublanes.serial) {
      const peers = cross_wait_cycles.get(
        serialCycleKey(group.root_dir, lane.id)
      );
      if (peers) {
        lane.cross_wait_peers = peers;
      }
    }
  }

  model.parallel_rows = [...queue_by_root.values()].flat().sort((a, b) => {
    const by_name = a.workspace_name.localeCompare(b.workspace_name);
    return by_name !== 0
      ? by_name
      : (a.queue_index ?? 0) - (b.queue_index ?? 0);
  });

  /** @type {Record<string, string>} */
  const owner_of = {};
  for (const [bead_id, location] of locations) {
    if (typeof location.root_dir === 'string' && location.root_dir.length > 0) {
      owner_of[bead_id] = location.root_dir;
    }
  }
  model.owner_of = owner_of;

  // 실행가능 필터·정렬은 마지막이다: 파생값(의존 칩·체인)은 필터와 무관하게
  // 전 레포 사실에서 나와야 한다.
  // 필터가 감춘 카드도 의존 상대로는 살아 있다 (UI-j92s §6.1) — 후보 모집단은
  // 필터 이전 목록에서 나온다.
  if (options?.hygiene_shelf === true) {
    // Split after shared card enrichment, before any candidate filter or sort.
    model.hygiene_all = model.runnable.filter((item) => item.hygiene_kind);
    model.runnable = model.runnable.filter((item) => !item.hygiene_kind);
  }
  model.runnable_all = model.runnable.slice();
  let visible = options?.difficulty_filter
    ? model.runnable.filter((item) =>
        matchesDifficulty(item, options.difficulty_filter)
      )
    : model.runnable;
  /** @param {LaneItem} item */
  const blockedPass = (item) =>
    candidate_filter.show_blocked || item.blocked !== true;
  /** @param {LaneItem} item */
  const readinessPass = (item) =>
    candidate_filter.readiness === 'all' ||
    (candidate_filter.readiness === 'ready'
      ? item.queue_placeable === true
      : item.queue_placeable !== true);
  // route 필터는 다중 선택이고 **숨김**이다 (UI-q1tg §3.2): 빈 배열이 "전체"라
  // 저장값 없는 사용자에게는 아무 행도 사라지지 않는다. 정규화를 여기서도 거는
  // 것은 모르는 값 하나가 후보 레인을 통째로 비우지 않게 하기 위해서다.
  const filter_routes = normalizeRouteFilter(candidate_filter.routes);
  /** @param {LaneItem} item */
  const routePass = (item) =>
    filter_routes.length === 0 ||
    filter_routes.includes(routeFilterValueOf(item)) ||
    (item.plan_group?.shared_spec_version === 1 &&
      filter_routes.includes(
        item.plan_group.plan_path ? 'shared_plan' : 'shared_spec'
      ));
  // 우선순위·타입·라벨 세 축 (UI-p7s2 §6). **판정할 필드가 없는 행은 일치로
  // 본다** — 서버 큐 스냅샷에서 온 행은 오버레이가 닿지 않으면 그 필드를 아예
  // 모르고, 모름을 불일치로 읽으면 대기 레인이 통째로 흐려진다 (fail-quiet).
  const filter_priorities = normalizePriorityFilter(
    candidate_filter.priorities
  );
  const filter_type = normalizeTypeFilter(candidate_filter.type);
  const filter_labels = normalizeLabelFilter(candidate_filter.labels);
  /** @param {LaneItem} item */
  const priorityPass = (item) =>
    filter_priorities.length === 0 ||
    typeof item.priority !== 'number' ||
    filter_priorities.includes(item.priority);
  /** @param {LaneItem} item */
  const typePass = (item) =>
    filter_type === '' ||
    typeof item.issue_type !== 'string' ||
    item.issue_type.length === 0 ||
    item.issue_type === filter_type;
  /** @param {LaneItem} item */
  // 라벨은 배열의 **부재**만 모름이다 — 빈 배열은 bd가 확인한 "라벨 없음"이고
  // Board와 같이 라벨 필터에 걸린다.
  const labelPass = (item) =>
    filter_labels.length === 0 ||
    !Array.isArray(item.labels) ||
    filter_labels.some((label) => item.labels?.includes(label));
  /**
   * The three axes folded into one verdict. 후보·보류에서는 숨김의 일부이고, 나머지
   * 레인에서는 `filter_match`(흐림)의 값이다.
   *
   * @param {LaneItem} item
   * @returns {boolean}
   */
  const fieldFiltersPass = (item) =>
    priorityPass(item) && typePass(item) && labelPass(item);
  const field_filters_active =
    filter_priorities.length > 0 ||
    filter_type !== '' ||
    filter_labels.length > 0;
  {
    // Worker 규칙 (UI-ki09 `applyCandidateFilter`): 한 조작이 감춘 수는 "그
    // 조작만 풀면 나타날 행"이다. 두 필터에 **모두** 걸린 행은 어느 수에도
    // 들어가지 않는다 — 한쪽만 풀어도 그 행은 그대로 숨어 있으므로, 세면
    // 지키지 못할 노출을 약속하게 된다.
    /** @type {LaneItem[]} */
    const kept = [];
    let hidden_blocked = 0;
    let hidden_readiness = 0;
    let hidden_route = 0;
    let hidden_priority = 0;
    let hidden_type = 0;
    let hidden_label = 0;
    for (const item of visible) {
      const by_blocked = blockedPass(item);
      const by_readiness = readinessPass(item);
      const by_route = routePass(item);
      const by_priority = priorityPass(item);
      const by_type = typePass(item);
      const by_label = labelPass(item);
      if (
        by_blocked &&
        by_readiness &&
        by_route &&
        by_priority &&
        by_type &&
        by_label
      ) {
        kept.push(item);
        continue;
      }
      const hidden_by =
        (by_blocked ? 0 : 1) +
        (by_readiness ? 0 : 1) +
        (by_route ? 0 : 1) +
        (by_priority ? 0 : 1) +
        (by_type ? 0 : 1) +
        (by_label ? 0 : 1);
      if (hidden_by > 1) {
        continue;
      }
      if (!by_blocked) {
        hidden_blocked += 1;
      } else if (!by_readiness) {
        hidden_readiness += 1;
      } else if (!by_route) {
        hidden_route += 1;
      } else if (!by_priority) {
        hidden_priority += 1;
      } else if (!by_type) {
        hidden_type += 1;
      } else {
        hidden_label += 1;
      }
    }
    visible = kept;
    // 보류 선반은 준비도·route·blocked를 묻지 않고 세 축만 받는다 (§3.1) — 숨김
    // 개수는 후보와 같은 per_control 산식으로 같은 세 수에 더한다 (§6).
    /** @type {LaneItem[]} */
    const kept_deferred = [];
    for (const item of deferred) {
      const by_priority = priorityPass(item);
      const by_type = typePass(item);
      const by_label = labelPass(item);
      if (by_priority && by_type && by_label) {
        kept_deferred.push(item);
        continue;
      }
      const hidden_by =
        (by_priority ? 0 : 1) + (by_type ? 0 : 1) + (by_label ? 0 : 1);
      if (hidden_by > 1) {
        continue;
      }
      if (!by_priority) {
        hidden_priority += 1;
      } else if (!by_type) {
        hidden_type += 1;
      } else {
        hidden_label += 1;
      }
    }
    model.deferred = kept_deferred;
    model.runnable_hidden = {
      blocked: hidden_blocked,
      readiness: hidden_readiness,
      route: hidden_route,
      priority: hidden_priority,
      type: hidden_type,
      label: hidden_label
    };
  }

  /**
   * @param {LaneItem} a
   * @param {LaneItem} b
   */
  const byUpdated = (a, b) => {
    const diff = timeOf(b.updated_at) - timeOf(a.updated_at);
    return diff !== 0 ? diff : a.id.localeCompare(b.id);
  };
  model.hygiene = model.hygiene_all.filter(fieldFiltersPass).sort(byUpdated);
  /**
   * @param {LaneItem} a
   * @param {LaneItem} b
   */
  const byReadinessSpecThenUpdated = (a, b) => {
    const a_readiness = a.queue_placeable === true ? 0 : 1;
    const b_readiness = b.queue_placeable === true ? 0 : 1;
    if (a_readiness !== b_readiness) {
      return a_readiness - b_readiness;
    }
    const a_spec = a.published === true ? 0 : 1;
    const b_spec = b.published === true ? 0 : 1;
    return a_spec !== b_spec ? a_spec - b_spec : byUpdated(a, b);
  };
  const within =
    candidate_sort === 'repo_spec' ? byReadinessSpecThenUpdated : byUpdated;
  // 체인이 있으면 Worker 탭과 같은 `applyCandidateSort`가 순서를 정한다 — 정렬
  // 키와 의존 인접화 모두 (UI-f2sy §6.2).
  /**
   * @param {LaneItem[]} items
   * @returns {LaneItem[]}
   */
  const orderItems = (items) =>
    candidate_chain
      ? applyCandidateSort(items, candidate_chain)
      : items.slice().sort(within);

  if (!candidate_chain && candidate_sort === 'as_given') {
    // 정렬을 이미 끝낸 호출자의 값 (§4.3): 순서를 다시 정하지 않고 섹션도
    // 만들지 않는다 — 필터만 걸린 입력 순서가 그대로 화면 순서다.
    model.runnable = visible;
    model.runnable_sections = [];
  } else if (candidate_flat) {
    model.runnable = orderItems(visible);
    model.runnable_sections = [];
  } else {
    /** @type {Map<string, LaneItem[]>} */
    const by_root = new Map();
    for (const item of visible) {
      const bucket = by_root.get(item.root_dir);
      if (bucket) {
        bucket.push(item);
      } else {
        by_root.set(item.root_dir, [item]);
      }
    }
    /** @type {MonitorRunnableSection[]} */
    const sections = [];
    /** @type {LaneItem[]} */
    const ordered = [];
    for (const source of group_sources) {
      if (!source || typeof source.root_dir !== 'string') {
        continue;
      }
      const items = orderItems(by_root.get(source.root_dir) || []);
      by_root.delete(source.root_dir);
      if (items.length === 0) {
        continue;
      }
      sections.push({
        root_dir: source.root_dir,
        name: source.name || source.root_dir,
        // 섹션 헤더가 레포를 말하므로 카드는 배지를 그리지 않는다 (§5).
        // 섹션 헤더가 레포를 말하므로 카드는 배지를 그리지 않는다 — 빈 이름이
        // 곧 "배지 없음"이다 (Worker 템플릿의 조건이 값의 존재다).
        items: items.map((item) => ({ ...item, workspace_name: '' }))
      });
      ordered.push(...items);
    }
    // 제어 상태에 없는 레포(구버전 스냅샷)는 뒤에 붙인다 — 후보를 지우지 않는다.
    for (const [root_dir, items] of by_root) {
      const sorted = orderItems(items);
      sections.push({
        root_dir,
        name: sorted[0]?.workspace_name || root_dir,
        items: sorted.map((item) => ({ ...item, workspace_name: '' }))
      });
      ordered.push(...sorted);
    }
    model.runnable = ordered;
    model.runnable_sections = sections;
  }

  // 필터 흐림 태깅은 정렬·섹션 조립보다 뒤다 (UI-p7s2 §6): 섹션이 만드는 사본까지
  // 같은 판정을 지녀야 그려지는 카드와 모델이 어긋나지 않는다. 세 축을 하나도 쓰지
  // 않으면 키를 아예 달지 않으므로 필터를 만지지 않은 화면의 렌더는 그대로다.
  if (field_filters_active) {
    tagFilterMatches(model, fieldFiltersPass);
  }

  const devices = new Map(
    list
      .filter((entry) => entry?.resources)
      .map((entry) => [entry.root_dir, entry.resources])
  );
  if (
    devices.size ||
    model.running.some((item) => item.deploy_pressure) ||
    model.pr_wait.some((item) => item.deploy_pressure)
  ) {
    for (const bucket of laneItemBuckets(model).buckets) {
      for (const item of bucket) {
        applyResource(item, devices.get(item.root_dir));
      }
    }
  }

  return model;
}
