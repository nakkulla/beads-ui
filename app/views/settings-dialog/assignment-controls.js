import { html } from 'lit-html';
import { rowFromSnapshot } from './auto-pool-section.js';
import { AGY_WORKFLOW_FAMILIES, rowRunner } from './session-model.js';

const RECIPES = [
  ['keep', '모델·강도 자동'],
  ['all', '모두 자동'],
  ['astra', 'Astra 중심'],
  ['mixed', 'Claude 혼합']
];

/** @param {any} row
 * @param {string} profile
 * @param {string} role */
function effective(row, profile, role) {
  const quick = profile === 'quick_fix';
  const session = row.session_defaults || {};
  const values = role === 'impl' ? session : row;
  const defaults =
    role === 'impl'
      ? row.execution_defaults?.session?.implementation?.default
      : row.execution_defaults?.orchestration;
  /** @param {string} name */
  const value = (name) =>
    values[(quick ? 'quick_fix_' : '') + role + '_' + name] ||
    values[role + '_' + name];
  const model = value('model') || defaults?.model;
  const derived = AGY_WORKFLOW_FAMILIES.includes(model)
    ? 'agy'
    : rowRunner(row.runner_catalog, { model });
  // A quick fix model names its provider before the general runtime applies.
  const quick_provider =
    quick &&
    role === 'impl' &&
    values.quick_fix_impl_model &&
    values.quick_fix_impl_model !== 'auto'
      ? derived
      : null;
  const runtime =
    (quick && values['quick_fix_' + role + '_runtime']) ||
    quick_provider ||
    values[role + '_runtime'] ||
    derived ||
    defaults?.runtime;
  return {
    runtime,
    model,
    effort: value('effort') || defaults?.effort || 'CLI 기본'
  };
}

/** @param {any} row
 * @param {string} profile
 * @param {string} recipe
 * @param {string} role */
function preview(row, profile, recipe, role) {
  const before = effective(row, profile, role);
  const claude = recipe === 'mixed' && role === 'orchestration';
  const runtime =
    recipe === 'keep'
      ? before.runtime
      : recipe === 'all'
        ? 'auto'
        : claude
          ? 'claude'
          : 'codex';
  const model =
    recipe === 'keep' || recipe === 'all' ? 'auto' : claude ? 'opus' : 'astra';
  return { role, before, after: { runtime, model, effort: 'auto' } };
}

/** @param {any} row
 * @param {string} profile */
function roles(row, profile) {
  const values = row.session_defaults || {};
  const direct =
    profile === 'quick_fix' &&
    (values.quick_fix_impl_dispatch ||
      ((!values.quick_fix_impl_model ||
        values.quick_fix_impl_model === 'auto') &&
        'main')) === 'main';
  return direct ? ['orchestration'] : ['orchestration', 'impl'];
}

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

/** @param {(type:string,payload:any)=>Promise<any>} send
 * @param {()=>void} render
 * @param {(root:string,response:any)=>void} adopt */
