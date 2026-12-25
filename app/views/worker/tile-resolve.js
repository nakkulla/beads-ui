import {
  conversationRows,
  isDiscordThread,
  isResolveWindow
} from '../../protocol.js';
import { isRunnerMismatchFailure } from '../../utils/failure-sentences.js';
import { resumeKindOf } from '../../utils/quickfix-resume-kind.js';
import { coerceTimestampMs } from '../../utils/relative-time.js';
import { conversationHoldsOutcome } from '../../utils/stopped-cleanup.js';
import { isWorkerIneligible } from '../../utils/worker-eligibility.js';

/** @typedef {{operation:Record<string,any>,label:string,focus:boolean,disabled:boolean,session:string}} DeployActions */

/**
 * @param {any} operation
 * @param {any} live
 */
function deploymentSession(operation, live) {
  const wait = operation.resolve?.fix_wait;
  if (!live) {
    const closed = operation.resolve?.interactive_sessions?.find(
      (/** @type {any} */ view) => view.kind === 'resolve' && view.closing
    );
    return (
      wait ||
      (closed
        ? closed.settled_at != null
          ? '해소 세션 종료'
          : '해소 세션 종료 중'
        : '')
    );
  }
  const auto =
    live.conversation?.early_diagnosis === true &&
    Number.isFinite(operation.early_diagnosis_at) &&
    live.launched_at >= operation.early_diagnosis_at;
  const provider = /** @type {Record<string,string>} */ ({
    codex: 'Codex',
    claude: 'Claude',
    agy: 'agy'
  })[live.provider];
  const opening = live.state === 'starting' || !!live.startup_wait;
  const title = `${auto ? '자동 ' : ''}해소 세션 ${opening ? '기동 중' : '열림'}`;
  const activity = /** @type {Record<string,string>} */ ({
    running: '원인 확인 중',
    question: '사용자 답변 대기',
    idle: '대기 중',
    limit: '사용 한도 대기'
  })[live.turn_state];
  const status =
    wait ||
    (live.conversation?.result?.kind === 'fix_wait' ? '수정 대기' : activity);
  return [title, provider, opening ? '' : status].filter(Boolean).join(' · ');
}

/** @param {any} item */
export function resolveRowKey(item) {
  const held = item.held_deploy ?? item.merge_step?.held_deploy;
  return canCheckDeployment(held) ? `repo-op:${held.operation_id}` : item.id;
}

/** @param {any} operation */
export function canCheckDeployment(operation) {
  return !!(
    operation?.kind === 'deploy' &&
    operation.execution_hold === 'deployment_unconfirmed' &&
    ['queued', 'running', 'retry_pending'].includes(operation.state) &&
    !operation.superseded_by &&
    operation.repo_id &&
    operation.operation_id &&
    operation.attempt_id &&
    operation.target_sha
  );
}

/** The `[Worker에 작업 재개 요청]` op the server projects for a conversation stop. */
export const CONVERSATION_HANDOFF_OP = 'worker-conversation-handoff';

/**
 * The one `[이어하기]` op (UI-18a5 §3.2). The server picks the
 * launcher from the row's state; an 외부 작업 완료 row carries it as a
 * server projection (`wait-judgment`).
 */
export const SESSION_CONTINUE_OP = 'worker-resolve-in-session';

/** @typedef {Pick<import('./lane-model.js').InteractiveSessionView, 'kind'|'state'|'closing'|'turn_state'|'turn_state_since'|'last_message'|'startup_wait'|'conversation'|'discord_url'|'discord_pending'>} SpecAuthoringSession */
/** @typedef {{ bead_id: string, root_dir: string, expected_revision: number, live: boolean, self: boolean, session: SpecAuthoringSession|null }} SpecAuthoringAction */

/**
 * Project spec-authoring actions once for all card variants and both tabs.
 *
 * @param {any[]} targets
 * @param {{ id: string, root_dir: string }} item
 * @returns {{ spec_authoring_actions: SpecAuthoringAction[] }}
 */
export function specAuthoringFields(targets, item) {
  return {
    spec_authoring_actions: targets.map((target) => ({
      bead_id: target.bead_id,
      root_dir: target.root_dir,
      expected_revision: target.expected_revision,
      live:
        target.launch_blocked ??
        hasLiveConversation(target.interactive_sessions),
      self: target.bead_id === item.id && target.root_dir === item.root_dir,
      session:
        target.state === 'spec_needed'
          ? (target.interactive_session ?? null)
          : null
    }))
  };
}

/**
 * Project the small prerequisites a person has to queue (UI-ntsg §4) once for
 * all card variants and both tabs: which of this card's own prerequisites are
 * left out, and which work waits for this card to be queued.
 *
 * @param {import('../../../server/worker/spec-authoring.js').DirectPlacement[]} targets
 * @param {{ id: string, root_dir: string }} item
 * @returns {{ unplaced_prerequisites?: string[], placement_waiters?: string[] }}
 */
export function directPlacementFields(targets, item) {
  const self = targets.find(
    (target) => target.bead_id === item.id && target.root_dir === item.root_dir
  );
  const others = targets.filter((target) => target !== self);
  return {
    ...(others.length > 0
      ? { unplaced_prerequisites: others.map((target) => target.bead_id) }
      : {}),
    ...(self
      ? { placement_waiters: self.originals.map((entry) => entry.bead_id) }
      : {})
  };
}

/**
 * Why a session's transcript cannot be reached from this server, by locality.
 * `▤ 세션` and `[마무리]` say the same fact in the same words.
 *
 * @type {Record<string, string>}
 */
export const SESSION_OPEN_BLOCKED = {
  remote: '다른 머신 세션 — 이 서버에 transcript 없음',
  missing: 'transcript 파일 없음'
};

/** What `[마무리]` does on a direct session tile (UI-lxxf §3.2). */
const SESSION_FINISH_TITLE =
  '이 세션에 마감 지시를 보낸다 — 세션이 이 Bead의 남은 마감 절차를 끝낸다';

/**
 * How long after a successful `[마무리]` send the button stays disabled before
 * the same directive may be sent again (UI-wjrm).
 */
export const SESSION_FINISH_RESEND_MS = 10 * 60_000;

/** `[마무리]` while a sent directive is inside the resend window. */
const SESSION_FINISH_SENT_TITLE = `마감 지시를 보냈다 — 전송 ${SESSION_FINISH_RESEND_MS / 60_000}분 뒤부터 다시 보낼 수 있다`;

