import { html } from 'lit-html';
import { rowFromSnapshot } from './auto-pool-section.js';

/** @param {any} row */
export function assignmentCriteria(row) {
  const policy = row?.execution_defaults?.session?.implementation?.delegation;
  if (!policy?.controller) {
    return '';
  }
  return html`<details class="difficulty-entry">
    <summary>자동 선택 기준</summary>
    <div>
      일반 · 심층 · 최고난도 순입니다. Fable은 직접 선택할 때만 사용합니다.
    </div>
    ${Object.keys(policy.runtimes).map((runtime) => {
      const entry = policy.runtimes[runtime];
      const names = policy.implementation_tiers.map(
        (/** @type {string} */ tier) =>
          entry.explicit_only[entry.tiers[tier]] || entry.tiers[tier]
      );
      const range = policy.controller.effort[runtime];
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
      return html`<div>
          총괄 ${runtime} · ${names.join(' / ')} · ${range.min} ~
          ${range.max}${policy.auto_runtimes.includes(runtime)
            ? ''
            : ' · 런타임 직접 지정'}
        </div>
        <div>위임 구현 ${runtime} · ${candidates}</div>`;
    })}
    <div>
      구현 후보 변경은 프리셋·모델의 고급 설정에서 확인합니다. 보호 대상 변경은
      최고 등급을, 복합 진단은 ${policy.diagnostic_minimum} 이상을 우선합니다.
    </div>
  </details>`;
}
