import { showToast } from '../../utils/toast.js';
import { defaultExternalWaitConfirm } from './external-wait-action.js';

/**
 * Shared click rule for the `[마무리]` button of a direct session tile on the
 * Worker and Monitor tabs (UI-lxxf §3.3): one confirm, one
 * `worker-session-finish` request, one sentence per reply.
 */

/** The request type; the server never receives a session id from the card. */
export const SESSION_FINISH_OP = 'worker-session-finish';

/** Sentence per `delivery` of a `sent: true` reply. */
const DELIVERY_TEXT = {
  resumed: '닫힌 세션을 다시 열어 마감 지시를 보냈습니다',
  typed: '열린 세션에 마감 지시를 보냈습니다',
  queued: '세션이 작업 중입니다 · 지금 턴이 끝나면 마감 지시를 읽습니다'
};

/** Sentence per refusal code that has its own wording. */
const REFUSAL_TEXT = {
  session_open: '세션이 아직 열려 있습니다',
  session_unverified: '세션이 닫혔는지 확인할 수 없습니다',
  prior_attempt_present: '이 작업은 이미 Worker에 있거나 사람이 인수했습니다',
  worker_ineligible: 'Worker 무인 실행이 허용되지 않은 작업입니다',
  human_wait: '사람의 답을 기다리는 보류 요청이 있습니다',
  worktree_target_occupied: '작업 폴더 자리가 이미 쓰이고 있습니다',
  worktree_owner_ambiguous: '작업 폴더의 소유자를 한 작업으로 정할 수 없습니다',
  worktree_identity_changed: '인계 도중 작업 폴더가 바뀌었습니다',
  worktree_unverified: '작업 폴더를 확인할 수 없습니다',
  worktree_move_failed: '작업 폴더를 옮기지 못했습니다',
  worktree_branch_failed: '작업 폴더에 Worker 브랜치를 만들지 못했습니다',
  worktree_remove_failed: '빈 작업 폴더를 정리하지 못했습니다',
  exec_override_refused: '이 실행은 Worker로 이어갈 수 없습니다',
  handoff_changed: '작업 상태가 바뀌었습니다. 다시 확인해 주세요',
  base_unresolved: '기준 커밋을 확인할 수 없습니다',
  placement_failed: '대기열에 넣지 못했습니다. 다시 눌러 이어갈 수 있습니다',
  trust_prompt:
    '세션 창을 열었지만 폴더 신뢰 확인에서 멈췄습니다 · 그 창에서 답하면 지시가 이어집니다',
  resume_unconfirmed:
    '지시를 보냈지만 전달을 확인하지 못했습니다 · ▤ 세션에서 확인하세요',
  not_confirmed:
    '지시를 보냈지만 전달을 확인하지 못했습니다 · ▤ 세션에서 확인하세요',
  modal_blocked:
    '세션이 질문·승인 창을 띄운 상태라 보내지 않았습니다 · 그 창에 먼저 답하세요',
  user_typing: '세션 입력란이 비었는지 확인하지 못해 보내지 않았습니다',
  observe_only: '이 세션에는 입력할 수 없습니다 · 그 창에서 직접 마무리하세요',
  busy: '다른 조작이 이 세션을 쓰는 중입니다 · 잠시 뒤 다시 누르세요',
  in_flight: '다른 조작이 이 세션을 쓰는 중입니다 · 잠시 뒤 다시 누르세요',
  not_session_tile: '직접 세션 타일이 아닙니다 · 화면을 새로 고치세요',
  session_mismatch:
    '기록된 세션이 이 저장소의 세션인지 확인하지 못해 보내지 않았습니다'
};

/**
 * @param {()=>Promise<any>} send
 */