/** `[마무리]` once the resend window of a sent directive has passed. */
const SESSION_FINISH_RESEND_TITLE = `마감 지시를 보낸 지 ${SESSION_FINISH_RESEND_MS / 60_000}분이 지났다 — 누르면 같은 지시를 다시 보낸다`;

/**
 * @typedef {Object} SessionFinishAction
 * @property {boolean} enabled
 * @property {string} title
 * @property {'마무리'|'마무리 중'} label - The button text; `마무리 중` is followed by the elapsed time since `sent_at`.
 * @property {number} [sent_at] - Epoch ms of the last successful send this server remembers.
 * @property {number} [resend_at] - Epoch ms when a disabled `마무리 중` button opens again.
 */

/**
 * Why `[마무리]` is drawn but cannot be pressed, by the current session's
 * provider (UI-lxxf §3.1).
 *
 * @type {Record<string, string>}
 */
const SESSION_FINISH_UNSUPPORTED = {
  codex: 'Codex 세션은 지원하지 않습니다',
  hermes: '지원하지 않는 세션 종류'
};

/**
 * Whether a finish goes through a hub request that can be looked up again. The
 * old route serves Claude alone, also beside a hub that returns to every runner
 * but carries another finish text.
 *
 * @param {{continue:string[], finish:string[]}|null|undefined} support
 */
export function hasDirectHub(support) {
  return (
    !!support &&
    (support.finish.some((provider) => provider !== 'claude') ||
      (support.continue.length > 0 &&
        support.continue.every((provider) =>
          support.finish.includes(provider)
        )))
  );
}

/**
 * The `[마무리]` decision of one DIRECT session tile (UI-lxxf §3.1): the one
 * place that says whether the button stands, what it reads, and whether it can
 * be pressed, so the renderer never re-judges. No current session, or a Bead
 * that holds an `external_wait` key (the flag from the projection or any
 * attached record), draws nothing. A server-remembered send (`finish_sent_at`,
 * UI-wjrm) turns a pressable button into `마무리 중`, disabled until the resend
 * window passes and then pressable again with the same text.
 *
 * @param {{ direct_session?: {continue:string[],finish:string[]}|null, session_refs?: any[]|null, has_external_wait?: boolean, external_wait?: unknown, finish_sent_at?: unknown }} tile
 * @param {number} [now]
 * @returns {{ finish_action?: SessionFinishAction }}
 */
export function sessionFinishFields(tile, now = Date.now()) {
  if (tile.has_external_wait === true || tile.external_wait) {
    return {};
  }
  const current = (
    Array.isArray(tile.session_refs) ? tile.session_refs : []
  ).find((view) => !!view && view.current === true);
  if (!current) {
    return {};
  }
  const support = tile.direct_session;
  const supported = support
    ? support.finish.includes(current.provider)
    : current.provider === 'claude';
  const unsupported =
    !supported && SESSION_FINISH_UNSUPPORTED[current.provider];
  if (unsupported) {
    return {
      finish_action: { enabled: false, title: unsupported, label: '마무리' }
    };
  }
  if (!supported || !['claude', 'codex', 'agy'].includes(current.provider)) {
    return {
      finish_action: {
        enabled: false,
        title: '지원하지 않는 세션 종류',
        label: '마무리'
      }
    };
  }
  const check_record = current.locality === 'missing' && hasDirectHub(support);
  const blocked = !check_record && SESSION_OPEN_BLOCKED[current.locality];
  if (blocked) {
    return {
      finish_action: { enabled: false, title: blocked, label: '마무리' }
    };
  }
  if (!check_record && current.locality !== 'local') {
    return {};
  }
  const sent_at = coerceTimestampMs(
    /** @type {number|string|null|undefined} */ (tile.finish_sent_at)
  );
  if (sent_at === null) {
    return {
      finish_action: {
        enabled: true,
        title: SESSION_FINISH_TITLE,
        label: '마무리'
      }
    };
  }
  const resend_at = sent_at + SESSION_FINISH_RESEND_MS;
  return now < resend_at
    ? {
        finish_action: {
          enabled: false,
          title: SESSION_FINISH_SENT_TITLE,
          label: '마무리 중',
          sent_at,
          resend_at
        }
      }
    : {
        finish_action: {
          enabled: true,
          title: SESSION_FINISH_RESEND_TITLE,
          label: '마무리 중',
          sent_at
        }
      };
}

/**
 * Milliseconds until the earliest disabled `마무리 중` button among `tiles`
 * opens again, or null when none waits — the one render each tab arms, since
 * no push announces the resend window passing (UI-wjrm). A button drawn
 * disabled whose window has already passed by `now` yields 0, so the tab
 * redraws it at once instead of leaving it disabled.
 *
 * @param {ReadonlyArray<Record<string, any>>} tiles - Running lane items; only their `finish_action` is read.
 * @param {number} now
 * @returns {number|null}
 */
export function sessionFinishBoundaryMs(tiles, now) {
  /** @type {number|null} */
  let next = null;
  for (const tile of tiles) {
    const action = /** @type {SessionFinishAction|undefined} */ (
      tile.finish_action
    );
    const resend_at = action?.resend_at;
    if (typeof resend_at !== 'number') {
      continue;
    }
    const left = Math.max(0, resend_at - now);
    if (next === null || left < next) {
      next = left;
    }
  }
  return next;
}

/**
 * Whether a live Worker session conversation of ANY kind — 멈춤, 실패 or
 * 외부 작업 완료 — already answers the card's `[이어하기]` question
 * (UI-ri8n §3.4, UI-18a5 §3.2). A closing session does not count.
 *
 * @param {any[]|null|undefined} interactive_sessions
 * @returns {boolean}
 */
export function hasLiveConversation(interactive_sessions) {
  return liveConversations(interactive_sessions).length > 0;
}

/**
 * The card's live conversations of any kind, closing ones excluded.
 *
 * @param {any[]|null|undefined} interactive_sessions
 * @returns {any[]}
 */
function liveConversations(interactive_sessions) {
  return (
    Array.isArray(interactive_sessions) ? interactive_sessions : []
  ).filter(
    (view) =>
      isResolveWindow(view) ||
      (!!view &&
        view.state === 'live' &&
        !view.closing &&
        view.settled_at == null)
  );
}

/**
 * Whether the card's live conversation reaches the person through Discord
 * (UI-9w5l §3.5): the server decorates a bridged record with `discord_url`,
 * and the card already draws its `↗ Discord` link.
 *
 * @param {any[]|null|undefined} interactive_sessions
 * @returns {boolean}
 */
