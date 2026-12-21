/**
 * @import { CardResource, WorkerResources, ResourceWait, HistorySummary } from '../../../types/worker-resources.js'
 * @import { LaneItem } from './lane-model.js'
 */
import { html, svg } from 'lit-html';
import { ifDefined } from 'lit-html/directives/if-defined.js';
import { keyed } from 'lit-html/directives/keyed.js';
import { representativeWaitReason, waitKindRow } from './wait-vocabulary.js';

const GB = 2 ** 30;
const REASONS = new Map([
  ['capacity', '기기 검증 자리 부족'],
  ['repo_limit', '저장소 검증 한도'],
  ['reserved', 'Worker 전용 자리만 남음'],
  ['cpu_delay', 'CPU 여유 부족 · 서버 응답 지연'],
  ['critical_memory', '메모리 압박'],
  ['recovery', '기기 여유 회복'],
  ['pressure_unavailable', '측정 중단 · 목표 유지'],
  ['initial', '초기 설정'],
  ['sampling', '표본 수집 중'],
  ['owner', '직접 전환'],
  ['criteria', '비교 기준 통과'],
  ['insufficient', '비교 근거 부족'],
  ['rollback', '관측으로 복귀'],
  ['simulation', '모의 설정']
]);
const KINDS = {
  test: '테스트',
  install: '설치',
  build: '빌드',
  typecheck: '타입 검사'
};
const CHECK_PHASES = {
  turn: '반영 차례 대기',
  waiting: '검증 자리 대기',
  running: '검증 실행',
  return: '구현 복귀 대기',
  push: '반영 확인',
  checking: '결과 확인'
};

const OUTCOMES = new Map([
  ['success', '성공'],
  ['failed', '실패'],
  ['unknown', '결과 미확인'],
  ['expired', '시작 전 만료'],
  ['cancelled', '취소'],
  ['skipped', '생략'],
  ['condition_wait', '조건 대기']
]);
const MISSES = new Map([
  ['changed', '입력 변경'],
  ['missing', '기록 없음'],
  ['failed', '이전 실패'],
  ['pending', '완료 전'],
  ['unavailable', '조회 불가'],
  ['policy', '정책'],
  ['explicit', '직접 실행 요청']
]);

/** @param {number} ms */
function duration(ms) {
  return ms > 0 && ms < 1000
    ? ms + 'ms'
    : Number((ms / 1000).toFixed(1)) + '초';
}

/** @param {Record<string,number>} counts
 * @param {Map<string,string>} labels
 */
function tally(counts, labels) {
  return [...labels]
    .filter(([key]) => counts[key] > 0)
    .map(([key, label]) => label + ' ' + counts[key] + '건')
    .join(' · ');
}

/** @param {HistorySummary|undefined} summary */
function executionHistory(summary) {
  if (!summary) {
    return '';
  }
  return html`<details
    class="resource-progress"
    @click=${(/** @type {Event} */ event) => event.stopPropagation()}
  >
    <summary>기기 전체 · 최근 7일 사용량 상세</summary>
    <div>
      종료일 기준(UTC) · 반복 실행은 같은 대상과 입력으로 다시 실행한 시간의
      합계입니다. 동시 실행 시간이 겹칠 수 있습니다.
    </div>
    ${summary.warnings
      ? html`<div>기록 조회 경고 ${summary.warnings}건</div>`
      : ''}
    ${summary.days.length
      ? [...summary.days].reverse().map(
          (day) => html`
            <div>
              <strong>${day.day}</strong> · 부하 대기 ${day.wait_count}건
              ${duration(day.pressure_wait_ms)} · 자리 대기
              ${duration(day.capacity_wait_ms)}
            </div>
            <div>
              반복 실행 ${duration(day.repeat_ms)} · 실패 후 성공
              ${day.failure_then_success}건 · 부하 미확인
              ${day.unknown_pressure}건
            </div>
            <div>${tally(day.outcomes, OUTCOMES)}</div>
            ${Object.keys(day.misses).length
              ? html`<div>재사용 불가 · ${tally(day.misses, MISSES)}</div>`
              : ''}
          `
        )
      : '확인된 실행 기록이 없습니다.'}
  </details>`;
}

/** @param {string} reason
 * @param {number} since
 * @param {number} next
 * @param {number} now
 */
function waitText(reason, since, next, now) {
  const elapsed = Math.max(0, Math.floor((now - since) / 1000));
  const remaining = Math.ceil((next - now) / 1000);
  return (
    (reason ? '부하 대기 ' : '검증 자리 대기 ') +
    elapsed +
    '초' +
    (reason ? ' · ' + (REASONS.get(reason) || '부하 미확인') : '') +
    (remaining > 0
      ? ' · ' + remaining + '초 뒤 재확인'
      : reason
        ? ' · 재확인 예정'
        : '')
  );
}

