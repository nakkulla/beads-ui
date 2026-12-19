import { html, render } from 'lit-html';
import { keyed } from 'lit-html/directives/keyed.js';
import { timedRead } from '../../data/channel-recovery.js';

/** @type {Record<string,string>} */
export const GRADE_LABELS = {
  simple: '단순',
  moderate: '보통',
  complex: '복잡',
  expert: '고난도'
};
/** @type {Record<string,string>} */
const RATINGS = {
  design_ai: '설계 AI',
  quick_fix_ai: '빠른 수정 AI',
  jev: 'JEV',
  manual: '수동'
};
/** @type {Record<string,string>} */
const SOURCES = {
  auto: '자동',
  manual: '수동',
  workspace: '저장소',
  mixed: '혼합'
};
/** @type {Record<string,string>} */
const STATUS = {
  unrated: '미판정',
  pending: '이전 등급 없음',
  stale: '지난 판정',
  unconfirmed: '판본 미확정',
  read_error: '조회 실패',
  invalid_response: '잘못된 조회 응답',
  unsupported: '미지원',
  denied: '권한 없음',
  changed: '변경됨 · 다시 비교하세요',
  applied: '반영됨',
  unknown: '결과 미확인',
  sending: '판정 중',
  missing: '미전송 · 다시 선택 가능',
  stopped: '중단됨 · 다시 선택 가능',
  failed: '실패',
  conflict: '충돌',
  preset_unavailable: '프리셋 미연결 또는 사용 불가',
  effort_unavailable: 'effort 미연결',
  incompatible: '설정 충돌 · 자동 배정 생략'
};
/** @type {Record<string,string>} */
const AXES = {
  requirements: '요구사항',
  diagnosis: '원인 진단',
  impact: '변경 영향',
  state: '상태 관리',
  verification: '검증',
  failure: '실패 영향'
};
/** @type {Record<string,string>} */
const FLOORS = {
  concurrency: '동시성',
  data_integrity: '데이터 정합성',
  intermittent_unknown: '원인 불명 간헐 장애',
  irreversible_loss: '복구 어려운 손실'
};

/** @param {any} row */
function identity(row) {
  return row.root_dir + '\u0000' + row.id;
}
/** @param {any[]} rows */
function uniqueRows(rows) {
  return [...new Map(rows.map((row) => [identity(row), row])).values()];
}
function requestId() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (value) =>
    value.toString(16).padStart(2, '0')
  ).join('');
}
/** @param {any} rating */
function gradeText(rating) {
  return rating?.grade
    ? GRADE_LABELS[rating.grade] + ' · ' + RATINGS[rating.rating_source]
    : STATUS[rating?.status] || '';
}
/** @param {any} item
 * @param {string} label
 * @param {string} key */
function chip(item, label, key) {
  return label
    ? html`<button
        type="button"
        class="ui-chip ctl-chip ctl-chip--label difficulty-chip"
        data-difficulty=${key}
        data-root-dir=${item.root_dir || ''}
        data-rating-id=${item.id || item.bead_id}
      >
        ${label}
      </button>`
    : '';
}
/** @param {any} item */
export function difficultyChip(item) {
  const grade = gradeText(item.difficulty);
  return chip(
    item,
    grade && item.difficulty.grade ? `난이도 ${grade}` : grade,
    'rating'
  );
}

/** Only attach an explanation recorded with this selection.
 *
 * @param {any} selected */
function shortReason(selected) {
  const model = selected.assessment?.model;
  const effort = selected.assessment?.effort;
  const m = model?.source || selected.source?.model;
  const e = effort?.source || selected.source?.effort;
  if (!m || !e) {
    return '';
  }
  if (m === 'fixed' && e === 'fixed') {
    return '고정 설정';
  }
  if (m === 'fixed' || e === 'fixed') {
    return m === 'fixed' ? '모델 고정 · 강도 자동' : '모델 자동 · 강도 고정';
  }
  if (model?.reason?.includes('protected_change')) {
    return '보호 변경 → ' + (BASIS[selected.tier] || '최고 등급');
  }
  if (m === 'jev' || e === 'jev') {
    return '외부 판정';
  }
  if (effort?.reason?.includes('diagnostic_minimum')) {
    return '진단 강도 하한';
  }
  if (m === 'default' || e === 'default') {
    return '기본값 적용';
  }
  if (model?.basis?.source === 'work') {
    return model.basis.reason === 'work_priority'
      ? '작업 요구 우선'
      : '작업 기준';
  }
  return '';
}

/** @param {any} item */
export function assignmentChip(item) {
  const d = item.difficulty;
  const controller = d?.controller;
  if (controller) {
    if (controller.status !== 'ready') {
      return chip(
        item,
        controller.status === 'blocked' ? '총괄 배정 불가' : '총괄 배정 중',
        'assignment'
      );
    }
    const model = controller.selection?.model;
    if (!model) {
      return '';
    }
    const label = model[0].toUpperCase() + model.slice(1);
    const selected = controller.selection;
    const why = shortReason(selected);
    const basis = selected.assessment?.model?.basis;
    const grade =
      !why &&
      basis?.source === 'grade' &&
      selected.assessment.model.source === 'controller'
        ? GRADE_LABELS[basis.grade]
        : null;
    const launched =
      d.recorded || ['running', 'pr_wait', 'done'].includes(item.lane);
    return chip(
      item,
      '총괄 ' +
        (grade ? grade + ' → ' : '') +
        label +
        ' · ' +
        (controller.selection.effort || 'CLI 기본') +
        (launched ? ' 요청' : ' 예정') +
        (why ? ' · ' + why : ''),
      'assignment'
    );
  }
  return d?.source
    ? chip(
        item,
        (d.name || '실행 설정') + ' · ' + SOURCES[d.source],
        'assignment'
      )
    : '';
}

