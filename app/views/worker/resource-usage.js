/**
 * @import { CardResource, WorkerResources } from '../../../types/worker-resources.js'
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

/**
 * @param {LaneItem} item
 * @param {WorkerResources|undefined} device
 */
export function applyResource(item, device) {
  if (!device || item.lane === 'done' || item.ghost) {
    return;
  }
  const observed = Object.hasOwn(device.rows, item.id)
    ? device.rows[item.id]
    : undefined;
  const verification = observed?.verification;
  const reason = representativeWaitReason(item.wait_reasons || []);
  const wait =
    verification?.state === 'waiting'
      ? REASONS.get(verification.reason || '') || '검증 자리 대기'
      : !observed
        ? waitKindRow(reason)?.label ||
          (item.blocked_by?.length ? '선행 대기' : undefined)
        : undefined;
  if (!observed && !wait) {
    return;
  }
  const { cores, bytes, at_ms } = device;
  item.resource = {
    cores,
    bytes,
    at_ms,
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
    const elapsed = Math.max(0, Math.floor((time - since) / 1000));
    const remaining = Math.ceil((next - time) / 1000);
    clock.textContent =
      '검증 자리 대기 ' +
      elapsed +
      '초' +
      (remaining > 0 ? ' · ' + remaining + '초 뒤 재확인' : '');
  }
}

/** @param {CardResource|undefined} resource */
export function resourceProgress(resource) {
  const run = resource?.verification;
  if (!run || !resource) {
    return '';
  }
  return html`<div class="resource-progress">
    ${KINDS[run.kind]} ·
    ${run.state === 'waiting'
      ? html`<span
          data-resource-since=${run.since_ms}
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
 */
function gauge(label, value, total, text) {
  const ratio = value === null ? null : (value * 100) / total;
  const width = ratio === null ? 0 : Math.max(0, Math.min(100, ratio));
  return html`<div class="resource-metric">
    <span>${label}</span
    ><span
      class="resource-track"
      role=${ifDefined(ratio === null ? undefined : 'meter')}
      aria-label=${label}
      aria-valuemin="0"
      aria-valuemax="100"
      aria-valuenow=${ifDefined(ratio === null ? undefined : width)}
      aria-valuetext=${text}
    >
      <i style=${'width:' + width + '%'}></i> </span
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
    <div>메모리 ${memory(rss)} / ${memory(bytes)}</div>
    <div>
      확인된 작업과 하위 프로세스의 추정치입니다. 짧은 작업은 빠질 수 있고 상주
      메모리는 공유 영역을 중복 집계할 수 있습니다.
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
  const { cpu, rss, cores, bytes, wait, verification } = resource;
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
        ${verification
          ? html`<div>
              ${KINDS[verification.kind]} · ${verification.requested}개 요청 ·
              ${verification.granted === null
                ? '배정 미확인'
                : verification.granted + '개 배정'}
            </div>`
          : ''}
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
    const mode = { observe: '관측', fixed: '고정', auto: '자동' }[device.mode];
    return html`<section class="resource-summary" aria-label="기기 사용량">
      <strong
        >이슈 합계 ${percent(device.issues.cpu, device.cores)} ·
        ${memory(device.issues.rss)}</strong
      >
      <span>CPU 여유 ${percent(device.idle_pct ?? null, 100)}</span>
      ${device.memory_pressure
        ? html`<span
            >메모리 압박
            ${{ normal: '정상', warning: '주의', critical: '높음' }[
              device.memory_pressure
            ]}</span
          >`
        : ''}
      <span
        >공용 ${percent(device.shared.cpu, device.cores)} ·
        ${memory(device.shared.rss)}</span
      >
      <span
        >검증 ${device.granted ?? '미확인'} /
        ${device.mode === 'observe' ? '모의 ' : ''}목표
        ${device.target ?? '미확인'} · ${mode}</span
      >
      ${device.recommended != null
        ? html`<span>beads-ui 다음 배정 예상 ${device.recommended}개</span>`
        : ''}
      ${REASONS.get(device.reason || '') || ''} ${timestamp(device.at_ms)}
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
