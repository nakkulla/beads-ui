import { bootstrap } from '../main.js';
import { parseHash, parseView } from '../router.js';
import { issueHashFor } from '../utils/issue-url.js';
import { createWsClient } from '../ws.js';
import { bindControls } from './controls.js';
import './styles.css';
import { previewSend } from './transport.js';
import { createWorkMode } from './work-mode.js';

/** @param {string} selector */
function element(selector) {
  const node = document.querySelector(selector);
  if (!(node instanceof HTMLElement)) {
    throw new Error('Missing preview element ' + selector);
  }
  return node;
}

function layout() {
  return new URLSearchParams(location.search).get('layout') === 'detail'
    ? 'detail'
    : 'compact';
}

function view() {
  return location.hash ? parseView(location.hash) : 'monitor';
}

/** Keep only issue links that the existing router can represent. */
function issue() {
  try {
    const id = parseHash(location.hash);
    return id && /^[\w.-]+$/.test(id) ? id : null;
  } catch {
    return null;
  }
}

/** @param {import('../state.js').WorkspaceState|undefined} workspace */
function onlyVisibleWorkspace(workspace) {
  if (!workspace?.current) {
    return false;
  }
  const visible = workspace.available.filter(
    (item) => !workspace.hidden.includes(item.path)
  );
  return visible.length === 1 && visible[0].path === workspace.current.path;
}

