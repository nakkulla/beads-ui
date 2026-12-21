/**
 * 레포 데크 — 모니터 탭의 signature 줄 (UI-eey2 §4).
 *
 * 프로젝트 관리에서 고른 visible 레포를 **전부** 같은 타일로 한 줄에 세우고,
 * 각 레포의 "지금 상태"(슬롯 레일·건수)와 "제어"(자동화·머지·실행 설정)를 같은
 * 타일 안에 둔다. 소스는 집계 스냅샷의 `workspaces_state[]` 하나다 — 파이프라인이
 * 빈 레포까지 싣기 때문에 이 데크가 유일하게 모든 레포를 말할 수 있는 자리다.
 * 파이프라인 유무로 레포를 두 갈래(타일/접힌 줄)로 나누던 분류는 폐기했다
 * (UI-thwe): 지금 조용한 레포도 자동화·머지 스위치는 같은 자리에 있어야 한다.
 *
 * 합계 줄 앞의 `전체 자동화 n/N`·`전체 자동 머지 n/N`은 레포별 스위치를 한 번에
 * 맞추는 일괄 토글이다(UI-h67m3, 스펙 §4.1 개정). 서버 op를 새로 두지 않고 레포별
 * op를 순서대로 보내며, 두 플래그를 한 버튼으로 접지 않는다(ADR UI-ny0h).
 *
 * 그 옆의 `⏰`는 전체 자동화의 일회성 켜기·끄기 예약이다(UI-c4ic3, 스펙 §4.1
 * 개정). 사람이 적은 `시:분`을 이 브라우저 시계로 가장 가까운 다가올 시각(끄기는
 * 켜기 뒤의 가장 가까운 시각)으로 풀어 절대 시각으로 보내고, 실행은 서버 타이머가
 * 그 시각에 보이는 레포 전부의 auto_advance만 바꾼다. 남은 예약은 칩
 * `⏰ 02:00 켜짐 · 08:00 꺼짐 ✕`로 보이고 ✕가 취소한다. 사람이 `전체 자동화`를
 * 누르면 남은 예약을 먼저 취소한다 — 레포 타일 스위치는 예약을 건드리지 않는다.
 *
 * 카드는 가로 한 줄이고 전체를 함께 접는다. 접힌 상태에서도 목록과 설정은
 * 모든 저장소를 대상으로 하며 검색과 즐겨찾기는 레인의 범위를 바꾸지 않는다.
 *
 * 새 투영 필드가 없는 구버전 서버에서는 그 줄만 생략한다(스펙 §12): 모델 칩은
 * `execution_defaults`·`runner_catalog`·`session_defaults`가 **모두** 있을 때만
 * 그린다. `기본값 확인 불가` 같은 대체 문구를 만들지 않는다 — 없는 사실을
 * 있는 것처럼 말하는 것보다 침묵이 낫다.
 */
import { html, render } from 'lit-html';
import { repeat } from 'lit-html/directives/repeat.js';
import { errorText } from '../../utils/error-text.js';
import {
  formatImplReviewChip,
  formatOrchestrationChip,
  formatQuickFixChip,
  formatWorkerChip
} from '../../utils/exec-settings-chip.js';
import { resolveExecutionSettings } from '../../utils/execution-defaults.js';
import { showToast } from '../../utils/toast.js';
import { modelRunnerOf } from '../detail-panel/exec-settings.js';
import {
  repoOpsStripModel,
  summaryChipsTemplate,
  tokenChipTemplate
} from '../worker/lanes.js';
import { pruneAdopted as dropCaughtUp, mergeQueue } from './adopted-queue.js';
import { iconGear, iconMerge, iconPause, iconPlay } from './icons.js';
import { crossRepoTokenTotal, tokenTotalTooltip } from './usage.js';

/**
 * @import { LaneItem } from '../worker/lane-model.js'
 */

/**
 * @param {unknown} value
 * @returns {value is Record<string, any>}
 */
function isRecord(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/**
 * @param {any} row
 * @param {string} key
 * @returns {number}
 */
function countOf(row, key) {
  if (row.pr_counts && (key === 'pr_wait' || key === 'pr_shelved')) {
    return key === 'pr_wait' ? row.pr_counts.waiting : row.pr_counts.shelved;
  }
  const counts = isRecord(row?.counts) ? row.counts : null;
  const value = counts ? counts[key] : null;
  const count = typeof value === 'number' && Number.isFinite(value) ? value : 0;
  if (
    key === 'queue' &&
    typeof row?.external_wait_count === 'number' &&
    Number.isFinite(row.external_wait_count)
  ) {
    return count + row.external_wait_count;
  }
  return count;
}

/** Queue-level orchestration keys a row carries on top of the kv layer. */
const QUEUE_ORCHESTRATION_KEYS = [
  'orchestration_model',
  'orchestration_effort',
  'orchestration_speed',
  'quick_fix_orchestration_model',
  'quick_fix_orchestration_effort',
  'quick_fix_orchestration_speed'
];

/**
 * The two bulk toggles over the deck (UI-h67m3). 버튼 하나가 플래그 하나다 —
 * auto_advance와 auto_merge를 한 스위치로 접지 않는다(ADR UI-ny0h).
 *
 * @type {Record<'all-auto'|'all-merge', { type: string, field: 'auto_advance'|'auto_merge', label: string }>}
 */
const ALL_SWITCHES = {
  'all-auto': {
    type: 'worker-automation-toggle',
    field: 'auto_advance',
    label: '전체 자동화'
  },
  'all-merge': {
    type: 'worker-merge-auto-toggle',
    field: 'auto_merge',
    label: '전체 자동 머지'
  }
};

/** `시:분` 입력 — 24시간 두 자리씩. */
const HM_PATTERN = /^(\d{2}):(\d{2})$/;

/**
 * The first local wall-clock `시:분` strictly after `after_ms`.
 *
 * @param {number} hour
 * @param {number} minute
 * @param {number} after_ms
 * @returns {number}
 */
function nextLocalTime(hour, minute, after_ms) {
  const at = new Date(after_ms);
  at.setHours(hour, minute, 0, 0);
  if (at.getTime() <= after_ms) {
    at.setDate(at.getDate() + 1);
    at.setHours(hour, minute, 0, 0);
  }
  return at.getTime();
}

/**
 * Parse one `시:분` input; an empty string is "not set" (null), anything
 * else malformed is `undefined`.
 *
 * @param {string} text
 * @returns {{ hour: number, minute: number }|null|undefined}
 */
function parseHm(text) {
  const trimmed = text.trim();
  if (trimmed === '') {
    return null;
  }
  const match = HM_PATTERN.exec(trimmed);
  if (!match) {
    return undefined;
  }
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 23 || minute > 59) {
    return undefined;
  }
  return { hour, minute };
}