/** @param {any} row
 * @param {any} filter */
export function matchesDifficulty(row, filter) {
  const d = row.difficulty;
  return (
    (!filter.grade || filter.grade === (d?.grade || d?.status)) &&
    (!filter.rating_source || filter.rating_source === d?.rating_source) &&
    (!filter.source || filter.source === d?.source) &&
    (!filter.mismatch || d?.mismatch === true)
  );
}

/** @param {any} row
 * @param {boolean} individual */
function canSubmit(row, individual) {
  return (
    !!row.fields &&
    row.editable === true &&
    (individual ||
      (!row.manual && ['unrated', 'pending'].includes(row.difficulty?.status)))
  );
}

/** @param {any} row
 * @param {string} mode
 * @param {any} filter */
function inScope(row, mode, filter) {
  return (
    mode !== 'filtered' ||
    ((!filter.visible || filter.visible.has(identity(row))) &&
      matchesDifficulty(row, filter))
  );
}

/** @param {any[]} rows
 * @param {string} mode
 * @param {any} filter
 * @param {Set<string>} selected */
export function selectTargets(rows, mode, filter, selected) {
  return uniqueRows(rows).filter(
    (row) =>
      selected.has(identity(row)) &&
      canSubmit(row, mode === 'individual') &&
      inScope(row, mode, filter)
  );
}

/** @param {any} filter
 * @param {()=>void} refresh */
export function difficultyFilters(filter, refresh) {
  /** @param {string} key
   * @param {string} label
   * @param {Record<string,string>} values */
  function select(key, label, values) {
    return html`<select
      class="ui-select"
      aria-label=${label}
      @change=${(/** @type {Event} */ e) => {
        filter[key] = /** @type {HTMLSelectElement} */ (e.target).value;
        refresh();
      }}
    >
      <option value="" ?selected=${!filter[key]}>${label}</option>
      ${Object.entries(values).map(
        ([token, name]) =>
          html`<option value=${token} ?selected=${token === filter[key]}>
            ${name}
          </option>`
      )}
    </select>`;
  }
  return html`<div class="difficulty-line">
    ${select('grade', '난이도', {
      ...GRADE_LABELS,
      unrated: '미판정',
      pending: STATUS.pending,
      stale: '지난 판정'
    })}
    ${select('rating_source', '판정 출처', RATINGS)}
    ${select('source', '배정 출처', SOURCES)}
    <label class="ui-field"
      ><input
        type="checkbox"
        .checked=${!!filter.mismatch}
        @change=${() => {
          filter.mismatch = !filter.mismatch;
          refresh();
        }}
      />추천과 다름</label
    >
  </div>`;
}

/** @param {any} item */
function historyRow(item) {
  if (!item) {
    return '';
  }
  return html`<div class="difficulty-entry">
    <strong
      >${GRADE_LABELS[item.grade] || STATUS.pending} ·
      ${RATINGS[item.source]}</strong
    >
    ${item.at} ${item.model || ''}
    <div>
      판본 ${item.revision}
      ${item.rubric_version ? '· 기준 v' + item.rubric_version : ''}
    </div>
    ${item.scores
      ? html`<div>
          ${Object.keys(AXES)
            .map((key) => AXES[key] + ' ' + (item.scores[key] ?? '?'))
            .join(' · ')}
          · 합계 ${item.total ?? '—'}
        </div>`
      : ''}
    ${item.floors?.length
      ? html`<div>
          하한 ·
          ${item.floors
            .map((/** @type {string} */ key) => FLOORS[key])
            .join(', ')}
        </div>`
      : ''}
    ${item.reason || ''}
  </div>`;
}

/** @type {Record<string,string>} */
const BASIS = {
  fixed: '직접 지정',
  fixed_model: '고정 모델로 결정',
  jev: 'JEV',
  controller: '기존 기준',
  default: '저장소 또는 실행 기본값',
  policy: '보호 규칙',
  supported_range: '지원 범위 보정',
  standard: '일반',
  deep: '심층',
  expert: '최고난도',
  diagnostic_minimum: '진단 강도 하한 적용',
  nearest_supported_effort: '지원하는 가장 가까운 강도',
  diagnostic_range_limit: '지원 범위 안에서 최대 강도',
  explicit_only: '직접 지정 전용 모델 제외',
  work_priority: '등급보다 높은 작업 요구 우선',
  local_only: '내부 기준 적용',
  identity_missing: '이전 전송 기록 미확인',
  batch_stopped: '일괄 전송 중단',
  call_cap: '전송 한도 도달',
  provider_unavailable: '외부 판정 사용 불가',
  invalid_controller_grade_table: '공용 표 입력 거절',
  protected_change: '보호 대상 변경',
  preferred_runtime_ineligible: '우선 도구 사용 불가',
  transmission_denied: '외부 전송 금지',
  insufficient_evidence: '판단 근거 부족',
  unsafe_or_invalid_text: '안전한 전송 문구를 확인할 수 없음',
  timeout: '응답 시간 초과',
  missing_grade: '등급 없는 응답 오류',
  previous_request: '기존 요청의 지난 결과를 확인하세요.',
  key_missing: '인증 키 없음',
  http_401: '인증 실패',
  http_403: '접근 거부',
  http_429: '호출 제한',
  http_529: '공급자 과부하',
  input_changed: '판정 입력 변경',
  delivery_unknown: '전송 결과 미확인',
  model_unavailable: '현재 모델 사용 불가',
  selector_unavailable: '선택기 사용 불가',
  unsupported_effort: '지원하지 않는 강도',
  provider_model_mismatch: '도구와 모델이 맞지 않음',
  no_implementation_candidates: '지원하는 후보 없음'
};

