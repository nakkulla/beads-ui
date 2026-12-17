/**
 * 비교 탭 (compare-redesign §3) — 작업(Bead) 단위로 구현 모델·프리셋별 결과를
 * 카드로 비교한다(2026-12-03 compare-task-unit-impl-model-view §3).
 *
 * 프리셋 저장소가 서버 전역이라 이 탭은 Monitor와 같은 global 마운트 쪽이며,
 * 보이는 저장소 전부를 한 표에 놓고 저장소 필터로 좁힌다(§3.1). 데이터는
 * `get-compare` → `compare-snapshot` 요청·응답 한 쌍이고 실시간 push는 없다 —
 * 탭을 열 때·필터를 바꿀 때·`새로고침`을 누를 때만 다시 읽는다(§3.5).
 */
import { html, noChange, nothing, render } from 'lit-html';
import { live } from 'lit-html/directives/live.js';
import {
  COMPARE_RANGE_OPTIONS,
  isCompareRange,
  localDayStartMs
} from '../../data/closed-range.js';
import {
  DEFAULT_PROBLEM_CRITERIA,
  PROBLEM_CRITERIA_LIMITS,
  PROBLEM_KEYS,
  PROBLEM_LABELS,
  normalizeProblemCriteria
} from '../../utils/compare-problem-criteria.js';
import { errorText } from '../../utils/error-text.js';
import { debug } from '../../utils/logging.js';
import { formatTimestampLocal } from '../../utils/relative-time.js';
import { costTooltipLines } from '../../utils/token-usage.js';
import { comparisonFindings } from './findings.js';
import {
  EMPTY_CELL,
  formatCostMedian,
  formatCoverage,
  formatCriteriaLegend,
  formatDateSpan,
  formatDuration,
  formatFactorChip,
  formatFirstReview,
  formatOutcomeText,
  formatPrice,
  formatRate,
  outcomeDotKind,
  sampleNote
} from './format.js';
import { createMatrix, evidenceText } from './matrix.js';

/**
 * 기본 기간. `CLOSED_RANGE_OPTIONS`의 기본값 `today`는 비교 표본이 거의 없어
 * 표를 비운 것처럼 보이므로, 이 탭은 30일에서 시작한다.
 *
 * @type {string}
 */
const DEFAULT_RANGE = '30d';
const RANGE_STORAGE_KEY = 'bdui.compare.range';
const PROBLEM_CRITERIA_STORAGE_KEY = 'bdui.compare.problem_criteria';
const WORK_TYPE_STORAGE_KEY = 'bdui.compare.work_type';

/**
 * Metric columns in table order (§3.4). `first_review` and `coverage` are drawn
 * only when some group carries their material.
 */
const METRIC_COLUMNS = [
  { key: 'landing', label: '착지율', sort_label: '착지율' },
  { key: 'first_review', label: '첫 리뷰', sort_label: '첫 리뷰 통과율' },
  { key: 'coverage', label: '스펙 충족', sort_label: '스펙 충족률' },
  { key: 'problem', label: '문제 작업', sort_label: '문제율' },
  { key: 'duration', label: '평균 시간', sort_label: '평균 시간' },
  { key: 'cost', label: '평균 비용', sort_label: '평균 비용' }
];

/** Sort keys whose first click orders from the highest value. */
const DESCENDING_FIRST = ['tasks', 'landing', 'first_review', 'coverage'];

/** Rate metrics share a 0..1 bar scale. */
const RATE_METRICS = ['landing', 'problem', 'first_review', 'coverage'];

/** Metrics where a larger value is better. */
const HIGHER_BETTER = ['landing', 'first_review', 'coverage'];

/**
 * The value one metric column reads off a group, child row or summary.
 *
 * @param {any} item
 * @param {string} metric
 * @returns {number|null|undefined}
 */
function metricValue(item, metric) {
  if (metric === 'landing') {
    return item?.landing_rate;
  }
  if (metric === 'problem') {
    return item?.problem_rate;
  }
  if (metric === 'first_review') {
    return item?.first_review?.rate;
  }
  if (metric === 'coverage') {
    return item?.coverage?.rate;
  }
  if (metric === 'duration') {
    return item?.duration_ms?.mean;
  }
  return item?.cost_usd?.mean;
}

/**
 * Which quality columns the table draws (§3.4): spec coverage when some group
 * has a coverage sample, first review when some group has a verdict sample or
 * an unknown verdict (false hides the column).
 *
 * @param {any[]} groups
 * @returns {{ first_review: boolean, coverage: boolean }}
 */
function qualityColumns(groups) {
  return {
    first_review: groups.some(
      (group) =>
        (group.first_review?.sample ?? 0) > 0 ||
        (group.first_review?.unknown ?? 0) > 0
    ),
    coverage: groups.some((group) => (group.coverage?.sample ?? 0) > 0)
  };
}

/**
 * The supporting line of the first-review tile (§3.4).
 *
 * @param {any} stat
 * @returns {string}
 */
function firstReviewNote(stat) {
  /** @type {string[]} */
  const parts = [];
  if ((stat?.sample ?? 0) > 0) {
    parts.push(`통과 ${stat.passed}/${stat.sample}`);
  }
  if ((stat?.inferred ?? 0) > 0) {
    parts.push(`추정 ${stat.inferred}`);
  }
  if ((stat?.unknown ?? 0) > 0) {
    parts.push(`판정 모름 ${stat.unknown}`);
  }
  if ((stat?.findings_sample ?? 0) > 0 && stat.blocking_mean !== null) {
    parts.push(
      `차단 평균 ${stat.blocking_mean.toFixed(1)}(n=${stat.findings_sample})`
    );
  }
  return parts.join(' · ');
}

/**
 * The supporting line of the spec-coverage tile (§3.4).
 *
 * @param {any} stat
 * @returns {string}
 */
function coverageNote(stat) {
  if ((stat?.sample ?? 0) === 0) {
    return '';
  }
  return `작업당 부분 ${(stat.partial_mean ?? 0).toFixed(1)} · 누락 ${(stat.missing_mean ?? 0).toFixed(1)} · n=${stat.sample}`;
}

/** Load the optional work_type preference. */
function loadWorkType() {
  try {
    return localStorage.getItem(WORK_TYPE_STORAGE_KEY) === 'quick_fix'
      ? 'quick_fix'
      : 'general';
  } catch {
    return 'general';
  }
}

/**
 * @returns {string}
 */
function loadCompareRange() {
  try {
    const raw = localStorage.getItem(RANGE_STORAGE_KEY);
    return isCompareRange(raw) && raw !== 'custom' ? raw : DEFAULT_RANGE;
  } catch {
    return DEFAULT_RANGE;
  }
}

/**
 * @param {string} range
 */
function saveCompareRange(range) {
  try {
    localStorage.setItem(RANGE_STORAGE_KEY, range);
  } catch {
    // Storage is optional; the active view still keeps the chosen value.
  }
}

/**
 * @returns {Record<string, any>|null}
 */
function loadProblemCriteria() {
  try {
    const raw = localStorage.getItem(PROBLEM_CRITERIA_STORAGE_KEY);
    if (raw === null) {
      return null;
    }
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed
      : {};
  } catch {
    return null;
  }
}

/**
 * @param {Record<string, any>} criteria
 */
function saveProblemCriteria(criteria) {
  try {
    localStorage.setItem(
      PROBLEM_CRITERIA_STORAGE_KEY,
      JSON.stringify(criteria)
    );
  } catch {
    // Storage is optional; the active request still carries the chosen value.
  }
}

function clearProblemCriteria() {
  try {
    localStorage.removeItem(PROBLEM_CRITERIA_STORAGE_KEY);
  } catch {
    // Storage is optional; the next request still returns server defaults.
  }
}

/**
 * `row.composition` 하나로 서는 세션 행의 구성 줄 (UI-obl0 §2.4). 문자열은 서버가 지은 값 그대로이며
 * 클라이언트에서 다시 조립하지 않는다 — 재료가 없으면 줄을 그리지 않는다.
 * `mixed`일 때만 `parts`의 유닛별 실행자가 title로 붙는다.
 *
 * @param {any} row
 */