function start() {
  const root = element('#preview-app');
  const html = document.documentElement;
  const more = element('#preview-more');
  const pending = element('#preview-pending');
  const back = element('#preview-back');
  const notice = element('#preview-notice');
  const requested = issue();
  const requested_view = view();
  /** @type {(() => import('../state.js').AppState)|undefined} */
  let getState;
  /** @type {((id: string) => void)|undefined} */
  let selectIssue;
  /** @type {((root: string) => Promise<boolean>)|undefined} */
  let changeWorkspace;
  let navigation = 0;
  /** @type {string|null} */
  let unconfirmed = null;

  /** @param {string} id */
  function requestWorkspace(id) {
    pending.hidden = false;
    unconfirmed = id;
    element('#preview-confirm').textContent = id + ' 열기';
  }

  /**
   * Cards and confirmed selections already have a workspace. Bind it to
   * this exact history entry before the router opens the detail.
   *
   * @param {string} id
   */
  function gotoIssue(id) {
    if (
      getState?.().selected_id &&
      getState().selected_id !== id &&
      !work.canLeave()
    ) {
      return;
    }
    const owner = getState?.().workspace.current?.path;
    if (!owner || !selectIssue) {
      requestWorkspace(id);
      return;
    }
    const hash = issueHashFor(view(), id);
    if (location.hash !== hash || history.state?.workspace !== owner) {
      history.pushState(
        { workspace: owner, issue: id, fromPreview: true },
        '',
        hash
      );
    }
    sync();
    selectIssue(id);
  }
  element('#preview-confirm').addEventListener('click', () => {
    const picker = document.querySelector('.workspace-picker__select');
    if (
      unconfirmed &&
      picker instanceof HTMLSelectElement &&
      !picker.disabled &&
      picker.value &&
      picker.value === getState?.().workspace.current?.path
    ) {
      gotoIssue(unconfirmed);
    }
  });
  element('#preview-cancel').addEventListener('click', () => {
    unconfirmed = null;
    pending.hidden = true;
  });
  // Resolve the workspace before restoring an issue with a non-global ID.
  history.replaceState(
    null,
    '',
    '/next/?layout=' + layout() + '#/' + requested_view
  );

  function sync() {
    const current = view();
    let id = issue();
    const workspace = getState?.().workspace;
    const owner = workspace?.current?.path;
    const target = history.state;
    const identified = target?.workspace
      ? target.workspace === owner && target.issue === id
      : onlyVisibleWorkspace(workspace);
    if (id && !identified) {
      // A pasted hash has no owner. An old entry can name a different repo.
      requestWorkspace(id);
      id = null;
    }
    const hash = id ? issueHashFor(current, id) : '#/' + current;
    if (location.hash !== hash || owner) {
      history.replaceState(
        owner
          ? {
              workspace: owner,
              issue: id,
              fromPreview: !!id && target?.fromPreview === true
            }
          : null,
        '',
        hash
      );
    }
    if (id) {
      pending.hidden = true;
      unconfirmed = null;
    }
    html.dataset.layout = layout();
    for (const button of Array.from(
      document.querySelectorAll('[data-preview-layout]')
    )) {
      button.setAttribute(
        'aria-pressed',
        String(button.getAttribute('data-preview-layout') === layout())
      );
    }
    for (const link of Array.from(
      document.querySelectorAll('[data-preview-view]')
    )) {
      if (link.getAttribute('data-preview-view') === current) {
        link.setAttribute('aria-current', 'page');
      } else {
        link.removeAttribute('aria-current');
      }
    }
    const board = current === 'monitor' || current === 'worker';
    more.hidden = !board || layout() === 'detail';
    element('#preview-lanes').hidden = !board;
    element('#preview-filters').hidden = !board;
    element('.preview-layout').hidden = !board;
    // A different document may have a different saved workspace.
    const unique =
      owner &&
      workspace?.available.length === 1 &&
      workspace.available[0].path === owner;
    back.setAttribute('href', unique && id ? '/' + hash : '/#/' + current);
  }
  sync();
  window.addEventListener('hashchange', sync);
  window.addEventListener('popstate', () => {
    const token = ++navigation;
    const state = history.state;
    const workspace = getState?.().workspace;
    const id = issue();
    const owner = state?.workspace;
    if (
      !changeWorkspace ||
      !owner ||
      state.issue !== id ||
      workspace?.current?.path === owner ||
      !workspace?.available.some((item) => item.path === owner) ||
      workspace.hidden.includes(owner)
    ) {
      sync();
      return;
    }
    // The shared hash router runs synchronously. Hide the issue until this
    // history entry's workspace is confirmed, including identical issue IDs.
    const destination = location.href;
    history.replaceState(null, '', '#/' + view());
    const waiting = location.href;
    sync();
    void changeWorkspace(owner)
      .catch(() => false)
      .then((ok) => {
        if (navigation !== token || location.href !== waiting) {
          return;
        }
        if (!ok || getState?.().workspace.current?.path !== owner) {
          if (id) {
            requestWorkspace(id);
          }
          return;
        }
        history.replaceState(state, '', destination);
        sync();
        if (id) {
          selectIssue?.(id);
        }
      });
  });
  const menus = document.querySelectorAll('details.preview-menu');
  document.addEventListener('click', (event) => {
    for (const menu of Array.from(menus)) {
      if (
        event.target instanceof Element &&
        (!menu.contains(event.target) || event.target.closest('a,button'))
      ) {
        menu.removeAttribute('open');
      }
    }
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      for (const menu of Array.from(menus)) {
        if (menu.hasAttribute('open')) {
          menu.removeAttribute('open');
          menu.querySelector('summary')?.focus();
        }
      }
    }
  });
  window.addEventListener('pageshow', (event) => {
    if (event.persisted) {
      location.reload();
    }
  });
  for (const button of Array.from(
    document.querySelectorAll('[data-preview-layout]')
  )) {
    button.addEventListener('click', () => {
      const next = button.getAttribute('data-preview-layout');
      if (next !== layout()) {
        history.pushState(
          history.state,
          '',
          '/next/?layout=' + next + location.hash
        );
        sync();
      }
    });
  }
  /** @param {boolean} expanded */
  function reveal(expanded) {
    html.toggleAttribute('data-reveal', expanded);
    more.setAttribute('aria-expanded', String(expanded));
    more.textContent = '관계·실행 정보 ' + (expanded ? '접기' : '펼치기');
  }
  reveal(localStorage.getItem('reveal') === 'true');
  more.addEventListener('click', () => {
    const expanded = !html.hasAttribute('data-reveal');
    reveal(expanded);
    localStorage.setItem('reveal', String(expanded));
  });

  const socket = createWsClient();
  const client = { ...socket, send: previewSend(socket.send) };
  const work = createWorkMode(
    client,
    /** @type {HTMLButtonElement} */ (element('#preview-work')),
    element('.preview-mode'),
    notice,
    bindControls(root, notice, element('#preview-lanes')),
    () => pending.hidden
  );
  back.addEventListener('click', (event) => {
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
      return;
    }
    sync();
    if (!work.canLeave(true)) {
      event.preventDefault();
    }
  });
  for (const link of Array.from(
    document.querySelectorAll('[data-preview-view]')
  )) {
    link.addEventListener('click', (event) => {
      if (link.getAttribute('href') !== location.hash && !work.canLeave()) {
        event.preventDefault();
      }
    });
  }
  bootstrap(root, {
    client,
    work,
    gotoIssue,
    requestWorkspace,
    closeIssue() {
      if (!work.canLeave()) {
        return true;
      }
      if (history.state?.fromPreview) {
        history.back();
        return true;
      }
      return false;
    },
    ready(readState, select, change) {
      getState = readState;
      selectIssue = select;
      changeWorkspace = change;
      sync();
      if (!requested || unconfirmed || view() !== requested_view || issue()) {
        return;
      }
      if (onlyVisibleWorkspace(readState().workspace)) {
        gotoIssue(requested);
      } else {
        requestWorkspace(requested);
      }
    }
  });
  root.hidden = false;
  element('.preview-header').hidden = false;
  element('#preview-fallback').hidden = true;
}

if (
  getComputedStyle(document.documentElement)
    .getPropertyValue('--preview-ready')
    .trim() === '1'
) {
  start();
}