function hasDiscordConversation(interactive_sessions) {
  const live = liveConversations(interactive_sessions);
  const windows = live.filter(isResolveWindow);
  return windows.length
    ? windows.every((view) => resolveConnection(view).ready)
    : live.some((view) => !!view.discord_url);
}

/** @param {any} view */
export function resolveConnection(view) {
  const url = isDiscordThread(view.discord_url) ? view.discord_url : null;
  const state =
    view.discord_url && !url
      ? 'invalid'
      : (view.discord_state ??
        (!url && view.discord_pending ? 'pending' : 'checking'));
  const reason =
    state === 'stopped'
      ? '중계 중단'
      : state === 'unreadable'
        ? '연결 기록 읽기 오류'
        : state === 'invalid'
          ? '잘못된 주소'
          : '';
  return {
    url,
    ready: !!url && state === 'ready',
    reason,
    pending: state === 'pending'
  };
}

const DISCORD_RESOLUTION = '↗ Discord에서 대화를 이어간다';

/**
 * Keep a focus click pinned across the review round trip and CAS retries.
 *
 * @param {any} queue
 * @param {string} bead_id
 * @param {Record<string,any>} payload
 */
export function conversationPayload(queue, bead_id, payload) {
  const windows = Object.values(queue.interactive_sessions || {}).filter(
    (view) =>
      (conversationRows(view).includes(bead_id) ||
        view.shared_resolution?.operations?.some(
          (/** @type {string} */ id) => bead_id === 'repo-op:' + id
        )) &&
      isResolveWindow(view)
  );
  const window =
    windows.find((view) => !resolveConnection(view).ready) || windows[0];
  return window
    ? { ...payload, focus_only: window.kind, focus_started: window.launched_at }
    : payload;
}
const DISCORD_PENDING_RESOLUTION =
  'Discord 스레드 준비 중 — 세션의 첫 답 뒤 생긴다';
const WINDOW_RESOLUTION =
  '[이어하기]로 맥의 대화 세션 창을 앞으로 불러 대화를 이어간다 · Discord 브리지가 꺼져 있어 휴대폰에서는 이어갈 수 없다';

/**
 * The 해결 line a card with a live conversation shows ahead of any
 * reason's own `resolution` (UI-9w5l §3.5): the conversation is where the
 * card's `action_required` is resolved. Empty without a live conversation,
 * so the caller falls back to the reason (fail-quiet).
 *
 * @param {any[]|null|undefined} interactive_sessions
 * @returns {string}
 */
export function liveConversationResolution(interactive_sessions) {
  if (!hasLiveConversation(interactive_sessions)) {
    return '';
  }
  if (hasDiscordConversation(interactive_sessions)) {
    return DISCORD_RESOLUTION;
  }
  // The bridge is up but has not made the thread yet (UI-vviq): the thread
  // comes after the session's first answer, so the window sentence would lie.
  const live = liveConversations(interactive_sessions);
  if (
    live.some((view) => isResolveWindow(view) && !resolveConnection(view).ready)
  ) {
    return '[이어하기]로 맥의 대화 세션 창을 앞으로 불러 대화를 이어간다';
  }
  return live.some((view) => view.discord_pending === true)
    ? DISCORD_PENDING_RESOLUTION
    : WINDOW_RESOLUTION;
}

/**
 * The one 해결 line of a wait reason's popup and detail body (UI-9w5l
 * §3.3): only an `action_required` reason has one; a live conversation's line
 * wins over the reason's own `resolution`; no material draws nothing.
 *
 * @param {{ verdict?: string, resolution?: string }|null|undefined} reason
 * @param {any[]|null|undefined} interactive_sessions
 * @returns {string}
 */
export function waitResolutionLine(reason, interactive_sessions) {
  if (!reason || reason.verdict !== 'action_required') {
    return '';
  }
  const resolution =
    liveConversationResolution(interactive_sessions) ||
    (typeof reason.resolution === 'string' ? reason.resolution.trim() : '');
  return resolution ? `해결 — ${resolution}` : '';
}

/**
 * Whether any conversation of the row still carries a decided outcome
 * ({@link conversationHoldsOutcome}).
 *
 * @param {any[]|null|undefined} interactive_sessions
 * @returns {boolean}
 */
function holdsConversationOutcome(interactive_sessions) {
  return (Array.isArray(interactive_sessions) ? interactive_sessions : []).some(
    conversationHoldsOutcome
  );
}

/**
 * The live takeover conversation the server marked `handback_allowed`
 * (UI-3713 §3.3): it ended in `직접 마무리`, holds no handoff, and
 * its Bead was last read `open`. The renderer never reads the Bead status;
 * this flag alone decides. Null when none stands.
 *
 * @param {any[]|null|undefined} interactive_sessions
 * @returns {any|null}
 */
function handbackConversation(interactive_sessions) {
  return (
    liveConversations(interactive_sessions).find(
      (view) =>
        !!view.conversation &&
        !view.conversation.handoff &&
        view.conversation.result?.kind === 'takeover' &&
        view.conversation.handback_allowed === true
    ) ?? null
  );
}

/**
 * The first action with `op` in an item's server-projected wait reasons,
 * optionally only from reasons of one kind.
 *
 * @param {any} item
 * @param {string} op
 * @param {string} [kind]
 * @returns {any|null}
 */
function projectedAction(item, op, kind) {
  const reasons = Array.isArray(item.wait_reasons) ? item.wait_reasons : [];
  for (const reason of reasons) {
    if (kind !== undefined && reason?.kind !== kind) {
      continue;
    }
    const actions = Array.isArray(reason?.actions) ? reason.actions : [];
    const action = actions.find((/** @type {any} */ entry) => entry?.op === op);
    if (action) {
      return action;
    }
  }
  return null;
}

/** The tooltip of a takeover row's `[Worker에 작업 재개 요청]` (UI-3713 §3.3). */
const HANDBACK_TITLE =
  '직접 마무리한 행을 Worker로 넘깁니다 — 대화 창을 닫고 Worker가 이 행을 잇습니다';

/**
 * The `[Worker에 작업 재개 요청]` of an item, if any: the server-projected action
 * (UI-nuwy §3.6), else a live takeover conversation the server marked
 * `handback_allowed` (UI-3713 §3.3). The server decides when either stands;
 * this only finds it. A provider recovery's projected `worker-attempt-resume`
 * occupies the same slot, carrying its op through to the click handler.
 *
 * @param {any} item
 * @returns {{ attempt_id: string|null, title: string|null, op?: string, account?: boolean }|null}
 */
