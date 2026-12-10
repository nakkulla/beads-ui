import { html, render } from 'lit-html';
import { showToast } from '../../utils/toast.js';

/** @typedef {{attempt_id?: string, session_ref?: string, session_pid?: number, session_start?: string, execution_generation: string, origin_status: string}} HumanWaitOwner */
/** @typedef {{request_id: string, stage: string, wait_kind?: string, reason: string, rejection_reason: string|null, check_date: string, check_timezone: string}} HumanWaitDisplay */
/** @typedef {{root_dir?: string, human_wait?: HumanWaitDisplay, human_wait_owner?: HumanWaitOwner}} HumanWaitCard */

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
 * @param {HumanWaitCard} card
 * @param {string} bead_id
 */
export function humanWaitButton(card, bead_id) {
  const owner = card.human_wait_owner;
  if (!owner || !card.root_dir || card.human_wait?.stage === 'rejected') {
    return '';
  }
  return html`<button
    type="button"
    class="op-btn rtile__human-wait"
    data-human-wait-op="defer"
    data-root-dir=${card.root_dir}
    data-bead-id=${bead_id}
    data-owner=${JSON.stringify(owner)}
    ?disabled=${card.human_wait?.stage === 'accepted'}
  >
    ⏸ 보류로 전환
  </button>`;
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
 * @param {Document} doc
 * @returns {Promise<{wait_kind: string, reason: string}|null>}
 */
function askManualWait(doc) {
  const dialog = doc.createElement('dialog');
  dialog.className = 'op-dialog';
  dialog.setAttribute('aria-label', '보류로 전환');
  return new Promise((resolve) => {
    /** @param {{wait_kind: string, reason: string}|null} fields */
    function finish(fields) {
      dialog.remove();
      resolve(fields);
    }
    /** @param {SubmitEvent} event */
    function submit(event) {
      event.preventDefault();
      const form = /** @type {HTMLFormElement} */ (event.currentTarget);
      const fields = new FormData(form);
      const reason = String(fields.get('reason')).trim();
      if (!reason) {
        const input = /** @type {HTMLInputElement} */ (
          form.elements.namedItem('reason')
        );
        input.value = '';
        input.reportValidity();
        return;
      }
      finish({ wait_kind: String(fields.get('wait_kind')), reason });
    }
    render(
      html`
        <form @submit=${submit}>
          <p>실행을 멈추고 보류합니다.</p>
          <div class="provider-resume-dialog__fields">
            <label>
              대기 종류
              <select class="ui-select" name="wait_kind">
                <option value="response">${WAIT_LABELS.response}</option>
                <option value="fact">${WAIT_LABELS.fact}</option>
              </select>
            </label>
            <label>
              보류 사유 또는 기다리는 사실
              <input class="ui-input" name="reason" required />
            </label>
          </div>
          <div class="op-dialog__actions">
            <button class="op-btn" type="button" @click=${() => finish(null)}>
              취소
            </button>
            <button class="op-btn op-btn--primary" type="submit">
              보류로 전환
            </button>
          </div>
        </form>
      `,
      dialog
    );
    dialog.addEventListener(
      'cancel',
      (event) => {
        event.preventDefault();
        finish(null);
      },
      { once: true }
    );
    doc.body.append(dialog);
    if (typeof dialog.showModal === 'function') {
      dialog.showModal();
    } else {
      dialog.setAttribute('open', '');
    }
  });
}

/**
 * @param {HTMLButtonElement} button
 */
export async function runHumanWaitAction(button) {
  const {
    humanWaitOp,
    rootDir: root_dir,
    beadId: bead_id,
    owner,
    requestId
  } = button.dataset;
  if (button.disabled || !root_dir) {
    return;
  }
  let url = ENDPOINT;
  /** @type {Record<string, unknown>} */
  let payload = { root_dir };
  if (humanWaitOp === 'defer' && owner && bead_id) {
    const fields = await askManualWait(button.ownerDocument);
    if (!fields) {
      return;
    }
    payload = {
      ...payload,
      ...JSON.parse(owner),
      bead_id,
      kind: 'manual',
      request_id: Array.from(
        crypto.getRandomValues(new Uint8Array(16)),
        (byte) => byte.toString(16).padStart(2, '0')
      ).join(''),
      ...fields
    };
  } else if (humanWaitOp === 'revive' && requestId) {
    if (!window.confirm('이 이슈의 보류를 풀고 열린 상태로 되돌릴까요?')) {
      return;
    }
    url = `${ENDPOINT}/${encodeURIComponent(requestId)}/revive`;
  } else {
    return;
  }

  button.disabled = true;
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const result = await response.json();
    if (!response.ok) {
      showToast(`보류 조작 거절 · ${refusalText(result.error || '')}`, 'error');
      return;
    }
    if (result.stage === 'revived' && result.final_status === 'open') {
      showToast('보류를 풀었습니다 · 열린 상태 확인', 'success');
    }
  } catch {
    showToast('보류 조작 결과를 확인하지 못했습니다', 'error');
  } finally {
    button.disabled = false;
  }
}
