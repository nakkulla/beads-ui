import { html } from 'lit-html';
import { live } from 'lit-html/directives/live.js';
import { canonicalJson } from '../../data/keyed-patch.js';
import { GRADE_LABELS } from '../worker/difficulty.js';
import {
  TIER_LABELS,
  gradeRules,
  gradeValue,
  gradeWarning
} from './assignment-controls.js';
import { lostReply } from './save-confirmation.js';

/** @typedef {Record<string,{model:string,effort:string}>} GradeRows */
const GRADES = Object.keys(GRADE_LABELS);

/** @param {any} snapshot */
function editable(snapshot) {
  return (
    snapshot?.version === 1 &&
    !snapshot.error &&
    Number.isSafeInteger(snapshot.revision) &&
    snapshot.capabilities?.version === 1 &&
    snapshot.capabilities.contract_digest
  );
}

/** @param {any} a
 * @param {any} b */
function sameRevision(a, b) {
  return (
    a?.revision === b?.revision &&
    a?.capabilities?.contract_digest === b?.capabilities?.contract_digest
  );
}

/** @param {{transport:(type:any,payload?:unknown)=>Promise<any>,working?:()=>boolean}} options
 * @param {()=>void} redraw */
export function createControllerGradeEditor(options, redraw) {
  /** @type {any} */
  let current = null;
  /** @type {{base:any,rows:GradeRows|null}|null} */
  let draft = null;
  let busy = false;
  let loading = false;
  let generation = 0;
  let state = '';

  /** @param {any} snapshot */
  function adopt(snapshot) {
    if (snapshot?.version !== 1) {
      return;
    }
    generation++;
    loading = false;
    current = snapshot;
    if (draft && !sameRevision(draft.base, current) && !busy) {
      state = 'conflict';
    } else if (!busy) {
      state = '';
    }
    redraw();
  }

  async function reload() {
    const seq = ++generation;
    loading = true;
    try {
      const reply = await options.transport('controller-grade-table-get', {});
      if (seq === generation) {
        if (reply?.snapshot?.version !== 1) {
          throw Error('unavailable');
        }
        adopt(reply.snapshot);
      }
    } catch {
      if (seq === generation) {
        loading = false;
        current = null;
        redraw();
      }
    }
  }

  function locked() {
    return (
      busy || loading || !editable(current) || options.working?.() === false
    );
  }

  /** @param {GradeRows|null} rows */
  function change(rows) {
    if (locked()) {
      return;
    }
    const base = draft?.base || current;
    draft =
      canonicalJson(rows) === canonicalJson(base.rows) ? null : { base, rows };
    state = draft && !sameRevision(base, current) ? 'conflict' : '';
    redraw();
  }

  function discard() {
    draft = null;
    state = '';
    redraw();
  }

  function rebase() {
    if (!draft || locked()) {
      return;
    }
    const rows = draft.rows;
    draft = null;
    change(rows);
  }

  async function save() {
    if (!draft || locked() || !sameRevision(draft.base, current)) {
      return;
    }
    busy = true;
    state = 'saving';
    redraw();
    const { base, rows } = draft;
    let uncertain = false;
    try {
      const reply = await options.transport('controller-grade-table-set', {
        version: 1,
        expected_revision: base.revision,
        contract_digest: base.capabilities.contract_digest,
        rows
      });
      uncertain = reply?.code === 'unconfirmed' || !reply?.snapshot;
      if (reply?.snapshot) {
        if (!current || current.revision <= reply.snapshot.revision) {
          adopt(reply.snapshot);
        }
      } else {
        await reload();
      }
    } catch (err) {
      const failure = /** @type {any} */ (err);
      uncertain = lostReply(err) || failure?.code === 'unconfirmed';
      if (failure?.details?.snapshot) {
        adopt(failure.details.snapshot);
      } else if (failure?.code === 'conflict' || uncertain) {
        await reload();
      }
      if (!uncertain) {
        state = failure?.code === 'conflict' ? 'conflict' : 'failed';
      }
    }
    if (state === 'saving') {
      if (
        editable(current) &&
        current.revision === base.revision + 1 &&
        current.capabilities.contract_digest ===
          base.capabilities.contract_digest &&
        canonicalJson(current.rows) === canonicalJson(rows)
      ) {
        draft = null;
        state = uncertain ? 'verified' : 'saved';
      } else {
        state =
          editable(current) && !sameRevision(current, base)
            ? 'conflict'
            : 'unconfirmed';
      }
    }
    busy = false;
    redraw();
  }

  /** @param {GradeRows} rows
   * @param {string} grade
   * @param {'model'|'effort'} axis */
  function field(rows, grade, axis) {
    const models = axis === 'model';
    const choices = models
      ? current.capabilities.models
      : current.capabilities.efforts;
    return html`<label class="ui-field"
      >${models ? '모델 수준' : '강도'}
      <select
        class="ui-select ui-select--bare"
        aria-label=${GRADE_LABELS[grade] +
        (models ? ' 모델 수준' : ' 추론 강도')}
        ?disabled=${locked()}
        .value=${live(rows[grade][axis])}
        @change=${(/** @type {Event} */ event) => {
          const value = /** @type {HTMLSelectElement} */ (event.target).value;
          change({ ...rows, [grade]: { ...rows[grade], [axis]: value } });
        }}
      >
        ${choices.map(
          (/** @type {string} */ choice) =>
            html`<option
              value=${choice}
              ?selected=${choice === rows[grade][axis]}
            >
              ${models ? TIER_LABELS[choice] : choice}
            </option>`
        )}
      </select>
    </label>`;
  }

  function template() {
    const caps = current?.capabilities;
    const saved = current?.rows || caps?.defaults;
    const rows = draft ? draft.rows || caps?.defaults : saved;
    const conflict = draft && !sameRevision(current, draft.base);
    /** @type {Record<string,string>} */
    const messages = {
      saved: '저장됨 · 다음 자동 판정부터 적용합니다.',
      verified: '다시 조회해 저장된 판본과 값을 확인했습니다.',
      unconfirmed: '저장 결과를 확인할 수 없습니다. 다시 불러와 확인하세요.',
      saving: '저장 중…',
      failed: '저장하지 못했습니다. 편집값을 유지합니다.',
      conflict:
        '다른 편집 또는 설치 기준 변경이 있습니다. 최신값과 편집값을 비교하세요.'
    };
    return html`<section
      class="settings-dialog__group difficulty-stack"
      data-group="controller-grades"
    >
      <div class="settings-dialog__group-title">
        이 서버의 모든 저장소 · 일반과 빠른 수정 공통
      </div>
      ${!editable(current)
        ? html`<div class="ui-notice ui-notice--warn">
            ${loading ? '등급표를 불러오는 중…' : gradeWarning(current)}
          </div>`
        : html` <div>
              ${current.rows ? '공용 표' : '설치 기본표'} · 판본
              ${current.revision} · 고정 항목과 이미 시작한 실행은 바뀌지
              않습니다.
            </div>
            ${GRADES.map(
              (grade) =>
                html`<div class="settings-dialog__row" data-grade=${grade}>
                  <span class="settings-dialog__row-label"
                    >${GRADE_LABELS[grade]}</span
                  >
                  <div class="settings-dialog__controls difficulty-line">
                    ${field(rows, grade, 'model')}
                    ${field(rows, grade, 'effort')}
                  </div>
                </div>`
            )}
            ${draft
              ? html`<div class="difficulty-stack" data-grade-comparison>
                  <strong
                    >${draft.rows ? '바뀌는 등급' : '설치 기본표로 초기화'} ·
                    현재 저장값 → 편집값</strong
                  >
                  ${GRADES.filter(
                    (grade) =>
                      conflict ||
                      canonicalJson(rows[grade]) !== canonicalJson(saved[grade])
                  ).map(
                    (grade) =>
                      html`<div>
                        ${GRADE_LABELS[grade]} · ${gradeValue(saved[grade])} →
                        ${gradeValue(rows[grade])}
                      </div>`
                  )}
                </div>`
              : ''}
            <div class="settings-dialog__controls">
              <button
                class="op-btn"
                type="button"
                data-grade-reset
                ?disabled=${locked() || (!current.rows && !draft)}
                @click=${() => change(null)}
              >
                설치 기본표로 초기화
              </button>
              ${draft
                ? html`<button
                    class="op-btn op-btn--ghost"
                    type="button"
                    ?disabled=${busy}
                    @click=${discard}
                  >
                    편집 취소
                  </button>`
                : ''}
              ${conflict
                ? html`<button
                    type="button"
                    class="op-btn"
                    ?disabled=${locked()}
                    @click=${rebase}
                  >
                    최신 판본에 편집값 유지
                  </button>`
                : ''}
              <button
                type="button"
                class="op-btn"
                data-grade-save
                ?disabled=${locked() || !draft || conflict}
                @click=${save}
              >
                이 서버의 모든 저장소에 저장
              </button>
            </div>`}
      ${state
        ? html`<div role="status" class="ui-notice" data-grade-state=${state}>
            ${messages[state]}
          </div>`
        : ''}
      <div>
        <button
          type="button"
          class="op-btn op-btn--ghost"
          ?disabled=${busy || loading}
          @click=${reload}
        >
          다시 불러오기
        </button>
      </div>
      ${gradeRules(current, null)}
    </section>`;
  }
  return {
    adopt,
    reload,
    template,
    snapshot: () => current,
    hasDraft: () => !!draft || busy
  };
}