/** @param {string} reason */
function decisionReason(reason) {
  if (reason?.endsWith('_uncalibrated')) {
    return '검증 전 · 기존 기준 적용';
  }
  if (reason?.endsWith('_low_confidence')) {
    return '신뢰도 부족 · 기존 기준 적용';
  }
  return BASIS[reason] || '판정 사용 불가';
}

/** @param {any} assignment */
function controllerDetails(assignment) {
  const controller = assignment.controller;
  if (!controller) {
    return '';
  }
  const selected = controller.selection;
  const table = selected?.controller_grade_table;
  const keys = ['runtime', 'model', 'effort'];
  const values = assignment.values;
  return html`<div class="difficulty-stack">
    <strong
      >총괄 요청 ·
      ${keys
        .map((key) => controller.axes?.[key] || 'CLI 기본')
        .join(' / ')}</strong
    >
    <div>난이도 · ${gradeText(assignment) || '미상'}</div>
    ${assignment.legacy ? '이전 방식 · 난이도별 연결' : ''}
    ${controller.status === 'ready' && selected
      ? html`
          ${table
            ? html`<div>
                ${table.source === 'server'
                  ? '공용 표 · 판본 ' + table.revision
                  : '설치 기본표' +
                    (controller.grade_table?.revision != null
                      ? ' · 판본 ' + controller.grade_table.revision
                      : '')}
              </div>`
            : ''}
          ${controller.grade_table?.error
            ? html`<div>
                공용 표 미적용 ·
                ${controller.grade_table.error === 'read_failed'
                  ? '저장 문서 읽기 실패'
                  : controller.grade_table.error === 'unsupported'
                    ? '설치 버전 미지원'
                    : '선택기 사용 불가'}
              </div>`
            : ''}
          ${selected.tier
            ? html`<div>
                판단 수준 · ${BASIS[selected.tier] || selected.tier} · 후보표
                v${selected.table_version} · 강도 ${selected.effort_range?.min}
                ~ ${selected.effort_range?.max}
              </div>`
            : ''}
          <div>
            선택 · ${selected.runtime} / ${selected.model} /
            ${selected.effort || 'CLI 기본'}
          </div>
          ${keys.map((key, index) => {
            const a = selected.assessment?.[key];
            const source = a?.source || selected.source?.[key];
            const basis = a?.basis;
            const value = BASIS[basis?.value] || basis?.value;
            const reference =
              basis?.source === 'grade'
                ? GRADE_LABELS[basis.grade] + ' → ' + value
                : basis?.source === 'work'
                  ? '작업 기준 → ' + value
                  : '';
            return html`<div>
              ${['런타임', '모델', '추론 강도'][index]} ·
              ${controller.axes?.[key]
                ? '요청 ' + controller.axes[key] + ' · '
                : ''}
              ${reference ? reference + ' · ' : ''}
              ${basis?.reason ? decisionReason(basis.reason) + ' · ' : ''}
              ${'최종 ' + (selected[key] || 'CLI 기본') + ' · '}
              ${BASIS[source] || '미확인'}
              ${a?.proposed ? ' · JEV 제안 ' + a.proposed : ''}
              ${a?.reason?.length
                ? ' · ' + a.reason.map(decisionReason).join(' · ')
                : ''}
            </div>`;
          })}
          ${controller.reason === 'selector_unavailable'
            ? decisionReason(controller.reason)
            : ''}
        `
      : controller.status === 'blocked'
        ? '배정 불가 · ' + decisionReason(controller.reason)
        : '총괄 배정 중'}
    ${assignment.observed_effort
      ? html`<div>총괄 실측 강도 · ${assignment.observed_effort}</div>`
      : ''}
    ${assignment.dispatch === 'main'
      ? '총괄이 직접 구현'
      : assignment.units?.length
        ? assignment.units.map(
            (/** @type {any} */ unit, /** @type {number} */ index) =>
              html`<div>
                위임 구현 ${index + 1} · ${unit.model || '미확인'} ·
                ${unit.effort || '강도 미확인'}
              </div>`
          )
        : html`<div>
            위임 구현 ·
            ${values.impl_model && values.impl_model !== 'auto'
              ? values.impl_model
              : '작업별 자동'}
            · ${values.impl_effort || '기본 강도'}
          </div>`}
  </div>`;
}

/** @param {any} assignment
 * @param {string} heading */
function assignmentDetails(assignment, heading) {
  if (!assignment?.values) {
    return '';
  }
  const values = assignment.values;
  const recommended = assignment.recommendation || {};
  const keys = new Set([...Object.keys(recommended), ...Object.keys(values)]);
  return html`<details class="difficulty-entry" open>
    <summary>
      ${heading} · ${assignment.name || '실행 설정'} ·
      ${SOURCES[assignment.source]}
      ${assignment.mismatch ? '· 추천과 다름' : ''}
    </summary>
    ${controllerDetails(assignment)}
    ${assignment.session_read_failed
      ? html`<div class="ui-notice ui-notice--warn">
          저장소의 구현·리뷰 설정을 읽지 못해 이 실행의 기본값을 확인할 수
          없습니다.
        </div>`
      : ''}
    ${assignment.reason
      ? html`<div class="ui-notice">
          ${STATUS[assignment.reason] || assignment.reason}
        </div>`
      : ''}
    ${[...keys]
      .filter(
        (key) =>
          !assignment.controller ||
          key.endsWith('_speed') ||
          key.includes('_review_')
      )
      .map(
        (key) =>
          html`<div>
            ${key} · 추천 ${recommended[key] || '—'} → ${values[key] || '—'}
            (${SOURCES[assignment.sources?.[key]] || '미확인'})
          </div>`
      )}
    ${!assignment.controller &&
    assignment.observed_effort &&
    assignment.observed_effort !== values.orchestration_effort
      ? html`<div>관측한 effort · ${assignment.observed_effort}</div>`
      : ''}
  </details>`;
}