function compositionLineTemplate(row) {
  const composition =
    typeof row.version_composition === 'string'
      ? row.version_composition
      : typeof row.composition === 'string'
        ? row.composition
        : '';
  if (composition === '') {
    return nothing;
  }
  const parts = (row.executed?.leaves || []).map((/** @type {any} */ leaf) => ({
    unit: leaf.runtime,
    label: [leaf.model, leaf.effort].filter(Boolean).join(' · ')
  }));
  const evidence = (row.executed?.implementation_source ?? []).map(
    (/** @type {string} */ source) =>
      source === 'patch'
        ? '원본 복원 · 패치'
        : source === 'command'
          ? '원본 복원 · 명령으로 파일 수정'
          : source === 'receipt'
            ? '실행 영수증'
            : '구현 관측'
  );
  const title = [
    ...(row.version_composition && row.composition ? [row.composition] : []),
    ...parts.map((/** @type {any} */ part) => `${part.unit}: ${part.label}`),
    ...evidence
  ].join('\n');
  return html`<span
    class="cmp-session__composition"
    title=${title === '' ? nothing : title}
    >${composition}${evidence.length > 0
      ? ` · ${evidence.join(' · ')}`
      : ''}</span
  >`;
}

/**
 * @typedef {Object} CompareViewOptions
 * @property {(type: string, payload?: unknown) => Promise<any>} [transport]
 * @property {(id: string) => void} [gotoIssue]
 * @property {(id: string, owner?: string) => void} [openSession]
 */

/**
 * @param {HTMLElement} root
 * @param {CompareViewOptions} [options]
 */
