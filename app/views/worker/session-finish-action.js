import { showToast } from '../../utils/toast.js';
import { defaultExternalWaitConfirm } from './external-wait-action.js';

export const SESSION_CONTINUE_DIRECT = 'worker-session-continue';
export const SESSION_FINISH_OP = 'worker-session-finish';

/** Sentence per `delivery` of a `sent: true` reply. */
const DELIVERY_TEXT = {
  resumed: '닫힌 세션을 다시 열어 마감 지시를 보냈습니다',
  typed: '열린 세션에 마감 지시를 보냈습니다',
  queued: '세션이 작업 중입니다 · 지금 턴이 끝나면 마감 지시를 읽습니다'
};

/** Sentence per refusal code that has its own wording. */
const REFUSAL_TEXT = {
  conflict: '작업 폴더나 요청 대상이 다릅니다 · 최신 카드를 확인하세요',
  state_changed: '창이나 실행이 바뀌었습니다 · 최신 카드를 확인하세요',
  ambiguous_target: '같은 대화가 여러 창에 있습니다 · 원래 창을 확인하세요',
  process_remains: '남아 있는 실행을 확인한 뒤 원래 창으로 돌아가세요',
  worker_owned: 'Worker가 맡은 작업입니다 · Worker 카드를 확인하세요',
  account_changed: '대화 계정을 확인할 수 없습니다 · 원래 계정을 확인하세요',
  not_resumable: '대화 기록을 읽지 못했습니다 · 원래 계정과 기록을 확인하세요',
  session_starting: '같은 대화를 열고 있습니다 · 잠시 뒤 다시 확인하세요',
  startup_screen: '시작 화면에서 기다립니다 · 이어하기로 창에 가서 답하세요',
  start_failed: '실행기를 시작하지 못했습니다 · 실행기 설정을 확인하세요',
  select_failed: '창을 선택하지 못했습니다 · 원래 창을 확인하세요',
  already_attempted:
    '최근에 마감 지시를 이미 보냈습니다 · 세션 기록을 확인하세요',
  reconcile_request: '앞선 요청이 끝났는지 같은 버튼으로 확인하세요',
  not_delivered: '마감 지시가 전달되지 않았습니다 · 세션 기록을 확인하세요',
  interrupted: '처리가 중단됐습니다 · 원래 창과 세션 기록을 확인하세요',
  ended: '확인 전에 창이 닫혔습니다 · 세션 기록을 확인하세요',
  request_missing: '요청 내역을 찾지 못했습니다 · 세션 기록을 확인하세요',
  session_changed: '현재 대화가 바뀌었습니다 · 최신 카드를 확인하세요',
  not_local: '이 기기에서 확인할 수 없습니다 · 원래 기기에서 대화를 확인하세요',
  handoff_pending: '인계가 남아 있습니다 · 다른 작업에서 인계를 이어가세요',
  hub_unverified:
    '허브 지원 여부를 확인하지 못했습니다 · 잠시 뒤 다시 확인하세요',
  hub_unsupported:
    '이 허브는 요청을 지원하지 않습니다 · 설치 버전을 확인하세요',
  hub_unavailable: '세션 허브에 연결하지 못했습니다 · 세션 기록을 확인하세요',
  hub_invalid_response: '허브 응답을 읽지 못했습니다 · 세션 기록을 확인하세요',
  no_session_ref: '대화 정보가 없습니다 · 최신 카드를 확인하세요',
  provider_unsupported:
    '지원하지 않는 실행기입니다 · 원래 실행기에서 확인하세요',
  invalid_request_id: '요청 번호가 올바르지 않습니다 · 화면을 새로 고치세요',
  unsafe_session_id: '대화 식별자가 올바르지 않습니다 · 최신 카드를 확인하세요',
  invalid_bead_id: '이슈 식별자가 올바르지 않습니다 · 최신 카드를 확인하세요',
  repo_not_allowed: '허용된 저장소와 작업 폴더를 확인하세요',
  conversation_live: '대화 창에서 이어가거나 창을 닫은 뒤 다시 재개하세요',
  session_open: '세션이 아직 열려 있습니다',
  session_unverified:
    '세션이 닫혔는지 확인할 수 없습니다 · 원래 창을 확인하세요',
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
  not_confirmed: '결과를 확인하지 못했습니다 · 세션 기록을 확인하세요',
  modal_blocked:
    '세션이 질문·승인 창을 띄운 상태라 보내지 않았습니다 · 이어하기로 그 창에 가서 먼저 답하세요',
  user_typing:
    '세션에 입력 중일 수 있습니다 · 이어하기로 그 창에 가서 먼저 답하세요',
  observe_only: '이 세션에는 입력할 수 없습니다 · 그 창에서 직접 마무리하세요',
  busy: '다른 조작이 이 세션을 쓰는 중입니다 · 잠시 뒤 다시 누르세요',
  in_flight: '다른 조작이 이 세션을 쓰는 중입니다 · 잠시 뒤 다시 누르세요',
  not_session_tile: '직접 세션 타일이 아닙니다 · 화면을 새로 고치세요',
  session_mismatch:
    '기록된 세션이 이 저장소의 세션인지 확인하지 못해 중단했습니다 · 최신 카드를 확인하세요'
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
 * @param {{ window?:string,outcome?:string,selected?:boolean,sent?: boolean, delivery?: string|null, reason?: string|null }|null|undefined} res
 * @returns {{ text: string, variant: 'success'|'warning'|'error' }}
 */
export function sessionFinishToast(res) {
  if (
    res?.selected === true &&
    res.outcome !== 'unknown' &&
    res.outcome !== 'in_progress'
  ) {
    return {
      text:
        res.window === 'restored'
          ? '같은 대화를 복원하고 창으로 이동했습니다'
          : '원래 대화 창으로 이동했습니다',
      variant: 'success'
    };
  }
  if (res?.sent === true) {
    const text = Object.hasOwn(DELIVERY_TEXT, String(res.delivery))
      ? DELIVERY_TEXT[/** @type {keyof typeof DELIVERY_TEXT} */ (res.delivery)]
      : '세션에 마감 지시를 보냈습니다';
    return { text, variant: 'success' };
  }
  const reason = typeof res?.reason === 'string' ? res.reason : '';
  const known = Object.hasOwn(REFUSAL_TEXT, reason);
  const message = known
    ? REFUSAL_TEXT[/** @type {keyof typeof REFUSAL_TEXT} */ (reason)]
    : `결과를 확인해 주세요 · ${reason || 'unknown'}`;
  const uncertain =
    !res || res.outcome === 'unknown' || res.outcome === 'in_progress';
  const opened = res?.window === 'restored';
  const status = opened
    ? '창을 열었습니다 · '
    : res?.window === 'opening'
      ? '창을 여는 중입니다 · '
      : '';
  const pending = uncertain
    ? (res?.outcome === 'in_progress' ? '처리 중입니다' : '결과 미확인') +
      ' · 다시 보내지 않았습니다 · 같은 버튼으로 확인하세요'
    : '';
  return {
    text:
      status +
      [pending, uncertain && !reason ? '' : message]
        .filter(Boolean)
        .join(' · '),
    variant: known || uncertain ? 'warning' : 'error'
  };
}

/**
 * Keep uncertain IDs across tab switches and snapshots. Only another click
 * checks the same request. A settled reply releases its ID.
 *
 * @type {Map<string,{identity:string,id:string,busy:boolean,legacy:boolean}>}
 */
const requests = new Map();

/**
 * @param {string} root
 * @param {string} bead
 * @param {string} operation
 * @param {string} provider
 * @param {string} session_id
 */
function requestState(root, bead, operation, provider, session_id) {
  const key = JSON.stringify([root, bead, operation]);
  const identity = JSON.stringify([provider, session_id]);
  const previous = requests.get(key);
  if (previous && previous.identity !== identity) {
    requests.delete(key);
  }
  return { key, identity, request: requests.get(key) };
}

/**
 * @param {string} root
 * @param {string} bead
 * @param {string} operation
 * @param {{provider:string,session_id:string}|null} current
 */
export function directBusy(root, bead, operation, current) {
  return (
    !!current &&
    !!requestState(root, bead, operation, current.provider, current.session_id)
      .request?.busy
  );
}

/**
 * @param {HTMLElement} button
 * @param {{transport:(type:string,payload?:unknown)=>Promise<any>,confirm?:(message:string)=>boolean,root_dir?:string,refresh?:()=>void}} deps
 */
export async function runSessionFinishAction(button, deps) {
  const tile = /** @type {HTMLElement|null} */ (button.closest('.rtile'));
  const bead_id = tile?.dataset.beadId;
  const provider = tile?.dataset.currentProvider;
  const session_id = tile?.dataset.currentSession;
  if (!bead_id || !provider || !session_id || button.matches(':disabled')) {
    return false;
  }
  const root_dir = tile?.dataset.rootDir || deps.root_dir || '';
  const finish = button.dataset.resolveOp !== SESSION_CONTINUE_DIRECT;
  const op = finish ? SESSION_FINISH_OP : SESSION_CONTINUE_DIRECT;
  const { key, identity, request } = requestState(
    root_dir,
    bead_id,
    op,
    provider,
    session_id
  );
  if (request?.busy) {
    return false;
  }
  const confirmFn = deps.confirm || defaultExternalWaitConfirm;
  const legacy = finish && button.hasAttribute('data-legacy-finish');
  if (request && legacy && !request.legacy) {
    showToast(
      '이전 요청은 구판 허브에서 확인할 수 없습니다 · 세션 기록을 확인하세요',
      'warning',
      4000
    );
    return false;
  }
  if (
    request &&
    request.legacy &&
    !confirmFn(
      `${bead_id} 마무리 결과를 확인하지 못했습니다. 구판 허브에서는 마감 지시가 중복될 수 있습니다. 세션 기록을 확인한 뒤 다시 요청할까요?`
    )
  ) {
    return false;
  }
  if (
    finish &&
    !request &&
    !confirmFn(
      `${bead_id} 마무리 — 세션에 마감 지시를 보냅니다. 세션이 이 Bead의 남은 마감 절차를 끝냅니다(직접 닫는 작업은 닫힘, PR로 전달하는 작업은 PR 전달까지).`
    )
  ) {
    return false;
  }
  // `crypto.randomUUID` is missing on a plain-HTTP tailnet page.
  const active = request || {
    identity,
    legacy,
    id: Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-'),
    busy: false
  };
  active.busy = true;
  requests.set(key, active);
  deps.refresh?.();
  try {
    const res = await deps.transport(op, {
      bead_id,
      root_dir,
      request_id: active.id,
      session: { provider, session_id }
    });
    if (
      requests.get(key) === active &&
      (res?.outcome === 'completed' ||
        res?.outcome === 'refused' ||
        (!res?.outcome && (res?.sent === true || res?.selected === true)))
    ) {
      requests.delete(key);
    }
    const toast = sessionFinishToast(res);
    showToast(
      legacy && requests.get(key) === active
        ? '마감 지시 전달 여부를 확인하지 못했습니다 · 다시 보내지 않았습니다 · 세션 기록을 확인하세요'
        : toast.text,
      toast.variant,
      4000
    );
  } catch {
    showToast(
      legacy
        ? '연결이 끊겨 결과를 확인하지 못했습니다 · 구판 허브에서는 세션 기록을 확인하세요'
        : '연결이 끊겨 결과를 확인하지 못했습니다 · 같은 버튼으로 이전 요청을 확인하세요',
      'error',
      4000
    );
  } finally {
    active.busy = false;
    deps.refresh?.();
  }
  return true;
}
