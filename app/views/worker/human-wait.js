import { html } from 'lit-html';
import { showAction } from '../../data/action-feedback.js';
import { showToast } from '../../utils/toast.js';

/** @typedef {{request_id: string, stage: string, wait_kind?: string, reason: string, rejection_reason: string|null, check_date: string, check_timezone: string}} HumanWaitDisplay */

const WAIT_LABELS = { response: '응답 대기', fact: '사실 대기' };
const ENDPOINT = '/api/worker/human-wait';
const REFUSALS = {
  execution_owner_changed: '실행 소유자가 바뀌었습니다',
  execution_owner_unconfirmed: '현재 실행의 소유자를 확인할 수 없습니다',
  bead_status_or_pr_changed: '이슈 상태 또는 PR이 바뀌었습니다',
  request_exists: '이 이슈의 보류 요청이 이미 있습니다',
  lane_changed: '레인 상태가 바뀌었습니다',
  lane_withdrawal_refused: '레인에서 작업을 내릴 수 없습니다'
};

/**
 * @param {string} reason
 */
function refusalText(reason) {
  return Reflect.get(REFUSALS, reason) || reason;
}

/**
 * @param {HumanWaitDisplay|undefined} record
 */
export function humanWaitBadgeText(record) {
  if (record?.stage !== 'confirmed') {
    return '';
  }
  const { wait_kind = 'response' } = record;
  return Object.hasOwn(WAIT_LABELS, wait_kind)
    ? Reflect.get(WAIT_LABELS, wait_kind)
    : '';
}

/**
 * @param {HumanWaitDisplay|undefined} record
 */
export function humanWaitBadge(record) {
  const label = humanWaitBadgeText(record);
  return label
    ? html`<span class="worker-card__badge worker-card__wait-kind"
        >${label}</span
      >`
    : '';
}

/**
 * @param {HumanWaitDisplay|undefined} record
 */
export function humanWaitProgress(record) {
  if (record?.stage === 'accepted') {
    return html`<div class="worker-card__reason" role="status">
      보류 처리 중
    </div>`;
  }
  if (record?.stage === 'rejected') {
    return html`<div class="worker-card__reason" role="status">
      보류 거절 · ${refusalText(record.rejection_reason || '')}
    </div>`;
  }
  if (record?.stage === 'confirmed') {
    return html`<div class="worker-card__reason">${record.reason}</div>`;
  }
  return '';
}

/**
 * @param {string} check_date
 * @param {string} check_timezone
 * @param {number} now
 */
function checkDue(check_date, check_timezone, now) {
  const date = new Intl.DateTimeFormat('en', {
    timeZone: check_timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(now);
  const fields = Object.fromEntries(
    date.map(({ type, value }) => [type, value])
  );
  return `${fields.year}-${fields.month}-${fields.day}` >= check_date;
}

/**
 * @param {HumanWaitDisplay} record
 * @param {number} now
 */
export function humanWaitCheck(record, now) {
  return html`<div class="worker-card__reason">
    다음 확인일 <time datetime=${record.check_date}>${record.check_date}</time>
    <span
      data-human-wait-check-date=${record.check_date}
      data-human-wait-check-timezone=${record.check_timezone}
      ?hidden=${!checkDue(record.check_date, record.check_timezone, now)}
    >
      · 확인할 때</span
    >
  </div>`;
}

/**
 * @param {HTMLElement} mount
 * @param {number} now
 */
export function refreshHumanWaitChecks(mount, now) {
  mount.querySelectorAll('[data-human-wait-check-date]').forEach((label) => {
    const date = label.getAttribute('data-human-wait-check-date');
    const timezone = label.getAttribute('data-human-wait-check-timezone');
    if (
      date &&
      timezone &&
      label.hasAttribute('hidden') &&
      checkDue(date, timezone, now)
    ) {
      label.removeAttribute('hidden');
    }
  });
}

/**
 * @param {string} root_dir
 * @param {HumanWaitDisplay} record
 */
export function humanWaitReviveButton(root_dir, record) {
  return html`<button
    type="button"
    class="op-btn worker-card__human-wait-revive"
    data-human-wait-op="revive"
    data-root-dir=${root_dir}
    data-request-id=${record.request_id}
  >
    ↺ 보류 풀기
  </button>`;
}

/**
 * @param {HTMLButtonElement} button
 */
export async function runHumanWaitAction(button) {
  const { humanWaitOp, rootDir: root_dir, requestId } = button.dataset;
  if (button.disabled || humanWaitOp !== 'revive' || !root_dir || !requestId) {
    return;
  }
  if (!window.confirm('이 이슈의 보류를 풀고 열린 상태로 되돌릴까요?')) {
    return;
  }
  const url = `${ENDPOINT}/${encodeURIComponent(requestId)}/revive`;
  button.disabled = true;
  const notice = showAction(button, '보류 해제 요청 중');
  try {
    const response = await fetch(url, {
      signal: AbortSignal.timeout(30000),
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ root_dir })
    });
    const result = await response.json();
    if (!response.ok) {
      notice.show('보류 해제 거절 · 최신 보류 사유를 확인하세요', false);
      showToast(`보류 조작 거절 · ${refusalText(result.error || '')}`, 'error');
      return;
    }
    if (result.stage === 'revived' && result.final_status === 'open') {
      notice.complete('보류 해제됨');
      showToast('보류를 풀었습니다 · 열린 상태 확인', 'success');
    } else {
      notice.show(
        '해제 결과를 확인하지 못했습니다 · 최신 보류 사유를 확인하세요',
        false
      );
    }
  } catch {
    notice.show(
      '해제 결과를 확인하지 못했습니다 · 최신 보류 사유를 확인하세요',
      false
    );
    showToast('보류 조작 결과를 확인하지 못했습니다', 'error');
  } finally {
    button.disabled = false;
  }
}