function handoffAction(item) {
  if (
    Array.isArray(item.hub_handoff_accounts) &&
    item.hub_handoff_accounts.length > 0 &&
    !holdsConversationOutcome(item.interactive_sessions)
  ) {
    return {
      attempt_id: item.attempt_id,
      title: '다른 Claude 계정을 골라 보존된 작업 공간에서 이어갑니다',
      op: 'worker-attempt-resume',
      account: true
    };
  }
  const resume = holdsConversationOutcome(item.interactive_sessions)
    ? null
    : projectedAction(item, 'worker-attempt-resume', 'recovery');
  const action = projectedAction(item, CONVERSATION_HANDOFF_OP) || resume;
  if (!action) {
    const handback = handbackConversation(item.interactive_sessions);
    return handback
      ? {
          attempt_id:
            typeof handback.attempt_id === 'string'
              ? handback.attempt_id
              : null,
          title: HANDBACK_TITLE
        }
      : null;
  }
  return {
    ...(action.op === 'worker-attempt-resume' ? { op: action.op } : {}),
    attempt_id:
      typeof action.payload?.attempt_id === 'string'
        ? action.payload.attempt_id
        : null,
    title: typeof action.title === 'string' ? action.title : null
  };
}

/**
 * The row kinds a `[이어하기]` stands on (UI-18a5 §3.1), told apart
 * so the tooltip can say what this row's `인계` will do.
 *
 * @typedef {'stop'|'cleanup'|'verify_hold'|'merge_gate'|'discard'|'external'|'takeover'|'foreign_handoff'|'stale_residue'|'quickfix_landing'|'paused'} ContinueRow
 */

/**
 * What the row's `[이어하기]` will open, one line per row kind
 * (UI-18a5 §3.5).
 *
 * @type {Readonly<Record<ContinueRow, string>>}
 */
const SESSION_TITLES = Object.freeze({
  stop: '멈춘 세션을 같은 세션 그대로 대화로 다시 엽니다 — Worker로 넘기면 Worker가 이어갑니다',
  cleanup:
    '별도 해결 세션을 엽니다 — Worker로 넘기면 Worker가 실패한 단계를 다시 돌립니다',
  verify_hold:
    '별도 해결 세션을 엽니다 — 수정 커밋을 push하거나, Worker로 넘기면 Worker가 머지 큐에 다시 넣어 현재 head에서 검증을 다시 돌립니다',
  merge_gate:
    '별도 해결 세션을 엽니다 — 머지 게이트 보류는 사람의 [머지]만 풀므로 Worker로 넘겨도 Worker는 실행하지 않습니다',
  discard:
    '별도 해결 세션을 엽니다 — Worker로 넘기면 Worker가 실패한 폐기를 다시 시도합니다',
  external:
    '보존 세션을 같은 워크트리에서 대화로 다시 엽니다 — Worker로 넘기면 Worker가 그 세션에서 attempt를 시작합니다',
  takeover:
    '해결 세션을 열어 서버의 바로 실행 기록을 확인·정리합니다 — 정리되면 다음 관측에서 대기가 풀립니다',
  // 외부 PR 사람 처리 필요 (UI-k467 §3.7): 출구는 이 세션 하나다. `merge_gate`
  // 제목(사람의 [머지]만 풀린다)을 물려받지 않는다 — 이 행은 [머지]로 풀리지
  // 않는다.
  foreign_handoff:
    '별도 해결 세션을 엽니다 — 외부 PR 사람 처리 필요는 [머지]로 풀리지 않습니다. 대상 저장소에서 `pr-finish` Foreign-pinned Bead 절차로 처리합니다',
  // 잔재 처분 실패 (UI-68r5 §3.2): 인계는 같은 잔재 처분 검사로 디스패치를 한
  // 번 다시 돌린다 — 대화는 원인을 정리할 뿐 검사를 대신하지 않는다.
  stale_residue:
    '별도 해결 세션을 엽니다 — 잔재 처분 실패의 원인을 정리하고, Worker로 넘기면 Worker가 같은 잔재 처분 검사로 디스패치를 한 번 다시 돌립니다',
  // 착지 배포 실패 (UI-1fss §4.2): 인계는 실패한 착지 단계(배포)부터 정산을
  // 한 번 다시 돌린다 — 같은 원인으로 다시 실패해 대화가 열리지 않았어도 이
  // 버튼이 남는다.
  quickfix_landing:
    '별도 해결 세션을 엽니다 — 착지 배포 실패의 원인을 정리하고, Worker로 넘기면 Worker가 실패한 착지 단계(배포)부터 한 번 다시 실행합니다',
  // 일시정지 (UI-6kj0 §3.2): 이 행의 Worker 출구는 따로 선 버튼이 아니라
  // 슬롯 1의 `▶ 재개`다.
  paused:
    '일시정지한 세션을 같은 세션 그대로 대화로 다시 엽니다 — 대화하며 작업을 잇고, Worker로 넘기면 Worker가 이어갑니다'
});

/** The paused row's `▶ 재개` tooltips, one per state (UI-6kj0 §3.2). */
const PAUSE_RESUME_TITLES = Object.freeze({
  dialog: '같은 세션으로 이어서 재개 — 바로 재개하거나 지시를 입력할 수 있음',
  handoff:
    '대화가 답을 기다리는 중 — 대화 창을 닫고 Worker가 같은 세션을 이어갑니다',
  handback:
    '직접 마무리한 일시정지 행을 Worker로 되돌립니다 — 대화 창을 닫고 Worker가 같은 세션을 이어갑니다',
  turn: '대화가 턴을 진행 중 — 세션의 답을 기다린 뒤 Worker로 넘길 수 있습니다',
  takeover: '직접 마무리 중 — Bead가 open이 아니라 Worker로 되돌릴 수 없습니다',
  reserved:
    'Worker로 넘기는 중 — 대화 창이 닫히면 Worker가 같은 세션을 이어갑니다',
  closing: '대화 창을 정리하는 중 — 정리되면 다시 재개할 수 있습니다',
  pending: 'Worker로 넘기는 중 — 서버 응답을 기다립니다'
});

/** The `▶ 재개` of a stop whose window is still open (UI-npf7). */
const STOP_RESUME_TITLE =
  '같은 창에서 막힌 곳부터 다시 이어갑니다 — 바로 재개하거나 글을 적을 수 있음';

/** A resume exit whose resume a person already reserved (UI-npf7). */
const RESERVED_RESUME_TITLE =
  '재개가 예약되어 있습니다 — 다시 눌러도 한 번만 이어지고, 새로 적은 글은 앞서 적은 글을 대신합니다';

