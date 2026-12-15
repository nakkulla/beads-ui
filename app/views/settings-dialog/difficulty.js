import { html } from 'lit-html';
import { GRADE_LABELS } from '../worker/difficulty.js';

/** @param {any[]} rows
 * @param {Record<string,string>} patch
 * @param {()=>void} refresh
 */
export function policyForm(rows, patch, refresh) {
  /** @param {string} name
   * @param {string} label
   * @param {Record<string,string>} options
   */
  function field(name, label, options) {
    const values = new Set(
      rows.map((row) => row.policy[name] || (name === 'mode' ? 'fixed' : ''))
    );
    const value = patch[name] ?? (values.size === 1 ? [...values][0] : 'mixed');
    return html`<label
      >${label}
      <select
        class="ui-select"
        name=${name}
        @change=${(/** @type {Event} */ event) => {
          const select = /** @type {HTMLSelectElement} */ (event.target);
          if (
            select.value === 'mixed' ||
            (values.size === 1 && values.has(select.value))
          ) {
            delete patch[name];
          } else {
            patch[name] = select.value;
          }
          refresh();
        }}
      >
        ${values.size > 1
          ? html`<option value="mixed" ?selected=${value === 'mixed'}>
              혼합 · 유지
            </option>`
          : ''}
        ${value !== 'mixed' && !Object.hasOwn(options, value)
          ? html`<option selected disabled>사용 불가 · ${value}</option>`
          : ''}
        ${Object.entries(options).map(
          ([key, text]) =>
            html`<option value=${key} ?selected=${value === key}>
              ${text}
            </option>`
        )}
      </select></label
    >`;
  }
  const efforts = Object.fromEntries(
    (rows[0]?.efforts || []).map((/** @type {string} */ key) => [key, key])
  );
  return html`<div class="difficulty-stack">
    <div class="difficulty-line">
      ${field('mode', '배정 방식', {
        fixed: '저장소 설정 사용',
        effort: '오케스트레이터 effort만 자동',
        preset: '프리셋 전체 자동'
      })}
      ${field('fallback', '미판정·판정 보류', {
        '': '저장소 설정 사용',
        ...GRADE_LABELS
      })}
    </div>
    ${['general', 'quick_fix'].map((profile) => {
      const presets = Object.fromEntries(
        (rows[0]?.presets || [])
          .filter(
            (/** @type {any} */ p) =>
              p.applies_to === profile && p.compatible !== false
          )
          .map((/** @type {any} */ p) => [p.id, p.name])
      );
      return html`<strong
          >${profile === 'general' ? '일반' : 'quick fix'}</strong
        >
        ${Object.entries(GRADE_LABELS).map(
          ([grade, label]) =>
            html`<div class="difficulty-line">
              <span>${label}</span>
              ${field(profile + '_' + grade + '_effort', 'effort', {
                '': '미연결',
                ...efforts
              })}
              ${field(profile + '_' + grade + '_preset', '프리셋', {
                '': '미연결',
                ...presets
              })}
            </div>`
        )}`;
    })}
  </div>`;
}

/** @param {(type:any,payload:any)=>Promise<any>} transport
 * @param {()=>void} refresh
 * @param {(()=>void)|undefined} openPresets
 */
export function createPolicyEditor(transport, refresh, openPresets) {
  let identity = '';
  /** @type {Record<string,string>} */
  let patch = {};
  /** @type {any[]|null} */
  let groups = null;
  let busy = false;
  let notice = '';
  /** @param {(string|null)[]} roots */
  async function load(roots) {
    const key = identity;
    const results = await Promise.all(
      roots.map(async (root_dir) => {
        try {
          const data = await transport('difficulty-preview', {
            policy: true,
            root_dir
          });
          return data.groups?.[0] || { root_dir, error: 'unsupported' };
        } catch {
          return { root_dir, error: 'read_error' };
        }
      })
    );
    if (identity === key) {
      groups = results;
      refresh();
    }
  }
  /** @param {(string|null)[]} roots */
  async function save(roots) {
    if (busy) {
      return;
    }
    const key = identity;
    busy = true;
    refresh();
    /** @type {string[]} */
    const results = [];
    for (const group of groups || []) {
      if (group.error || key !== identity) {
        continue;
      }
      let result;
      try {
        const data = await transport('difficulty-action', {
          action: 'policy',
          root_dir: group.root_dir,
          version: group.version,
          patch
        });
        result =
          data.status === 'applied'
            ? '저장됨'
            : data.status === 'changed'
              ? '설정 변경됨 · 다시 비교'
              : '연결을 확인하세요';
      } catch {
        result = '결과 미확인 · 저장값 확인 필요';
      }
      results.push(group.root_dir.split('/').pop() + ' · ' + result);
    }
    busy = false;
    if (key === identity) {
      notice = results.join(' / ');
      patch = {};
      groups = null;
      await load(roots);
    }
  }
  return {
    hasDraft: () => busy || Object.keys(patch).length > 0,
    /** @param {(string|null)[]} roots */
    template(roots) {
      const next = JSON.stringify(roots);
      if (identity !== next) {
        identity = next;
        groups = null;
        patch = {};
        notice = '';
        void load(roots);
      }
      if (!groups) {
        return html`<p class="ui-notice">설정 확인 중…</p>`;
      }
      const rows = groups.filter((group) => !group.error);
      return html`<section
        class="settings-dialog__block difficulty-stack"
        data-exec-block="difficulty"
      >
        <div class="difficulty-line">
          <strong>자동 배정</strong> ${openPresets
            ? html`<button class="op-btn" @click=${openPresets}>
                프리셋·모델 편집
              </button>`
            : ''}
        </div>
        <p class="ui-notice">
          등급별로 연결하면 다음 실행부터 적용합니다. 이슈에 직접 지정한 값은
          유지합니다.
        </p>
        ${groups
          .filter((group) => group.error)
          .map(
            (group) =>
              html`<span class="ui-notice ui-notice--warn"
                >${group.root_dir} ·
                ${group.error === 'unsupported' ? '미지원' : '조회 실패'}</span
              >`
          )}
        ${!roots.length
          ? '저장소를 선택하세요.'
          : rows.length
            ? html`<fieldset class="difficulty-options" ?disabled=${busy}>
                  ${policyForm(rows, patch, refresh)}
                </fieldset>
                <button
                  class="op-btn op-btn--primary"
                  ?disabled=${busy || !Object.keys(patch).length}
                  @click=${() => save(roots)}
                >
                  ${rows.length}곳 저장 · 변경 ${Object.keys(patch).length}개
                </button>`
            : ''}
        <span role="status" class="ui-notice">${notice}</span>
      </section>`;
    }
  };
}
