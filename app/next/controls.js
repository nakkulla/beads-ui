import { READ_ONLY } from './transport.js';

// Shared views decide which operations exist and when they are available.
// Intercept everything except known navigation, disclosure, copy and filters.
// Network permissions are enforced independently in transport.js.
const LOCAL = [
  '[data-preview-layout]',
  '[data-preview-lane]',
  '#preview-work',
  '.new-issue__close',
  '#btn-cancel',
  '#preview-more',
  '#preview-confirm',
  '#preview-cancel',
  '#preview-filters',
  '#display-settings-btn',
  '.mon2-deck__gear',
  '.mon2-deck [data-act="fold"]',
  '.mon2-deck [data-act="previous"]',
  '.mon2-deck [data-act="next"]',
  '.mon2-deck [data-act="attention"]',
  '.mon2-deck [data-act="browse"]',
  '.mon2-deck [data-act="favorite"]',
  '.mon2-deck [data-act="settings"]',
  '.mon2-deck [data-act="open-settings"]',
  '.mon2-deck [data-act="usage"]',
  '.mon2-deck [data-act="clear-focus"]',
  '.mon2-deck__filters button',
  '.mon2-deck__search',
  '.settings-dialog__close',
  '.settings-dialog__tab',
  '#settings-dialog [data-target-mode]',
  '#settings-dialog [data-target-repo]',
  '#settings-dialog [data-bulk-repo]',
  '#settings-dialog [data-bulk-all]',
  '#settings-dialog [data-execution-subtab]',
  '#settings-dialog [data-open-active-account]',
  '#settings-dialog [data-quick-detail]',
  '#settings-dialog [data-seam="repo-ops-open"]',
  '#settings-dialog [data-seam="system-prompt-toggle"]',
  '#compare-root button',
  '#compare-root input',
  '#compare-root select',
  '.adr-filter',
  '.adr-search',
  '.adr-sort',
  '.adr-bead',
  '.adr-doc--link',
  '.maintenance-report__header button',
  '.maintenance-report__status button',
  '.maintenance-schedule__status + button',
  '#theme-switch',
  '#help-btn',
  '.workspace-picker__select',
  '.worker-pane__toggle',
  '.worker-wait__area-toggle',
  '.mon2-sec__toggle',
  '.mon2-deck__worker',
  '.mon2-sec__worker',
  '.worker-sort',
  '.worker-filter input',
  '.worker-filter__chip',
  '.mon-filter__group',
  '.worker-sort-chain__dir',
  '.worker-sort-chain__key',
  '.issue-search__input',
  '.issue-search__notice button',
  '.channel-feedback button',
  '.mv__status button',
  '.repo-ops-script-viewer__status button',
  '[data-seam="comments-error"] button',
  '.issue-search__row',
  '.judgement-chip:not(.judgement-chip--bound)',
  'button[type="button"][data-review-selection]',
  'dialog.review-selections button[type="button"][data-review-selection-close]',
  '.worker-dep__open',
  '[data-external-open]',
  '.wait-summary .worker-kpi__chip',
  '.wait-summary__item',
  '.ctl-chip--from',
  '.ctl-chip--sref',
  '.seg--doc',
  '[data-help-anchor]',
  '.rtile__failure-badge',
  '.rtile__session',
  '.rtile__attempt-copy',
  '.interactive-session-badge',
  '.sv button',
  '.help-dialog__close',
  '.mv__close',
  '#fatal-error-close',
  '.detail-overlay__close',
  '.detail-overlay__id',
  '.detail-art__path',
  '.detail-art__op',
  '.detail-dep__link',
  '.detail-report__head',
  '.detail-timeline__more',
  '.detail-history-read',
  '.detail-session',
  '.detail-session__leg',
  '.detail-session__usage-toggle',
  '.detail-session__resume-cmd',
  '.detail-prompt__toggle',
  '.detail-external-wait__fold-btn',
  '.detail-external-wait__log',
  '.mon2-deck__repo-ops',
  '.worker-repo-strip',
  '.worker-repo-drawer__close',
  '.worker-repo-ops__vd-cmd--link',
  '[data-seam="repo-ops-more"]',
  '.merge-live__open',
  '[data-log-id]',
  '.repo-ops-script-viewer__close',
  '.repo-ops-log-viewer__reload',
  '.repo-ops-log-viewer__copy'
].join(',');
const CONTROL = 'button, input, select, textarea';
const PANES = '.worker-lanes > .worker-pane';

/**
 * @param {HTMLElement} root
 * @param {HTMLElement} notice
 * @param {HTMLElement} strip
 */
