import { html } from 'lit-html';

/**
 * @param {string} selected
 * @param {(runtime:string) => void} choose
 * @param {boolean} [disabled]
 */
export function sessionReviewRuntime(selected, choose, disabled = false) {
  return html`<label
    >세션 종류
    <select
      class="ui-select"
      aria-label="세션 종류"
      ?disabled=${disabled}
      @change=${(/** @type {Event} */ event) =>
        choose(/** @type {HTMLSelectElement} */ (event.target).value)}
    >
      ${Object.entries({ claude: 'Claude', codex: 'Codex', agy: 'agy' }).map(
        ([value, label]) =>
          html`<option value=${value} .selected=${selected === value}>
            ${label}
          </option>`
      )}
    </select>
  </label>`;
}