/** `[이어하기]` while that reservation stands (UI-npf7). */
const RESERVED_SESSION_TITLE =
  'Worker 재개가 예약되어 있어 지금은 대화를 열 수 없습니다';

/**
 * The `▶ 재개` of a stop whose window is still open (UI-npf7). The server's
 * `human_resume` alone decides; a pause keeps its own button material.
 *
 * @param {any} item
 * @returns {{ pause_resume_mode?: 'dialog', pause_resume_title?: string }}
 */
function openStopFields(item) {
  const stop = item?.human_resume;
  return stop?.window === 'open' && item.run_state === 'running'
    ? {
        pause_resume_mode: 'dialog',
        pause_resume_title: stop.pending
          ? RESERVED_RESUME_TITLE
          : STOP_RESUME_TITLE
      }
    : {};
}

/**
 * The `▶ 재개` material of a paused row (UI-6kj0 §3.2, §3.4): the row's one
 * Worker exit. Without a conversation it opens the resume dialog; a
 * conversation awaiting the answer (the server-projected handoff) or a
 * takeover the server marked `handback_allowed` sends the conversation
 * handoff with no dialog; a turn in progress, a held handoff and a takeover
 * that may not go back disable it. Renderers draw `pause_resume_*` as is.
 *
 * @param {any} item
 * @param {{ attempt_id: string|null, title: string|null, op?: string }|null} handoff
 * @param {boolean} handoff_pending
 * @returns {{ pause_resume_mode: 'dialog'|'handoff'|'disabled', pause_resume_title: string, pause_resume_attempt_id?: string|null }}
 */
function pauseResumeFields(item, handoff, handoff_pending) {
  const views = Array.isArray(item.interactive_sessions)
    ? item.interactive_sessions
    : [];
  if (handoff_pending) {
    return {
      pause_resume_mode: 'disabled',
      pause_resume_title: PAUSE_RESUME_TITLES.pending
    };
  }
  if (handoff && !handoff.op) {
    return {
      pause_resume_mode: 'handoff',
      pause_resume_title:
        projectedAction(item, CONVERSATION_HANDOFF_OP) !== null
          ? PAUSE_RESUME_TITLES.handoff
          : PAUSE_RESUME_TITLES.handback,
      pause_resume_attempt_id: handoff.attempt_id
    };
  }
  if (holdsConversationOutcome(views)) {
    const takeover = views.some(
      (/** @type {any} */ view) =>
        !!view?.conversation &&
        !view.conversation.handoff &&
        view.conversation.result?.kind === 'takeover'
    );
    return {
      pause_resume_mode: 'disabled',
      pause_resume_title: takeover
        ? PAUSE_RESUME_TITLES.takeover
        : PAUSE_RESUME_TITLES.reserved
    };
  }
  // A conversation not yet settled, mid-turn or closing, keeps the session
  // its own: the server refuses a paused resume with `conversation_live`.
  if (views.some((/** @type {any} */ view) => !!view)) {
    return {
      pause_resume_mode: 'disabled',
      pause_resume_title: hasLiveConversation(views)
        ? PAUSE_RESUME_TITLES.turn
        : PAUSE_RESUME_TITLES.closing
    };
  }
  // A `직접 마무리` window that closed (§3.4): `▶ 재개` is the
  // handback while the server last read the Bead `open`, else disabled.
  if (item.paused_handback === 'allowed') {
    return {
      pause_resume_mode: 'handoff',
      pause_resume_title: PAUSE_RESUME_TITLES.handback,
      pause_resume_attempt_id:
        typeof item.attempt_id === 'string' ? item.attempt_id : null
    };
  }
  if (item.paused_handback === 'refused') {
    return {
      pause_resume_mode: 'disabled',
      pause_resume_title: PAUSE_RESUME_TITLES.takeover
    };
  }
  return {
    pause_resume_mode: 'dialog',
    pause_resume_title: PAUSE_RESUME_TITLES.dialog
  };
}

/**
 * Which button is a row's `[Worker에 작업 재개 요청]`; `resume` is a paused row's
 * slot-1 `▶ 재개` (UI-6kj0 §3.2).
 *
 * @typedef {'handoff'|'merge'|'discard'|'external'|'resume'|null} PairAnchor
 */

/** The tooltip while the click only focuses a live conversation's window. */
const FOCUS_TITLE =
  '열린 대화의 대화 세션 창을 앞으로 부릅니다 — 새 세션을 띄우지 않습니다';

/**
 * Which failure, if any, makes this item a 실패 row: the PR 대기 row's own
 * material (`failure_material`, UI-f2sy shared projection), a failed
 * discard on any card, a terminal dispatch residue disposition failure on a
 * 실패 tile (UI-68r5 §3.2), or a quick_fix landing deploy failure the server
 * judged (`landing_deploy_failure`, UI-1fss §4.2). The newest-most-terminal
 * one names the row, in the server's order (`resolveFailureContext`).
 *
 * @param {any} item
 * @returns {ContinueRow|null}
 */
function failureRow(item) {
  const material = item.failure_material || null;
  if (typeof material?.foreign_handoff === 'string') {
    return 'foreign_handoff';
  }
  if (material?.completion_phase === 'holding') {
    return 'verify_hold';
  }
  if (material?.cleanup) {
    return 'cleanup';
  }
  if (material?.completion_phase === 'needs_human') {
    return 'merge_gate';
  }
  if (item.discard?.error) {
    return 'discard';
  }
  if (
    item.run_state === 'failed' &&
    item.failure?.cause === 'stale_work_unresolved'
  ) {
    return 'stale_residue';
  }
  if (item.run_state === 'failed' && item.landing_deploy_failure === true) {
    return 'quickfix_landing';
  }
  return null;
}

/** @param {any} failure */
export function failureResumeKind(failure) {
  const kind = resumeKindOf(failure?.quickfix_landing);
  return kind === 'session' && failure && isRunnerMismatchFailure(failure)
    ? 'restart'
    : kind;
}

export const RESUME_LABEL = 'Worker에 작업 재개 요청';
export const HANDOFF_EFFECT = '작업 폴더·대기열·실행 방식이 달라질 수 있습니다';

/** @typedef {{label:string,title:string,enabled:boolean,op:string,attempt_id?:string|null,exec?:string,account?:boolean,button:'resume'|'resume-alternate'|'handoff'}} OtherAction */

/**
 * @param {any} item
 * @param {any} fields
 * @param {boolean} pending
 */