/**
 * Resolve the schedule form's `시:분` inputs to absolute times (UI-c4ic3): the
 * turn-on is the nearest upcoming time after `now_ms`, the turn-off the
 * nearest one after the turn-on (or after `now_ms` when only it is set). At
 * least one is required, and the same `시:분` for both is refused — `false` is
 * the outcome then, with the reason in Korean.
 *
 * @param {string} on_text
 * @param {string} off_text
 * @param {number} now_ms
 * @returns {{ ok: true, on_at: number|null, off_at: number|null } | { ok: false, reason: string }}
 */
export function resolveScheduleTimes(on_text, off_text, now_ms) {
  const on_hm = parseHm(on_text);
  const off_hm = parseHm(off_text);
  if (on_hm === undefined || off_hm === undefined) {
    return { ok: false, reason: '시각은 시:분으로 적어 주세요' };
  }
  if (on_hm === null && off_hm === null) {
    return { ok: false, reason: '켜기나 끄기 시각을 하나 이상 적어 주세요' };
  }
  if (
    on_hm !== null &&
    off_hm !== null &&
    on_hm.hour === off_hm.hour &&
    on_hm.minute === off_hm.minute
  ) {
    return { ok: false, reason: '켜기와 끄기 시각이 같습니다' };
  }
  const on_at =
    on_hm === null ? null : nextLocalTime(on_hm.hour, on_hm.minute, now_ms);
  const off_at =
    off_hm === null
      ? null
      : nextLocalTime(off_hm.hour, off_hm.minute, on_at ?? now_ms);
  return { ok: true, on_at, off_at };
}

/**
 * `HH:MM` of an absolute time in this browser's clock.
 *
 * @param {number} ms
 * @returns {string}
 */
function hmOf(ms) {
  const at = new Date(ms);
  return `${String(at.getHours()).padStart(2, '0')}:${String(at.getMinutes()).padStart(2, '0')}`;
}

/**
 * The schedule chip's text and title (UI-c4ic3), or null when nothing is
 * pending or missed. 놓친 켜기는 실행되지 않은 사실이므로 먼저 말한다.
 *
 * @param {{ on_at: number|null, off_at: number|null, missed_on_at: number|null }|null} schedule
 * @returns {{ text: string, title: string }|null}
 */
export function scheduleChipText(schedule) {
  if (!schedule) {
    return null;
  }
  /** @type {string[]} */
  const parts = [];
  /** @type {string[]} */
  const titles = [];
  if (schedule.missed_on_at !== null) {
    parts.push(`놓친 예약 ${hmOf(schedule.missed_on_at)} 켜짐`);
    titles.push(
      `${new Date(schedule.missed_on_at).toLocaleString()} 켜기는 서버가 내려가 있어 실행하지 않았습니다`
    );
  }
  if (schedule.on_at !== null) {
    parts.push(`${hmOf(schedule.on_at)} 켜짐`);
    titles.push(
      `${new Date(schedule.on_at).toLocaleString()}에 보이는 레포 전부의 자동화를 켭니다`
    );
  }
  if (schedule.off_at !== null) {
    parts.push(`${hmOf(schedule.off_at)} 꺼짐`);
    titles.push(
      `${new Date(schedule.off_at).toLocaleString()}에 보이는 레포 전부의 자동화를 끕니다`
    );
  }
  if (parts.length === 0) {
    return null;
  }
  return { text: `⏰ ${parts.join(' · ')}`, title: titles.join('\n') };
}

/**
 * One repo's 오케/워커/구현 리뷰/qf exec chips. 재료(투영 3종)가 하나라도 없으면
 * `null`이다.
 *
 * @param {any} row
 * @returns {{ orchestration: { text: string, title: string }|null, worker: { text: string, title: string }|null, review: { text: string, title: string }|null, quick_fix: { text: string, title: string }|null }|null}
 */
export function deckExecChips(row) {
  if (
    !isRecord(row) ||
    !isRecord(row.execution_defaults) ||
    !isRecord(row.runner_catalog) ||
    !isRecord(row.session_defaults)
  ) {
    return null;
  }
  /** @type {Record<string, unknown>} */
  const global_values = { ...row.session_defaults };
  for (const key of QUEUE_ORCHESTRATION_KEYS) {
    if (typeof row[key] === 'string' && row[key].length > 0) {
      global_values[key] = row[key];
    }
  }
  const rows = resolveExecutionSettings({
    global: global_values,
    execution_defaults: row.execution_defaults,
    runner_catalog: row.runner_catalog
  });
  const controller_runtime = modelRunnerOf(
    row.runner_catalog,
    rows.orchestration_model.value ?? ''
  );
  const orchestration = formatOrchestrationChip(rows, row.runner_catalog);
  const worker = formatWorkerChip(rows, controller_runtime);
  const review = formatImplReviewChip(rows);
  const quick_fix = formatQuickFixChip(
    resolveExecutionSettings({
      global: global_values,
      execution_defaults: row.execution_defaults,
      runner_catalog: row.runner_catalog,
      route: 'quick_fix'
    }),
    row.runner_catalog,
    {
      impl_model_set:
        typeof global_values.quick_fix_impl_model === 'string' &&
        global_values.quick_fix_impl_model.length > 0
    }
  );
  return orchestration === null &&
    worker === null &&
    review === null &&
    quick_fix === null
    ? null
    : { orchestration, worker, review, quick_fix };
}

/** @typedef {{label:string, text:string, title:string}} ModelChip */

/** @param {Record<string,any>} row */
function modelChips(row) {
  const chips = deckExecChips(row);
  if (!chips) {
    return [];
  }
  const labels = {
    orchestration: '오케',
    worker: '워커',
    review: '구현 리뷰',
    quick_fix: 'qf'
  };
  return Object.entries(chips).flatMap(([key, chip]) =>
    chip
      ? [{ label: labels[/** @type {keyof typeof labels} */ (key)], ...chip }]
      : []
  );
}

/**
 * Only a strict majority is common. Include the source in the comparison
 * so a shared tooltip never attributes one repository's pin to another.
 *
 * @param {Array<{chips: ModelChip[]}>} list
 */