/** @param {unknown} error */
function readFailure(error) {
  return /** @type {any} */ (error)?.code === 'timeout'
    ? 'unknown'
    : 'read_error';
}

/** @param {any} data */
function previewFailure(data) {
  // The dashboard transport also returns [] for a disconnected read.
  return data?.status === 'unsupported'
    ? 'unsupported'
    : Array.isArray(data)
      ? 'read_error'
      : 'invalid_response';
}

/** @param {any} group
 * @param {string} root_dir */
function previewGroup(group, root_dir) {
  const invalid = { root_dir, error: 'invalid_response' };
  if (group?.root_dir !== root_dir) {
    return invalid;
  }
  if (group.error) {
    return ['denied', 'read_error', 'unsupported'].includes(group.error)
      ? { root_dir, error: group.error }
      : invalid;
  }
  /** @param {any} row */
  function validRow(row) {
    if (row?.root_dir !== root_dir || typeof row.id !== 'string' || !row.id) {
      return false;
    }
    return (
      !row.fields ||
      (typeof row.version === 'string' &&
        row.version &&
        typeof row.fields.summary === 'string' &&
        typeof row.fields.verification === 'string' &&
        typeof row.fields.risks === 'string')
    );
  }
  return Array.isArray(group.rows) && group.rows.every(validRow)
    ? { root_dir, rows: uniqueRows(group.rows) }
    : invalid;
}

/** @param {any[]} groups
 * @param {any} scope */
function previewGroups(groups, scope) {
  const roots = groups.map((group) => group?.root_dir);
  if (
    roots.some((root) => typeof root !== 'string' || !root) ||
    roots.length !== new Set(roots).size ||
    (!scope.all &&
      (roots.length !== 1 || (scope.root_dir && roots[0] !== scope.root_dir)))
  ) {
    return null;
  }
  const listing = groups.map((group) => previewGroup(group, group.root_dir));
  if (scope.id && listing[0]?.rows?.some((row) => row.id !== scope.id)) {
    return null;
  }
  return listing;
}

const STORAGE_PREFIX = 'bdui.difficulty.';
const SETTLED = new Set([
  'missing',
  'rated',
  'pending',
  'failed',
  'changed',
  'applied',
  'stopped'
]);
const STOP_REASONS = [
  'key_missing',
  'http_401',
  'http_403',
  'http_429',
  'http_529'
];

/** @param {any} target */
function attemptKey(target) {
  return target.request_id + '\u0000' + identity(target);
}

/** @param {string} [scope_key] */
function storedKeys(scope_key) {
  /** @type {string[]} */
  const keys = [];
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i);
    if (
      key?.startsWith(STORAGE_PREFIX) &&
      (!scope_key || key === scope_key || key.startsWith(scope_key + '.'))
    ) {
      keys.push(key);
    }
  }
  return keys;
}

/** Validate both the old single request and the per-request keys before lookup.
 *
 * @param {string} key */
function storedRequest(key) {
  const scope_key = key.replace(/\.[\w-]+$/u, '');
  const scope = JSON.parse(scope_key.slice(STORAGE_PREFIX.length));
  const { request_id, targets } = JSON.parse(
    localStorage.getItem(key) || 'null'
  );
  const bulk = scope.id ? undefined : scope.all === true ? 'monitor' : 'worker';
  if (
    typeof request_id !== 'string' ||
    !/^[\w-]{1,100}$/u.test(request_id) ||
    (key !== scope_key && key !== scope_key + '.' + request_id) ||
    !Array.isArray(targets) ||
    !targets.length
  ) {
    throw Error('invalid_request');
  }
  const rows = targets.map((/** @type {any} */ target) => {
    const { id, root_dir, version, replace_manual } = target;
    if (
      target.request_id !== request_id ||
      target.bulk !== bulk ||
      typeof root_dir !== 'string' ||
      !root_dir ||
      root_dir.includes('\u0000') ||
      (scope.root_dir && scope.root_dir !== root_dir) ||
      typeof id !== 'string' ||
      !/^[\w][\w.:-]*$/u.test(id) ||
      (scope.id && scope.id !== id) ||
      typeof version !== 'string' ||
      !version ||
      (replace_manual !== undefined && typeof replace_manual !== 'boolean') ||
      (bulk && replace_manual)
    ) {
      throw Error('invalid_target');
    }
    return { id, root_dir, version, bulk, replace_manual, request_id };
  });
  return { rows: uniqueRows(rows), legacy: key === scope_key };
}

/** @param {any} transport
 * @param {any} scope
 * @param {any} [filters]
 * @param {any} [recorded] */