function otherActions(item, fields, pending) {
  /** @type {OtherAction[]} */
  const actions = [];
  const provider = item.run_state === 'provider_hold';
  const resume =
    item.run_state === 'failed' &&
    failureResumeKind(item.failure) === 'session';
  const held =
    fields.pair_held || holdsConversationOutcome(item.interactive_sessions);
  if (
    (provider || resume) &&
    item.attempt_id &&
    !held &&
    (!fields.handoff_action || fields.handoff_exec)
  ) {
    const enabled = item.failure?.resume_eligible !== false && !pending;
    actions.push({
      button: 'resume',
      label: RESUME_LABEL,
      op: 'worker-attempt-resume',
      attempt_id: item.attempt_id,
      enabled,
      title: pending
        ? '작업 재개 요청 중'
        : enabled
          ? '같은 세션으로 이어서 진행'
          : item.failure?.resume_reason || '지금은 재개할 수 없습니다'
    });
  }
  if (fields.handoff_action) {
    const direct = fields.handoff_op === 'session-worker-handoff';
    const automatic = fields.handoff_exec === 'worker';
    actions.push({
      button: 'handoff',
      label: direct
        ? 'Worker에 넘기기'
        : automatic
          ? '자동 실행으로 전환'
          : RESUME_LABEL,
      op: fields.handoff_op || CONVERSATION_HANDOFF_OP,
      attempt_id: fields.handoff_attempt_id,
      exec: fields.handoff_exec,
      account: fields.handoff_account,
      enabled: fields.handoff_enabled !== false,
      title: pending
        ? 'Worker로 넘기는 중'
        : fields.handoff_title +
          (direct || automatic ? ' · ' + HANDOFF_EFFECT : '')
    });
  }
  if (provider && !held && item.attempt_id) {
    actions.push({
      button: 'resume-alternate',
      label: '다른 방법으로 작업 재개',
      title: pending
        ? '작업 재개 요청 중'
        : '러너·모델·계정을 바꾸거나 새 세션으로 이어갑니다',
      enabled: !pending,
      op: 'worker-attempt-resume',
      attempt_id: item.attempt_id
    });
  }
  return actions;
}

/**
 * Keep the original conversation separate from starting another attempt.
 *
 * @param {any} item - A lane-model item (`id`, `run_state`, `user_paused`,
 * `paused_refusal`, `paused_handback`, `wait`, `wait_reasons`, `discard`,
 * `interactive_sessions`, `human_resume`,
 * `conversation_refusal`) or a PR 대기 row (`failure_material`,
 * `merge_action`).
 * @param {boolean} [resolve_pending]
 * @param {boolean} [handoff_pending]
 * @returns {{ deploy_actions?: DeployActions, other_actions?: OtherAction[],resolve_label?:string,resolve_op?:string,resolve_attempt_id?:string, resolve_action?: boolean, resolve_enabled?: boolean, resolve_title?: string, handoff_action?: boolean, handoff_enabled?: boolean, handoff_title?: string, handoff_attempt_id?: string|null, handoff_op?: string, handoff_exec?: 'worker', handoff_account?: boolean, pair_anchor?: PairAnchor, pair_held?: boolean, discard?: any, discard_action?: boolean, merge_action?: boolean, cleanup_retry_hint?: boolean, pause_resume_mode?: 'dialog'|'handoff'|'disabled', pause_resume_title?: string, pause_resume_attempt_id?: string|null }}
 */
export function tileResolveFields(
  item,
  resolve_pending = false,
  handoff_pending = false
) {
  if (!item?.id) {
    return {};
  }
  const fields = /** @type {any} */ (
    rowResolveFields(item, resolve_pending, handoff_pending)
  );
  const direct = item.kind === 'session' && !item.external_wait;
  if (direct && !item.has_external_wait && !item.handoff_pending) {
    const ref = item.session_refs?.find(
      (/** @type {any} */ entry) => entry?.current
    );
    if (
      ref &&
      ['claude', 'codex', 'agy'].includes(ref.provider) &&
      item.direct_session?.continue.includes(ref.provider)
    ) {
      const remote = ref.locality === 'remote';
      Object.assign(fields, {
        resolve_action: true,
        resolve_op: 'worker-session-continue',
        resolve_enabled: !remote && !resolve_pending,
        resolve_title: remote
          ? SESSION_OPEN_BLOCKED.remote
          : '원래 창을 선택하거나 같은 대화를 복원합니다'
      });
    }
  } else if (
    !direct &&
    !fields.deploy_actions &&
    !fields.pair_held &&
    !holdsConversationOutcome(item.interactive_sessions)
  ) {
    const focus =
      item.session_return === 'focus' ||
      item.continuity?.phase === 'conversation' ||
      item.human_resume?.window === 'open';
    const restore =
      item.session_return === 'restore' ||
      (item.continuity?.phase === 'paused' && item.user_paused);
    if ((focus || restore) && !fields.resolve_action) {
      const reserved = !focus && !!item.human_resume?.pending;
      Object.assign(fields, {
        resolve_action: true,
        resolve_enabled: !resolve_pending && !reserved,
        resolve_title: reserved
          ? RESERVED_SESSION_TITLE
          : focus
            ? FOCUS_TITLE
            : '멈춘 작업의 같은 대화를 복원합니다'
      });
    }
  }
  if (fields.resolve_action) {
    fields.resolve_label = resolve_pending
      ? '확인 중'
      : (fields.resolve_label ?? '이어하기');
    if (!direct) {
      const attempt_id =
        item.attempt_id ||
        projectedAction(item, SESSION_CONTINUE_OP)?.payload?.attempt_id;
      if (attempt_id) {
        fields.resolve_attempt_id = attempt_id;
      }
    }
  }
  const actions = otherActions(item, fields, handoff_pending);
  return {
    ...fields,
    ...openStopFields(item),
    ...(actions.length ? { other_actions: actions } : {})
  };
}

/**
 * Everything {@link tileResolveFields} decides besides an open stop.
 *
 * @param {any} item
 * @param {boolean} resolve_pending
 * @param {boolean} handoff_pending
 * @returns {ReturnType<typeof tileResolveFields>}
 */