function sharedModels(list) {
  /** @type {Map<string, {chip: ModelChip, count:number}>} */
  const groups = new Map();
  for (const { chips } of list) {
    for (const chip of chips) {
      const key = JSON.stringify(chip);
      const group = groups.get(key) ?? { chip, count: 0 };
      group.count++;
      groups.set(key, group);
    }
  }
  return [...groups.values()]
    .filter((group) => group.count > list.length / 2)
    .map((group) => group.chip);
}

const PREF_PREFIX = 'beads-ui.monitor.cards.';

/**
 * @template T
 * @param {string} key
 * @param {T} fallback
 * @returns {T}
 */
function readPreference(key, fallback) {
  try {
    const value = JSON.parse(
      window.localStorage.getItem(PREF_PREFIX + key) ?? 'null'
    );
    if (
      Array.isArray(fallback)
        ? Array.isArray(value)
        : typeof value === 'boolean'
    ) {
      return value;
    }
  } catch {
    // Storage can be unavailable in private windows.
  }
  return fallback;
}

/**
 * @param {string} key
 * @param {boolean|string[]} value
 */
function savePreference(key, value) {
  try {
    window.localStorage.setItem(PREF_PREFIX + key, JSON.stringify(value));
  } catch {
    // Keep the in-memory choice.
  }
}

/**
 * @typedef {Object} RepoDeckOptions
 * @property {() => boolean} [isMobile]
 * @property {() => void} [openGlobalSettings]
 * @property {() => Array<Record<string, any>>} workspacesState
 * @property {() => Array<Record<string, any>>} [workspaces] - Server wait judgments for visible repositories.
 * @property {(root_dir: string, bead_id: string) => void} [revealWaitSubject]
 * @property {() => Array<Pick<LaneItem, 'usage'>>} [doneItems] - 기간이 이미
 * 걸린 완료 아이템 (합계 줄의 `<기간> 완료 n`과 토큰).
 * @property {() => string} [rangeLabel]
 * @property {() => string} [rangeShort] - 좁은 폭의 짧은 기간 라벨 (UI-8gem §8).
 * @property {(type: any, payload?: unknown) => Promise<any>} [transport]
 * @property {{ get: () => any, subscribe?: (fn: () => void) => () => void }} [implPresetStore]
 * @property {(message: string) => void} [notify]
 * @property {HTMLElement} [searchElement] - 합계 줄 오른쪽에 끼우는 이슈 검색
 * 상자 (UI-f2sy §6.3). 영속 노드라 합계가 다시 그려져도 입력 포커스가 남는다.
 * @property {(root_dir: string) => void} [gotoWorkerTab] - 그 레포로
 * `switchWorkspace` 후 Worker 탭으로 넘어가는 경로 (§11).
 * @property {(root_dir: string|null) => void} [onFocusChange] - Focus filter
 * change notice. 흐림 클래스는 모니터 뷰가 소유한다.
 * @property {(root_dir: string) => void} [openSettings] - 그 저장소로 설정
 * 다이얼로그를 여는 경로 (UI-e1ta §7).
 * @property {() => void} [closeSettings] - 열려 있는 창을 닫는 경로; toggle과
 * 행 소멸이 함께 쓴다.
 * @property {() => string|null} [settingsRoot] - 지금 창이 묶인 root_dir, 또는
 * null.
 * @property {(root_dir: string) => { operations: any, cleanup_failures: any, session_inquiries?: any }|null} [repoOps] -
 * 그 저장소 파이프라인 항목의 저장소 작업 재료. 항목이 없으면 null이고 그 타일은
 * `⚠ N`을 그리지 않는다 (UI-f2sy §7).
 * @property {(root_dir: string) => void} [openRepoOps] - 그 저장소의 타임라인
 * drawer를 여는 경로 (`⚠ N` 클릭).
 * @property {(root_dir: string, inquiry_id: string) => void} [openInquiry] -
 * 막힘 칩의 session-inquiry 항목이 그 저장소 서랍을 그 행에서 여는 경로
 * (UI-gske §3.4).
 * @property {{ get: () => { on_at: number|null, off_at: number|null, missed_on_at: number|null }|null }} [automationSchedule] -
 * 서버 전역 일회성 자동화 예약 (UI-c4ic3). 없거나 `get()`이 null이면 ⏰와 칩을
 * 그리지 않는다.
 * @property {() => number} [now] - 예약 `시:분`을 풀 때 쓰는 시계 (Date.now).
 */

/**
 * Mount the repo deck into `mount_element`.
 *
 * @param {HTMLElement} mount_element
 * @param {RepoDeckOptions} options
 */
