/**
 * The 강제 조작 창 and the `⋯` button that opens it (worker-force-api §4).
 *
 * The server makes both lists: the operations of one row, and the targets no
 * row is drawn for. This module draws them and sends the chosen one; it never
 * decides what a target can take. The result goes to the same line the
 * ordinary buttons use (`app/data/action-feedback.js`), under the `⋯` the
 * person started from.
 *
 * The body borrows the list, note and error rules of `defer-dialog.js`: a
 * dialog of the same `.op-dialog` frame needs no style of its own.
 */
import { html, render } from 'lit-html';
import { live } from 'lit-html/directives/live.js';
import { actingAs, forceRequestId } from '../../data/action-feedback.js';
import { errorText } from '../../utils/error-text.js';

/**
 * @typedef {import('../../../server/worker/force/window.js').ForceSubject} ForceSubject
 * @typedef {import('../../../server/worker/force/window.js').ForceOption} ForceOption
 * @typedef {import('../../../server/worker/force/window.js').ForceLeftover} ForceLeftover
 * @typedef {{ root_dir: string, name: string }} ForceRoot
 */

/**
 * @typedef {Object} ForceWindowDeps
 * @property {(type: string, payload: Record<string, unknown>, root_dir: string) => Promise<any>} send -
 * Sends to one repository and adopts the queue a reply carries.
 * @property {() => ForceRoot[]} roots - The repositories this tab shows.
 * @property {(button: HTMLElement) => string} rootOf - The repository a row
 * belongs to.
 */

/** @type {Readonly<Record<string, string>>} */
const RUN_WORDS = Object.freeze({
  verify: '검증',
  deploy: '배포',
  job: '일회성 작업'
});

/**
 * The `⋯` of a row, or of the 대기 레인 head when it is given no subject.
 *
 * @param {ForceSubject|null} subject
 * @returns {import('lit-html').TemplateResult}
 */
export function forceButton(subject) {
  return html`<button
    type="button"
    class="op-btn op-btn--icon worker-force__open"
    data-force-kind=${subject?.kind ?? ''}
    data-force-id=${subject
      ? 'bead_id' in subject
        ? subject.bead_id
        : 'operation_id' in subject
          ? subject.operation_id
          : ''
      : ''}
    title="강제 조작"
    aria-label="강제 조작"
  >
    ⋯
  </button>`;
}

/**
 * @param {HTMLElement} button
 * @returns {ForceSubject|null}
 */
function subjectOf(button) {
  const { forceKind, forceId = '' } = button.dataset;
  return forceKind === 'bead'
    ? { kind: 'bead', bead_id: forceId }
    : forceKind === 'repo_operation'
      ? { kind: 'repo_operation', operation_id: forceId }
      : null;
}

/**
 * Open the window from every `⋯` under a tab. The listener stands before the
 * rows' own, whose click would open the Bead behind the window.
 *
 * @param {HTMLElement} mount
 * @param {ForceWindowDeps} deps
 */
export function bindForceWindow(mount, deps) {
  mount.addEventListener(
    'click',
    (event) => {
      const button =
        event.target instanceof Element
          ? /** @type {HTMLElement|null} */ (
              event.target.closest('.worker-force__open')
            )
          : null;
      if (!button) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      openForceWindow(button, subjectOf(button), deps);
    },
    true
  );
}

/**
 * @param {ForceSubject} subject
 * @returns {string}
 */
function subjectName(subject) {
  return subject.kind === 'bead'
    ? subject.bead_id
    : subject.kind === 'repo_operation'
      ? `저장소 작업 ${subject.operation_id.slice(0, 8)}`
      : `공급자 보류 ${subject.runner}`;
}

/**
 * What a request stands behind, in words.
 *
 * @param {ForceOption} option
 */
function runName(option) {
  const [run] = option.live;
  return [RUN_WORDS[run.kind] ?? run.kind, run.bead_ids.join(', ')]
    .filter(Boolean)
    .join(' · ');
}

/**
 * @param {HTMLElement} opener
 * @param {ForceSubject|null} subject - Null opens the targets with no row.
 * @param {ForceWindowDeps} deps
 */