/** @param {ResourceWait} wait
 * @param {number} [now]
 */
export function pressureText(wait, now = Date.now()) {
  return waitText(
    wait.wait_reason,
    wait.wait_started_ms,
    wait.next_check_ms,
    now
  );
}

/**
 * @param {LaneItem} item
 * @param {WorkerResources|undefined} device
 */
export function applyResource(item, device) {
  const deploy_pressure = item.deploy_pressure;
  if (
    ((!device || device.idle) && !deploy_pressure) ||
    item.lane === 'done' ||
    item.ghost
  ) {
    return;
  }
  const observed =
    device && Object.hasOwn(device.rows, item.id)
      ? device.rows[item.id]
      : undefined;
  const verification = observed?.verification;
  const reason = representativeWaitReason(item.wait_reasons || []);
  const pressure =
    deploy_pressure?.wait_reason ??
    (verification?.wait_kind === 'resource_wait'
      ? verification.wait_reason
      : undefined);
  const check = observed?.queue_check;
  const wait = pressure
    ? '부하 대기 · ' + (REASONS.get(pressure) || '부하 미확인')
    : check && ['turn', 'waiting', 'return'].includes(check.phase)
      ? CHECK_PHASES[check.phase]
      : verification?.state === 'waiting'
        ? REASONS.get(verification.reason || '') || '검증 자리 대기'
        : !observed
          ? waitKindRow(reason)?.label ||
            (item.blocked_by?.length ? '선행 대기' : undefined)
          : undefined;
  if (!observed && !wait) {
    return;
  }
  item.resource = {
    cores: device?.cores ?? 0,
    bytes: device?.bytes ?? 0,
    at_ms: device && !device.idle ? device.at_ms : Date.now(),
    history_summary: device?.history_summary,
    deploy_pressure,
    ...(observed || { valid: false, cpu: null, rss: null, history: [] }),
    wait
  };
}

/** @param {CardResource|undefined} resource */
export function resourceState(resource) {
  if (!resource) {
    return undefined;
  }
  return resource.wait ? 'waiting' : 'running';
}

/**
 * @param {number|null} value
 * @param {number} total
 */
function percent(value, total) {
  if (value === null || !(total > 0)) {
    return '미확인';
  }
  const n = (value * 100) / total;
  return n > 0 && n < 1 ? '<1%' : Math.round(n) + '%';
}

/** @param {number|null} value */
function memory(value) {
  if (value === null) {
    return '미확인';
  }
  return value > 0 && value < GB / 10
    ? '<0.1GB'
    : (value / GB).toFixed(1) + 'GB';
}

/**
 * @param {number} at
 * @param {number} deadline_at
 * @param {number} now
 */
function cpuWaitText(at, deadline_at, now) {
  const elapsed = Math.floor(Math.max(0, now - at) / 60000);
  const left = Math.ceil(Math.max(0, deadline_at - now) / 60000);
  return `CPU 여유 부족으로 시작 대기 ${elapsed}분 · CPU 대기 해제까지 최대 ${left}분`;
}

/** @param {{at:number,deadline_at:number}|undefined} wait */
export function cpuWaitProgress(wait) {
  return wait
    ? html`<div
        class="worker-mini__reason-line"
        data-cpu-since=${wait.at}
        data-cpu-deadline=${wait.deadline_at}
        .textContent=${cpuWaitText(wait.at, wait.deadline_at, Date.now())}
      ></div>`
    : '';
}

/** @param {number} at_ms */
function timestamp(at_ms) {
  return html`<span class="resource-stamp" data-resource-at=${at_ms}></span>`;
}

/**
 * @param {HTMLElement} mount
 * @param {number} now
 * @param {boolean} [offline]
 */