export function bindControls(root, notice, strip) {
  const html = document.documentElement;
  let working = false;
  const lanes = ['candidate', 'queue', 'running', 'pr_wait', 'done'];
  const buttons = lanes.map((lane) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.dataset.previewLane = lane;
    button.className = 'op-btn';
    button.addEventListener('click', () => select(lane));
    strip.append(button);
    return button;
  });
  /** @param {string} lane */
  function pane(lane) {
    return root.querySelector(
      '.route:not([hidden]) ' + PANES + '[data-lane="' + lane + '"]'
    );
  }
  /** @param {string} lane */
  function select(lane) {
    html.dataset.lane = lane;
    localStorage.setItem('lane', lane);
    const toggle = pane(lane)?.querySelector(
      '.worker-pane__toggle[aria-expanded="false"]'
    );
    if (toggle instanceof HTMLButtonElement) {
      toggle.click();
    }
    updateLanes();
  }
  function updateLanes() {
    for (const [index, lane] of lanes.entries()) {
      const section = pane(lane);
      const name = section?.querySelector('.worker-pane__title')?.textContent;
      const count = section?.querySelector('.worker-pane__count')?.textContent;
      const button = buttons[index];
      const label = name + ' ' + count;
      if (name && count && button.textContent !== label) {
        button.textContent = label;
      }
      const selected = html.dataset.lane === lane;
      button.setAttribute('aria-pressed', String(selected));
      section?.toggleAttribute('data-selected', selected);
    }
  }
  const saved = localStorage.getItem('lane');
  html.dataset.lane = saved && lanes.includes(saved) ? saved : 'running';
  document.getElementById('preview-filters')?.addEventListener('click', () => {
    select('candidate');
    const first = pane('candidate')?.querySelector(
      '.worker-filter input, .worker-filter__chip, .mon-filter__group'
    );
    if (first instanceof HTMLElement) {
      first.focus();
    }
  });
  root.addEventListener('worker-card-reveal', (event) => {
    const target = event.target;
    const lane =
      target instanceof Element
        ? target.closest(PANES)?.getAttribute('data-lane')
        : null;
    if (lane && lanes.includes(lane)) {
      select(lane);
    }
  });

  /** @param {HTMLElement} control */
  function describe(control) {
    if (working || control.matches(LOCAL)) {
      if (control.hasAttribute('data-preview-blocked')) {
        delete control.dataset.previewBlocked;
        if (control.hasAttribute('data-preview-inert')) {
          delete control.dataset.previewInert;
          control.inert = false;
        }
        if (control.hasAttribute('data-preview-aria')) {
          delete control.dataset.previewAria;
          control.removeAttribute('aria-disabled');
        }
        if (control.title.startsWith(READ_ONLY)) {
          control.title = control.title.slice(READ_ONLY.length).trimStart();
        }
      }
      return;
    }
    control.dataset.previewBlocked = '';
    // Keep the live disabled state under the view's control. It may have
    // changed while the comparison lock was in place.
    if (!(control instanceof HTMLButtonElement) && !control.inert) {
      control.inert = true;
      control.dataset.previewInert = '';
    }
    if (!control.hasAttribute('aria-disabled')) {
      control.setAttribute('aria-disabled', 'true');
      control.dataset.previewAria = '';
    }
    if (!control.title.startsWith(READ_ONLY)) {
      control.title = [READ_ONLY, control.title].filter(Boolean).join('\n');
    }
  }
  /** @param {Element} node */
  function describeInside(node) {
    if (node instanceof HTMLElement && node.matches(CONTROL)) {
      describe(node);
    }
    for (const child of Array.from(node.querySelectorAll(CONTROL))) {
      if (child instanceof HTMLElement) {
        describe(child);
      }
    }
  }
  describeInside(document.body);
  updateLanes();
  const observer = new MutationObserver((records) => {
    let counts = false;
    for (const record of records) {
      if (record.type === 'childList') {
        for (const node of Array.from(record.addedNodes)) {
          if (node instanceof Element) {
            describeInside(node);
          }
        }
        counts = true;
      } else if (
        record.type === 'attributes' &&
        record.target instanceof HTMLElement
      ) {
        if (record.target.matches(CONTROL)) {
          describe(record.target);
        } else if (record.target.matches('.route')) {
          counts = true;
        }
      } else if (record.target.parentElement?.matches('.worker-pane__count')) {
        counts = true;
      }
    }
    if (counts) {
      updateLanes();
    }
  });
  observer.observe(document.body, {
    subtree: true,
    childList: true,
    characterData: true,
    attributes: true,
    attributeFilter: ['hidden', 'title', 'class', 'disabled']
  });

  /** @param {Event} event */
  function protect(event) {
    const target = event.target;
    if (working || !(target instanceof Element)) {
      return;
    }
    const control = target.closest(CONTROL);
    if (
      event.type === 'submit' ||
      event.type === 'dragstart' ||
      event.type === 'drop' ||
      (control && !control.matches(LOCAL))
    ) {
      event.preventDefault();
      event.stopImmediatePropagation();
      notice.textContent = READ_ONLY;
    }
  }
  for (const type of [
    'click',
    'change',
    'input',
    'beforeinput',
    'submit',
    'dragstart',
    'drop'
  ]) {
    document.addEventListener(type, protect, true);
  }
  window.addEventListener('pagehide', () => observer.disconnect(), {
    once: true
  });
  /** @param {boolean} enabled */
  return (enabled) => {
    working = enabled;
    describeInside(document.body);
  };
}
