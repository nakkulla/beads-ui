import { html } from 'lit-html';
import { GRADE_LABELS } from '../worker/difficulty.js';
import { rowFromSnapshot } from './auto-pool-section.js';

/** @type {Record<string,string>} */
export const TIER_LABELS = {
  standard: '일반',
  deep: '심층',
  expert: '최고난도'
};

/** @param {string} model */
function title(model) {
  return model[0].toUpperCase() + model.slice(1);
}

/** @param {any} value */
export function gradeValue(value) {
  return TIER_LABELS[value.model] + ' · ' + value.effort;
}

/** @param {any} snapshot
 * @param {any} policy */
export function gradeRules(snapshot, policy) {
  const caps = snapshot?.capabilities;
  const rules = caps || policy;
  if (!rules?.runtimes) {
    return '';
  }
  return html`<div class="difficulty-stack">
    <div>
      실행 도구가 자동일 때의 예시입니다. 일반 · 심층 · 최고난도 순입니다.
    </div>
    ${Object.keys(rules.runtimes).map((runtime) => {
      const entry = rules.runtimes[runtime];
      const range = caps ? entry.effort : policy.controller.effort[runtime];
      const names = (caps?.models || policy.implementation_tiers).map(
        (/** @type {string} */ tier) => {
          const candidate = entry.tiers[tier];
          return title(entry.explicit_only[candidate] || candidate);
        }
      );
      return html`<div>
        총괄 ${runtime} · ${names.join(' / ')} · ${range.min} ~ ${range.max}
        ${rules.auto_runtimes.includes(runtime) ? '' : ' · 도구 직접 지정'}
        ${Object.keys(entry.explicit_only).map(
          (name) =>
            html`<div>
              ${title(name)}은 직접 지정 전용입니다. 자동 선택 시
              ${title(entry.explicit_only[name])}을 사용합니다.
            </div>`
        )}
      </div>`;
    })}
    ${rules.risk_tier && rules.diagnostic_minimum
      ? html`<div>
          작업 요구가 더 높거나 외부 판정을 채택하면 등급표와 달라질 수
          있습니다. 보호 대상 변경에는 ${TIER_LABELS[rules.risk_tier]} 수준을,
          복합 진단에는 ${rules.diagnostic_minimum} 이상의 강도를 우선합니다.
          자동 강도는 도구와 모델의 지원 범위로 조정합니다. 분류 정보가 없으면
          기본값을 사용합니다.
        </div>`
      : ''}
  </div>`;
}

/** @param {any} snapshot */
export function gradeWarning(snapshot) {
  if (snapshot?.error === 'read_failed') {
    return '공용 표를 읽을 수 없습니다. 저장 문서를 보존하고 설치 기본표로 판정합니다.';
  }
  if (snapshot?.error === 'selector_unavailable') {
    return '선택기를 확인할 수 없습니다. 공용 표를 적용하지 않고 고정 설정과 사용 가능한 기본값을 사용합니다.';
  }
  return '설치된 선택기에서 공용 표 편집을 지원하는지 확인할 수 없습니다. 기존 배정 기준을 유지합니다.';
}

/** @param {any} row */
export function assignmentCriteria(row) {
  const policy = row?.execution_defaults?.session?.implementation?.delegation;
  const snapshot = row?.grade_snapshot;
  const caps = snapshot?.capabilities;
  if (!policy?.controller && !caps) {
    return '';
  }
  const grades = snapshot?.rows || caps?.defaults || policy.controller.grade;
  return html`<details class="difficulty-entry">
    <summary>자동 선택 기준</summary>
    ${snapshot?.error
      ? html`<p class="ui-notice ui-notice--warn">${gradeWarning(snapshot)}</p>`
      : ''}
    ${grades
      ? html`<p>
            총괄 ·
            ${snapshot?.rows ? '공용 표' : '설치 기본표'}${caps &&
            !snapshot.error
              ? ' · 판본 ' + snapshot.revision
              : ''}
          </p>
          ${Object.keys(GRADE_LABELS).map(
            (grade) =>
              html`<div data-grade=${grade}>
                ${GRADE_LABELS[grade]} → ${gradeValue(grades[grade])}
              </div>`
          )}`
      : ''}
    ${gradeRules(snapshot, policy)}
    ${Object.keys(caps?.runtimes || policy.runtimes).map((runtime) => {
      const pool = row.auto_pool;
      const implementation = pool?.choices?.[runtime]
        ? rowFromSnapshot(pool.choices[runtime], pool.runtimes[runtime])
        : null;
      const candidates =
        implementation?.mode === 'excluded'
          ? '자동 구현 제외'
          : implementation
            ? Object.values(implementation.tiers).join(' / ') +
              ' · ' +
              implementation.min +
              ' ~ ' +
              implementation.max
            : '전역 후보 미확인';
      return html`<div>위임 구현 ${runtime} · ${candidates}</div>`;
    })}
    <div>구현 후보 변경은 프리셋·모델의 고급 설정에서 확인합니다.</div>
  </details>`;
}