export function refreshResourceTime(mount, now, offline = false) {
  for (const clock of Array.from(
    mount.querySelectorAll('[data-check-since]')
  )) {
    const since = Number(clock.getAttribute('data-check-since'));
    const at = Number(clock.getAttribute('data-sample-at'));
    const stale = offline || now - at >= 15000;
    clock.textContent =
      Math.max(0, Math.floor(((stale ? at : now) - since) / 1000)) +
      '초' +
      (stale ? ' · 갱신 중단' : '');
  }
  for (const clock of Array.from(mount.querySelectorAll('[data-cpu-since]'))) {
    const text = cpuWaitText(
      Number(clock.getAttribute('data-cpu-since')),
      Number(clock.getAttribute('data-cpu-deadline')),
      now
    );
    if (clock.textContent !== text) {
      clock.textContent = text;
    }
  }
  for (const stamp of Array.from(
    mount.querySelectorAll('[data-resource-at]')
  )) {
    const at = Number(stamp.getAttribute('data-resource-at'));
    const stale = offline || now - at >= 15000;
    const date = new Date(at);
    const label =
      (stale ? '갱신 중단 · ' : '측정 ') + date.toTimeString().slice(0, 8);
    if (stamp.textContent !== label) {
      stamp.textContent = label;
    }
    stamp.classList.toggle('is-stale', stale);
  }
  for (const clock of Array.from(
    mount.querySelectorAll('[data-resource-since]')
  )) {
    const since = Number(clock.getAttribute('data-resource-since'));
    const next = Number(clock.getAttribute('data-resource-next'));
    const at = Number(clock.getAttribute('data-sample-at'));
    const time = offline || now - at >= 15000 ? at : now;
    clock.textContent = waitText(
      clock.getAttribute('data-pressure-reason') || '',
      since,
      next,
      time
    );
  }
}

/** @param {CardResource|undefined} resource */
export function resourceProgress(resource) {
  const deploy = resource?.deploy_pressure;
  if (deploy) {
    return html`<div class="resource-progress">
      배포 ·
      <span
        data-resource-since=${deploy.wait_started_ms}
        data-pressure-reason=${deploy.wait_reason}
        data-sample-at=${resource.at_ms}
        data-resource-next=${deploy.next_check_ms}
      ></span>
    </div>`;
  }
  const run = resource?.verification;
  const check = resource?.queue_check;
  if (check && run?.wait_kind !== 'resource_wait') {
    return html`<div class="resource-progress">
      ${KINDS[check.kind]} · ${CHECK_PHASES[check.phase]}
      <span
        data-check-since=${check.since_ms}
        data-sample-at=${check.at_ms}
      ></span>
      ${check.phase === 'running' && check.granted
        ? ' · ' + check.granted + '개 배정'
        : ''}
    </div>`;
  }
  if (!run || !resource) {
    return '';
  }
  return html`<div class="resource-progress">
    ${KINDS[run.kind]} ·
    ${run.state === 'waiting'
      ? html`<span
          data-resource-since=${run.wait_started_ms ?? run.since_ms}
          data-pressure-reason=${ifDefined(run.wait_reason)}
          data-sample-at=${resource.at_ms}
          data-resource-next=${run.next_check_ms || 0}
        ></span>`
      : `검증 ${run.granted === null ? '배정 미확인' : run.granted + '개 실행'} / ${run.requested}개 요청`}
  </div>`;
}

/**
 * @param {string} label
 * @param {number|null} value
 * @param {number} total
 * @param {string} text
 * @param {number[]} [parts]
 */
function gauge(label, value, total, text, parts) {
  const ratio = value === null || !(total > 0) ? null : (value * 100) / total;
  const width = ratio === null ? 0 : Math.max(0, Math.min(100, ratio));
  return html`<div class="resource-metric">
    <span>${label}</span
    ><span
      class=${parts ? 'resource-track resource-cpu-track' : 'resource-track'}
      role=${ifDefined(ratio === null ? undefined : 'meter')}
      aria-label=${label}
      aria-valuemin="0"
      aria-valuemax="100"
      aria-valuenow=${ifDefined(ratio === null ? undefined : width)}
      aria-valuetext=${text}
    >
      ${ratio === null
        ? ''
        : (parts || [width]).map(
            (part) => html`<i style=${'width:' + part + '%'}></i>`
          )} </span
    ><b>${text}</b>
  </div>`;
}

