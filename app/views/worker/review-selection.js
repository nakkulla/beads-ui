/** @import {ReviewSelection} from '../../../types/review-selection.js' */
import { html, render } from 'lit-html';

const STAGES = { spec: '사양', plan: '계획', implementation: '구현' };
const QUOTA = {
  available: '여유 있음',
  unknown: '미확인',
  not_checked: '미검사'
};
/** @type {Record<string,string>} */
const RISK = {
  complex: '복잡한 작업',
  protected: '보호 경로 변경',
  protection_unknown: '보호 경로 확인 실패'
};
/** @type {Record<string,string>} */
const SOURCES = {
  workspace_kv: '저장소 설정',
  bead_metadata: '이슈 설정',
  session_start_input: '세션 시작 답변',
  harness_default: '기본값',
  current_user: '사용자 지정',
  execution_recommendation: '실행 추천',
  self_improvement_protected: '보호 대상 규칙'
};

/** @param {string} value */
function sourceLabel(value) {
  const [source, key] = value.split(':');
  return SOURCES[source] + (key ? ' · ' + key.split('_')[0] : '');
}

/** @param {ReviewSelection} row */
function title(row) {
  const model = row.model_token;
  return (
    STAGES[row.gate] +
    ' 리뷰 선택 · ' +
    model[0].toUpperCase() +
    model.slice(1) +
    ' · ' +
    row.effort
  );
}

/** @param {ReviewSelection[]|undefined} rows */
export function reviewSelectionDetails(rows) {
  if (!rows?.length) {
    return '';
  }
  return html`<div class="review-selections">
    ${rows.map(
      (row) =>
        html`<section class="difficulty-entry">
          <strong>${title(row)}</strong>
          <div>
            ${row.round}회차 ·
            ${row.verdict === 'APPROVE'
              ? '승인'
              : row.verdict === 'REVISE'
                ? '수정 요청'
                : '선택'}${row.reviewer ? ' · 실제 리뷰어 ' + row.reviewer : ''}
          </div>
          <div>
            선택한 도구와 모델 · ${row.runtime} / ${row.model_token} /
            ${row.model_id}
          </div>
          <div>
            리뷰어 ${row.model_source === 'auto' ? '자동' : '고정'} ·
            ${sourceLabel(row.sources.model)}
          </div>
          <div>
            추론 강도 ${row.effort_source === 'auto' ? '자동' : '고정'} ·
            ${sourceLabel(row.sources.effort)}
          </div>
          <div>속도 · ${sourceLabel(row.sources.speed)}</div>
          <div>
            작성 참여로 제외 · ${row.excluded_runtimes.join(', ') || '없음'}
          </div>
          <div>
            한도 소진으로 제외 · ${row.exhausted_runtimes.join(', ') || '없음'}
          </div>
          <div>선택한 도구의 사용 한도 · ${QUOTA[row.quota]}</div>
          ${row.effort_source === 'auto'
            ? html`<div>
                강도 판단 ·
                ${row.risk.map((code) => RISK[code]).join(', ') || '일반 작업'}
              </div>`
            : ''}
        </section>`
    )}
  </div>`;
}

/** @param {ReviewSelection[]|undefined} rows */
export function reviewSelectionChip(rows) {
  if (!rows?.length) {
    return '';
  }
  return html`<button
    type="button"
    class="ui-chip ctl-chip ctl-chip--label difficulty-chip"
    data-review-selection
    aria-haspopup="dialog"
    @click=${(/** @type {Event} */ event) => {
      event.stopPropagation();
      const trigger = /** @type {HTMLElement} */ (event.currentTarget);
      const dialog = document.createElement('dialog');
      dialog.className = 'op-dialog review-selections';
      dialog.setAttribute('aria-label', '리뷰 선택 근거');
      render(
        html`<h2 tabindex="-1" autofocus>리뷰 선택 근거</h2>
          ${reviewSelectionDetails(rows)}
          <div class="op-dialog__actions">
            <button
              type="button"
              class="op-btn"
              data-review-selection-close
              @click=${() => {
                if (typeof dialog.close === 'function') {
                  dialog.close();
                } else {
                  dialog.dispatchEvent(new Event('close'));
                }
              }}
            >
              닫기
            </button>
          </div>`,
        dialog
      );
      dialog.addEventListener(
        'close',
        () => {
          dialog.remove();
          trigger.focus({ preventScroll: true });
        },
        { once: true }
      );
      document.body.append(dialog);
      if (typeof dialog.showModal === 'function') {
        dialog.showModal();
      } else {
        dialog.open = true;
      }
      dialog.querySelector('h2')?.focus({ preventScroll: true });
      dialog.scrollTop = 0;
    }}
  >
    ${rows.length === 1
      ? title(rows[0])
      : '리뷰 선택 · ' + rows.length + '단계'}
  </button>`;
}