export function createCompareView(root, options = {}) {
  const log = debug('views:compare');
  const transport = options.transport;
  const gotoIssue = options.gotoIssue;

  /** @type {{ range: string, start_date: string, end_date: string, root_dir: string, route: string, orchestrators: string[], reviewers: string[], orchestrator_versions:string[], implementation_versions:string[] }} */
  const filters = {
    range: loadCompareRange(),
    start_date: '',
    end_date: '',
    root_dir: '',
    route: '',
    orchestrator_versions: [],
    implementation_versions: [],
    orchestrators: [],
    reviewers: []
  };
  /** @type {{ tasks: any[], groups: any[], pairs:any[]|null, summary: any, warnings: string[], workspaces: Array<{ root_dir: string, name: string }>, filter_options: Record<string,Array<{ name: string, count: number }>>, criteria: any }} */
  const empty_model = {
    pairs: null,
    tasks: [],
    groups: [],
    summary: null,
    warnings: [],
    workspaces: [],
    filter_options: {
      orchestrators: [],
      reviewers: [],
      orchestrator_versions: [],
      implementation_versions: []
    },
    criteria: {
      effective: DEFAULT_PROBLEM_CRITERIA,
      is_default: true,
      baselines: {
        duration_ms: { median: null, sample: 0, active: false },
        cost_usd: { median: null, sample: 0, active: false, partial_count: 0 }
      }
    }
  };
  let model = empty_model;
  /** @type {typeof model.workspaces} */
  let known_workspaces = [];
  /** @type {Map<string, { model: typeof model, at: number, bytes: number }>} */
  const snapshots = new Map();
  let snapshot_bytes = 0;
  let workspace_scope = '';
  let available_scope = '';
  /** @type {string|null} */
  let displayed_key = null;
  let default_criteria = '';
  let connection_known = true;
  let active = false;
  let destroyed = false;
  let saved_criteria = loadProblemCriteria();
  // Once this view has chosen criteria, its own choice is the base for the next
  // edit; a reset chooses the defaults even before the reply lands.
  let criteria_touched = false;
  let criteria_open = false;
  let group_by = 'impl_model';
  const matrix = createMatrix(doRender, metricValue, taskRowTemplate);
  /** @type {{tasks:any[],loading:boolean,failed:boolean}|null} */
  let combined = null;
  /** @type {Record<string,any>} */
  let main_request = {};
  let work_type = loadWorkType();
  let sort = 'tasks';
  let descending = true;
  /** @type {Set<string>} */
  const expanded = new Set();
  let loading = false;
  /** @type {string|null} */
  let error = null;
  /** @type {number|null} */
  let success_at = null;
  let request_seq = 0;

  function clearSnapshots() {
    snapshots.clear();
    snapshot_bytes = 0;
    model = empty_model;
    success_at = null;
    displayed_key = null;
    error = null;
  }

  /** @param {string} key */
  function restoreSnapshot(key) {
    if (displayed_key === key && success_at !== null) {
      return;
    }
    const previous = snapshots.get(key);
    if (previous) {
      snapshots.delete(key);
      snapshots.set(key, previous);
    }
    model = previous?.model ?? empty_model;
    success_at = previous?.at ?? null;
    displayed_key = previous ? key : null;
  }

  /**
   * @param {string} key
   * @param {number} at
   */
  function rememberSnapshot(key, at) {
    const bytes = new TextEncoder().encode(
      JSON.stringify([key, model, at])
    ).length;
    const old = snapshots.get(key);
    if (old && snapshots.delete(key)) {
      snapshot_bytes -= old.bytes;
    }
    const max_bytes = 8 * 1024 * 1024;
    if (bytes > max_bytes) {
      return;
    }
    for (const [oldest, snapshot] of snapshots) {
      if (snapshots.size < 8 && snapshot_bytes + bytes <= max_bytes) {
        break;
      }
      snapshots.delete(oldest);
      snapshot_bytes -= snapshot.bytes;
    }
    snapshots.set(key, { model, at, bytes });
    snapshot_bytes += bytes;
  }

  /** @param {Record<string, any>} request */
  function conditionKey(request) {
    return JSON.stringify([
      workspace_scope,
      available_scope,
      default_criteria,
      {
        ...request,
        root_dirs: [...new Set(request.root_dirs)].sort(),
        routes: [...new Set(request.routes)].sort(),
        orchestrators: [...new Set(request.orchestrators ?? [])].sort(),
        reviewers: [...new Set(request.reviewers ?? [])].sort()
      }
    ]);
  }

  /**
   * @returns {string|null}
   */
  function customRangeError() {
    if (
      filters.range === 'custom' &&
      filters.start_date !== '' &&
      filters.end_date !== '' &&
      filters.start_date > filters.end_date
    ) {
      return '시작일이 종료일보다 늦습니다';
    }
    return null;
  }

  /**
   * @returns {{ since: number|null, until: number|null }}
   */
  function customRangeBounds() {
    const since = localDayStartMs(filters.start_date);
    const end_start = localDayStartMs(filters.end_date);
    if (end_start === null) {
      return { since, until: null };
    }
    const until_date = new Date(end_start);
    until_date.setDate(until_date.getDate() + 1);
    until_date.setHours(0, 0, 0, 0);
    return { since, until: until_date.getTime() };
  }

  /**
   * `get-compare` 한 번. 응답이 늦게 도착한 이전 요청은 버린다: 필터를 빠르게
   * 바꾸면 오래된 표가 새 표를 덮어쓸 수 있다.
   */
  async function fetchSnapshot() {
    if (destroyed) {
      return;
    }
    if (!active || !connection_known || !transport) {
      doRender();
      return;
    }
    if (customRangeError() !== null) {
      request_seq += 1;
      loading = false;
      model = empty_model;
      success_at = null;
      displayed_key = null;
      error = null;
      doRender();
      return;
    }
    const seq = (request_seq += 1);
    combined = null;
    const request = {
      range: filters.range,
      root_dirs: filters.root_dir ? [filters.root_dir] : [],
      routes:
        work_type === 'quick_fix'
          ? ['quick_fix']
          : ['spec_backed', 'full_plan'],
      group_by,
      ...(filters.orchestrator_versions.length
        ? { orchestrator_versions: [...filters.orchestrator_versions] }
        : {}),
      ...(filters.implementation_versions.length
        ? { implementation_versions: [...filters.implementation_versions] }
        : {}),
      ...(filters.orchestrators.length > 0
        ? { orchestrators: [...filters.orchestrators] }
        : {}),
      ...(filters.reviewers.length > 0
        ? { reviewers: [...filters.reviewers] }
        : {}),
      ...(saved_criteria === null ? {} : { problem_criteria: saved_criteria }),
      ...(filters.range === 'custom' ? customRangeBounds() : {})
    };
    const key = conditionKey(request);
    main_request = request;
    const keep_table = key === displayed_key && success_at !== null;
    restoreSnapshot(key);
    loading = true;
    error = null;
    render(template(keep_table), root);
    try {
      const reply = await transport('get-compare', request);
      if (seq !== request_seq) {
        return;
      }
      const payload = reply && reply.payload ? reply.payload : reply;
      if (
        !Array.isArray(payload?.tasks) ||
        !Array.isArray(payload?.groups) ||
        reply?.ok === false
      ) {
        throw new Error('비교 응답 형식이 올바르지 않습니다');
      }
      const workspaces = Array.isArray(payload.workspaces)
        ? payload.workspaces
        : known_workspaces;
      const new_scope = JSON.stringify(
        workspaces
          .map(
            (/** @type {{root_dir:string}} */ workspace) => workspace.root_dir
          )
          .sort()
      );
      const new_defaults =
        payload.criteria?.is_default === true
          ? JSON.stringify(normalizeProblemCriteria(payload.criteria.effective))
          : default_criteria;
      if (new_scope !== workspace_scope || new_defaults !== default_criteria) {
        clearSnapshots();
        workspace_scope = new_scope;
        default_criteria = new_defaults;
      }
      known_workspaces = workspaces;
      model = {
        pairs: Array.isArray(payload.pairs) ? payload.pairs : null,
        summary: payload?.summary ?? null,
        warnings: Array.isArray(payload?.warnings) ? payload.warnings : [],
        tasks: Array.isArray(payload?.tasks) ? payload.tasks : [],
        groups: Array.isArray(payload?.groups) ? payload.groups : [],
        filter_options: {
          orchestrator_versions:
            payload.filter_options?.orchestrator_versions ?? [],
          implementation_versions:
            payload.filter_options?.implementation_versions ?? [],
          orchestrators: Array.isArray(payload?.filter_options?.orchestrators)
            ? payload.filter_options.orchestrators
            : [],
          reviewers: Array.isArray(payload?.filter_options?.reviewers)
            ? payload.filter_options.reviewers
            : []
        },
        criteria: payload?.criteria ?? empty_model.criteria,
        workspaces
      };
      success_at = Date.now();
      displayed_key = conditionKey(request);
      rememberSnapshot(displayed_key, success_at);
      if (!sortColumns().some((column) => column.key === sort)) {
        sort = 'tasks';
        descending = true;
      }
    } catch (err) {
      if (seq !== request_seq) {
        return;
      }
      log('get-compare failed: %o', err);
      error = errorText(err);
    } finally {
      if (seq === request_seq) {
        loading = false;
        doRender();
      }
    }
  }

  /**
   * @param {string} key
   * @param {string} value
   */
  function onFilterChange(key, value) {
    /** @type {any} */ (filters)[key] = value;
    void fetchSnapshot();
  }

  /**
   * @param {string} value
   */
  function onRangeChange(value) {
    filters.range = value;
    if (isCompareRange(value) && value !== 'custom') {
      saveCompareRange(value);
    }
    void fetchSnapshot();
  }

  /**
   * @param {'start_date'|'end_date'} key
   * @param {string} value
   */
  function onCustomDateChange(key, value) {
    filters[key] = value;
    void fetchSnapshot();
  }

  /**
   * The columns the table head and sort select offer, quality columns only
   * when drawn (§3.4).
   *
   * @returns {Array<{ key: string, label: string, sort_label: string }>}
   */
  function sortColumns() {
    const quality = qualityColumns(model.groups);
    return [
      { key: 'name', label: '이름', sort_label: '이름' },
      { key: 'tasks', label: '작업', sort_label: '작업 수' },
      ...METRIC_COLUMNS.filter(
        (column) =>
          (column.key !== 'first_review' || quality.first_review) &&
          (column.key !== 'coverage' || quality.coverage)
      )
    ];
  }

  /** @param {string} key */
  function toggleGroup(key) {
    if (expanded.has(key)) {
      expanded.delete(key);
    } else {
      expanded.add(key);
    }
    doRender();
  }

  /**
   * @param {string} label
   * @param {string} value
   * @param {ReadonlyArray<{ value: string, label: string }>} choices
   * @param {(next: string) => void} onChange
   */
  function selectTemplate(label, value, choices, onChange) {
    return html`
      <label class="cmp-filter">
        <span class="cmp-filter__label">${label}</span>
        <select
          class="ui-select ui-select--bare cmp-filter__select"
          .value=${value}
          @change=${(/** @type {Event} */ ev) =>
            onChange(/** @type {HTMLSelectElement} */ (ev.target).value)}
        >
          ${choices.map(
            (choice) =>
              html`<option
                value=${choice.value}
                ?selected=${choice.value === value}
              >
                ${choice.label}
              </option>`
          )}
        </select>
      </label>
    `;
  }

  /**
   * Toggle one name of a multi-select filter and re-read; an empty list means
   * every name (§3.3).
   *
   * @param {'orchestrators'|'reviewers'|'orchestrator_versions'|'implementation_versions'} key
   * @param {string} name
   * @param {boolean} checked
   */
  function togglePick(key, name, checked) {
    const rest = filters[key].filter((item) => item !== name);
    filters[key] = checked ? [...rest, name] : rest;
    void fetchSnapshot();
  }

  /**
   * A multi-select filter drawn as a disclosure of checkboxes. The server
   * supplies the names and counts; a picked name that left the options stays
   * listed (count 0) so it can still be cleared.
   *
   * @param {'orchestrators'|'reviewers'|'orchestrator_versions'|'implementation_versions'} key
   * @param {string} label
   */
  function pickTemplate(key, label) {
    const picked = filters[key];
    const options = [...model.filter_options[key]];
    for (const name of picked) {
      if (!options.some((option) => option.name === name)) {
        options.push({ name, count: 0 });
      }
    }
    const value =
      picked.length === 0
        ? '전체'
        : picked.length === 1
          ? picked[0]
          : `${picked.length}개`;
    return html`<details class="cmp-pick" data-pick=${key}>
      <summary class="op-btn cmp-pick__summary">
        <span class="cmp-pick__label">${label}</span>
        <span class="cmp-pick__value">${value}</span>
      </summary>
      <div class="cmp-pick__panel">
        ${options.length === 0
          ? html`<span class="cmp-pick__empty">선택지 없음</span>`
          : options.map(
              (option) =>
                html`<label class="cmp-pick__option">
                  <input
                    type="checkbox"
                    .checked=${live(picked.includes(option.name))}
                    @change=${(/** @type {Event} */ ev) =>
                      togglePick(
                        key,
                        option.name,
                        /** @type {HTMLInputElement} */ (ev.currentTarget)
                          .checked
                      )}
                  />
                  <span class="cmp-pick__name">${option.name}</span>
                  <span class="cmp-pick__count">${option.count}</span>
                </label>`
            )}
        <button
          type="button"
          class="op-btn cmp-pick__clear"
          ?disabled=${picked.length === 0}
          @click=${() => {
            filters[key] = [];
            void fetchSnapshot();
          }}
        >
          전체
        </button>
      </div>
    </details>`;
  }

  /**
   * @param {string} key
   * @param {string} field
   * @param {unknown} value
   */
  function changeCriterion(key, field, value) {
    // Accumulate on the pending choice, not on the last response: two changes
    // made before a reply must not let the second one revert the first.
    const next = normalizeProblemCriteria(
      criteria_touched ? saved_criteria : model.criteria.effective
    );
    next[key][field] = value;
    saved_criteria = normalizeProblemCriteria(next);
    criteria_touched = true;
    saveProblemCriteria(saved_criteria);
    void fetchSnapshot();
  }

  /**
   * @param {'round_min'|'blocking_min'|'minor_min'} field
   * @param {string} raw
   */
  function changeReviewThreshold(field, raw) {
    if (raw === '') {
      changeCriterion('review', field, null);
      return;
    }
    const limits = PROBLEM_CRITERIA_LIMITS[field];
    const value = Math.min(limits.max, Math.max(limits.min, Number(raw)));
    changeCriterion('review', field, Math.round(value));
  }

  /**
   * @param {'duration'|'cost'} key
   * @param {string} raw
   */
  function changeFactor(key, raw) {
    const limits = PROBLEM_CRITERIA_LIMITS.factor;
    const fallback = DEFAULT_PROBLEM_CRITERIA[key].factor;
    const parsed = raw === '' ? fallback : Number(raw);
    changeCriterion(
      key,
      'factor',
      Math.min(limits.max, Math.max(limits.min, parsed))
    );
  }

  function criteriaTemplate() {
    const criteria = model.criteria.effective;
    /**
     * @param {string} key - Criterion key.
     * @param {string} label - Visible label.
     * @param {unknown} controls - Optional auxiliary controls.
     */
    const row = (key, label, controls = null) => html`
      <div class="cmp-criteria__row">
        <label class="cmp-criteria__main">
          <input
            type="checkbox"
            .checked=${live(criteria[key].on)}
            @change=${(/** @type {Event} */ ev) =>
              changeCriterion(
                key,
                'on',
                /** @type {HTMLInputElement} */ (ev.currentTarget).checked
              )}
          />
          ${label}
        </label>
        ${controls}
      </div>
    `;
    /** @param {'round_min'|'blocking_min'|'minor_min'} field */
    const reviewInput = (field) => {
      const limits = PROBLEM_CRITERIA_LIMITS[field];
      return html`<input
        class="ui-input cmp-criteria__number"
        type="number"
        min=${limits.min}
        max=${limits.max}
        step="1"
        .value=${live(
          criteria.review[field] === null ? '' : String(criteria.review[field])
        )}
        ?disabled=${!criteria.review.on}
        @change=${(/** @type {Event} */ ev) =>
          changeReviewThreshold(
            field,
            /** @type {HTMLInputElement} */ (ev.currentTarget).value
          )}
      />`;
    };
    /** @param {'duration'|'cost'} key */
    const factorInput = (key) =>
      html`<input
        class="ui-input cmp-criteria__number"
        type="number"
        min=${PROBLEM_CRITERIA_LIMITS.factor.min}
        max=${PROBLEM_CRITERIA_LIMITS.factor.max}
        step="0.1"
        .value=${live(String(criteria[key].factor))}
        ?disabled=${!criteria[key].on}
        @change=${(/** @type {Event} */ ev) =>
          changeFactor(
            key,
            /** @type {HTMLInputElement} */ (ev.currentTarget).value
          )}
      />`;
    return html`<details
      class="cmp-criteria"
      ?open=${criteria_open}
      @toggle=${(/** @type {Event} */ ev) => {
        criteria_open = /** @type {HTMLDetailsElement} */ (ev.currentTarget)
          .open;
      }}
    >
      <summary class="op-btn">
        문제
        기준${model.criteria.is_default
          ? ''
          : html` <span class="cmp-criteria__dot">●</span>`}
      </summary>
      <div class="cmp-criteria__panel">
        ${row('failed', '실패·폐기')}
        ${row(
          'retry',
          '재시도·재개',
          html`<label class="cmp-criteria__aux">
            <input
              type="checkbox"
              .checked=${live(criteria.retry.include_env)}
              ?disabled=${!criteria.retry.on}
              @change=${(/** @type {Event} */ ev) =>
                changeCriterion(
                  'retry',
                  'include_env',
                  /** @type {HTMLInputElement} */ (ev.currentTarget).checked
                )}
            />
            환경 요인 포함
          </label>`
        )}
        ${row(
          'review',
          '리뷰 지적',
          html`<span class="cmp-criteria__aux cmp-criteria__thresholds">
            라운드 ≥ ${reviewInput('round_min')} blocking ≥
            ${reviewInput('blocking_min')} minor ≥ ${reviewInput('minor_min')}
          </span>`
        )}
        ${row(
          'human',
          '사람 개입',
          html`<label class="cmp-criteria__aux">
            <input
              type="checkbox"
              .checked=${live(criteria.human.include_env_events)}
              ?disabled=${!criteria.human.on}
              @change=${(/** @type {Event} */ ev) =>
                changeCriterion(
                  'human',
                  'include_env_events',
                  /** @type {HTMLInputElement} */ (ev.currentTarget).checked
                )}
            />
            환경 이벤트 포함
          </label>`
        )}
        ${row('verify', 'verify 실패')}
        ${row(
          'duration',
          '시간 초과',
          html`<span class="cmp-criteria__aux"
            >중앙값 × ${factorInput('duration')}</span
          >`
        )}
        ${row(
          'cost',
          '비용 초과',
          html`<span class="cmp-criteria__aux"
            >중앙값 × ${factorInput('cost')}</span
          >`
        )}
        ${row('pin', '핀 조정')}
        <button
          type="button"
          class="op-btn cmp-criteria__reset"
          ?disabled=${model.criteria.is_default}
          @click=${() => {
            saved_criteria = null;
            criteria_touched = true;
            clearProblemCriteria();
            void fetchSnapshot();
          }}
        >
          기본값으로
        </button>
      </div>
    </details>`;
  }

  function groupByTemplate() {
    if (model.pairs) {
      const current = group_by === 'preset' ? 'preset' : matrix.view();
      return html`<div
        class="cmp-group-by cmp-views"
        role="group"
        aria-label="비교 보기"
      >
        ${[
          ['matrix', '조합 분석'],
          ['ranking', '전체 순위'],
          ['preset', '프리셋']
        ].map(
          ([view, label]) =>
            html`<button
              class="op-btn"
              data-view=${view}
              aria-pressed=${current === view}
              @click=${() => {
                const next = view === 'preset' ? 'preset' : 'impl_model';
                const changed = group_by !== next;
                group_by = next;
                if (next === 'impl_model') {
                  matrix.switchView(view);
                }
                if (changed) {
                  combined = null;
                  void fetchSnapshot();
                }
              }}
            >
              ${label}
            </button>`
        )}
      </div>`;
    }
    return html`
      <div class="cmp-group-by" role="group" aria-label="묶기 축">
        ${[
          { value: 'impl_model', label: '구현 모델' },
          { value: 'preset', label: '프리셋' }
        ].map(
          (choice) =>
            html`<button
              type="button"
              class=${`op-btn${group_by === choice.value ? ' is-active' : ''}`}
              aria-pressed=${group_by === choice.value}
              @click=${() => {
                group_by = choice.value;
                void fetchSnapshot();
              }}
            >
              ${choice.label}
            </button>`
        )}
      </div>
    `;
  }

  function filtersTemplate() {
    const workspace_choices = [
      { value: '', label: '전체 저장소' },
      ...known_workspaces.map((workspace) => ({
        value: workspace.root_dir,
        label: workspace.name
      }))
    ];
    return html`
      <div class="cmp-controls">
        <div class="cmp-filters">
          ${selectTemplate(
            '기간',
            filters.range,
            COMPARE_RANGE_OPTIONS.map((option) => ({
              value: option.value,
              label: option.label
            })),
            onRangeChange
          )}
          ${filters.range === 'custom'
            ? html`<div class="cmp-filter cmp-filter--dates">
                <input
                  type="date"
                  class="ui-input cmp-filter__date"
                  aria-label="시작일"
                  .value=${filters.start_date}
                  @change=${(/** @type {Event} */ ev) =>
                    onCustomDateChange(
                      'start_date',
                      /** @type {HTMLInputElement} */ (ev.target).value
                    )}
                />
                <span aria-hidden="true">~</span>
                <input
                  type="date"
                  class="ui-input cmp-filter__date"
                  aria-label="종료일"
                  .value=${filters.end_date}
                  @change=${(/** @type {Event} */ ev) =>
                    onCustomDateChange(
                      'end_date',
                      /** @type {HTMLInputElement} */ (ev.target).value
                    )}
                />
                ${customRangeError() === null
                  ? null
                  : html`<span class="cmp-filter__error" role="alert"
                      >${customRangeError()}</span
                    >`}
              </div>`
            : null}
          ${selectTemplate(
            '저장소',
            filters.root_dir,
            workspace_choices,
            (next) => onFilterChange('root_dir', next)
          )}
          ${pickTemplate('orchestrators', '오케스트레이터')}
          ${pickTemplate('reviewers', '리뷰어')}
          ${model.pairs
            ? html`${pickTemplate(
                'orchestrator_versions',
                '조율 버전'
              )}${pickTemplate('implementation_versions', '구현 버전')}`
            : nothing}
          ${model.pairs && group_by === 'impl_model'
            ? nothing
            : selectTemplate(
                '정렬',
                sort,
                sortColumns()
                  .filter((column) => column.key !== 'name')
                  .map((column) => ({
                    value: column.key,
                    label: column.sort_label
                  })),
                (next) => {
                  sort = next;
                  descending = DESCENDING_FIRST.includes(next);
                  doRender();
                }
              )}
        </div>
        ${criteriaTemplate()}
        <button
          type="button"
          class="op-btn cmp-refresh"
          aria-busy=${String(loading)}
          ?disabled=${loading}
          @click=${() => void fetchSnapshot()}
        >
          새로고침
        </button>
      </div>
    `;
  }

  /**
   * @param {any} group
   * @param {any} [parent]
   * @returns {import('lit-html').TemplateResult}
   */
  function groupCardTemplate(group, parent = null) {
    const open = expanded.has(group.key);
    const children = group.version_groups ?? group.children ?? [];
    const reviewers =
      group.version_reviewers ??
      group.reviewers?.map(
        (/** @type {any} */ item) => `${item.name} ${item.count}`
      ) ??
      [];
    const by_key = new Map(model.tasks.map((task) => [task.key, task]));
    // A task sits in one child row; while that child is open it lists the
    // task, so the parent leaves it out to keep one row per task (§3.1).
    const shown_below = new Set(
      open
        ? children
            .filter((/** @type {any} */ child) => expanded.has(child.key))
            .flatMap((/** @type {any} */ child) => child.task_keys || [])
        : []
    );
    const tasks = (group.task_keys || [])
      .filter((/** @type {string} */ key) => !shown_below.has(key))
      .map((/** @type {string} */ key) => by_key.get(key))
      .filter(Boolean);
    const unobserved = group.name.includes('관측 기록 없음');
    const span = formatDateSpan(
      group.first_finished_at,
      group.last_finished_at
    );
    return html`<article
      class="cmp-card cmp-table-row ${open
        ? 'is-open'
        : ''} ${group.small_sample ? 'is-small' : ''} ${parent
        ? 'is-child'
        : ''}"
      data-group-key=${group.key}
    >
      <header class="cmp-card__head">
        <h3 class="cmp-group-name">${group.name}</h3>
        ${group.small_sample
          ? html`<span class="ui-chip">표본 적음</span>`
          : null}
        ${unobserved
          ? html`<span class="ui-chip cmp-unknown">실행 기록 없음</span>`
          : null}
        ${reviewers.length > 0
          ? html`<div class="cmp-composition">
              리뷰어 ${reviewers.join(' · ')}
            </div>`
          : null}
      </header>
      <div class="cmp-card__count">
        작업 ${group.n}<small
          >세션 ${group.session_count ?? 0}${span ? ` · ${span}` : ''}</small
        >
      </div>
      <div class="cmp-kpis">${metricsTemplate(group, parent)}</div>
      <button
        type="button"
        class="op-btn cmp-expand"
        aria-expanded=${open}
        @click=${() => toggleGroup(group.key)}
      >
        작업 ${group.n}건 ${open ? '접기 ▴' : '보기 ▾'}
      </button>
      ${open && children.length > 0
        ? html`<div class="cmp-children">
            ${sortedUnits(children).map((/** @type {any} */ child) =>
              groupCardTemplate(child, group)
            )}
          </div>`
        : null}
      ${open && tasks.length > 0
        ? html`<div class="cmp-tasks">
            ${tasks.map((/** @type {any} */ task) =>
              taskRowTemplate(task, group.key)
            )}
          </div>`
        : null}
    </article>`;
  }

  /**
   * One task (Bead) of an open group (§3.5). Pressing the row lists the
   * task's sessions in the session row shape; the expansion is kept per unit
   * because a task sits under both its group and its child row.
   *
   * @param {any} task
   * @param {string} unit_key
   */
  function taskRowTemplate(task, unit_key) {
    const key = `task:${unit_key}:${task.key}`;
    const open = expanded.has(key);
    const coverage = task.first_review?.coverage ?? null;
    const reviewer_source =
      task.reviewer_source === 'historical_evidence' ? ' · 원본 확인' : '';
    const reviewer = `리뷰어 ${task.reviewer || EMPTY_CELL}${reviewer_source}`;
    return html`<div
      class="cmp-task ${open ? 'is-open' : ''}"
      data-task-key=${task.key}
    >
      <button
        type="button"
        class="op-btn op-btn--ghost cmp-task__head"
        aria-expanded=${open}
        @click=${() => toggleGroup(key)}
      >
        <span
          class="cmp-dot cmp-dot--${outcomeDotKind(task)}"
          aria-hidden="true"
        ></span>
        <span
          class="cmp-task__title"
          title=${`${task.bead_id} ${task.title || ''}`}
          ><span class="cmp-issue-id">${task.bead_id}</span>${task.shared_design
            ? task.shared_design + ' · '
            : task.route === 'full_plan'
              ? 'full_plan · '
              : ''}${task.title || ''}</span
        >
        <span class="cmp-task__outcome">${formatOutcomeText(task)}</span>
        <span class="cmp-task__sessions"
          >세션 ${task.session_count ?? task.sessions?.length ?? 0}
          ${task.implementation_unconfirmed > 0
            ? ` · 구현 미확인 ${task.implementation_unconfirmed}`
            : nothing}
          ${open ? '▴' : '▾'}</span
        >
        <span class="cmp-task__reviewer">${reviewer}</span>
        <span class="cmp-task__first"
          >첫 리뷰 ${formatFirstReview(task.first_review)}</span
        >
        ${coverage
          ? html`<span class="cmp-task__coverage"
              >${formatCoverage(coverage)}</span
            >`
          : null}
        <span class="cmp-task__time"
          >${task.duration_ms == null
            ? '미기록'
            : formatDuration(task.duration_ms)}</span
        >
        <span
          class="cmp-task__cost"
          title=${costTooltipLines(task.usage || null).join('\n')}
          >${formatPrice(task.usage)}</span
        >
      </button>
      ${open
        ? html`<div class="cmp-sessions">
            ${(task.sessions || []).map((/** @type {any} */ row) =>
              attemptRowTemplate(row, task.root_dir)
            )}
          </div>`
        : null}
    </div>`;
  }

  /**
   * @param {any} row
   * @param {string} owner
   */
  function attemptRowTemplate(row, owner) {
    const problems = row.problems;
    const evidence = problems?.evidence;
    const review = evidence?.review;
    const review_criteria = model.criteria.effective.review;
    const review_label =
      review_criteria.round_min !== null &&
      review?.round >= review_criteria.round_min
        ? `리뷰 r${review.round}`
        : review_criteria.blocking_min !== null &&
            review?.blocking >= review_criteria.blocking_min
          ? `리뷰 b${review.blocking}`
          : review_criteria.minor_min !== null &&
              review?.minor >= review_criteria.minor_min
            ? `리뷰 m${review.minor}`
            : '리뷰';
    const retry = evidence?.retry;
    const retry_kind =
      retry?.kind === 'env_ladder'
        ? `env 사다리${retry.cause ? ` ${retry.cause}` : ''}`
        : retry?.kind === 'auto_resume'
          ? `자동 재개${retry.cause ? ` ${retry.cause}` : ''}`
          : '재개';
    const duration = evidence?.duration;
    const cost = evidence?.cost;
    const baseline_partial = model.criteria.baselines.cost_usd.partial_count;
    const chips = [
      { show: problems?.failed, label: '실패', title: evidence?.failed || '' },
      {
        show: problems?.retry,
        label: retry?.env ? '재시도(환경)' : '재시도',
        title: retry ? `${retry.origin} · ${retry_kind}` : ''
      },
      {
        show: problems?.review,
        label: review_label,
        title: review
          ? `라운드 ${review.round ?? EMPTY_CELL} · blocking ${review.blocking ?? EMPTY_CELL} · minor ${review.minor ?? EMPTY_CELL}`
          : ''
      },
      {
        show: problems?.human,
        label: '개입',
        title: (evidence?.human || []).join('\n')
      },
      {
        show: problems?.verify,
        label: 'verify 실패',
        title:
          evidence?.verify === 'merge_verify' ? '머지 후보 [verify] 실패' : ''
      },
      {
        show: problems?.duration,
        label: `시간${formatFactorChip(duration?.value_ms, duration?.baseline_ms) ? ` ${formatFactorChip(duration?.value_ms, duration?.baseline_ms)}` : ' 초과'}`,
        title: duration
          ? `${formatDuration(duration.value_ms)} · 중앙값 ${formatDuration(duration.baseline_ms)} × ${duration.factor}`
          : ''
      },
      {
        show: problems?.cost,
        label: `비용${formatFactorChip(cost?.value_usd, cost?.baseline_usd) ? ` ${formatFactorChip(cost?.value_usd, cost?.baseline_usd)}` : ' 초과'}`,
        title: cost
          ? `${formatPrice({ total_cost_usd: cost.value_usd })} · 중앙값 ${formatCostMedian(cost.baseline_usd)} × ${cost.factor}${cost.partial ? ' · 부분' : ''}${baseline_partial > 0 ? ` · 기준선 부분 집계 ${baseline_partial}건 포함` : ''}`
          : ''
      },
      {
        show: row.preset?.deviated_keys?.length > 0,
        label: '핀 조정',
        title: (row.preset?.deviated_keys || []).join(', ')
      }
    ].filter((chip) => chip.show);
    return html`<a
      class="cmp-session"
      href=${`#/compare?issue=${encodeURIComponent(row.bead_id)}`}
      @click=${(/** @type {MouseEvent} */ ev) => {
        if (
          gotoIssue &&
          !ev.metaKey &&
          !ev.ctrlKey &&
          !ev.shiftKey &&
          !ev.altKey &&
          ev.button === 0
        ) {
          ev.preventDefault();
          if (options.openSession) {
            options.openSession(row.bead_id, row.root_dir || owner);
          } else {
            gotoIssue(row.bead_id);
          }
        }
      }}
    >
      <span
        class="cmp-dot cmp-dot--${outcomeDotKind(row)}"
        aria-hidden="true"
      ></span>
      <span
        class="cmp-session__title"
        title=${`${row.bead_id} ${row.title || ''}`}
        ><span class="cmp-issue-id">${row.bead_id}</span>${row.shared_design
          ? row.shared_design + ' · '
          : row.route === 'full_plan'
            ? 'full_plan · '
            : ''}${row.title || ''}</span
      >
      ${compositionLineTemplate(row)}
      <span class="cmp-session__outcome"
        >${formatOutcomeText(row)}${row.attribution
          ? html` · ${row.status} · ${evidenceText(row.attribution)}`
          : nothing}</span
      >
      ${chips.length > 0
        ? html`<span class="cmp-session__chips"
            >${chips.map(
              (chip) =>
                html`<span class="ui-chip cmp-chip" title=${chip.title}
                  >${chip.label}</span
                >`
            )}</span
          >`
        : null}
      <span class="cmp-session__time"
        >${row.duration_ms == null
          ? '미기록'
          : formatDuration(row.duration_ms)}${row.finished_at
          ? html` · <span>${formatTimestampLocal(row.finished_at)}</span>`
          : null}</span
      >
      <span
        class="cmp-session__cost"
        title=${costTooltipLines(row.usage || null).join('\n')}
        >${formatPrice(row.usage)}</span
      >
    </a>`;
  }

  /**
   * Keep the sampleNote behavior; comparison KPIs always show coverage.
   *
   * @param {any} stat
   */
  function costSampleNote(stat) {
    return sampleNote(stat) || `n=${stat?.sample ?? 0}/${stat?.total ?? 0}`;
  }

  /**
   * @param {string} metric
   * @param {string} label
   * @param {string} value
   * @param {unknown} note
   * @param {string[]} best
   * @param {number|null} [rate]
   * @param {any} [group]
   * @param {any} [parent]
   */
  function metricTemplate(
    metric,
    label,
    value,
    note,
    best,
    rate = null,
    group = null,
    parent = null
  ) {
    const best_label = /** @type {Record<string, string>} */ ({
      landing: '최고',
      first_review: '최고',
      coverage: '최고',
      problem: '최소',
      duration: '최단',
      cost: '최저'
    })[metric];
    const is_best = Boolean(best_label && best.includes(metric));
    /** @param {any} item */
    const valueOf = (item) => metricValue(item, metric);
    const raw = valueOf(group);
    const visible_units = model.groups.flatMap((item) => [
      item,
      ...(expanded.has(item.key) ? item.children || [] : [])
    ]);
    const max = RATE_METRICS.includes(metric)
      ? 1
      : Math.max(
          ...visible_units.map(valueOf).filter((value) => value != null),
          raw || 0
        );
    // An inferred first-review rate is shown as a value only: no tick or
    // delta compares it with another unit (§4.3).
    /** @param {any} item */
    const comparable = (item) =>
      metric !== 'first_review' || !(item?.first_review?.inferred > 0);
    const baseline =
      comparable(group) && comparable(model.summary)
        ? valueOf(model.summary)
        : null;
    const width =
      raw == null || !max
        ? null
        : Math.max(0, Math.min(100, (raw / max) * 100));
    const tick =
      baseline == null || !max
        ? null
        : Math.max(0, Math.min(100, (baseline / max) * 100));
    const problem_keys = PROBLEM_KEYS.filter(
      (key) => model.criteria.effective[key]?.on
    );
    const problem_total = problem_keys.reduce(
      (sum, key) => sum + (group?.problems?.[key] || 0),
      0
    );
    const parent_value =
      parent && comparable(group) && comparable(parent)
        ? valueOf(parent)
        : null;
    const difference =
      raw != null && parent_value != null ? raw - parent_value : null;
    return html`<div
      class="cmp-kpi ${is_best ? 'is-best' : ''}"
      data-metric=${metric}
    >
      <div class="cmp-kpi__label">
        ${label}${is_best
          ? html`<span class="cmp-best">${best_label}</span>`
          : null}
      </div>
      <div class="cmp-kpi__value">${value}</div>
      <div class="cmp-kpi__note">${note}</div>
      ${difference !== null
        ? html`<small
            class=${`cmp-delta ${(HIGHER_BETTER.includes(metric) ? difference > 0 : difference < 0) ? 'is-better' : difference === 0 ? '' : 'is-worse'}`}
            >${difference < 0 ? '−' : difference > 0 ? '+' : ''}${metric ===
            'cost'
              ? formatCostMedian(Math.abs(difference))
              : metric === 'duration'
                ? formatDuration(Math.abs(difference))
                : `${(Math.abs(difference) * 100).toFixed(1)}p`}</small
          >`
        : null}
      ${width !== null || (typeof rate === 'number' && Number.isFinite(rate))
        ? html`<div
            class="cmp-bar"
            title=${metric === 'problem'
              ? `${problem_keys.map((key) => `${PROBLEM_LABELS[key]} ${group?.problems?.[key] || 0}건`).join(' · ')} · 한 작업이 여러 종류에 걸릴 수 있음`
              : '세로 눈금: 선택한 작업 종류의 평균'}
          >
            <span
              class="cmp-bar__fill"
              style=${`width: ${width ?? Math.max(0, Math.min(100, (rate || 0) * 100))}%`}
            >
              ${metric === 'problem' && problem_total > 0
                ? problem_keys.map(
                    (key) =>
                      html`<i
                        class=${`cmp-segment cmp-segment--${key}`}
                        title=${`${PROBLEM_LABELS[key]} ${group?.problems?.[key] || 0}건`}
                        style=${`width: ${((group?.problems?.[key] || 0) / problem_total) * 100}%`}
                      ></i>`
                  )
                : null}
            </span>
            ${tick === null
              ? null
              : html`<i class="cmp-bar__tick" style=${`left: ${tick}%`}></i>`}
          </div>`
        : null}
    </div>`;
  }

  /**
   * The KPI tiles of one group or child row; the quality tiles follow the
   * table's column visibility (§3.4).
   *
   * @param {any} group
   * @param {any} [parent]
   */
  function metricsTemplate(group, parent = null) {
    const best = group.best || [];
    const cost = group.cost_usd;
    const quality = qualityColumns(model.groups);
    const first_review = group.first_review;
    const coverage = group.coverage;
    return html`
      ${metricTemplate(
        'landing',
        '착지율',
        formatRate(group.landing_rate),
        `${group.landed}/${group.judged} · 진행 중 ${group.in_flight}`,
        best,
        group.landing_rate,
        group,
        parent
      )}
      ${quality.first_review
        ? metricTemplate(
            'first_review',
            '첫 리뷰',
            (first_review?.sample ?? 0) > 0
              ? formatRate(first_review.rate)
              : EMPTY_CELL,
            firstReviewNote(first_review),
            best,
            (first_review?.sample ?? 0) > 0 ? first_review.rate : null,
            group,
            parent
          )
        : nothing}
      ${quality.coverage
        ? metricTemplate(
            'coverage',
            '스펙 충족',
            (coverage?.sample ?? 0) > 0
              ? formatRate(coverage.rate)
              : EMPTY_CELL,
            coverageNote(coverage),
            best,
            (coverage?.sample ?? 0) > 0 ? coverage.rate : null,
            group,
            parent
          )
        : nothing}
      ${metricTemplate(
        'problem',
        '문제 작업',
        formatRate(group.problem_rate),
        html`${group.problem_count}/${group.n}${!model.criteria.is_default
          ? html`<span class="cmp-note">· 기준 조정됨</span>`
          : null}`,
        best,
        group.problem_rate,
        group,
        parent
      )}
      ${metricTemplate(
        'duration',
        '평균 시간',
        formatDuration(group.duration_ms?.mean),
        `중앙값 ${formatDuration(group.duration_ms?.median)}`,
        best,
        null,
        group,
        parent
      )}
      ${metricTemplate(
        'cost',
        '평균 비용',
        formatCostMedian(cost?.mean),
        `중앙값 ${formatCostMedian(cost?.median)} · ${costSampleNote(cost)}${cost?.partial_count > 0 ? ` · 부분 ${cost.partial_count}` : ''}`,
        best,
        null,
        group,
        parent
      )}
    `;
  }

  /**
   * @param {number|null|undefined} left
   * @param {number|null|undefined} right
   * @param {boolean} [descending]
   */
  function compareMetric(left, right, descending = false) {
    if (left == null) {
      return right == null ? 0 : 1;
    }
    if (right == null) {
      return -1;
    }
    return descending ? right - left : left - right;
  }

  /**
   * Order units by the selected column; small samples always sink (false
   * keeps their own order otherwise).
   *
   * @param {any[]} units
   */
  function sortedUnits(units) {
    return [...units].sort((left, right) => {
      if (Boolean(left.small_sample) !== Boolean(right.small_sample)) {
        return left.small_sample ? 1 : -1;
      }
      if (sort === 'tasks') {
        return compareMetric(left.n, right.n, descending);
      }
      if (sort === 'name') {
        return descending
          ? right.name.localeCompare(left.name)
          : left.name.localeCompare(right.name);
      }
      if (sort !== 'landing') {
        return compareMetric(
          metricValue(left, sort),
          metricValue(right, sort),
          descending
        );
      }
      return (
        compareMetric(left.landing_rate, right.landing_rate, descending) ||
        compareMetric(left.cost_usd?.mean, right.cost_usd?.mean)
      );
    });
  }

  async function toggleUnconfirmedScope() {
    if (combined && !combined.failed) {
      combined = null;
      doRender();
      return;
    }
    if (!transport || loading || !active || !connection_known) {
      return;
    }
    const seq = request_seq;
    const pending = {
      tasks: /** @type {any[]} */ ([]),
      loading: true,
      failed: false
    };
    combined = pending;
    doRender();
    try {
      const reply = await transport('get-compare', {
        ...main_request,
        routes: ['quick_fix', 'spec_backed', 'full_plan']
      });
      if (seq !== request_seq || pending !== combined) {
        return;
      }
      const payload = reply?.payload ?? reply;
      if (reply?.ok === false || !Array.isArray(payload?.tasks)) {
        throw new Error('invalid_response');
      }
      pending.tasks = payload.tasks;
    } catch {
      pending.failed = true;
    } finally {
      if (seq === request_seq && pending === combined) {
        pending.loading = false;
        doRender();
      }
    }
  }

  function bodyTemplate() {
    if (success_at === null) {
      return loading
        ? html`<div class="cmp-empty" role="status">비교 자료 읽는 중…</div>`
        : nothing;
    }
    if (group_by === 'impl_model' && model.pairs && model.tasks.length) {
      return matrix.template(
        model.pairs,
        model.tasks,
        combined,
        toggleUnconfirmedScope
      );
    }
    if (model.groups.length === 0) {
      return html`<div class="cmp-empty">
        해당 작업 종류와 기간의 실행 기록이 없어 견줄 수 없습니다. 기간이나 작업
        종류를 바꿔 보세요.
      </div>`;
    }
    const quality = qualityColumns(model.groups);
    return html`
      ${model.groups.some((/** @type {any} */ unit) => unit.eligible)
        ? null
        : html`<p class="cmp-empty">
            표본이 5건 이상이고 실행 기록이 있는 그룹이 없습니다. 아래 기록은
            순위에서 제외했습니다.
          </p>`}
      <section
        class="cmp-grid${quality.first_review
          ? ' has-first-review'
          : ''}${quality.coverage ? ' has-coverage' : ''}"
        role="table"
        aria-label="그룹별 비교"
      >
        <div class="cmp-table-head">
          ${sortColumns().map(
            (column) =>
              html`<button
                class="op-btn op-btn--ghost"
                aria-label=${`${column.label} 정렬`}
                aria-pressed=${sort === column.key}
                @click=${() => {
                  descending =
                    sort === column.key
                      ? !descending
                      : DESCENDING_FIRST.includes(column.key);
                  sort = column.key;
                  doRender();
                }}
              >
                ${column.label}${sort === column.key
                  ? descending
                    ? ' ↓'
                    : ' ↑'
                  : ''}
              </button>`
          )}
        </div>
        ${sortedUnits(model.groups).map((group) => groupCardTemplate(group))}
      </section>
    `;
  }

  /** @param {boolean} [keep_table] */
  function template(keep_table = false) {
    const summary = model.summary;
    const range_label =
      filters.range !== 'custom'
        ? COMPARE_RANGE_OPTIONS.find((option) => option.value === filters.range)
            ?.label || filters.range
        : filters.start_date !== '' && filters.end_date !== ''
          ? `${filters.start_date} ~ ${filters.end_date}`
          : filters.start_date !== ''
            ? `${filters.start_date} 이후`
            : filters.end_date !== ''
              ? `${filters.end_date}까지`
              : '전체 기간';
    const workspace_label = filters.root_dir
      ? known_workspaces.find(
          (workspace) => workspace.root_dir === filters.root_dir
        )?.name || filters.root_dir
      : '전체 저장소';
    return html`
      <div class="cmp">
        <header class="cmp-head">
          <h2 class="cmp-title">실행 설정 비교</h2>
          <span class="cmp-head__summary"
            >${range_label} ·
            ${workspace_label}${success_at !== null
              ? html` · 작업 ${summary?.n ?? 0}건 · 세션
                ${summary?.session_count ?? 0}건`
              : nothing}</span
          >
        </header>
        ${filtersTemplate()}
        <div class="cmp-work-types" role="group" aria-label="작업 종류">
          ${[
            { key: 'general', label: '일반 작업' },
            { key: 'quick_fix', label: 'quick fix' }
          ].map(
            (choice) =>
              html`<button
                class=${`op-btn${work_type === choice.key ? ' is-active' : ''}`}
                aria-pressed=${work_type === choice.key}
                @click=${() => {
                  combined = null;
                  work_type = choice.key;
                  try {
                    localStorage.setItem(WORK_TYPE_STORAGE_KEY, work_type);
                  } catch {
                    /* Optional storage. */
                  }
                  void fetchSnapshot();
                }}
              >
                ${`${choice.label} ${
                  summary?.work_type_counts?.[choice.key] ??
                  (choice.key === work_type ? summary?.n : null) ??
                  '—'
                }`}
              </button>`
          )}
        </div>
        ${summary
          ? html`<p class="cmp-baseline">
              ${work_type === 'quick_fix' ? 'quick fix' : '일반 작업'} 작업
              ${summary.n}건 · 세션 ${summary.session_count ?? 0}건 · 진행 중
              ${summary.in_flight}건. 착지율
              ${formatRate(summary.landing_rate)}, 문제 작업
              ${formatRate(summary.problem_rate)}, 평균 시간
              ${formatDuration(summary.duration_ms?.mean)}(중앙값
              ${formatDuration(summary.duration_ms?.median)}), 평균 비용
              ${formatCostMedian(summary.cost_usd?.mean)}(중앙값
              ${formatCostMedian(summary.cost_usd?.median)}).
              ${model.pairs && group_by === 'impl_model'
                ? nothing
                : '막대의 세로 눈금은 이 평균입니다.'}
            </p>`
          : null}
        ${groupByTemplate()}
        ${model.pairs && group_by === 'impl_model'
          ? nothing
          : html`<p class="cmp-view-description">
              ${group_by === 'preset'
                ? '작업에 기록된 프리셋으로 묶고, 구현 모델이 둘 이상이면 펼쳐서 모델별로 봅니다.'
                : model.groups.some((group) =>
                      Array.isArray(group.version_groups)
                    )
                  ? '오케스트레이터와 구현 모델 계열로 작업을 묶습니다. 그룹을 펼치면 버전 조합별 결과를, 조합을 펼치면 오케스트레이터 강도별 결과를 볼 수 있습니다.'
                  : '오케스트레이터와 구현 모델로 작업을 묶습니다. 그룹을 펼치면 오케스트레이터 강도별 결과를 볼 수 있습니다.'}
            </p>`}
        ${summary && (!model.pairs || group_by === 'preset')
          ? html`<section class="cmp-findings" aria-label="눈여겨볼 차이">
              <h3>눈여겨볼 차이</h3>
              <ul>
                ${comparisonFindings(model, group_by).map(
                  (line) => html`<li>${line}</li>`
                )}
              </ul>
            </section>`
          : null}
        ${model.warnings.includes('preset_store_unreadable')
          ? html`<div class="cmp-warning">
              프리셋 저장소를 읽지 못해 모든 작업을 프리셋 기록 없음으로
              묶었습니다
            </div>`
          : null}
        ${model.warnings.includes('workspace_snapshot_incomplete')
          ? html`<div class="cmp-warning">
              일부 저장소의 최신 작업을 읽지 못해 비교 집계가 불완전합니다.
            </div>`
          : null}
        ${model.warnings.includes('role_recording_failed')
          ? html`<div class="cmp-warning">
              일부 실행 근거를 저장하지 못했습니다.
            </div>`
          : nothing}
        ${model.warnings.some((warning) => warning.startsWith('direct_'))
          ? html`<div class="cmp-warning">
              직접 세션의 일부 기록을 보존하거나 읽지 못했습니다.
            </div>`
          : nothing}
        ${success_at !== null
          ? html`<p class="cmp-baseline" role="status">
              마지막 성공
              ${formatTimestampLocal(success_at)}${loading ? ' · 갱신 중…' : ''}
            </p>`
          : nothing}
        ${error !== null
          ? html`<div class="cmp-error" role="alert">
              <span>비교 데이터를 읽지 못했습니다 · ${error}</span>
              <button
                type="button"
                class="op-btn"
                @click=${() => void fetchSnapshot()}
              >
                새로고침
              </button>
            </div>`
          : nothing}
        ${keep_table ? noChange : bodyTemplate()}
        <p class="cmp-legend">
          초록 칸은 표본이 충분한 그룹 중 유일한 최고 값입니다.
          ${PROBLEM_KEYS.filter((key) => model.criteria.effective[key]?.on).map(
            (key) =>
              html`<span class="cmp-legend__item"
                ><span
                  class=${`cmp-segment cmp-segment--${key} cmp-legend__swatch`}
                ></span
                >${PROBLEM_LABELS[key]}</span
              >`
          )}
          ${formatCriteriaLegend(
            model.criteria.effective,
            model.criteria.baselines
          )}
        </p>
        <details class="cmp-glossary">
          <summary>용어 설명</summary>
          <dl>
            <dt>작업</dt>
            <dd>Bead 하나입니다. 세션이 여럿이어도 한 줄로 셉니다.</dd>
            <dt>세션</dt>
            <dd>
              작업에 귀속된 구현 실행입니다. Worker 시도와 직접 연 대화에서
              확인된 구현 구간을 셉니다.
            </dd>
            <dt>오케스트레이터</dt>
            <dd>전체 작업을 조율한 모델입니다.</dd>
            <dt>구현 모델</dt>
            <dd>구현을 위임받아 실제로 구현한 모델입니다.</dd>
            <dt>직접 구현</dt>
            <dd>오케스트레이터가 구현을 맡은 구간입니다.</dd>
            <dt>auto 묶음</dt>
            <dd>
              여러 구현 모델을 쓴 작업은 claude auto·codex auto·모든 런타임
              auto로 묶습니다.
            </dd>
            <dt>관측 기록 없음</dt>
            <dd>
              실행 레그가 남지 않아 실제 모델을 알 수 없습니다. 구현자가
              없었다는 뜻은 아닙니다.
            </dd>
            <dt>첫 리뷰</dt>
            <dd>
              구현 리뷰 첫 라운드의 판정입니다. 바로 통과율은 첫 리뷰에서 통과한
              작업 ÷ 판정 표본입니다. 첫 리뷰 기록이 없는 작업의 판정은 최신
              라운드 기록과 영수증으로 추정한 값이며 추정 건수로 따로 보입니다.
            </dd>
            <dt>판정 모름</dt>
            <dd>
              리뷰 기록은 있지만 첫 리뷰 판정을 알 수 없는 작업입니다. 판정
              표본에 넣지 않고 건수로만 보입니다.
            </dd>
            <dt>스펙 충족</dt>
            <dd>
              첫 리뷰가 스펙 항목을 대조한 결과입니다. 충족률은 충족 ÷ 전체
              항목이고, 첫 리뷰 기록이 있는 작업만 표본입니다.
            </dd>
            <dt>리뷰어 미확인</dt>
            <dd>리뷰 통계는 남았지만 리뷰한 모델을 알 수 없습니다.</dd>
            <dt>리뷰 기록 없음</dt>
            <dd>리뷰 레그·첫 리뷰 기록·영수증·리뷰 통계가 모두 없습니다.</dd>
            <dt>착지</dt>
            <dd>작업이 머지·push 또는 변경 없는 종결로 끝났습니다.</dd>
            <dt>문제 작업</dt>
            <dd>
              켜 둔 문제 기준에 하나라도 걸린 작업입니다. 한 작업이 여러 종류에
              걸릴 수 있습니다.
            </dd>
            <dt>표본 적음</dt>
            <dd>작업이 5건 미만이라 순위에서 뺍니다.</dd>
            <dt>관측 기록 없음</dt>
            <dd>구현 주체를 확인할 자료가 없는 작업입니다.</dd>
          </dl>
        </details>
      </div>
    `;
  }

  function doRender() {
    render(template(), root);
  }

  doRender();

  return {
    /** Called when the tab opens. */
    load() {
      if (!active && !destroyed) {
        active = true;
        void fetchSnapshot();
      }
    },
    /**
     * Called when the tab is left. There is no subscription to release; this
     * only invalidates a reply still in flight.
     */
    pause() {
      active = false;
      request_seq += 1;
      loading = false;
      if (displayed_key !== null && !snapshots.has(displayed_key)) {
        model = empty_model;
        success_at = null;
        displayed_key = null;
      }
    },
    /** @param {boolean} known */
    setConnection(known) {
      if (destroyed || connection_known === known) {
        return;
      }
      connection_known = known;
      request_seq += 1;
      loading = false;
      clearSnapshots();
      if (!known) {
        known_workspaces = [];
      }
      if (known && active) {
        void fetchSnapshot();
      } else {
        doRender();
      }
    },
    /** @param {string[]} roots */
    setWorkspaceScope(roots) {
      const scope = JSON.stringify([...new Set(roots)].sort());
      if (destroyed || scope === available_scope) {
        return;
      }
      available_scope = scope;
      request_seq += 1;
      loading = false;
      clearSnapshots();
      if (active) {
        void fetchSnapshot();
      }
    },
    /** Re-read the snapshot now, whatever the tab already holds. */
    refresh() {
      active = !destroyed;
      return fetchSnapshot();
    },
    destroy() {
      destroyed = true;
      active = false;
      request_seq += 1;
      clearSnapshots();
      render(html``, root);
    }
  };
}
