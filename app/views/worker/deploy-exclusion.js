/** @import {DeployCard, DeployTarget} from '../../../server/worker/deploy-exclusion.js' */
import { html, render } from 'lit-html';
import { showAction } from '../../data/action-feedback.js';
import { showToast } from '../../utils/toast.js';

const LABEL = { cancel: '배포 대기 취소', 'skip-deploy': '배포 생략 후 정리' };
/** @type {Set<string>} */
const PENDING = new Set();

/** @param {DeployTarget} target */
function keyOf(target) {
  return JSON.stringify([target.root_dir, target.operation_id]);
}

/** @param {DeployCard|undefined} card */
export function exclusionButton(card) {
  if (!card?.action || location.pathname.startsWith('/next/')) {
    return '';
  }
  return html`<button
    type="button"
    class="op-btn op-btn--warn"
    data-deploy-action=${card.action}
    data-operation-id=${card.target.operation_id}
    data-deploy-key=${keyOf(card.target)}
    ?disabled=${PENDING.has(keyOf(card.target))}
  >
    ${LABEL[card.action]}
  </button>`;
}

/** @param {DeployCard|undefined} card
 * @param {string} [detail]
 * @param {import('./tile-resolve.js').DeployActions} [actions] */
export function exclusionProgress(card, detail, actions) {
  return [detail || card?.reason, actions?.session]
    .filter(Boolean)
    .map(
      (text) =>
        html`<div class="worker-mini__reason-line" role="status">${text}</div>`
    );
}

/** @param {string} key
 * @param {boolean} disabled */
function lockButtons(key, disabled) {
  for (const button of Array.from(
    document.querySelectorAll('button[data-deploy-key]')
  )) {
    if (
      button instanceof HTMLButtonElement &&
      button.dataset.deployKey === key
    ) {
      button.disabled = disabled;
    }
  }
}

/** @param {DeployCard} card
 * @param {HTMLElement} trigger */
async function submit(card, trigger) {
  const { target, action } = card;
  const key = keyOf(target);
  if (!action || PENDING.has(key)) {
    return;
  }
  PENDING.add(key);
  const notice = showAction(trigger, LABEL[action] + ' 요청 중');
  lockButtons(key, true);
  const token = Array.from(crypto.getRandomValues(new Uint32Array(4))).join(
    '-'
  );
  const request_id = action + '-' + token;
  try {
    const response = await fetch('/api/worker/repo-operations/' + action, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...target, confirmed: true, request_id }),
      signal: AbortSignal.timeout(30000)
    });
    const result = await response.json();
    if (response.ok && result.applied === true) {
      notice.complete(
        action === 'cancel' ? '배포 대기 취소됨' : '배포 생략 접수'
      );
      showToast(
        action === 'cancel'
          ? '배포 대기를 취소했습니다. 실패 상세에서 정리 재시도를 선택할 수 있습니다.'
          : '배포 생략을 접수했습니다. 이슈 이력에서 정리 결과를 확인하세요.',
        'success',
        5000
      );
      return;
    }
    if (
      result.applied === false ||
      response.status === 400 ||
      response.status === 403
    ) {
      notice.show('처리하지 못했습니다 · 최신 배포 상태를 확인하세요', false);
      showToast(
        '처리하지 못했습니다. 목록을 다시 확인하세요. (' +
          (result.reason || result.error || '대상 변경') +
          ')',
        'warning',
        5000
      );
      return;
    }
    throw new Error('unconfirmed');
  } catch {
    notice.show('결과 확인 중', false);
    showToast(
      '응답을 확인하지 못했습니다. 적용 여부를 다시 조회합니다.',
      'warning'
    );
    try {
      const read = await fetch(
        '/api/worker/queue?root_dir=' + encodeURIComponent(target.root_dir),
        { cache: 'no-store', signal: AbortSignal.timeout(10000) }
      );
      const result = await read.json();
      const saved = result.deploy_cards?.[target.operation_id];
      if (read.ok && saved?.receipt?.request_id === request_id) {
        notice.complete('반영 확인');
        showToast(saved.reason, 'success', 5000);
        return;
      }
    } catch {
      // Lost acknowledgments are never retried against a new revision.
    }
    notice.show('결과를 확인하지 못했습니다 · 이슈 이력을 확인하세요', false);
    showToast(
      '적용 여부 미확인 · 이슈 이력과 최신 목록을 확인하세요.',
      'warning',
      6000
    );
  } finally {
    PENDING.delete(key);
    lockButtons(key, false);
  }
}