function rowResolveFields(item, resolve_pending, handoff_pending) {
  if (!item || !item.id) {
    return {};
  }
  if (
    item.continuity?.phase === 'conversation' &&
    item.run_state === 'running'
  ) {
    if (
      item.continuity.question ||
      ['hold', 'awaiting_answer'].includes(item.continuity.disposition)
    ) {
      return {
        resolve_action: true,
        resolve_enabled: !resolve_pending,
        resolve_title:
          item.continuity.disposition === 'hold'
            ? '원래 창에서 미결 질문만 다시 묻습니다'
            : '원래 창에서 질문에 답하세요'
      };
    }
    return {
      handoff_action: true,
      handoff_enabled: !item.continuity.question && !handoff_pending,
      handoff_attempt_id: item.attempt_id,
      handoff_title: item.continuity.question
        ? '원래 창의 질문에 먼저 답하세요'
        : '이 창에서 승인된 작업 이어가기',
      pair_anchor: 'handoff'
    };
  }
  if (item.continuity?.phase === 'paused' && item.user_paused) {
    return {
      pause_resume_mode: 'dialog',
      pause_resume_title: '같은 창에서 재개',
      pair_anchor: 'resume'
    };
  }
  const held_deploy = item.held_deploy ?? item.merge_step?.held_deploy;
  if (canCheckDeployment(held_deploy)) {
    const sessions = held_deploy.resolve?.interactive_sessions;
    const live = liveConversations(sessions)[0];
    return {
      deploy_actions: {
        operation: held_deploy,
        session: deploymentSession(held_deploy, live),
        focus: !!live,
        label: live ? '이어하기' : '세션에서 해결',
        disabled:
          resolve_pending ||
          holdsConversationOutcome(sessions) ||
          live?.state === 'starting'
      }
    };
  }
  if (item.deploy_wait) {
    return {};
  }
  if (
    item.kind === 'session' &&
    !item.external_wait &&
    !item.has_external_wait &&
    !item.direct_handoff_blocked &&
    !isWorkerIneligible(item.labels) &&
    Array.isArray(item.session_refs) &&
    item.session_refs.some(
      (/** @type {any} */ ref) =>
        ref?.current && ref.provider === 'claude' && ref.locality === 'local'
    )
  ) {
    return {
      handoff_action: true,
      handoff_enabled: !handoff_pending,
      handoff_title: '닫힌 세션의 작업을 보존해 Worker 대기열에 넣습니다',
      handoff_op: 'session-worker-handoff'
    };
  }
  if (item.kind === 'session' && !item.external_wait) {
    return {};
  }
  // Keep the window reopen action independent of the Worker override.
  if (item.exec === 'session') {
    if (
      item.run_state === 'running' &&
      !liveConversations(item.interactive_sessions).some((view) =>
        isResolveWindow(view)
      )
    ) {
      return {};
    }
    if (
      item.failure?.cause === 'session_exited' &&
      !hasLiveConversation(item.interactive_sessions)
    ) {
      if (
        item.run_state !== 'failed' ||
        !item.attempt_id ||
        isWorkerIneligible(item.labels) ||
        holdsConversationOutcome(item.interactive_sessions)
      ) {
        return {};
      }
      return {
        handoff_action: true,
        handoff_enabled: !handoff_pending,
        handoff_title: '같은 작업 폴더에서 Worker가 무인으로 이어갑니다',
        handoff_op: 'worker-attempt-resume',
        handoff_attempt_id: item.attempt_id,
        handoff_exec: 'worker',
        pair_anchor: 'handoff'
      };
    }
  }
  // A `worker-ineligible` Bead never continues headless (UI-lbm5 §4.5): its
  // failure rows carry no `[Worker에 작업 재개 요청]`.
  const original = liveConversations(item.interactive_sessions).find(
    (view) =>
      view.kind === 'inquiry' &&
      (view.conversation?.reentry || view.conversation?.result?.kind === 'hold')
  );
  if (original) {
    return {
      resolve_action: true,
      resolve_enabled: !resolve_pending,
      resolve_title: original.conversation.stop + ' · 원래 창에서 직접 답하세요'
    };
  }
  const handoff = isWorkerIneligible(item.labels) ? null : handoffAction(item);
  const external = projectedAction(item, SESSION_CONTINUE_OP, 'external_job');
  const reasons = Array.isArray(item.wait_reasons) ? item.wait_reasons : [];
  const recovery =
    !!item.wait?.recovery ||
    reasons.some((/** @type {any} */ r) => r && r.kind === 'recovery');
  // 바로 실행 미해결 (UI-9w5l §3.4): the server judged the takeover and put
  // the session op on that same external reason; this reads its code only.
  const takeover = reasons.some(
    (/** @type {any} */ r) =>
      r &&
      r.kind === 'external_job' &&
      r.verdict_reason?.code === 'takeover_unresolved' &&
      Array.isArray(r.actions) &&
      r.actions.some(
        (/** @type {any} */ action) => action?.op === SESSION_CONTINUE_OP
      )
  );
  const failure = failureRow(item);
  // The server's routing order (`handleWorkerResolveInSession`): a recovery
  // wait, then an unresolved takeover, then an 외부 작업 완료 row, then a
  // failure — a failed discard ahead of the park it sits on — then the park,
  // and last a person's own pause (UI-6kj0 §3.1, `user_paused` from the
  // shared `isUserPausedAttempt`).
  /** @type {ContinueRow|null} */
  const row = recovery
    ? 'stop'
    : takeover
      ? 'takeover'
      : external
        ? 'external'
        : (failure ??
          (item.run_state === 'parked'
            ? 'stop'
            : item.run_state === 'paused' && item.user_paused === true
              ? 'paused'
              : null));
  // The paused row's Worker exit is its `▶ 재개` (UI-6kj0 §3.2): no separate
  // `[Worker에 작업 재개 요청]` stands, so the handoff reaches the tile only as
  // `pause_resume_*` material.
  const resume_fields =
    row === 'paused' ? pauseResumeFields(item, handoff, handoff_pending) : {};
  const reserved =
    item.human_resume?.window === 'closed' && !!item.human_resume.pending;
  const handoff_fields =
    handoff && row !== 'paused'
      ? {
          handoff_action: true,
          handoff_enabled: !handoff_pending,
          handoff_title: handoff_pending
            ? 'Worker로 넘기는 중 — 서버 응답을 기다립니다'
            : reserved
              ? RESERVED_RESUME_TITLE
              : handoff.title ||
                '대화 창을 닫고 Worker가 같은 세션을 무인으로 이어갑니다',
          handoff_attempt_id: handoff.attempt_id,
          ...(handoff.account ? { handoff_account: true } : {}),
          ...(handoff.op ? { handoff_op: handoff.op } : {})
        }
      : {};
  const stale_backup =
    item.discard?.operation?.kind === 'stale_work_backup_fresh';
  // A takeover row's handback button (UI-3713 §3.3) stands in the
  // `[Worker에 작업 재개 요청]` place, but the row's own Worker exit keeps the anchor
  // so the held outcome still masks it below.
  const projected_handoff =
    projectedAction(item, CONVERSATION_HANDOFF_OP) !== null;
  const native_anchor = projected_handoff
    ? 'handoff'
    : item.failure_material?.cleanup_retry === true
      ? 'merge'
      : item.discard?.error && !stale_backup
        ? 'discard'
        : external
          ? 'external'
          : null;
  /** @type {PairAnchor} */
  const anchor =
    row === 'paused'
      ? 'resume'
      : (native_anchor ?? (handoff ? 'handoff' : null));
  const held = holdsConversationOutcome(item.interactive_sessions);
  /** @type {{ pair_anchor?: PairAnchor, pair_held?: boolean, discard?: any, discard_action?: boolean, merge_action?: boolean, cleanup_retry_hint?: boolean }} */
  const pair =
    anchor === null && !held ? {} : { pair_anchor: anchor, pair_held: held };
  if (held && anchor === 'discard') {
    // A PR 대기 row also carries the button as its own `discard_action` copy;
    // both are this row's `[Worker에 작업 재개 요청]`.
    pair.discard = { ...item.discard, action: false };
    pair.discard_action = false;
  }
  if (held && anchor === 'merge') {
    pair.merge_action = false;
    if (item.merge_action === true) {
      const outcomes = item.interactive_sessions.filter(
        conversationHoldsOutcome
      );
      const [owner] = liveConversations(outcomes);
      if (
        outcomes.length === 1 &&
        owner?.kind === 'resolve' &&
        !owner.conversation.handoff &&
        owner.conversation.result?.kind === 'takeover' &&
        owner.conversation.handback_allowed !== true
      ) {
        pair.cleanup_retry_hint = true;
      }
    }
  }
  const focus =
    hasLiveConversation(item.interactive_sessions) ||
    item.session_return === 'focus';
  if ((row === null && !focus) || held) {
    return { ...handoff_fields, ...pair, ...resume_fields };
  }
  // A paused row's refused handoff is also stamped on its attempt (UI-6kj0
  // §3.4); the snapshot's `conversation_refusal` stays the fallback.
  const refusal_reason =
    row === 'paused' && typeof item.paused_refusal === 'string'
      ? item.paused_refusal
      : item.conversation_refusal;
  const refusal =
    typeof refusal_reason === 'string' && refusal_reason.length > 0
      ? `이어가기 거절: ${refusal_reason} — `
      : '';
  // A reserved Worker resume holds the same session, so the server opens no
  // new conversation for it (UI-npf7). A window that is already open still
  // comes forward.
  const taken = reserved && !focus;
  return {
    resolve_action: true,
    resolve_label:
      focus || row === 'stop' || row === 'external' || row === 'paused'
        ? '이어하기'
        : '세션에서 해결',
    resolve_enabled: !resolve_pending && !taken,
    resolve_title: resolve_pending
      ? '세션 기동 요청 중 — 서버 응답을 기다립니다'
      : focus
        ? FOCUS_TITLE
        : taken
          ? RESERVED_SESSION_TITLE
          : `${refusal}${
              (row === 'external' || row === 'takeover') &&
              typeof external?.title === 'string'
                ? external.title
                : SESSION_TITLES[/** @type {ContinueRow} */ (row)]
            }`,
    ...handoff_fields,
    ...pair,
    ...resume_fields
  };
}