export function createRepoDeck(mount_element, options) {
  const notify =
    options.notify || ((message) => showToast(message, 'error', 4000));

  // lit이 소유하는 렌더 호스트. 레포 `⚙`는 헤더 `⚙`와 같은 설정 다이얼로그를
  // 그 저장소 단일 모드로 열므로 (UI-e1ta §7) 덱 안에는 패널 껍데기가 없다.
  const deck_el = document.createElement('div');
  deck_el.className = 'mon2-deck__main';
  mount_element.appendChild(deck_el);

  /** @type {string|null} */
  let focus_root = null;
  /** @typedef {'attention'|'browse'|'usage'|'settings'|null} Panel */
  /** @type {Panel} */
  let panel = null;
  let query = '';
  let view = '활동 중심';
  const favorites = new Set(
    readPreference('favorites', /** @type {string[]} */ ([]))
  );

  /** @param {Panel} next */
  function togglePanel(next) {
    panel = panel === next ? null : next;
    query = '';
    view = '활동 중심';
    doRender();
    if (panel === 'browse') {
      const input = deck_el.querySelector('.mon2-deck__search');
      if (input instanceof HTMLInputElement) {
        input.focus({ preventScroll: true });
      }
    }
  }
  const expanded = {
    desktop: readPreference('desktop', true),
    mobile: readPreference('mobile', false)
  };

  function viewport() {
    return options.isMobile?.() ? 'mobile' : 'desktop';
  }

  function toggleCards() {
    panel = null;
    const device = viewport();
    expanded[device] = !expanded[device];
    savePreference(device, expanded[device]);
    doRender();
  }
  /** mutation 응답이 실어 온 권위 있는 queue (레포별). */
  /** @type {Map<string, any>} */
  const adopted = new Map();

  /** @returns {Array<Record<string, any>>} */
  function rows() {
    const list = options.workspacesState ? options.workspacesState() : [];
    return Array.isArray(list) ? list.filter((row) => isRecord(row)) : [];
  }

  /**
   * @param {string} root_dir
   * @returns {any}
   */
  function rowOf(root_dir) {
    return rows().find((row) => row.root_dir === root_dir) || null;
  }

  /**
   * @param {string} root_dir
   * @param {Record<string, any>|null} [row]
   * @returns {any}
   */
  function queueFor(root_dir, row = rowOf(root_dir)) {
    return mergeQueue(row, adopted.get(root_dir));
  }

  /**
   * Drop an adopted queue the aggregate snapshot has caught up with — 새
   * 스냅샷이 권위다.
   */
  function pruneAdopted() {
    dropCaughtUp(adopted, rows());
  }

  /**
   * One switch op. Keep the revision of each workspace at click time.
   * Only a legacy server may request one retry. Resolves `true` only when the
   * final reply says `applied`: the app transport turns a rejected request into
   * `[]` instead of throwing, so the absence of a conflict is not success.
   *
   * @param {string} type
   * @param {string} root_dir
   * @param {Record<string, unknown>} payload
   * @param {number} [revision]
   * @returns {Promise<boolean>}
   */
  async function applySwitch(type, root_dir, payload, revision) {
    const transport = options.transport;
    const queue = queueFor(root_dir);
    if (!transport || !isRecord(queue)) {
      return false;
    }
    let res = await transport(type, {
      ...payload,
      root_dir,
      expected_revision: revision ?? queue.revision
    });
    if (isRecord(res?.queue)) {
      adoptSwitchQueue(root_dir, res.queue);
    }
    if (res && res.conflict && !res.guarded) {
      const fresh =
        isRecord(res.queue) && typeof res.queue.revision === 'number'
          ? res.queue.revision
          : queueFor(root_dir)?.revision;
      res = await transport(type, {
        ...payload,
        root_dir,
        expected_revision: fresh
      });
      if (isRecord(res?.queue)) {
        adoptSwitchQueue(root_dir, res.queue);
      }
    }
    return isRecord(res) && res.applied === true;
  }

  /**
   * @param {string} root_dir
   * @param {Record<string, any>} queue
   */
  function adoptSwitchQueue(root_dir, queue) {
    adopted.set(root_dir, {
      ...queue,
      auto_advance_pause_reason: queue.auto_advance_pause_reason ?? null
    });
  }

  /**
   * @param {string} type
   * @param {string} root_dir
   * @param {Record<string, unknown>} payload
   */
  async function sendSwitch(type, root_dir, payload) {
    try {
      await applySwitch(type, root_dir, payload);
    } catch (err) {
      notify(`설정 저장 실패: ${errorText(err)}`);
    }
    doRender();
  }

  /** 일괄 토글이 레포 요청을 보내는 동안 true — 두 번 누름이 겹치지 않는다. */
  let all_busy = false;
  /** ⏰ 예약 입력 줄이 열려 있으면 true. */
  let schedule_open = false;

  /**
   * @returns {{ on_at: number|null, off_at: number|null, missed_on_at: number|null }|null}
   */
  function scheduleState() {
    return options.automationSchedule ? options.automationSchedule.get() : null;
  }

  /**
   * Send the schedule form (UI-c4ic3). The input values are read from the DOM
   * at submit time — the template never binds them, so a re-render while the
   * person types keeps what they typed.
   */
  async function submitSchedule() {
    const read = (/** @type {string} */ which) =>
      /** @type {HTMLInputElement|null} */ (
        deck_el.querySelector(`input[data-sched="${which}"]`)
      )?.value ?? '';
    const now = options.now ? options.now() : Date.now();
    const resolved = resolveScheduleTimes(read('on'), read('off'), now);
    if (!resolved.ok) {
      notify(resolved.reason);
      return;
    }
    if (!options.transport) {
      return;
    }
    try {
      await options.transport('automation-schedule-set', {
        on_at: resolved.on_at,
        off_at: resolved.off_at
      });
      schedule_open = false;
    } catch (err) {
      notify(`예약 저장 실패: ${errorText(err)}`);
    }
    doRender();
  }

  /**
   * Cancel the pending schedule and a missed marker.
   *
   * @returns {Promise<boolean>} false when the server refused or failed
   */
  async function cancelSchedule() {
    if (!options.transport) {
      return false;
    }
    try {
      await options.transport('automation-schedule-cancel', {});
      return true;
    } catch (err) {
      notify(`예약 취소 실패: ${errorText(err)}`);
      return false;
    }
  }

  /**
   * Repos whose `field` is on, out of every visible repo. 판정은 클릭과 같은
   * `queueFor`(mutation 응답이 앞선 queue)를 읽는다.
   *
   * @param {Array<Record<string, any>>} list
   * @param {'auto_advance'|'auto_merge'} field
   * @returns {number}
   */
  function onCount(list, field) {
    return list.filter((row) => queueFor(row.root_dir)?.[field] === true)
      .length;
  }

  /**
   * One bulk toggle (UI-h67m3): 하나라도 꺼져 있으면 꺼진 레포만 켜고, 모두
   * 켜져 있으면 모두 끈다. 레포 요청은 순서대로 보내고, 실패한 레포 이름은
   * 토스트 하나로 모은다.
   *
   * @param {'all-auto'|'all-merge'} kind
   */
  async function sendAll(kind) {
    if (all_busy) {
      return;
    }
    const spec = ALL_SWITCHES[kind];
    const list = rows();
    const on = onCount(list, spec.field) < list.length;
    const targets = list
      .filter((row) => (queueFor(row.root_dir)?.[spec.field] === true) !== on)
      .map((row) => ({
        root_dir: row.root_dir,
        name: row.name,
        revision: queueFor(row.root_dir)?.revision
      }));
    all_busy = true;
    doRender();
    // 사람이 전체 자동화를 직접 맞추면 남은 예약은 그 뜻과 어긋나므로 먼저
    // 취소한다 (UI-c4ic3). 다른 탭이 방금 건 예약이 아직 안 보였을 수 있어
    // 예약을 지원하는 서버면 늘 보내고, 취소가 안 되면 레포를 바꾸지 않는다.
    // 레포 타일 스위치는 예약을 건드리지 않는다.
    if (
      kind === 'all-auto' &&
      scheduleState() !== null &&
      !(await cancelSchedule())
    ) {
      all_busy = false;
      doRender();
      return;
    }
    /** @type {string[]} */
    const failed = [];
    for (const row of targets) {
      try {
        if (
          !(await applySwitch(spec.type, row.root_dir, { on }, row.revision))
        ) {
          failed.push(row.name);
        }
      } catch {
        failed.push(row.name);
      }
    }
    all_busy = false;
    if (failed.length > 0) {
      notify(`${spec.label} 저장 실패: ${failed.join(', ')}`);
    }
    doRender();
  }

  /** @param {string|null} next */
  function setFocus(next) {
    if (focus_root === next) {
      return;
    }
    focus_root = next;
    options.onFocusChange?.(focus_root);
    doRender();
  }

  /** @param {string} root_dir */
  function toggleFocus(root_dir) {
    setFocus(focus_root === root_dir ? null : root_dir);
  }

  /**
   * Which repo the settings dialog is showing right now — the dialog owns that
   * fact, the deck only reads it to mark its own `⚙` (UI-e1ta §7).
   *
   * @returns {string|null}
   */
  function openRoot() {
    const root = options.settingsRoot ? options.settingsRoot() : null;
    return typeof root === 'string' && root.length > 0 ? root : null;
  }

  /**
   * Open the settings dialog on this repo, or close it when it is already
   * showing this repo (§7).
   *
   * @param {string} root_dir
   */
  function toggleSettings(root_dir) {
    if (openRoot() === root_dir) {
      options.closeSettings?.();
    } else {
      options.openSettings?.(root_dir);
    }
    doRender();
  }

  /**
   * @param {KeyboardEvent} ev
   */
  function onDocumentKeydown(ev) {
    if (
      ev.key === 'Escape' &&
      panel &&
      deck_el.contains(document.activeElement)
    ) {
      const trigger = deck_el.querySelector(`[data-act="${panel}"]`);
      togglePanel(null);
      if (trigger instanceof HTMLElement) {
        trigger.focus({ preventScroll: true });
      }
      return;
    }
    if (ev.key === 'Escape' && focus_root !== null) {
      setFocus(null);
    }
  }
  document.addEventListener('keydown', onDocumentKeydown);

  /**
   * The slot rail (§4.2): 한 칸 = 슬롯 1개. 실행 중인 칸은 채우고 빈 칸은
   * 점선이다. 실행 수가 슬롯보다 많으면(직렬 예외·설정 축소 직후) 실제 실행
   * 수만큼 그린다 — 레일이 사실보다 작게 보이면 안 된다.
   *
   * @param {number} running
   * @param {number} slots
   * @returns {import('lit-html').TemplateResult}
   */
  function slotRail(running, slots) {
    const cells = Math.max(slots, running, 1);
    return html`<span
      class="mon2-deck__rail"
      role="img"
      aria-label=${`슬롯 ${slots}개 중 ${running}개 실행 중`}
    >
      ${Array.from({ length: cells }, (_unused, index) =>
        index < running
          ? html`<i class="mon2-deck__slot is-run"></i>`
          : html`<i class="mon2-deck__slot"></i>`
      )}
    </span>`;
  }

  /**
   * @param {any} row
   * @returns {import('lit-html').TemplateResult}
   */
  function switchesTemplate(row) {
    const queue = queueFor(row.root_dir, row);
    const auto = queue.auto_advance === true;
    const merge = queue.auto_merge === true;
    return html`<button
        type="button"
        class=${`op-btn op-btn--icon mon2-deck__op mon2-deck__auto${auto ? ' is-on' : ''}`}
        data-act="auto"
        aria-pressed=${auto ? 'true' : 'false'}
        aria-label=${`${row.name} 자동화`}
        title=${auto
          ? '자동화 켜짐 — 슬롯이 비면 다음 행이 출발합니다'
          : '자동화 꺼짐 — 다음 행은 수동으로만 출발합니다'}
      >
        ${auto ? iconPause() : iconPlay()}
      </button>
      <button
        type="button"
        class=${`op-btn op-btn--icon mon2-deck__op mon2-deck__merge${merge ? ' is-on' : ''}`}
        data-act="merge"
        aria-pressed=${merge ? 'true' : 'false'}
        aria-label=${`${row.name} 자동 머지`}
        title=${merge
          ? '자동 머지 켜짐 — 자격이 생기는 PR을 계속 머지합니다'
          : '자동 머지 꺼짐'}
      >
        ${iconMerge()}
      </button>
      <button
        type="button"
        class=${`op-btn mon2-deck__op mon2-deck__gear${openRoot() === row.root_dir ? ' is-on' : ''}`}
        data-act="gear"
        aria-haspopup="dialog"
        aria-label=${`${row.name} 실행 설정`}
        title=${(row.chips.length && !row.differences.length
          ? '공통 설정\n'
          : '') +
          row.chips
            .map(
              (/** @type {ModelChip} */ chip) => `${chip.label} ${chip.text}`
            )
            .join('\n') || '이 레포의 실행 설정'}
      >
        ${iconGear()}
        ${row.differences.length ? `개별 ${row.differences.length}` : ''}
      </button>
      ${!auto && queue.auto_advance_pause_reason === 'restart'
        ? html`<span class="worker-restart-paused" role="status"
            >재시작 후 자동 진행이 멈췄습니다</span
          >`
        : ''}`;
  }

  /**
   * @param {string} name
   * @param {ModelChip[]} chips
   * @returns {import('lit-html').TemplateResult|''}
   */
  function chipsTemplate(name, chips) {
    return chips.length
      ? html`<div class="mon2-deck__chips">
          ${name}
          ${chips.map(
            (chip) =>
              html`<span class="ui-chip mon2-deck__chip" title=${chip.title}
                >${chip.label} ${chip.text}</span
              >`
          )}
        </div>`
      : '';
  }

  /**
   * The tile's count line. 0인 항목은 쓰지 않는다 — `대기 0 · PR 0`은 자리만
   * 차지하고 아무 사실도 더하지 않는다. 전부 0이면 줄 자체가 비고, 부하는
   * 첫 줄의 슬롯 레일이 이미 말한다.
   *
   * @param {any} row
   * @returns {string}
   */
  function tileCounts(row) {
    /** @type {string[]} */
    const parts = [];
    for (const [key, label] of /** @type {Array<[string, string]>} */ ([
      ['queue', '대기'],
      ['pr_wait', 'PR'],
      ['session_active', '세션']
    ])) {
      const value = countOf(row, key);
      if (key === 'pr_wait' && countOf(row, 'pr_shelved') > 0) {
        const shelved = countOf(row, 'pr_shelved');
        parts.push(`PR ${value + shelved} · 대기 ${value} · 보관 ${shelved}`);
      } else if (value > 0) {
        parts.push(`${label} ${value}`);
      }
    }
    return parts.join(' · ');
  }

  /**
   * The `⚠ N` badge (UI-f2sy §7): 해결 필요 저장소 작업 수. N은 Worker 탭 저장소
   * 작업 띠가 세는 그 판정(`repoOpsStripModel`)이고, 재료가 없거나 0이면 그리지
   * 않는다. 누르면 그 저장소의 타임라인 서랍이 열린다.
   *
   * @param {any} row
   * @returns {number}
   */
  function unresolvedCount(row) {
    const material = options.repoOps ? options.repoOps(row.root_dir) : null;
    if (!material) {
      return 0;
    }
    const model = repoOpsStripModel(
      material.operations,
      material.cleanup_failures,
      material.session_inquiries
    );
    return model?.unresolved ?? 0;
  }

  /** @param {any} row */
  function repoOpsBadge(row) {
    if (!row.unresolved) {
      return '';
    }
    return html`<button
      type="button"
      class="op-btn op-btn--warn mon2-deck__repo-ops"
      data-act="repo-ops"
      aria-label=${`${row.name} 해결 필요 저장소 작업 ${row.unresolved}건`}
      title="해결 필요 저장소 작업 — 눌러서 이 저장소의 작업 기록을 엽니다"
    >
      ⚠ ${row.unresolved}
    </button>`;
  }

  /**
   * @param {any} row
   * @returns {import('lit-html').TemplateResult}
   */
  function tileTemplate(row) {
    const running = countOf(row, 'running');
    const slots = row.slots;
    return html`<div
      class=${`mon2-deck__tile${focus_root === row.root_dir ? ' is-focus' : ''}`}
      role="button"
      tabindex="0"
      data-root-dir=${row.root_dir}
      aria-pressed=${focus_root === row.root_dir ? 'true' : 'false'}
      title="클릭하면 이 레포만 선명하게 봅니다 (Esc로 해제)"
    >
      <div class="mon2-deck__tile-hd">
        <button
          type="button"
          class="op-btn op-btn--icon mon2-deck__favorite"
          data-act="favorite"
          aria-pressed=${String(favorites.has(row.root_dir))}
          aria-label=${`${row.name} 즐겨찾기`}
          title="즐겨찾기"
        >
          ${favorites.has(row.root_dir) ? '★' : '☆'}
        </button>
        <span class="mon2-deck__name" title=${row.root_dir}>${row.name}</span>
        ${Number.isFinite(slots) && Number.isFinite(row.counts?.running)
          ? html`<span
              class="mon2-deck__load"
              title=${`슬롯 ${slots}개 중 ${running}개 실행 중`}
            >
              ${running > 0
                ? html`<span class="mon2-deck__load-n"
                    >${running}/${slots}</span
                  >`
                : ''}
              ${slotRail(running, slots)}
            </span>`
          : ''}
        <button
          type="button"
          class="op-btn op-btn--icon mon2-deck__worker"
          data-act="worker"
          aria-label=${`${row.name} Worker 탭으로 이동`}
          title="이 레포의 Worker 탭으로 이동"
        >
          ↗
        </button>
      </div>
      <div class="mon2-deck__tile-ft">
        <div class="mon2-deck__ops">${switchesTemplate(row)}</div>
        <span class="mon2-deck__counts">${tileCounts(row)}</span>
        ${row.auto_advance === false
          ? html`<span class="mon2-deck__off">자동화 꺼짐</span>`
          : ''}
        ${repoOpsBadge(row)}
      </div>
    </div>`;
  }

  /**
   * The bulk toggles (UI-h67m3): `전체 자동화 n/N`·`전체 자동 머지 n/N`. 모양은
   * 타일 스위치와 같은 `.mon2-deck__op` 역할 규칙이고, 모두 켜졌을 때만
   * `is-on`이다.
   *
   * @param {Array<Record<string, any>>} list
   * @returns {import('lit-html').TemplateResult}
   */
  function allTemplate(list) {
    const total = list.length;
    return html`<div
      class="mon2-deck__all"
      ?hidden=${viewport() === 'mobile' && panel !== 'settings'}
    >
      ${
        /** @type {Array<'all-auto'|'all-merge'>} */ ([
          'all-auto',
          'all-merge'
        ]).map((kind) => {
          const spec = ALL_SWITCHES[kind];
          const count = onCount(list, spec.field);
          const all_on = count === total;
          return html`<button
            type="button"
            class=${`op-btn mon2-deck__op mon2-deck__all-btn${all_on ? ' is-on' : ''}`}
            data-act=${kind}
            aria-pressed=${all_on ? 'true' : count > 0 ? 'mixed' : 'false'}
            ?disabled=${all_busy}
            title=${all_on
              ? `visible 레포 ${total}곳 모두 켜짐 — 누르면 모두 끕니다`
              : `visible 레포 ${total}곳 중 ${count}곳 켜짐 — 누르면 꺼진 레포를 켭니다`}
          >
            ${spec.label} ${count}/${total}
          </button>`;
        })
      }
      ${scheduleTemplate()}
    </div>`;
  }

  /**
   * The ⏰ schedule button, its input row and the pending-schedule chip
   * (UI-c4ic3). 예약 값이 아직 없으면(구 서버) 아무것도 그리지 않는다.
   *
   * @returns {import('lit-html').TemplateResult|''}
   */
  function scheduleTemplate() {
    const schedule = scheduleState();
    if (!schedule) {
      return '';
    }
    const chip = scheduleChipText(schedule);
    return html`<button
        type="button"
        class=${`op-btn op-btn--icon mon2-deck__sched-btn${schedule_open ? ' is-on' : ''}`}
        data-act="schedule"
        aria-expanded=${schedule_open ? 'true' : 'false'}
        aria-label="자동화 켜기·끄기 예약"
        title="보이는 레포 전부의 자동화를 정한 시각에 한 번 켜거나 끕니다"
      >
        ⏰
      </button>
      ${schedule_open
        ? html`<span class="mon2-deck__sched-form">
            <label class="ui-field">
              켜기
              <input type="time" data-sched="on" aria-label="켜기 시각" />
            </label>
            <label class="ui-field">
              끄기
              <input type="time" data-sched="off" aria-label="끄기 시각" />
            </label>
            <button
              type="button"
              class="op-btn op-btn--primary"
              data-act="schedule-save"
            >
              예약
            </button>
            <button
              type="button"
              class="op-btn op-btn--ghost"
              data-act="schedule-close"
            >
              닫기
            </button>
          </span>`
        : ''}
      ${chip
        ? html`<span class="ui-chip mon2-deck__sched-chip" title=${chip.title}
            >${chip.text}
            <button
              type="button"
              class="mon2-deck__sched-x"
              data-act="schedule-cancel"
              aria-label="예약 취소"
              title="예약 취소"
            >
              ✕
            </button></span
          >`
        : ''}`;
  }

  /**
   * The totals bar (§4.1): 일괄 토글, 전 레포 합계와 provider별 토큰.
   *
   * @param {Array<Record<string, any>>} list
   * @param {number} attention
   * @returns {import('lit-html').TemplateResult}
   */
  function totalTemplate(list, attention) {
    const done_items = options.doneItems ? options.doneItems() : [];
    const range_label = options.rangeLabel ? options.rangeLabel() : '';
    const total = crossRepoTokenTotal(
      Array.isArray(done_items) ? done_items : []
    );
    const sum = (/** @type {string} */ key) =>
      list.reduce((acc, row) => acc + countOf(row, key), 0);
    const range_short = options.rangeShort ? options.rangeShort() : range_label;
    return html`<div class="mon2-deck__bar">
      <button
        type="button"
        class="op-btn"
        data-act="fold"
        aria-controls="monitor-repos"
        aria-expanded=${String(expanded[viewport()])}
        @click=${toggleCards}
      >
        저장소 ${list.length} ${expanded[viewport()] ? '접기 ▴' : '펼치기 ▾'}
      </button>
      ${focus_root
        ? html`<button
            type="button"
            class="op-btn op-btn--truncate"
            data-act="clear-focus"
            aria-label="저장소 강조 해제"
            @click=${() => setFocus(null)}
          >
            <span>${rowOf(focus_root).name} ×</span>
          </button>`
        : ''}
      ${attention || panel === 'attention'
        ? html`<button
            type="button"
            class="op-btn op-btn--warn"
            data-act="attention"
            aria-expanded=${String(panel === 'attention')}
            @click=${() => togglePanel('attention')}
          >
            확인 필요 ${attention}
          </button>`
        : ''}
      <button
        type="button"
        class="op-btn"
        data-act="browse"
        aria-expanded=${String(panel === 'browse')}
        @click=${() => togglePanel('browse')}
      >
        저장소 검색
      </button>
      <button
        type="button"
        class="op-btn"
        data-act="settings"
        aria-expanded=${String(panel === 'settings')}
        @click=${() => togglePanel('settings')}
      >
        전체 설정
      </button>
      ${allTemplate(list)}
      <div
        class="mon2-deck__total-counts"
        title=${`visible 레포 ${list.length}곳의 합계입니다 — 실행·PR은 지금, 완료는 ${range_label}`}
      >
        ${summaryChipsTemplate({
          running: sum('running'),
          pr_wait: sum('pr_wait'),
          pr_shelved: sum('pr_shelved'),
          done: Array.isArray(done_items) ? done_items.length : 0,
          range_label,
          range_short,
          workspaces: list.map((row) => ({
            root_dir: row.root_dir,
            name: row.name,
            wait_reasons: (options.workspaces
              ? options.workspaces()
              : list
            ).find((workspace) => workspace.root_dir === row.root_dir)
              ?.wait_reasons
          })),
          ...(options.revealWaitSubject
            ? { reveal: options.revealWaitSubject }
            : {}),
          ...(options.openInquiry ? { openInquiry: options.openInquiry } : {}),
          session: sum('session_active')
        })}
      </div>
      ${total === null || total.length === 0
        ? ''
        : html`<button
              type="button"
              class="op-btn"
              data-act="usage"
              aria-expanded=${String(panel === 'usage')}
              @click=${() => togglePanel('usage')}
            >
              사용량
            </button>
            <span class="mon2-deck__total-tokens" ?hidden=${panel !== 'usage'}>
              ${range_label} 완료
              ${typeof total === 'string'
                ? html`<span
                    class="mon2-deck__tok"
                    title=${tokenTotalTooltip(range_label)}
                    >${tokenChipTemplate(total)}</span
                  >`
                : total.map(
                    (badge) =>
                      html`<span
                        class="mon2-deck__tok"
                        data-provider=${badge.provider}
                        title=${badge.tooltip}
                        >${tokenChipTemplate(badge.label)}</span
                      >`
                  )}
            </span>`}
      ${options.searchElement ? options.searchElement : ''}
    </div>`;
  }

  /** @param {Event} event */
  function searchRepos(event) {
    query = /** @type {HTMLInputElement} */ (event.target).value;
    doRender();
  }

  /** @param {Array<Record<string,any>>} list */
  function catalogTemplate(list) {
    const term = query.trim().toLowerCase();
    const matches = list.filter((row) => {
      if (view === '즐겨찾기' && !favorites.has(row.root_dir)) {
        return false;
      }
      if (term) {
        return row.name.toLowerCase().includes(term);
      }
      return (
        view !== '활동 중심' ||
        row.unresolved > 0 ||
        row.auto_advance === false ||
        ['running', 'queue', 'pr_wait', 'pr_shelved', 'session_active'].some(
          (key) => countOf(row, key) > 0
        )
      );
    });
    return html`${panel === 'browse'
        ? html`<div class="mon2-deck__filters">
            <input
              class="ui-input mon2-deck__search"
              type="search"
              placeholder="저장소 이름"
              aria-label="저장소 이름"
              @input=${searchRepos}
            />
            ${['활동 중심', '전체', '즐겨찾기'].map(
              (label) =>
                html`<button
                  type="button"
                  data-view=${label}
                  class="op-btn ${view === label ? 'is-active' : ''}"
                  aria-pressed=${String(view === label)}
                  @click=${() => {
                    view = label;
                    doRender();
                  }}
                >
                  ${label}
                </button>`
            )}
          </div>`
        : ''}
      <div class="mon2-deck__catalog">
        ${matches.length
          ? repeat(
              matches,
              (row) => row.root_dir,
              (row) => tileTemplate(row)
            )
          : '해당하는 저장소가 없습니다.'}
      </div>`;
  }

  /** @param {number} direction */
  function pageCards(direction) {
    const strip = deck_el.querySelector('.mon2-deck__strip');
    if (!(strip instanceof HTMLElement)) {
      return;
    }
    const first = strip.firstElementChild;
    const second = first?.nextElementSibling;
    const step =
      first instanceof HTMLElement && second instanceof HTMLElement
        ? second.offsetLeft - first.offsetLeft
        : 0;
    const page = step
      ? step * Math.max(1, Math.floor(strip.clientWidth / step))
      : strip.clientWidth;
    strip.scrollLeft += direction * page;
  }

  function deckTemplate() {
    const repos = rows().map((row) => ({
      ...row,
      root_dir: row.root_dir,
      name: row.name,
      chips: modelChips(row),
      unresolved: unresolvedCount(row),
      auto_advance: queueFor(row.root_dir, row).auto_advance
    }));
    if (repos.length === 0) {
      return '';
    }
    const common = sharedModels(repos);
    const list = repos.map((row) => ({
      ...row,
      differences: row.chips.filter(
        (chip) =>
          !common.some(
            (shared) =>
              shared.label === chip.label &&
              shared.title === chip.title &&
              shared.text === chip.text
          )
      )
    }));
    const attention = list.filter(
      (row) => row.unresolved > 0 || row.auto_advance === false
    );
    return html`${totalTemplate(list, attention.length)}
      <div class="mon2-deck__models" ?hidden=${panel !== 'settings'}>
        ${options.openGlobalSettings
          ? html`<button
              class="op-btn"
              type="button"
              data-act="open-settings"
              aria-haspopup="dialog"
              @click=${options.openGlobalSettings}
            >
              설정 창 열기
            </button>`
          : ''}
        ${chipsTemplate('공통', common)}
        ${list.map((row) => chipsTemplate(row.name, row.differences))}
      </div>
      ${panel === 'attention'
        ? catalogTemplate(attention)
        : panel === 'browse'
          ? catalogTemplate(list)
          : ''}
      <div class="mon2-deck__carousel" ?hidden=${!expanded[viewport()]}>
        <button
          type="button"
          class="op-btn op-btn--icon"
          data-act="previous"
          aria-label="이전 저장소"
          @click=${() => pageCards(-1)}
        >
          ‹
        </button>
        <div
          class="mon2-deck__strip"
          id="monitor-repos"
          ?hidden=${!expanded[viewport()]}
        >
          ${repeat(
            list,
            (row) => row.root_dir,
            (row) => tileTemplate(row)
          )}
        </div>
        <button
          type="button"
          class="op-btn op-btn--icon"
          data-act="next"
          aria-label="다음 저장소"
          @click=${() => pageCards(1)}
        >
          ›
        </button>
      </div>`;
  }

  /**
   * Release the focus filter when its repo leaves the visible set (스펙 §12).
   */
  function reconcileFocus() {
    if (focus_root !== null && !rowOf(focus_root)) {
      focus_root = null;
      options.onFocusChange?.(null);
    }
  }

  function doRender() {
    pruneAdopted();
    reconcileFocus();
    // 열린 저장소 행이 목록에서 사라지면 그 창은 말할 대상이 없다 (§7).
    const open_root = openRoot();
    if (open_root !== null && !rowOf(open_root)) {
      options.closeSettings?.();
    }
    render(deckTemplate(), deck_el);
  }

  /**
   * @param {Event} ev
   */
  function onClick(ev) {
    const target = /** @type {HTMLElement|null} */ (ev.target);
    if (!target || typeof target.closest !== 'function') {
      return;
    }
    const all_kind = target
      .closest('[data-act="all-auto"], [data-act="all-merge"]')
      ?.getAttribute('data-act');
    if (all_kind === 'all-auto' || all_kind === 'all-merge') {
      void sendAll(all_kind);
      return;
    }
    const sched_act = target
      .closest(
        '[data-act="schedule"], [data-act="schedule-save"], [data-act="schedule-close"], [data-act="schedule-cancel"]'
      )
      ?.getAttribute('data-act');
    if (sched_act === 'schedule' || sched_act === 'schedule-close') {
      schedule_open = sched_act === 'schedule' ? !schedule_open : false;
      doRender();
      return;
    }
    if (sched_act === 'schedule-save') {
      void submitSchedule();
      return;
    }
    if (sched_act === 'schedule-cancel') {
      void cancelSchedule();
      return;
    }
    const host = /** @type {HTMLElement|null} */ (
      target.closest('[data-root-dir]')
    );
    if (!host) {
      return;
    }
    const root_dir = host.getAttribute('data-root-dir') || '';
    const action = target.closest('[data-act]')?.getAttribute('data-act');
    if (action === 'favorite') {
      if (!favorites.delete(root_dir)) {
        favorites.add(root_dir);
      }
      savePreference('favorites', [...favorites]);
      doRender();
      return;
    }
    if (action === 'worker') {
      options.gotoWorkerTab?.(root_dir);
      return;
    }
    if (action === 'auto') {
      void sendSwitch('worker-automation-toggle', root_dir, {
        on: queueFor(root_dir)?.auto_advance !== true
      });
      return;
    }
    if (action === 'merge') {
      void sendSwitch('worker-merge-auto-toggle', root_dir, {
        on: queueFor(root_dir)?.auto_merge !== true
      });
      return;
    }
    if (action === 'gear') {
      toggleSettings(root_dir);
      return;
    }
    if (action === 'repo-ops') {
      options.openRepoOps?.(root_dir);
      return;
    }
    toggleFocus(root_dir);
  }

  /**
   * @param {KeyboardEvent} ev
   */
  function onKeydown(ev) {
    if (ev.key !== 'Enter' && ev.key !== ' ') {
      return;
    }
    const target = /** @type {HTMLElement|null} */ (ev.target);
    if (!target || typeof target.closest !== 'function') {
      return;
    }
    const host = /** @type {HTMLElement|null} */ (
      target.closest('[data-root-dir][role="button"]')
    );
    if (!host || host !== target) {
      return;
    }
    ev.preventDefault();
    toggleFocus(host.getAttribute('data-root-dir') || '');
  }

  deck_el.addEventListener('click', onClick);
  deck_el.addEventListener('keydown', /** @type {any} */ (onKeydown));

  return {
    render: doRender,
    /** @returns {string|null} */
    focusRoot: () => focus_root,
    destroy() {
      document.removeEventListener('keydown', onDocumentKeydown);
      deck_el.removeEventListener('click', onClick);
      deck_el.removeEventListener('keydown', /** @type {any} */ (onKeydown));
      render(html``, deck_el);
      mount_element.replaceChildren();
    }
  };
}