export async function sendClosedHandoff(send) {
  try {
    const reply = await send();
    if (reply?.applied || reply?.resumed) {
      showToast(
        reply.resumed
          ? 'Worker가 작업을 이어갑니다'
          : 'Worker 대기열에 넣었습니다',
        'success',
        3000
      );
      return;
    }
    const reason = reply?.conflict
      ? 'handoff_changed'
      : String(reply?.reason || 'handoff_failed');
    const message = reason.startsWith('handoff_unreviewed:')
      ? `넘김 본문을 보완해 주세요 · ${reason.slice('handoff_unreviewed:'.length)}`
      : Object.hasOwn(REFUSAL_TEXT, reason)
        ? REFUSAL_TEXT[/** @type {keyof typeof REFUSAL_TEXT} */ (reason)]
        : `Worker 인계를 마치지 못했습니다 · ${reason}`;
    showToast(message, 'warning', 4000);
  } catch {
    showToast(
      '인계 결과를 확인하지 못했습니다. 카드를 다시 확인해 주세요',
      'error',
      4000
    );
  }
}

/**
 * The toast text and tone of one `worker-session-finish` reply.
 *
 * @param {{ sent?: boolean, delivery?: string|null, reason?: string|null }|null|undefined} res
 * @returns {{ text: string, variant: 'success'|'warning'|'error' }}
 */
export function sessionFinishToast(res) {
  if (res?.sent === true) {
    const text = Object.hasOwn(DELIVERY_TEXT, String(res.delivery))
      ? DELIVERY_TEXT[/** @type {keyof typeof DELIVERY_TEXT} */ (res.delivery)]
      : '세션에 마감 지시를 보냈습니다';
    return { text, variant: 'success' };
  }
  const reason = typeof res?.reason === 'string' ? res.reason : '';
  if (Object.hasOwn(REFUSAL_TEXT, reason)) {
    return {
      text: REFUSAL_TEXT[/** @type {keyof typeof REFUSAL_TEXT} */ (reason)],
      variant: 'warning'
    };
  }
  return {
    text: `마감 지시를 보내지 못했습니다 · ${reason || 'unknown'}`,
    variant: 'error'
  };
}

/**
 * Confirm once, send `worker-session-finish` with the card's Bead and
 * repository, and toast the reply. The Bead and repository come from the
 * enclosing tile's `data-bead-id` and `data-root-dir`, so the button itself
 * carries no Bead identity. A tile without `data-root-dir` (the one-repo Worker
 * tab) sends `deps.root_dir`, the tab's own repository. A cancelled confirm
 * sends nothing, and so does a disabled button: a click on its elapsed-time
 * span can still reach the delegated handler in some browsers (UI-wjrm).
 *
 * @param {HTMLElement} button - Sits in a `.rtile` tile.
 * @param {{ transport: (type: string, payload?: unknown) => Promise<any>, confirm?: (message: string) => boolean, root_dir?: string }} deps
 * @returns {Promise<boolean>} Whether a request was sent.
 */
export async function runSessionFinishAction(button, deps) {
  if (button instanceof HTMLButtonElement && button.disabled) {
    return false;
  }
  const tile = /** @type {HTMLElement|null} */ (button.closest('.rtile'));
  const bead_id = tile?.dataset.beadId || '';
  if (!bead_id) {
    return false;
  }
  const confirm_fn = deps.confirm || defaultExternalWaitConfirm;
  if (
    !confirm_fn(
      `${bead_id} 마무리 — 세션에 마감 지시를 보냅니다. 세션이 이 Bead의 남은 마감 절차를 끝냅니다(직접 닫는 작업은 닫힘, PR로 전달하는 작업은 PR 전달까지).`
    )
  ) {
    return false;
  }
  try {
    const res = await deps.transport(SESSION_FINISH_OP, {
      bead_id,
      root_dir: tile?.dataset.rootDir || deps.root_dir || ''
    });
    const toast = sessionFinishToast(res);
    showToast(toast.text, toast.variant, 4000);
  } catch {
    showToast('마감 지시 요청에 실패했습니다', 'error', 4000);
  }
  return true;
}