/** What a repo-operation row's `[이어하기]` opens (UI-jbl1 §3.3). */
const REPO_OPERATION_SESSION_TITLE =
  '새 세션을 저장소 루트에서 대화로 엽니다 — 원인을 읽기 전용으로 진단하고, Worker로 넘기면 Worker가 같은 배포를 한 번 다시 실행합니다';

/**
 * The `[이어하기]` decision of one 저장소 작업 drawer row (UI-jbl1
 * §3.3): the failed manual deploy the server marked `resolve.terminal_failure`
 * offers a separate resolution session, or focuses an existing one.
 *
 * @param {any} operation - A projected repo-operation card.
 * @param {boolean} [resolve_pending]
 * @returns {{ resolve_action?: boolean, resolve_enabled?: boolean, resolve_title?: string, resolve_label?:string, conversation?: any }}
 */
export function repoOperationResolveFields(operation, resolve_pending = false) {
  const material = operation?.resolve;
  if (!material || material.terminal_failure !== true) {
    return {};
  }
  const views = Array.isArray(material.interactive_sessions)
    ? material.interactive_sessions
    : [];
  const live = liveConversations(views)[0];
  const conversation_fields = live ? { conversation: live } : {};
  if (holdsConversationOutcome(views)) {
    return conversation_fields;
  }
  return {
    resolve_action: true,
    resolve_label: live ? '이어하기' : '세션에서 해결',
    resolve_enabled: !resolve_pending,
    resolve_title: resolve_pending
      ? '세션 기동 요청 중 — 서버 응답을 기다립니다'
      : live
        ? FOCUS_TITLE
        : operation.kind === 'verify'
          ? '저장소에서 검증 실패 원인과 로그를 확인할 대화 세션을 엽니다'
          : REPO_OPERATION_SESSION_TITLE,
    ...conversation_fields
  };
}

/** What a session-inquiry row's `[이어하기]` opens (UI-gske §3.3). */
const SESSION_INQUIRY_TITLE =
  '답을 기다리던 해소 세션을 같은 세션(--resume)으로 등록 cwd에서 다시 엽니다 — 등록 세션이 살아 있으면 새로 띄우지 않습니다';

/**
 * The `[이어하기]` decision of one session-inquiry drawer row
 * (UI-gske §3.3, §3.4). A Discord link and local focus can coexist.
 *
 * @param {any} row - A projected session-inquiry row.
 * @param {boolean} [resolve_pending]
 * @returns {{ resolve_action?: boolean, resolve_enabled?: boolean, resolve_title?: string, resolve_label?:string, conversation?: any }}
 */
export function sessionInquiryResolveFields(row, resolve_pending = false) {
  if (!row || (row.state !== 'waiting' && row.state !== 'held')) {
    return {};
  }
  const views = Array.isArray(row.interactive_sessions)
    ? row.interactive_sessions
    : [];
  const live = liveConversations(views)[0];
  const conversation_fields = live ? { conversation: live } : {};

  return {
    resolve_action: true,
    resolve_label: '이어하기',
    resolve_enabled: !resolve_pending,
    resolve_title: resolve_pending
      ? '세션 기동 요청 중 — 서버 응답을 기다립니다'
      : live
        ? FOCUS_TITLE
        : SESSION_INQUIRY_TITLE,
    ...conversation_fields
  };
}
