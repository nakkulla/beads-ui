import { html } from 'lit-html';
import { defaultExternalWaitConfirm } from './external-wait-action.js';
import { HANDOFF_EFFECT } from './tile-resolve.js';

/** @type {HTMLElement|null} */
let open_menu = null;

/** @param {HTMLElement} menu */
function trigger(menu) {
  return /** @type {HTMLButtonElement} */ (
    menu.querySelector('[aria-haspopup="menu"]')
  );
}

/** @param {HTMLElement} menu */
function items(menu) {
  return Array.from(
    /** @type {NodeListOf<HTMLButtonElement>} */ (
      menu.querySelectorAll('[role="menuitem"]:enabled')
    )
  );
}

/**
 * A click on another control already moved the focus there, so only a click
 * that left it in the menu gives it back to the `⋯` button.
 *
 * @param {MouseEvent} event
 */
function outside(event) {
  if (!open_menu || open_menu.contains(/** @type {Node} */ (event.target))) {
    return;
  }
  const active = document.activeElement;
  closeMenu(active === document.body || open_menu.contains(active));
}

/** @param {boolean} [restore] */
function closeMenu(restore = true) {
  if (!open_menu) {
    return;
  }
  const button = trigger(open_menu);
  button.setAttribute('aria-expanded', 'false');
  /** @type {HTMLElement} */ (button.nextElementSibling).hidden = true;
  document.removeEventListener('click', outside, true);
  open_menu = null;
  if (restore) {
    button.focus({ preventScroll: true });
  }
}

/**
 * @param {HTMLElement} menu
 * @param {number} [position]
 */
function openMenu(menu, position = 0) {
  closeMenu(false);
  open_menu = menu;
  const button = trigger(menu);
  button.setAttribute('aria-expanded', 'true');
  /** @type {HTMLElement} */ (button.nextElementSibling).hidden = false;
  document.addEventListener('click', outside, true);
  const choices = items(menu);
  (choices.at(position) || choices[0] || button).focus();
}

/** @param {MouseEvent} event */
function toggle(event) {
  event.stopPropagation();
  const menu = /** @type {HTMLElement} */ (event.currentTarget)?.parentElement;
  if (menu === open_menu) {
    closeMenu();
  } else if (menu) {
    openMenu(menu);
  }
}

/** @param {KeyboardEvent} event */
function navigate(event) {
  const menu = /** @type {HTMLElement} */ (event.currentTarget);
  const button = /** @type {HTMLButtonElement} */ (event.target);
  const key = event.key;
  if (key === 'Tab') {
    closeMenu();
    return;
  }
  if (
    ![' ', 'Enter', 'Escape', 'ArrowDown', 'ArrowUp', 'Home', 'End'].includes(
      key
    )
  ) {
    return;
  }
  event.preventDefault();
  event.stopPropagation();
  if (key === 'Escape') {
    closeMenu();
    return;
  }
  if (key === 'Enter' || key === ' ') {
    button.click();
    return;
  }
  const choices = items(menu);
  const index = choices.indexOf(button);
  const next =
    key === 'Home'
      ? 0
      : key === 'End'
        ? -1
        : key === 'ArrowUp'
          ? Math.max(0, index) - 1
          : (index + 1) % choices.length;
  openMenu(menu, next);
}

/**
 * Lit can reuse a tile for another Bead when the lane order changes.
 *
 * @param {HTMLElement} root
 * @param {()=>void} draw
 */
export function renderWithMenu(root, draw) {
  if (!open_menu || !root.contains(open_menu)) {
    draw();
    return;
  }
  const key = open_menu.dataset.menuKey;
  const position = items(open_menu).findIndex(
    (button) => button === document.activeElement
  );
  closeMenu(false);
  draw();
  const menu = Array.from(root.querySelectorAll('.worker-actions')).find(
    (node) => node.getAttribute('data-menu-key') === key
  );
  if (menu instanceof HTMLElement) {
    openMenu(menu, Math.max(0, position));
  }
}

/**
 * @param {string} op
 * @param {boolean} automatic
 * @param {(message:string)=>boolean} [confirmFn]
 */
export function confirmHandoff(
  op,
  automatic,
  confirmFn = defaultExternalWaitConfirm
) {
  if (!automatic && op !== 'session-worker-handoff') {
    return true;
  }
  return confirmFn(
    (automatic ? '자동 실행으로 전환' : 'Worker에 넘기기') +
      ' · ' +
      HANDOFF_EFFECT +
      '. 진행할까요?'
  );
}

/**
 * @param {{id?:string,bead_id?:string,root_dir?:string,other_actions?:import('./tile-resolve.js').OtherAction[]}} item
 * @param {'rtile'|'worker-mini'} prefix
 */
export function otherActionsMenu(item, prefix) {
  const actions = item.other_actions;
  if (!actions?.length) {
    return '';
  }
  const id = item.id || item.bead_id;
  // A row keeps its 강제 조작 `⋯` in the same place, so this one is named.
  const mini = prefix === 'worker-mini';
  return html`<span
    class="worker-actions"
    data-menu-key=${JSON.stringify([item.root_dir, id, actions[0].attempt_id])}
    @keydown=${navigate}
  >
    <button
      type="button"
      class="op-btn ${mini ? '' : 'op-btn--icon '}worker-actions__open"
      aria-label="다른 작업"
      title="다른 작업"
      aria-haspopup="menu"
      aria-expanded="false"
      @click=${toggle}
    >
      ${mini ? '⋯ 다른 작업' : '⋯'}
    </button>
    <span
      role="menu"
      aria-label="작업 선택"
      hidden
      @click=${(/** @type {MouseEvent} */ event) => {
        if (/** @type {Element} */ (event.target).closest('button')) {
          closeMenu();
        } else {
          event.stopPropagation();
        }
      }}
    >
      ${actions.map(
        (action) =>
          html`<span role="none">
            <button
              type="button"
              class="op-btn ${prefix}__${action.button}"
              role="menuitem"
              tabindex="-1"
              aria-label=${action.label}
              aria-description=${action.title}
              title=${action.title}
              ?disabled=${!action.enabled}
              data-bead-id=${id}
              data-attempt-id=${action.attempt_id || ''}
              data-handoff-op=${action.op}
              data-handoff-exec=${action.exec || ''}
              ?data-handoff-account=${action.account === true}
            >
              ${action.label}</button
            ><span>${action.title}</span></span
          >`
      )}
    </span></span
  >`;
}