export function createAssignmentControls(send, render, adopt) {
  let recipe = '';
  let scope = 'both';
  let busy = false;
  let notice = '';

  /** @param {string} profile
   * @param {any[]} rows */
  function template(profile, rows) {
    if (!rows.some((row) => row.assignment_version === 1)) {
      return '';
    }
    const items = rows.map((row) => {
      const available = roles(row, profile);
      const changes = available
        .filter((role) => scope === 'both' || scope === role)
        .map((role) => preview(row, profile, recipe, role));
      const skip =
        row.assignment_version !== 1 ||
        row.session_defaults_state !== 'ready' ||
        row.session_defaults_warnings?.length > 0 ||
        !changes.length ||
        changes.some((c) => !c.after.runtime);
      const settings = Object.fromEntries(
        changes.flatMap((change) =>
          Object.entries(change.after).map(([k, v]) => [
            change.role + '_' + k,
            v
          ])
        )
      );
      return { row, changes, skip, settings };
    });
    async function apply() {
      if (busy) {
        return;
      }
      busy = true;
      notice = '';
      render();
      for (const { row, settings, skip } of items) {
        const name = row.name || '현재 저장소';
        if (skip) {
          notice += name + ' 제외 · ';
          continue;
        }
        try {
          const result = await send('apply-impl-preset-global', {
            ...(row.root_dir ? { root_dir: row.root_dir } : {}),
            preset_id: 'assignment',
            assignment_version: 1,
            assignment_patch: settings,
            applies_to: profile,
            expected_revision: 0,
            expected_queue_revision: row.revision,
            expected_session_revision: row.session_defaults_revision
          });
          if (!result?.applied) {
            notice += name + ' 변경됨 · ';
            continue;
          }
          adopt(row.root_dir, result);
          notice +=
            name +
            (result.queue_applied === false ? ' 일부 반영 · ' : ' 적용됨 · ');
        } catch {
          notice += name + ' 저장 실패 · ';
        }
      }
      busy = false;
      render();
    }
    return html`<div class="settings-dialog__group">
      <div class="settings-dialog__group-title">기본 조합</div>
      <div class="difficulty-line">
        <select
          aria-label="조합 적용 역할"
          class="ui-select"
          ?disabled=${busy}
          @change=${(/** @type {Event} */ event) => {
            scope = /** @type {HTMLSelectElement} */ (event.target).value;
            render();
          }}
        >
          ${[
            ['both', '실행하는 두 역할'],
            ['orchestration', '총괄만'],
            ['impl', '위임 구현만']
          ].map(
            ([key, label]) =>
              html`<option value=${key} ?selected=${scope === key}>
                ${label}
              </option>`
          )}
        </select>
        ${RECIPES.map(
          ([id, label]) =>
            html`<button
              type="button"
              class="op-btn"
              data-assignment-recipe=${id}
              aria-pressed=${recipe === id}
              ?disabled=${busy}
              @click=${() => {
                recipe = id;
                notice = '';
                render();
              }}
            >
              ${label}
            </button>`
        )}
      </div>
      <div class="difficulty-stack" data-assignment-preview>
        ${items.map(
          ({ row, changes, skip }) =>
            html`<div class="difficulty-entry">
              <strong>${row.name || '현재 저장소'} · 현재 적용값</strong>
              ${skip ? ' · 확인 불가 또는 직접 구현으로 제외' : ''}
              ${row.difficulty_policy?.mode &&
              row.difficulty_policy.mode !== 'fixed' &&
              !row.assignment_profiles?.[profile]
                ? html`<div>
                    이전 방식 ·
                    ${Object.entries(row.difficulty_policy)
                      .filter(
                        ([k]) => k === 'mode' || k.startsWith(profile + '_')
                      )
                      .map(([k, v]) => k + ' ' + v)
                      .join(' · ')}${recipe && scope !== 'impl'
                      ? ' → 이 범위의 연결 해제'
                      : ''}
                  </div>`
                : ''}
              ${changes.map(
                ({ role, before, after }) =>
                  html`<div>
                    ${role === 'impl' ? '위임 구현' : '총괄'} ·
                    ${Object.values(before).join(' / ')}${recipe && !skip
                      ? ' → ' + Object.values(after).join(' / ')
                      : ''}
                  </div>`
              )}
            </div>`
        )}
      </div>
      ${recipe
        ? html`<div class="difficulty-line">
            <span>속도·리뷰·실행 방식·계정 유지</span>
            <button
              type="button"
              class="op-btn op-btn--primary"
              data-assignment-apply
              ?disabled=${busy || items.every((item) => item.skip)}
              @click=${apply}
            >
              조합 적용
            </button>
            <button
              type="button"
              class="op-btn"
              ?disabled=${busy}
              @click=${() => {
                recipe = '';
                notice = '';
                render();
              }}
            >
              취소
            </button>
          </div>`
        : ''}
      <span role="status">${notice}</span>
      ${assignmentCriteria(rows[0])}
      <div class="settings-dialog__group-title">전체 프리셋</div>
    </div>`;
  }
  return { template };
}
