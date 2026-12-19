import { html, render } from 'lit-html';
import {
  REVIEWER_OPTION_LABELS,
  reviewChoices
} from '../../utils/execution-defaults.js';
import {
  PLAN_REVIEW_MODELS,
  REVIEW_EFFORTS,
  REVIEW_SPEEDS,
  REVIEW_STEP_MODELS
} from '../settings-dialog/session-model.js';

/**
 * @param {Record<string,any>} state
 * @returns {Promise<Record<string,any>|null>}
 */
function askReview(state) {
  return new Promise((resolve) => {
    const dialog = document.createElement('dialog');
    dialog.className = 'op-dialog';
    const stages = Object.entries(state.review_stages || {});
    /**
     * @param {string} label
     * @param {string} key
     * @param {ReadonlyArray<string>} choices
     * @param {boolean} required
     */
    function select(label, key, choices, required) {
      return html`<label
        >${label}<select
          class="ui-select"
          name=${key}
          ?required=${required}
          ?disabled=${!required}
        >
          <option value="">${required ? '선택' : '기본값'}</option>
          ${(key.endsWith('_speed')
            ? choices
            : reviewChoices(key, choices, state.review_auto)
          ).map(
            (value) =>
              html`<option value=${value}>
                ${value === 'auto'
                  ? required
                    ? REVIEWER_OPTION_LABELS.auto
                    : '자동(auto)'
                  : value}
              </option>`
          )}
        </select></label
      >`;
    }
    render(
      html`<form
        method="dialog"
        @change=${(/** @type {Event} */ event) => {
          const control = event.target;
          if (
            !(control instanceof HTMLSelectElement) ||
            !control.name.endsWith('_model') ||
            !control.form
          ) {
            return;
          }
          const prefix = control.name.slice(0, -'model'.length);
          for (const field of ['effort', 'speed']) {
            const option = control.form.elements.namedItem(prefix + field);
            if (!(option instanceof HTMLSelectElement)) {
              continue;
            }
            option.disabled =
              !control.value ||
              ['self', 'skip'].includes(control.value) ||
              (field === 'speed' &&
                !state.review_fast_models?.includes(control.value));
            if (option.disabled) {
              option.value = '';
            }
          }
        }}
      >
        <h2>세션 리뷰</h2>
        ${state.review_error || state.review_target?.runtime}
        ${state.review_changed
          ? html`<p>
              시작 대상이나 리뷰 설정이 바뀌었습니다. 다시 확인하세요.
            </p>`
          : ''}
        ${stages.map(
          ([stage, reason]) =>
            html`<fieldset>
              <legend>${stage === 'spec' ? '사양 리뷰' : '계획 리뷰'}</legend>
              ${reason}${select(
                '모델',
                stage + '_model',
                stage === 'plan'
                  ? [...PLAN_REVIEW_MODELS, 'self']
                  : REVIEW_STEP_MODELS,
                true
              )}
              ${select(
                '추론 강도',
                stage + '_effort',
                REVIEW_EFFORTS,
                false
              )}${select('속도', stage + '_speed', REVIEW_SPEEDS, false)}
            </fieldset>`
        )}
        <button class="op-btn" value="cancel" formnovalidate>취소</button>
        <button class="op-btn" value="confirm">
          ${state.review_error ? '다시 조회' : '시작'}
        </button>
      </form>`,
      dialog
    );
    dialog.addEventListener(
      'close',
      () => {
        const form = dialog.querySelector('form');
        const data = form ? new FormData(form) : null;
        const answers = Object.fromEntries(
          stages.map(([stage]) => [
            stage,
            Object.fromEntries(
              ['model', 'effort', 'speed'].flatMap((field) => {
                const value = data?.get(stage + '_' + field);
                return value ? [[field, value]] : [];
              })
            )
          ])
        );
        dialog.remove();
        resolve(dialog.returnValue === 'confirm' ? answers : null);
      },
      { once: true }
    );
    document.body.append(dialog);
    dialog.showModal();
  });
}

/**
 * @param {string} op
 * @param {Record<string,any>} payload
 * @param {(payload:Record<string,any>) => Promise<any>} send
 */
export async function startWithSessionReview(op, payload, send) {
  if (
    !payload.bead_id ||
    !['worker-resolve-in-session', 'worker-spec-authoring-session'].includes(op)
  ) {
    return send(payload);
  }
  let extra = /** @type {Record<string,any>} */ ({ precheck: true });
  for (;;) {
    let result;
    try {
      result = await send({ ...payload, ...extra });
    } catch (error) {
      result = { review_error: String(error) };
    }
    if (!result?.review_error && !result?.review_target) {
      return result;
    }
    const changed = Boolean(extra.review_target);
    const answers =
      changed || result.review_error || Object.keys(result.review_stages).length
        ? await askReview({ ...result, review_changed: changed })
        : {};
    if (answers === null) {
      return null;
    }
    extra = result.review_error
      ? { precheck: true }
      : { review_target: result.review_target, review_answers: answers };
  }
}