/** @param {CardResource} value */
function chart(value) {
  const { at_ms, history, cpu, cores, rss, bytes } = value;
  const peak = Math.max(-1, ...history.map((point) => point.cpu ?? -1));
  let path = '';
  let previous = 0;
  for (const point of history) {
    if (point.cpu === null) {
      previous = 0;
      continue;
    }
    const x = 300 - (at_ms - point.at_ms) / 200;
    const y = 72 - (point.cpu * 68) / (peak || 1);
    path +=
      (previous && point.at_ms - previous < 9000 ? 'L' : 'M') +
      x +
      ' ' +
      y +
      'l0.1 0';
    previous = point.at_ms;
  }
  return html`<div>
      최근 1분 CPU · 최대 ${peak < 0 ? '미확인' : peak.toFixed(1) + '코어'}
    </div>
    ${svg`<svg viewBox="0 0 300 76" preserveAspectRatio="none" role="img" aria-label="최근 1분 CPU 추정치">
   <path d=${path} stroke="currentColor" stroke-width="3" stroke-linecap="round" fill="none"></path>
   </svg>`}
    <div>
      최근 5초 평균
      ${cpu === null
        ? '미확인'
        : cpu.toFixed(1) + ' / ' + cores + '코어 (' + percent(cpu, cores) + ')'}
    </div>
    <div>상주 메모리 ${memory(rss)} / ${memory(bytes)}</div>
    <div>
      이슈에 연결된 검증·스크립트·하위 에이전트를 합산한 추정치입니다. Mac에서는
      부모가 회수한 짧은 작업의 CPU도 포함합니다. 소유자나 종료 기록을 확인할 수
      없는 작업은 빠질 수 있습니다. 상주 메모리는 공유 영역을 중복 집계할 수
      있습니다.
    </div>`;
}

/** @param {Event} event */
function toggleDetail(event) {
  const target = /** @type {HTMLElement} */ (event.currentTarget);
  const panel = target.closest('.resource-usage');
  const button = panel?.querySelector('button.resource-detail');
  const content = panel?.querySelector('.resource-content');
  if (
    !(content instanceof HTMLElement) ||
    !(button instanceof HTMLButtonElement)
  ) {
    return;
  }
  event.stopPropagation();
  const opening = content.hidden && event.type === 'click';
  content.hidden = !opening;
  button.setAttribute('aria-expanded', String(opening));
  if (!opening) {
    button.focus();
  }
}

/**
 * @param {CardResource|undefined} resource
 * @param {string} id
 */
export function resourceUsage(resource, id) {
  if (!resource) {
    return '';
  }
  const { cpu, rss, cores, bytes, wait, verification, queue_check } = resource;
  const waiting = !!wait && rss === null && cpu === null;
  return keyed(
    id,
    html`<div
      class="resource-usage"
      data-usage=${resourceState(resource)}
      @keydown=${(/** @type {KeyboardEvent} */ event) => {
        if (
          event.key === 'Escape' &&
          /** @type {HTMLElement} */ (event.currentTarget).querySelector(
            '[aria-expanded="true"]'
          )
        ) {
          toggleDetail(event);
        }
      }}
    >
      ${waiting
        ? html`<div>${wait}</div>`
        : html`<div class="resource-metrics">
            ${gauge('CPU', cpu, cores, percent(cpu, cores))}${gauge(
              '메모리',
              rss,
              bytes,
              memory(rss)
            )}
          </div>`}
      <div class="resource-bottom">
        ${timestamp(resource.at_ms)}
        <button
          type="button"
          class="op-btn op-btn--ghost resource-detail"
          aria-expanded="false"
          @click=${toggleDetail}
        >
          ${waiting ? '대기 사유' : '사용량 상세'}
        </button>
      </div>
      <div class="resource-content" hidden>
        ${waiting ? html`<strong>${wait}</strong>` : chart(resource)}
        ${wait ? resourceProgress(resource) : ''}
        ${verification
          ? html`<div>
              ${KINDS[verification.kind]} · ${verification.requested}개 요청 ·
              ${verification.granted === null
                ? '배정 미확인'
                : verification.granted + '개 배정'}
            </div>`
          : ''}
        ${queue_check
          ? html`<div>
              ${queue_check.ahead != null
                ? '앞선 요청 ' + queue_check.ahead + '건 · '
                : ''}
              ${queue_check.granted
                ? '배정 ' + queue_check.granted + '개 · '
                : ''}
              ${queue_check.reused === true
                ? '동일 입력 결과 재사용'
                : queue_check.reused === false
                  ? '새 검증 실행'
                  : ''}
              ${queue_check.base_changed === true
                ? '기준 변경'
                : queue_check.base_changed === false
                  ? '기준 유지'
                  : ''}
            </div>`
          : ''}
        ${executionHistory(resource.history_summary)}
        <button
          class="op-btn op-btn--ghost"
          type="button"
          @click=${toggleDetail}
        >
          닫기
        </button>
      </div>
    </div>`
  );
}