/** @param {HTMLElement} trigger
 * @param {()=>any} queue
 * @param {()=>string|undefined} workspace */
export function confirmExclusion(trigger, queue, workspace) {
  const id = trigger.dataset.operationId ?? '';
  const current = () => queue()?.deploy_cards?.[id];
  const card = /** @type {DeployCard|undefined} */ (current());
  const root = workspace();
  const owner = trigger.closest('.rtile,.worker-mini');
  if (
    !card?.action ||
    card.action !== trigger.dataset.deployAction ||
    !trigger.isConnected ||
    card.target.root_dir !== owner?.getAttribute('data-root-dir') ||
    card.target.bead_id !== owner.getAttribute('data-bead-id') ||
    location.pathname.startsWith('/next/') ||
    PENDING.has(keyOf(card.target)) ||
    document.querySelector('dialog.deploy-exclusion')
  ) {
    return;
  }
  const { target, action } = card;
  const label = LABEL[action];
  const dialog = document.createElement('dialog');
  dialog.className = 'op-dialog deploy-exclusion';
  dialog.setAttribute('aria-label', label);
  dialog.style.overflowWrap = 'anywhere';
  const container = owner.parentElement;
  const matches = () =>
    trigger.isConnected &&
    trigger.dataset.operationId === id &&
    trigger.dataset.deployAction === action &&
    owner.getAttribute('data-root-dir') === target.root_dir &&
    owner.getAttribute('data-bead-id') === target.bead_id &&
    !trigger.hasAttribute('disabled') &&
    root === workspace() &&
    queue()?.revision === target.expected_revision &&
    JSON.stringify(current()) === JSON.stringify(card);
  let finished = false;
  const close = () => {
    if (finished) {
      return;
    }
    finished = true;
    observer.disconnect();
    window.removeEventListener('popstate', close);
    window.removeEventListener('hashchange', close);
    if (dialog.open && typeof dialog.close === 'function') {
      dialog.close();
    }
    dialog.remove();
    if (trigger.isConnected) {
      trigger.focus();
    } else if (container?.isConnected) {
      container.tabIndex = -1;
      container.focus();
    }
  };
  const invalidate = () => {
    if (!matches()) {
      close();
      showToast(
        '대상이 바뀌었습니다. 최신 목록에서 다시 확인하세요.',
        'warning'
      );
    }
  };
  const observer = new MutationObserver(invalidate);
  const confirm = () => {
    if (finished) {
      return;
    }
    if (!matches()) {
      invalidate();
      return;
    }
    close();
    void submit(card, trigger);
  };
  render(
    html`<h2>${label}</h2>
      <p>
        저장소 ${target.root_dir}<br />이슈 ${target.bead_id}<br />기준 브랜치
        ${target.target_base}<br />커밋 ${target.target_sha}<br />작업 번호
        ${target.operation_id}
      </p>
      <p>
        ${action === 'cancel'
          ? '이 요청만 취소합니다. 이슈는 자동으로 닫히지 않습니다.'
          : '이 배포를 취소하고 후속 작업과 정리를 진행합니다. 정리가 끝나면 이슈가 닫힙니다.'}
      </p>
      <p>다음 대기 중인 배포가 시작될 수 있습니다.</p>
      <div class="op-dialog__actions">
        <button type="button" class="op-btn" @click=${close}>돌아가기</button>
        <button type="button" class="op-btn op-btn--warn" @click=${confirm}>
          ${label}
        </button>
      </div>`,
    dialog
  );
  dialog.addEventListener('cancel', close);
  window.addEventListener('popstate', close);
  window.addEventListener('hashchange', close);
  document.body.append(dialog);
  if (typeof dialog.showModal === 'function') {
    dialog.showModal();
  } else {
    dialog.setAttribute('open', '');
  }
  dialog.querySelector('button')?.focus();
  observer.observe(document.body, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: [
      'data-bead-id',
      'data-root-dir',
      'data-operation-id',
      'data-deploy-action'
    ]
  });
}