export function openDifficulty(transport, scope, filters = {}, recorded) {
  if (!transport) {
    return;
  }
  const previous_focus = document.activeElement;
  const dialog = document.createElement('dialog');
  dialog.className = 'difficulty-dialog';
  dialog.setAttribute(
    'aria-label',
    scope.id ? '난이도와 배정' : 'JEV 일괄 판정'
  );
  const filter = { ...filters };
  /** @type {any[]} */
  let groups = [];
  /** @type {Set<string>} */
  const excluded = new Set();
  /** @type {Set<string>} */
  const selected = new Set();
  /** @type {Set<string>} */
  const accepted = new Set();
  /** @type {Map<string,any>} */
  const results = new Map();
  /** @type {Set<string>} */
  const legacy = new Set();
  /** @type {Set<string>} */
  const settled = new Set();
  /** @type {any[]} */
  let targets = [];
  const monitor = scope.all === true && !scope.id;
  let generation = 0;
  let has_history = false;
  let loading = false;
  let total = 0;
  let in_flight = 0;
  /** @type {string[]} */
  let queued = [];
  let mode = scope.id ? 'individual' : 'unrated';
  let busy = '';
  let stopped = false;
  let notice = '';
  const storage = STORAGE_PREFIX + JSON.stringify(scope);
  const allRows = () => groups.flatMap((group) => group.rows || []);
  const included = () => allRows().filter((row) => !excluded.has(row.root_dir));
  const chosen = () => selectTargets(included(), mode, filter, selected);
  function trimChoices() {
    const remaining = chosen();
    selected.clear();
    for (const row of remaining) {
      selected.add(identity(row));
    }
  }
  /** @param {any} row
   * @param {string} request_id */
  const target = (row, request_id) => ({
    id: row.id,
    root_dir: row.root_dir,
    version: row.version,
    bulk: scope.id ? undefined : scope.all ? 'monitor' : 'worker',
    replace_manual: !!row.manual,
    request_id
  });
  /** @param {string} action
   * @param {any} input */
  async function send(action, input) {
    try {
      const result = await timedRead(
        transport('difficulty-action', { ...input, action })
      );
      if (
        (result?.status === 'pending' && !legacy.has(attemptKey(input))) ||
        (result?.status === 'rated' &&
          !Object.hasOwn(GRADE_LABELS, result.record?.grade))
      ) {
        return { status: 'failed', reason: 'missing_grade' };
      }
      return result?.status && result.status !== 'read_error'
        ? result
        : { status: 'unknown' };
    } catch (error) {
      return {
        status: 'unknown',
        reason: readFailure(error) === 'unknown' ? 'timeout' : undefined
      };
    }
  }
  /** @param {number} request */
  function current(request) {
    return request === generation && dialog.isConnected && dialog.open;
  }
  function finishLoad() {
    loading = false;
    trimChoices();
    try {
      has_history = storedKeys(storage).length > 0;
    } catch {
      has_history = false;
      notice = '저장된 요청을 확인할 수 없습니다.';
    }
    draw();
  }
  /** @param {string} root_dir
   * @param {number} request */
  async function loadGroup(root_dir, request) {
    in_flight++;
    /** @type {any} */
    let group;
    try {
      /** @type {any} */
      const data = await timedRead(
        transport('difficulty-preview', {
          all: true,
          stage: 'group',
          root_dir
        })
      );
      group =
        Array.isArray(data?.groups) &&
        data.groups.length === 1 &&
        data.roots === undefined &&
        data.status === undefined
          ? previewGroup(data.groups[0], root_dir)
          : { root_dir, error: previewFailure(data) };
    } catch (error) {
      group = { root_dir, error: readFailure(error) };
    }
    in_flight--;
    if (current(request)) {
      groups.push(group);
      if (groups.length === total) {
        finishLoad();
      } else {
        draw();
      }
    }
    // A superseded read still occupied a slot in this dialog.
    startGroups();
  }
  function startGroups() {
    while (current(generation) && in_flight < 4 && queued.length) {
      const root_dir = queued.shift();
      if (root_dir) {
        void loadGroup(root_dir, generation);
      }
    }
  }
  /** @param {string} [message] */
  async function load(message = '') {
    if (busy || targets.length) {
      return;
    }
    const request = ++generation;
    loading = true;
    notice = message;
    total = 0;
    queued = [];
    groups = [];
    draw();
    try {
      const data = monitor
        ? await timedRead(
            transport('difficulty-preview', { all: true, stage: 'roots' })
          )
        : await timedRead(transport('difficulty-preview', scope));
      if (!current(request)) {
        return;
      }
      if (
        monitor &&
        Array.isArray(data?.roots) &&
        data.groups === undefined &&
        data.status === undefined &&
        data.roots.every(
          (/** @type {any} */ root) =>
            typeof root === 'string' && root.startsWith('/')
        )
      ) {
        queued = [...new Set(/** @type {string[]} */ (data.roots))];
        total = queued.length;
        if (total) {
          draw();
          startGroups();
          return;
        }
      } else if (
        Array.isArray(data?.groups) &&
        data.roots === undefined &&
        data.status === undefined
      ) {
        const listing = previewGroups(data.groups, scope);
        if (listing) {
          groups = listing;
          total = groups.length;
        } else {
          notice = STATUS.invalid_response;
        }
      } else {
        notice = STATUS[previewFailure(data)];
      }
      if (!groups.length && !notice) {
        notice = monitor
          ? '모니터에 표시한 저장소가 없습니다.'
          : '지원하는 저장소를 확인할 수 없습니다.';
      }
    } catch (error) {
      if (!current(request)) {
        return;
      }
      notice = STATUS[readFailure(error)];
    }
    finishLoad();
  }
  /** A past-results view belongs to this scope. A confirmed send checks the
   * same workspace/issue pair across every scope, including individual views.
   *
   * @param {boolean} past */
  function previousTargets(past) {
    /** @type {Map<string,any>} */
    const previous = new Map();
    for (const key of storedKeys(past ? storage : undefined)) {
      try {
        const saved = storedRequest(key);
        for (const row of saved.rows) {
          if (
            past
              ? !groups.some(
                  (group) =>
                    group.root_dir === row.root_dir && group.error !== 'denied'
                )
              : !selected.has(identity(row))
          ) {
            continue;
          }
          const id = attemptKey(row);
          if (saved.legacy) {
            legacy.add(id);
          }
          previous.set(id, row);
        }
      } catch {
        if (past) {
          notice = '저장된 요청을 확인할 수 없습니다.';
        }
      }
    }
    return [...previous.values()];
  }

  /** @param {any[]} rows
   * @param {number} request */
  async function prepare(rows, request) {
    /** @type {Set<string>} */
    const blocked = new Set();
    /** @type {{input:any, result:any}[]} */
    const previous = [];
    for (const input of previousTargets(false)) {
      if (settled.has(attemptKey(input))) {
        continue;
      }
      const result = await send('lookup', input);
      if (!current(request) || stopped) {
        return [];
      }
      if (result.status === 'rated' || !SETTLED.has(result.status)) {
        blocked.add(identity(input));
        previous.push({ input, result });
      }
    }
    const request_id = requestId();
    const batch = rows
      .filter((row) => !blocked.has(identity(row)))
      .map((row) => target(row, request_id));
    if (batch.length) {
      const key = storage + '.' + request_id;
      const value = JSON.stringify({ request_id, targets: batch });
      localStorage.setItem(key, value);
      if (localStorage.getItem(key) !== value) {
        throw Error('request_not_saved');
      }
    }
    for (const { input, result } of previous) {
      results.set(
        attemptKey(input),
        result.status === 'rated'
          ? { ...result, recovered: true }
          : { status: 'unknown', reason: 'previous_request' }
      );
    }
    targets = [...batch, ...previous.map(({ input }) => input)];
    selected.clear();
    return batch;
  }

  /** @param {string} action */
  async function run(action) {
    const request = generation;
    if (loading || busy || !current(request)) {
      return;
    }
    const rows = chosen();
    if (action === 'submit' && (targets.length || !rows.length)) {
      return;
    }
    busy = action;
    stopped = false;
    notice = '';
    let batch = targets;
    try {
      if (action === 'submit') {
        draw();
        batch = await prepare(rows, request);
      } else if (action === 'lookup' && !targets.length) {
        targets = previousTargets(true);
        batch = targets;
        if (!targets.length) {
          notice = '저장된 요청을 확인할 수 없습니다.';
        }
      }
    } catch {
      notice =
        action === 'submit'
          ? '요청을 보존할 수 없어 전송하지 않았습니다.'
          : '저장된 요청을 확인할 수 없습니다.';
      busy = '';
      draw();
      return;
    }
    if (!current(request)) {
      return;
    }
    draw();
    for (const input of batch) {
      const key = attemptKey(input);
      if (action === 'apply' && !accepted.has(key)) {
        continue;
      }
      if (stopped || !current(request)) {
        break;
      }
      if (action === 'submit') {
        results.set(key, { status: 'sending' });
      }
      const result = await send(
        action,
        action === 'submit' ? { ...input, confirmed: true } : input
      );
      if (!current(request)) {
        return;
      }
      results.set(key, result);
      if (result.status !== 'rated') {
        accepted.delete(key);
      } else if (!input.replace_manual && action === 'submit') {
        accepted.add(key);
      }
      if (
        action === 'submit' &&
        (STOP_REASONS.includes(result.reason) || result.status === 'stopped')
      ) {
        stopped = true;
      }
      draw();
    }
    busy = '';
    draw();
  }
  function compareAgain() {
    if (loading || busy) {
      return;
    }
    // A recovered grade permits another paid request only after it was shown.
    for (const [key, result] of results) {
      if (SETTLED.has(result.status)) {
        settled.add(key);
      } else {
        settled.delete(key);
      }
    }
    targets = [];
    results.clear();
    accepted.clear();
    void load();
  }
  /** @param {any} row
   * @param {any} change */
  async function manual(row, change) {
    if (loading || busy || targets.length) {
      return;
    }
    busy = 'manual';
    draw();
    const intent = {
      ...target(row, requestId()),
      ...change
    };
    let result = await send('manual', intent);
    if (result.status === 'unknown' && current(generation)) {
      result = await send('lookup', intent);
    }
    busy = '';
    if (current(generation)) {
      selected.clear();
      await load(STATUS[result.status] || '저장 실패');
    }
  }
  /** @param {any} row */
  function details(row) {
    if (!row) {
      return recorded ? assignmentDetails(recorded, '실행 기록') : '';
    }
    const history = Array.isArray(row.records?.history)
      ? row.records.history
      : [];
    return html`<div class="difficulty-stack">
      <strong>${row.id} · ${row.title} · ${gradeText(row.difficulty)}</strong>
      ${historyRow(row.manual)}${row.difficulty?.status === 'stale'
        ? '지난 판정'
        : ''}${historyRow(row.records?.current)}
      ${history.length
        ? html`<details>
            <summary>이전 판정 ${history.length}건</summary>
            ${[...history].reverse().map(historyRow)}
          </details>`
        : ''}
      ${recorded
        ? assignmentDetails(recorded, '실행 기록')
        : assignmentDetails(row.difficulty, '다음 실행')}
      ${row.editable && !targets.length
        ? html`<div class="difficulty-line">
            <label
              >등급 직접 지정
              <select
                class="ui-select"
                ?disabled=${busy}
                @change=${(/** @type {Event} */ e) =>
                  manual(row, {
                    grade: /** @type {HTMLSelectElement} */ (e.target).value
                  })}
              >
                ${Object.entries({ '': '수동 해제', ...GRADE_LABELS }).map(
                  ([key, name]) =>
                    html`<option
                      value=${key}
                      ?selected=${(row.manual?.grade || '') === key}
                    >
                      ${name}
                    </option>`
                )}
              </select></label
            >
          </div>`
        : ''}
    </div>`;
  }
  /** @param {Set<string>} set
   * @param {string} key */
  function toggle(set, key) {
    if (set.has(key)) {
      set.delete(key);
    } else {
      set.add(key);
    }
    if (set === excluded) {
      trimChoices();
    }
    draw();
  }
  /** @param {any} row */
  function choice(row) {
    const key = identity(row);
    return html`<div class="difficulty-entry">
      <label
        ><input
          type="checkbox"
          .checked=${selected.has(key)}
          ?disabled=${loading || busy || !canSubmit(row, !!scope.id)}
          @change=${() => toggle(selected, key)}
        />
        ${row.id} · ${gradeText(row.difficulty)} ${row.title}</label
      >
      ${row.manual ? ' · 수동 교체는 직접 선택이 필요합니다.' : ''}
      ${!row.fields || !row.editable
        ? html`<div class="ui-notice">
            전송 제외 ·
            ${row.exclusion
              ? decisionReason(row.exclusion)
              : ['read_error', 'unsupported', 'stale'].includes(
                    row.difficulty?.status
                  )
                ? STATUS[row.difficulty.status]
                : !row.revision
                  ? '판본 미확정'
                  : !row.editable
                    ? '종료된 이슈'
                    : '자료 확인 필요'}
          </div>`
        : ''}
    </div>`;
  }
  /** @param {any} row */
  function resultRow(row) {
    const key = attemptKey(row);
    const data = results.get(key);
    const issue = allRows().find((item) => identity(item) === identity(row));
    const rated = data?.status === 'rated';
    return html`<div class="difficulty-entry">
      <label
        ><input
          type="checkbox"
          ?disabled=${busy || !rated}
          .checked=${accepted.has(key)}
          @change=${() => toggle(accepted, key)}
        />
        ${row.root_dir.split('/').pop()} · ${row.id} ·
        ${gradeText(issue?.difficulty)} →
        ${rated
          ? GRADE_LABELS[data.record.grade]
          : data
            ? STATUS[data.status] || STATUS.unknown
            : stopped
              ? STATUS.missing
              : '확인 중'}
        ${rated && data.record.grade === issue?.difficulty?.grade
          ? ' · 등급 변경 없음'
          : ''}
        ${row.replace_manual ? ' · 수동 등급 교체' : ''}
      </label>
      ${data?.recovered
        ? html`<div class="ui-notice">
            지난 요청에서 등급을 복구해 다시 전송하지 않았습니다.
          </div>`
        : ''}
      ${BASIS[data?.reason] || data?.reason || ''}${historyRow(data?.record)}
      ${rated
        ? html`${assignmentDetails(
            issue?.difficulty,
            '기존'
          )}${assignmentDetails(data.proposed, '반영 후')}`
        : ''}
    </div>`;
  }
  function draw() {
    const selected_rows = chosen();
    const pending_count = selected_rows.filter(
      (row) => row.difficulty?.status === 'pending'
    ).length;
    const selectable = included().filter(
      (row) => canSubmit(row, !!scope.id) && inScope(row, mode, filter)
    );
    const has_results = targets.length > 0;
    const requests = [...new Set(targets.map((row) => row.request_id))];
    const failures = groups.filter((group) => group.error);
    const progress =
      monitor && total && !has_results
        ? `저장소 ${groups.length}/${total} · ${loading ? '조회 중' : '조회 완료'}`
        : loading
          ? '목록 조회 중…'
          : '';
    render(
      html`<section class="difficulty-stack">
        <div class="difficulty-line">
          <strong>${scope.id ? '난이도와 배정' : 'JEV 일괄 판정'}</strong>
          ${!has_results
            ? html`<button
                  type="button"
                  class="op-btn"
                  ?disabled=${busy}
                  @click=${() => load()}
                >
                  목록 다시 조회
                </button>
                ${has_history
                  ? html`<button
                      type="button"
                      class="op-btn"
                      ?disabled=${loading || busy}
                      @click=${() => run('lookup')}
                    >
                      지난 결과 보기
                    </button>`
                  : ''}`
            : ''}
          <button type="button" class="op-btn" @click=${() => dialog.close()}>
            닫기
          </button>
        </div>
        ${scope.id ? details(allRows()[0]) : ''}
        <span role="status" class="ui-notice"
          >${busy ? '확인 중…' : notice || progress}</span
        >
        <p class="ui-notice">
          ${scope.id
            ? ''
            : html`${scope.all ? '모니터에 표시한 저장소' : '현재 저장소'}에서
              열림·진행 중인 미판정 이슈와 이전 등급이 없는 이슈를 대기열 밖까지
              확인합니다. 확정된 등급은 개별 이슈에서 다시 판정할 수 있습니다.`}
          실행 중인 이슈에는 다음 실행부터 반영합니다.
        </p>
        ${has_results
          ? html` <div class="difficulty-line">
                ${busy === 'submit'
                  ? html`<button
                      class="op-btn op-btn--warn"
                      ?disabled=${stopped}
                      @click=${() => {
                        stopped = true;
                        void send('stop', targets[0]);
                        draw();
                      }}
                    >
                      미전송 중단
                    </button>`
                  : html` <button
                        class="op-btn"
                        ?disabled=${busy}
                        @click=${() => run('lookup')}
                      >
                        결과 다시 조회
                      </button>
                      <button
                        class="op-btn"
                        ?disabled=${busy}
                        @click=${compareAgain}
                      >
                        목록으로
                      </button>
                      <button
                        class="op-btn op-btn--primary"
                        ?disabled=${busy || !accepted.size}
                        @click=${() => run('apply')}
                      >
                        선택한 판정 반영 (${accepted.size})
                      </button>`}
              </div>
              <div aria-busy=${!!busy}>
                ${requests.map(
                  (id, index) => html`
                    ${requests.length > 1
                      ? html`<strong>판정 요청 ${index + 1}</strong>`
                      : ''}
                    ${targets
                      .filter((row) => row.request_id === id)
                      .map(resultRow)}
                  `
                )}
              </div>`
          : html` ${!scope.id
                ? html`<div class="difficulty-line">
                    ${Object.entries({
                      unrated: '미판정',
                      filtered: '현재 필터 결과'
                    }).map(
                      ([key, label]) =>
                        html`<button
                          class=${mode === key ? 'op-btn is-active' : 'op-btn'}
                          aria-pressed=${mode === key}
                          ?disabled=${loading || busy}
                          @click=${() => {
                            mode = key;
                            trimChoices();
                            draw();
                          }}
                        >
                          ${label}
                        </button>`
                    )}
                    <label class="ui-field">
                      <input
                        type="checkbox"
                        .checked=${selectable.length > 0 &&
                        selected_rows.length === selectable.length}
                        .indeterminate=${selected_rows.length > 0 &&
                        selected_rows.length < selectable.length}
                        ?disabled=${loading || busy || !selectable.length}
                        @change=${(/** @type {Event} */ event) => {
                          selected.clear();
                          if (
                            /** @type {HTMLInputElement} */ (event.target)
                              .checked
                          ) {
                            for (const row of selectable) {
                              selected.add(identity(row));
                            }
                          }
                          draw();
                        }}
                      />
                      전체 선택 (${selectable.length}건)
                    </label>
                  </div>`
                : ''}
              ${groups.map((group) => {
                const root = group.root_dir || '';
                if (group.error) {
                  return html`<div class="ui-notice ui-notice--warn">
                    ${root} · ${STATUS[group.error]} · 전송 제외
                  </div>`;
                }
                const count = selected_rows.filter(
                  (row) => row.root_dir === root
                ).length;
                return html`<div>
                  ${!scope.id
                    ? html`<label
                        ><input
                          type="checkbox"
                          .checked=${!excluded.has(root)}
                          ?disabled=${loading || busy}
                          @change=${() => toggle(excluded, root)}
                        />
                        ${root.split('/').pop()} · 미리보기
                        ${group.rows.length}건 · 대상 ${count}건 · 제외
                        ${group.rows.length - count}건</label
                      >`
                    : ''}
                  ${!excluded.has(root)
                    ? group.rows
                        .filter((/** @type {any} */ row) =>
                          inScope(row, mode, filter)
                        )
                        .map(choice)
                    : ''}
                </div>`;
              })}
              ${selected_rows.length
                ? keyed(
                    JSON.stringify(selected_rows.map(identity)),
                    html`<details>
                      <summary>보낼 글 ${selected_rows.length}건</summary>
                      ${selected_rows.map(
                        (row) =>
                          html`<div class="difficulty-entry">
                            <strong
                              >${row.root_dir.split('/').pop()} ·
                              ${row.id}</strong
                            >
                            <div>작업 요약 · ${row.fields.summary}</div>
                            <div>검증 조건 · ${row.fields.verification}</div>
                            <div>위험 신호 · ${row.fields.risks}</div>
                          </div>`
                      )}
                    </details>`
                  )
                : ''}
              ${selected_rows.length
                ? html`<div class="ui-notice ui-notice--warn">
                    총
                    ${selected_rows.length}건${pending_count
                      ? ' · 이전 등급 없음 ' + pending_count + '건 재전송'
                      : ''}.
                    다시 전송하면 추가 비용이 발생할 수 있습니다.
                    ${failures.length
                      ? html`<div>
                          조회하지 못해 전송에서 제외한 저장소 ·
                          ${failures.map((group) => group.root_dir).join(', ')}
                        </div>`
                      : ''}
                  </div>`
                : ''}
              <button
                class="op-btn op-btn--primary"
                ?disabled=${loading || busy || !selected_rows.length}
                @click=${() => run('submit')}
              >
                ${selected_rows.length}건 판정
              </button>`}
      </section>`,
      dialog
    );
  }
  document.body.append(dialog);
  dialog.addEventListener(
    'close',
    () => {
      generation++;
      queued = [];
      stopped = true;
      dialog.remove();
      if (previous_focus instanceof HTMLElement) {
        previous_focus.focus({ preventScroll: true });
      }
    },
    { once: true }
  );
  if (typeof dialog.showModal === 'function') {
    dialog.showModal();
  } else {
    dialog.open = true;
  }
  void load();
}

/** @param {any} transport
 * @param {any} scope
 * @param {any} filter
 * @param {any[]} candidates */
export function difficultyButton(transport, scope, filter, candidates) {
  return html`<button
    type="button"
    class="op-btn"
    ?disabled=${!transport}
    @click=${(/** @type {Event} */ event) => {
      event.stopPropagation();
      openDifficulty(transport, scope, {
        ...filter,
        visible: new Set(candidates.map(identity))
      });
    }}
  >
    JEV 일괄 판정
  </button>`;
}

/** @param {HTMLElement} target
 * @param {any} transport
 * @param {any} lanes */
export function openDifficultyChip(target, transport, lanes) {
  const button = /** @type {HTMLElement|null} */ (
    target.closest('[data-difficulty]')
  );
  if (!button) {
    return false;
  }
  const { ratingId: id, rootDir: root_dir } = button.dataset;
  const item = [...lanes.running, ...lanes.done, ...lanes.pr_wait].find(
    (row) => row.id === id && row.root_dir === root_dir
  );
  openDifficulty(
    transport,
    { id, root_dir: root_dir || null },
    {},
    item?.difficulty
  );
  return true;
}
