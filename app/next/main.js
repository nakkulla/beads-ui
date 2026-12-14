import { bootstrap } from '../main.js';
import { parseHash, parseView } from '../router.js';
import { issueHashFor } from '../utils/issue-url.js';
import { createWsClient } from '../ws.js';
import { bindControls } from './controls.js';
import './styles.css';
import { previewSend } from './transport.js';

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
  return location.hash && parseView(location.hash) === 'worker'
    ? 'worker'
    : 'monitor';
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
  /** @type {string|null} */
  let unconfirmed = null;

  /** @param {string} id */
  function requestWorkspace(id) {
    pending.hidden = false;
    unconfirmed = id;
    element('#preview-confirm').textContent = id + ' 열기';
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
      location.hash = issueHashFor(view(), unconfirmed);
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
    if (id && history.state?.workspace && history.state.workspace !== owner) {
      // History may point to the same issue ID in a previously selected repo.
      requestWorkspace(id);
      id = null;
    }
    const hash = id ? issueHashFor(current, id) : '#/' + current;
    if (location.hash !== hash || (id && owner)) {
      history.replaceState(id && owner ? { workspace: owner } : null, '', hash);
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
    more.hidden = layout() === 'detail';
    // A different document may have a different saved workspace.
    const unique =
      owner &&
      workspace?.available.length === 1 &&
      workspace.available[0].path === owner;
    back.setAttribute('href', unique && id ? '/' + hash : '/#/' + current);
  }
  sync();
  window.addEventListener('hashchange', sync);
  window.addEventListener('popstate', sync);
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
  bootstrap(root, {
    client,
    ready(readState) {
      getState = readState;
      if (!requested || view() !== requested_view || issue()) {
        return;
      }
      const state = readState();
      const visible = state.workspace.available.filter(
        (item) => !state.workspace.hidden.includes(item.path)
      );
      if (
        visible.length === 1 &&
        visible[0].path === state.workspace.current?.path
      ) {
        location.hash = issueHashFor(view(), requested);
      } else {
        requestWorkspace(requested);
      }
    }
  });
  bindControls(root, notice, element('#preview-lanes'));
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