export function openForceWindow(opener, subject, deps) {
  const roots = deps.roots();
  const from_row = subject !== null;
  /** @type {{ root_dir: string, subject: ForceSubject }|null} */
  let picked = subject ? { root_dir: deps.rootOf(opener), subject } : null;
  /** @type {{ root: ForceRoot, leftovers: ForceLeftover[], error: string }[]} */
  let groups = [];
  /** @type {ForceOption[]} */
  let options = [];
  /** @type {ForceOption|null} */
  let chosen = null;
  let revision = 0;
  let reason = '';
  let interrupt = false;
  let loading = true;
  let error = '';
  let find_id = '';
  let find_root = roots[0]?.root_dir ?? '';
  // An answer that comes after the person went on to another target is not
  // about what the window shows.
  let turn = 0;

  const dialog = document.createElement('dialog');
  dialog.className = 'op-dialog force-window';
  dialog.setAttribute('aria-label', '강제 조작');

  function close() {
    turn += 1;
    if (typeof dialog.close === 'function' && dialog.open) {
      dialog.close();
    }
    dialog.remove();
  }

  async function loadOptions() {
    const { root_dir, subject: wanted } =
      /** @type {NonNullable<typeof picked>} */ (picked);
    const mine = (turn += 1);
    options = [];
    chosen = null;
    reason = '';
    interrupt = false;
    error = '';
    loading = true;
    draw();
    try {
      const reply = await deps.send(
        'list-worker-force-targets',
        { subject: wanted },
        root_dir
      );
      if (mine !== turn) {
        return;
      }
      options = reply.options;
      revision = reply.revision;
    } catch (err) {
      if (mine !== turn) {
        return;
      }
      error = errorText(err) || '조작 목록을 읽지 못했습니다';
    }
    loading = false;
    draw();
  }

  async function loadLeftovers() {
    const mine = (turn += 1);
    picked = null;
    error = '';
    loading = true;
    draw();
    const read = await Promise.all(
      roots.map(async (root) => {
        try {
          const reply = await deps.send(
            'list-worker-force-targets',
            {},
            root.root_dir
          );
          return { root, leftovers: reply.leftovers, error: '' };
        } catch (err) {
          return {
            root,
            leftovers: [],
            error: errorText(err) || '목록을 읽지 못했습니다'
          };
        }
      })
    );
    if (mine !== turn) {
      return;
    }
    groups = read;
    loading = false;
    draw();
  }

  /**
   * @param {string} root_dir
   * @param {ForceSubject} next
   */
  function pick(root_dir, next) {
    picked = { root_dir, subject: next };
    void loadOptions();
  }

  function confirm() {
    if (!chosen || !picked) {
      return;
    }
    const [run] = chosen.live;
    const ends = interrupt && run;
    const payload = {
      request_id: forceRequestId(),
      target: chosen.target,
      action: chosen.action,
      actor: { kind: 'click' },
      ...(reason.trim() ? { reason: reason.trim() } : {}),
      ...(chosen.pin || ends
        ? {
            pin: {
              ...chosen.pin,
              ...(ends
                ? {
                    operation_id: run.operation_id,
                    generation: run.generation
                  }
                : {})
            }
          }
        : {}),
      ...(ends ? { interrupt: true } : {}),
      ...(chosen.seen ? { seen: chosen.seen } : {}),
      expected_revision: revision
    };
    const { root_dir } = picked;
    close();
    // The result line reports a failure too; nothing is left to say here.
    void actingAs(opener, () =>
      deps.send('worker-force', payload, root_dir)
    ).catch(() => {});
  }

  function leftoversTemplate() {
    const total = groups.reduce(
      (sum, group) => sum + group.leftovers.length,
      0
    );
    return html`<h2>강제 조작 · 기록만 남은 대상</h2>
      ${loading
        ? html`<p class="defer-dialog__loading">불러오는 중…</p>`
        : total === 0
          ? html`<p class="defer-dialog__none">
              카드 없이 남은 기록이 없습니다.
            </p>`
          : ''}
      ${groups.map(
        ({ root, leftovers, error: failed }) => html`
          ${roots.length > 1 && (leftovers.length > 0 || failed)
            ? html`<p class="defer-dialog__note">${root.name}</p>`
            : ''}
          ${failed
            ? html`<p class="defer-dialog__error" role="alert">${failed}</p>`
            : ''}
          <ul class="defer-dialog__edges">
            ${leftovers.map(
              (item) =>
                html`<li class="defer-dialog__edge">
                  <button
                    type="button"
                    class="op-btn force-window__target"
                    data-root-dir=${root.root_dir}
                    @click=${() => pick(root.root_dir, item.subject)}
                  >
                    ${item.title}
                  </button>
                  <span class="defer-dialog__edge-title">${item.detail}</span>
                </li>`
            )}
          </ul>
        `
      )}
      <form
        class="op-dialog__actions force-window__find"
        @submit=${(/** @type {Event} */ event) => {
          event.preventDefault();
          if (find_id.trim()) {
            pick(find_root, { kind: 'bead', bead_id: find_id.trim() });
          }
        }}
      >
        ${roots.length > 1
          ? html`<select
              class="ui-select"
              aria-label="저장소"
              @change=${(/** @type {Event} */ event) => {
                find_root = /** @type {HTMLSelectElement} */ (event.target)
                  .value;
              }}
            >
              ${roots.map(
                (root) =>
                  html`<option
                    value=${root.root_dir}
                    ?selected=${root.root_dir === find_root}
                  >
                    ${root.name}
                  </option>`
              )}
            </select>`
          : ''}
        <input
          type="text"
          class="ui-input"
          placeholder="Bead ID"
          aria-label="Bead ID로 찾기"
          .value=${live(find_id)}
          @input=${(/** @type {Event} */ event) => {
            find_id = /** @type {HTMLInputElement} */ (event.target).value;
          }}
        />
        <button type="submit" class="op-btn">찾기</button>
        <button
          type="button"
          class="op-btn force-window__cancel"
          @click=${close}
        >
          닫기
        </button>
      </form>`;
  }

  /** @param {ForceSubject} about */
  function optionsTemplate(about) {
    return html`<h2>강제 조작 · ${subjectName(about)}</h2>
      ${loading
        ? html`<p class="defer-dialog__loading">불러오는 중…</p>`
        : !error && options.length === 0
          ? html`<p class="defer-dialog__none">
              Worker에 남은 기록이 없어 강제할 조작이 없습니다.
            </p>`
          : ''}
      <ul class="defer-dialog__edges" role="radiogroup" aria-label="조작">
        ${options.map(
          (option) =>
            html`<li>
              <label class="defer-dialog__edge">
                <input
                  type="radio"
                  name="force-window-action"
                  value=${`${option.target.kind}.${option.action}`}
                  .checked=${live(option === chosen)}
                  @change=${() => {
                    chosen = option;
                    interrupt = false;
                    draw();
                  }}
                />
                ${option.label}
                <span class="defer-dialog__edge-title">${option.about}</span>
              </label>
            </li>`
        )}
      </ul>
      ${chosen
        ? html`<p class="defer-dialog__note force-window__description">
              ${chosen.description}
            </p>
            <label class="defer-dialog__reason">
              사유 (선택)
              <input
                type="text"
                class="ui-input force-window__reason"
                maxlength="500"
                .value=${live(reason)}
                @input=${(/** @type {Event} */ event) => {
                  reason = /** @type {HTMLInputElement} */ (event.target).value;
                }}
              />
            </label>
            ${chosen.live.length > 0
              ? html`<label class="defer-dialog__edge force-window__interrupt">
                  <input
                    type="checkbox"
                    .checked=${live(interrupt)}
                    @change=${(/** @type {Event} */ event) => {
                      interrupt = /** @type {HTMLInputElement} */ (event.target)
                        .checked;
                    }}
                  />
                  실행 중인 작업을 끝내고 진행
                  <span class="defer-dialog__edge-title"
                    >${runName(chosen)} · 고르지 않으면 끝난 뒤 실행합니다</span
                  >
                </label>`
              : ''}`
        : ''}
      ${error
        ? html`<p class="defer-dialog__error" role="alert">${error}</p>`
        : ''}
      <div class="op-dialog__actions defer-dialog__actions">
        ${from_row
          ? ''
          : html`<button
              type="button"
              class="op-btn"
              @click=${() => void loadLeftovers()}
            >
              목록으로
            </button>`}
        <button
          type="button"
          class="op-btn force-window__cancel"
          @click=${close}
        >
          취소
        </button>
        <button
          type="button"
          class="op-btn op-btn--warn force-window__confirm"
          ?disabled=${chosen === null}
          @click=${confirm}
        >
          확인
        </button>
      </div>`;
  }

  function draw() {
    render(
      picked ? optionsTemplate(picked.subject) : leftoversTemplate(),
      dialog
    );
  }

  dialog.addEventListener('cancel', (event) => {
    event.preventDefault();
    close();
  });
  draw();
  document.body.append(dialog);
  if (typeof dialog.showModal === 'function') {
    dialog.showModal();
  } else {
    dialog.setAttribute('open', '');
  }
  void (picked ? loadOptions() : loadLeftovers());
}