/** @param {WorkerResources} device */
function machineGauges(device) {
  const { issues, shared, cores, bytes, memory_pressure } = device;
  const idle = device.idle_pct ?? null;
  const busy = idle === null ? null : 100 - idle;
  const used = device.memory_used ?? null;
  const issue_pct =
    issues.cpu === null || !cores ? null : (issues.cpu * 100) / cores;
  const shared_pct =
    shared.cpu === null || !cores ? null : (shared.cpu * 100) / cores;
  /** @type {number[]|undefined} */
  let parts;
  let note = '구분에 필요한 CPU 수치를 확인할 수 없습니다.';
  if (idle !== null && issue_pct !== null && shared_pct !== null) {
    const other = 100 - idle - (issue_pct + shared_pct);
    if (other >= 0) {
      parts = [issue_pct, shared_pct, other, idle];
      note = '기타/미분류는 전체에서 이슈와 공용을 뺀 사용량입니다.';
    } else {
      note = '추정 합계가 전체 사용량을 초과해 막대에 전체만 표시합니다.';
    }
  }
  const pressure = memory_pressure
    ? { normal: '정상', warning: '주의', critical: '높음' }[memory_pressure]
    : '미확인';
  return html`<div class="resource-machine">
    <div>
      ${gauge('전체 CPU', busy, 100, percent(busy, 100), parts)}
      <div
        class=${parts
          ? 'resource-breakdown resource-legend'
          : 'resource-breakdown'}
      >
        <span
          >이슈 합계 ${percent(issue_pct, 100)} · ${memory(issues.rss)}</span
        >
        <span>공용 ${percent(shared_pct, 100)} · ${memory(shared.rss)}</span>
        <span>기타/미분류 ${percent(parts?.[2] ?? null, 100)}</span>
        <span>여유 ${percent(idle, 100)}</span>
      </div>
      <div class="resource-note">
        ${note} 이슈·공용 용량은 상주 메모리 합계입니다.
      </div>
    </div>
    <div class="resource-memory">
      ${gauge('전체 메모리', used, bytes, percent(used, bytes))}
      <div class="resource-breakdown">
        <span>${memory(used)} / ${memory(bytes)}</span>
        <span>메모리 압박 ${pressure}</span>
      </div>
      <div class="resource-note">익명·고정·압축 메모리 합계 기준</div>
    </div>
  </div>`;
}

/** @param {HTMLElement} mount */
export function createResourceView(mount) {
  let filter = 'all';
  function apply() {
    const selected = mount.querySelector(
      '[data-resource-filter][aria-pressed="true"]'
    );
    const current = selected?.getAttribute('data-resource-filter') || 'all';
    if (!selected) {
      filter = 'all';
    }
    for (const item of Array.from(
      mount.querySelectorAll('.rtile,.worker-mini,.worker-card')
    )) {
      if (!(item instanceof HTMLElement)) {
        continue;
      }
      if (current === 'all' && !item.hasAttribute('data-resource-hidden')) {
        continue;
      }
      const state = item
        .querySelector('[data-usage]')
        ?.getAttribute('data-usage');
      const hide = current !== 'all' && current !== state;
      item.hidden = hide;
      item.toggleAttribute('data-resource-hidden', hide);
    }
  }
  /** @param {WorkerResources|undefined} device */
  function header(device) {
    if (!device) {
      return '';
    }
    if (device.idle) {
      return executionHistory(device.history_summary);
    }
    const mode = { observe: '관측', fixed: '고정', auto: '자동' }[device.mode];
    return html`<section class="resource-summary" aria-label="기기 사용량">
      ${machineGauges(device)}
      <span
        >검증 ${device.granted ?? '미확인'} /
        ${device.mode === 'observe' ? '모의 ' : ''}목표
        ${device.target ?? '미확인'} · ${mode}</span
      >
      ${device.recommended != null
        ? html`<span>beads-ui 다음 배정 예상 ${device.recommended}개</span>`
        : ''}
      ${REASONS.get(device.reason || '') || ''} ${timestamp(device.at_ms)}
      ${executionHistory(device.history_summary)}
      <div class="resource-filters" role="group" aria-label="작업 필터">
        ${[
          ['all', '전체'],
          ['running', '실행 중'],
          ['waiting', '대기']
        ].map(
          ([key, label]) =>
            html` <button
              class="op-btn"
              type="button"
              data-resource-filter=${key}
              aria-pressed=${String(filter === key)}
              @click=${(/** @type {Event} */ event) => {
                event.stopPropagation();
                filter = key;
                for (const button of Array.from(
                  mount.querySelectorAll('[data-resource-filter]')
                )) {
                  button.setAttribute(
                    'aria-pressed',
                    String(button.getAttribute('data-resource-filter') === key)
                  );
                }
                apply();
              }}
            >
              ${label}
            </button>`
        )}
      </div>
    </section>`;
  }
  return { header, apply };
}
