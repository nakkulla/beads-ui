/**
 * Same-session conversation launcher for a stopped Worker attempt (UI-nuwy
 * §3.2, superseding the UI-gjp2 fork inquiry).
 *
 * Every string-valued `awaiting_user` park and every conversation-target
 * recovery wait (`session-stall.js`) reaches this module. `onParkedAttempt` is
 * the automatic trigger and obeys the ONE conversation auto-launch switch the
 * failure conversation shares (`conversation-settings.js`, else config.toml
 * `worker_direction_inquiry.enabled`, UI-jbl1 §3.4);
 * `launchForClick` is the user's explicit `[세션에서 이어가기]` action and
 * deliberately ignores that automatic-launch gate. Both reopen the attempt's
 * OWN runner session interactively in tmux — no fork — with the one dotfiles
 * entry block as its first input, at most one live conversation pane per Bead.
 *
 * Four properties are load-bearing:
 *
 *   - NO-THROW. `onParkedAttempt` is called fire-and-forget from a queue
 *     transition, so every path is wrapped and the returned promise ALWAYS
 *     resolves. Nothing here may fail an attempt settlement.
 *   - FAIL-CLOSED ON TMUX. A tmux that cannot be reached means liveness cannot
 *     be judged, and a duplicate nobody could rule out is worse than no
 *     session: the launch is skipped and the notification says why.
 *   - ONE PROCESS PER SESSION ID. The attempt's runner process must be proven
 *     gone before its session is reopened; an alive or unobservable runner
 *     refuses the launch instead of letting two processes write one session.
 *   - THE MARKER PRECEDES THE CLI. The pane's `@bdui_inquiry_bead` option is
 *     written by the wrapper BEFORE it execs the runner, so a marker-less live
 *     conversation cannot exist and pane liveness stays a sound duplicate
 *     guard across a server restart.
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isUserPausedAttempt } from '../../app/utils/active-attempts.js';
import { DEFAULT_INQUIRY_TMUX_SESSION } from '../config.js';
import {
  conversationAutoLaunchEnabled,
  freshConversationRuntime,
  getConversationSettings
} from '../conversation-settings.js';
import { debug } from '../logging.js';
import { listAgyAccounts } from '../routes/agy-usage.js';
import { resolveCswapPath } from '../routes/claude-usage.js';
import { matchingAgySlots } from './agy-active-account.js';
import { activeAgySlot } from './agy-model-list.js';
import {
  conversationResultFormat,
  resultPublisherPath
} from './attempt-facts.js';
import { workflowReferencePath } from './attempt-facts.js';
import {
  attemptWindowEnded,
  awaitRestored,
  focusAttemptWindow
} from './attempt-return.js';
import { isNoProgressStop } from './authoring-evidence.js';
import { CONVERSATION_FORCE_ENV } from './force/caller.js';
import { isImplementationSource } from './implementation-attempt.js';
import {
  DEFAULT_START_TOLERANCE_MS,
  observeProcessIdentity
} from './process-controller.js';
import { resultRecordEnv } from './result-record.js';
import { agyConversationArgs } from './runner/agy.js';
import { UNKNOWN_RUNNER } from './runner/index.js';
import {
  launchOnActiveLogin,
  sessionLaunchAccountOptions
} from './session-launch-accounts.js';
import { qualifyAttemptSession } from './session-ref.js';
import { SessionReviewReply } from './session-review.js';
import { conversationStopLabel } from './session-stall.js';
import { codexSessionsRoot } from './state-paths.js';
import {
  clearConversationOpening,
  recoverConversationOpening,
  reserveConversationOpening,
  uncertainConversationOpening
} from './tmux-launcher.js';
// The tmux launch primitives are shared with the failure conversation
// (`resolve-session.js`, UI-jw27 §4). The marker option and the entry block
// stay this module's; the other two launchers fill the same block.
import {
  INQUIRY_PANE_MARKER,
  createTmuxLauncher,
  shellQuote
} from './tmux-launcher.js';
import {
  claimDecisionNotice,
  validWorkerDecision,
  workerDecisionEnv
} from './work-recovery-policy.js';

const default_log = debug('worker:direction-inquiry');

/** The pane option that names the Bead a conversation window belongs to. */
const PANE_MARKER = INQUIRY_PANE_MARKER;

/** What a field with nothing behind it prints, rather than an empty slot. */
const ABSENT = '(없음)';

/** @import { ConversationRuntime } from './attempt-facts.js' */
const SLOT_REFERENCE = '<이 파일의 설치 경로>';
const SPEC_AUTHORING_REFERENCE = 'spec-authoring-conversation.md';

/** Verbatim dotfiles spec-authoring-conversation.md (prerequisite entry) text block, without a trailing newline. */
export const SPEC_AUTHORING_ENTRY_BLOCK = [
  '이 세션은 Worker 대기열 작업을 막는 선행 Bead를 분류하고 그 route의 승인까지 마치도록 열린 선행 작성 대화다. 사용자는 이 창이나 Discord 스레드에서 답한다.',
  '- 대상 Bead: <대상 Bead ID>',
  '- 막힌 원 Bead: <원 Bead ID 목록>',
  '- 선행 조건: <원 Bead마다 `prerequisite:` notes 줄의 조건 | (없음)>',
  '- 원 attempt: <원 attempt ID | (없음)>',
  '- 보존 워크트리: <경로 | (없음)>',
  '- 열린 경로: <자동 | 클릭>',
  '',
  '절차: <이 파일의 설치 경로>의 `### 선행 스펙 작성 대화 절차`를 파일 읽기 도구로 읽고 따른다.',
  '금지: 원 Bead의 상태·클레임·Worker 대기열 자리·보존 워크트리를 바꾸지 않는다.'
].join('\n');

/**
 * Fill only server-owned slots in one pass, without rescanning inserted text.
 * The `열린 경로` slot reads `자동` only when `automatic` is true, else `클릭`.
 *
 * @param {{ runtime: ConversationRuntime, bead_id: string, originals?: string|null, prerequisites?: string|null, attempts?: string|null, worktrees?: string|null, automatic?: boolean }} input
 * @param {string} [home_dir]
 * @returns {string}
 */
export function fillSpecAuthoringEntry(input, home_dir) {
  /** @type {Record<string, string>} */
  const slots = {
    '<대상 Bead ID>': input.bead_id || ABSENT,
    '<원 Bead ID 목록>': input.originals || ABSENT,
    '<원 Bead마다 `prerequisite:` notes 줄의 조건 | (없음)>':
      input.prerequisites || ABSENT,
    '<원 attempt ID | (없음)>': input.attempts || ABSENT,
    '<경로 | (없음)>': input.worktrees || ABSENT,
    '<자동 | 클릭>': input.automatic === true ? '자동' : '클릭',
    [SLOT_REFERENCE]: workflowReferencePath(
      input.runtime,
      SPEC_AUTHORING_REFERENCE,
      home_dir
    )
  };
  return SPEC_AUTHORING_ENTRY_BLOCK.replace(
    /<[^>]+>/g,
    (slot) => slots[slot] ?? slot
  );
}

/** Verbatim dotfiles spec-authoring-conversation.md (follow-up entry) text block, without a trailing newline. */
export const FOLLOWUP_SPEC_AUTHORING_ENTRY_BLOCK = [
  '이 세션은 스펙 미발행 spec_backed 후속의 스펙을 쓰도록 열린 후속 스펙 작성 대화다. 사용자는 이 창이나 Discord 스레드에서 답한다.',
  '- 대상 Bead: <대상 Bead ID | (없음)>',
  '- 출처 Bead 목록: <출처 Bead ID 목록 | (없음)>',
  '- 출처 attempt: <출처 attempt ID | (없음)>',
  '- 출처 보존 워크트리: <경로 | (없음)>',
  '- 열린 경로: <자동 | 클릭>',
  '',
  '절차: <이 파일의 설치 경로>의 `### 후속 스펙 작성 대화 절차`를 파일 읽기 도구로 읽고 따른다.',
  '금지: 출처 Bead의 상태·클레임·Worker 대기열 자리·보존 워크트리를 바꾸지 않는다.'
].join('\n');

/**
 * @param {{ runtime: ConversationRuntime, bead_id: string, sources: string[], attempt?: string, worktree?: string|null, automatic?: boolean }} input
 * @param {string} [home_dir]
 */
export function fillFollowupSpecAuthoringEntry(input, home_dir) {
  /** @type {Record<string, string>} */
  const slots = {
    '<대상 Bead ID | (없음)>': input.bead_id || ABSENT,
    '<출처 Bead ID 목록 | (없음)>': input.sources.join(', ') || ABSENT,
    '<출처 attempt ID | (없음)>': input.attempt || ABSENT,
    '<경로 | (없음)>': input.worktree || ABSENT,
    '<자동 | 클릭>': input.automatic === true ? '자동' : '클릭',
    [SLOT_REFERENCE]: workflowReferencePath(
      input.runtime,
      SPEC_AUTHORING_REFERENCE,
      home_dir
    )
  };
  return FOLLOWUP_SPEC_AUTHORING_ENTRY_BLOCK.replace(
    /<[^>]+>/g,
    (slot) => slots[slot] ?? slot
  );
}

/** Verbatim dotfiles worker-conversation-entry.md text block, without a trailing newline. */
export const CONVERSATION_ENTRY_BLOCK = [
  '이 세션은 Worker 작업이 <대화 사유>에 이르러 지금 사용자와 대화하도록 다시 열렸다. 사용자는 이 창이나 Discord 스레드에서 답한다.',
  '- 대화 사유: <멈춤 awaiting_user=<값> | 멈춤 recovery:<authority|no_progress|credential> | 멈춤 recovery:<옛 사유> (옛 기록) | 멈춤 paused | 실패 <클래스> · <원인 코드> | 외부 작업 완료 <wait_id>>',
  '- 상황: <세션이 남긴 문장 | 일시정지 문장 | 실패 진단 | 외부 작업 완료 블록>',
  '- 구현 워크트리: <path>',
  '- target_base 체크아웃: <path>',
  '',
  '절차: <이 파일의 설치 경로>에서 대화 사유에 맞는 절을 파일 읽기 도구로 읽고 따른다.',
  '',
  '금지(마무리 전): push·PR·발행·배포·릴리스(예외: 머지 전 검증 보류의 같은 PR 브랜치 수정 커밋 push) · 머지·폐기 실행, Worker 큐 상태 편집, 실패 기록 삭제 · Bead 상태 변경 · metadata 영수증 쓰기와 `awaiting_user` 해제(예외: 사용자 답 턴에서만 쓸 수 있는 `plan_approval=user@<sha>`와, 그와 같은 쓰기로 하는 `awaiting_user` 해제; 추가 예외: 1의 자동 진행 조건이 선 실패 대화의 `자동 진행:` notes 한 줄과 화면 잠금 넘김의 `잠금 해제: <대화 사유> — mac-unlock <결과>` notes 한 줄) · 외부 리뷰어 dispatch · 공급자 세션 상태 파일 직접 수정 · 중첩 헤드리스 세션 기동. 자가 수리 단계만의 예외: 대상 rig의 `bd create`·수정 Bead 본문·인계 영수증·`route` 핀·출처 간선, 그 수정 Bead 하나의 Worker 대기열 배치, 위 notes 줄, 같은 원인 반복 멈춤의 `blocks` 간선, 머지 전 검증 보류의 base 쪽 원인 갈래에서 배치 되읽기 뒤 원 Bead `base_red_followup` 쓰기만 허용한다. 막힌 행의 상태·큐·실패 기록과 그 밖의 금지는 그대로다. 화면 잠금 넘김의 예외는 1의 `mac-unlock` 한 번과 3의 화면 잠금 해제 결과 줄이다.',
  '',
  '워커가 이어감 · <결정 한 줄>',
  '이 대화에서 마무리 · <한 줄>',
  '나중에 · <한 줄>',
  '수정 대기 · <수정 Bead ID> — <원인 한 줄>',
  '자동 진행 · 실패 단계 재실행 — <원인이 사라졌다는 근거 한 줄> — 되돌리기: 없음 — <사유 한 줄>'
].join('\n');

/** The server-owned slots; every other `<…>` belongs to the session. */
const SLOT_REASON_LINE =
  '- 대화 사유: <멈춤 awaiting_user=<값> | 멈춤 recovery:<authority|no_progress|credential> | 멈춤 recovery:<옛 사유> (옛 기록) | 멈춤 paused | 실패 <클래스> · <원인 코드> | 외부 작업 완료 <wait_id>>';
const SLOT_REASON = '<대화 사유>';
const SLOT_SITUATION_LINE =
  '- 상황: <세션이 남긴 문장 | 일시정지 문장 | 실패 진단 | 외부 작업 완료 블록>';
const SLOT_WORKTREE = '- 구현 워크트리: <path>';
const SLOT_CHECKOUT = '- target_base 체크아웃: <path>';

/**
 * The `대화 사유` of a 멈춤 conversation: the stop label
 * (`session-stall.js` `conversationStopLabel`) under the kind word, or null
 * when no label could be read.
 *
 * @param {string|null|undefined} stop
 * @returns {string|null}
 */
export function stopConversationReason(stop) {
  return typeof stop === 'string' && stop.length > 0 ? `멈춤 ${stop}` : null;
}

/**
 * The `대화 사유` of a 실패 conversation: `실패 <클래스> · <원인 코드>`.
 *
 * @param {{ failure_class: string, reason: string }} failure
 * @returns {string}
 */
export function failureConversationReason(failure) {
  return `실패 ${failure.failure_class} · ${failure.reason}`;
}

/**
 * The `대화 사유` an 외부 작업 완료 conversation prints: the kind words and
 * the completed wait's id.
 *
 * @param {string} wait_id
 * @returns {string}
 */
export function externalConversationReason(wait_id) {
  return `외부 작업 완료 ${wait_id}`;
}

/**
 * Fill the entry block's server-owned slots in ONE pass, so an inserted value
 * that quotes a slot is never rescanned. The opening sentence and the reason
 * line take the same value; the two `<path>`
 * slots are told apart by their line prefix. The three launchers share this
 * one filler (UI-18a5 §3.3).
 *
 * @param {{ runtime: ConversationRuntime, reason: string|null, situation: string|null, worktree: string|null, checkout: string|null, result_record_version?: number|null }} input
 * @param {string} [home_dir]
 * @returns {string}
 */
export function fillConversationEntry(input, home_dir) {
  const reason = input.reason || ABSENT;
  /** @type {Map<string, string>} */
  const values = new Map([
    [SLOT_REASON_LINE, `- 대화 사유: ${reason}`],
    [SLOT_REASON, reason],
    [SLOT_SITUATION_LINE, `- 상황: ${input.situation || ABSENT}`],
    [SLOT_WORKTREE, `- 구현 워크트리: ${input.worktree || ABSENT}`],
    [SLOT_CHECKOUT, `- target_base 체크아웃: ${input.checkout || ABSENT}`],
    [
      SLOT_REFERENCE,
      workflowReferencePath(
        input.runtime,
        'worker-conversation-entry.md',
        home_dir
      )
    ]
  ]);
  const pattern = new RegExp(
    [...values.keys()]
      .map((slot) => slot.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
      .join('|'),
    'g'
  );
  const block =
    input.result_record_version === 1
      ? CONVERSATION_ENTRY_BLOCK.replace(
          /워커가 이어감 ·.*\n이 대화에서 마무리 ·.*\n나중에 ·.*/,
          () =>
            `python3 "${resultPublisherPath(input.runtime, home_dir)}" <handoff|takeover|hold> "<한 줄>"`
        )
      : CONVERSATION_ENTRY_BLOCK;
  return block.replace(pattern, (slot) => values.get(slot) ?? slot);
}

/**
 * The sentence a park left: the last notes line naming this park's value,
 * else the last `park:` line, printed as-is.
 *
 * @param {unknown} notes
 * @param {string} awaiting_user
 * @returns {string|null}
 */
export function parkSentence(notes, awaiting_user) {
  if (typeof notes !== 'string' || notes.length === 0) {
    return null;
  }
  const lines = notes.split('\n').map((line) => line.trim());
  const own = lines.filter((line) => line.startsWith(`park: ${awaiting_user}`));
  if (own.length > 0) {
    return own[own.length - 1];
  }
  const any = lines.filter((line) => line.startsWith('park:'));
  return any.length > 0 ? any[any.length - 1] : null;
}

/**
 * The `상황` of a person's own pause (UI-6kj0 §3.3): the session asked
 * nothing, so beads-ui states the one fact it knows. Exported for tests.
 */
export const PAUSED_SITUATION =
  '사용자가 Worker 실행을 일시정지했다 — 세션이 묻던 질문은 없다';

/**
 * The blocker sentence a recovery wait left: the summary's first line without
 * its leading `blocker:`.
 *
 * @param {unknown} summary
 * @returns {string|null}
 */
export function recoverySentence(summary) {
  if (typeof summary !== 'string') {
    return null;
  }
  const first = summary
    .split('\n')[0]
    .replace(/^blocker:\s*/, '')
    .trim();
  return first.length > 0 ? first : null;
}

/**
 * @typedef {Object} InquiryOutcome
 * @property {boolean} launched
 * @property {'launched'|'already_running'|'not_launched'} session
 * @property {string|null} reason
 * @property {'resume'|'fresh'} mode
 * @property {'attempt'|'fresh'} [source]
 * @property {string|null} fallback_reason
 * @property {string|null} session_id
 * @property {'claude'|'codex'|'agy'} runner - The provider the window actually runs.
 * The attempt's own runner for a same-session conversation; a fresh fallback
 * keeps the same provider.
 * @property {string|null} command
 * @property {boolean} bridge_active
 * @property {import('./tmux-launcher.js').LaunchPlacement|null} [placement] -
 * Where the window actually opened or was found; null when not launched.
 * @property {string|null} tmux_session
 * @property {string|null} tmux_window
 * @property {string|null} [stop] - The stop label the entry block printed.
 * @property {string|null} [sentence] - The session's own sentence.
 * @property {boolean} [uncertain] - Nobody can say whether the window opened.
 */

// Re-exported rather than re-implemented: the wrapper's quoting is the shared
// launcher's, and this module's own tests still assert it here.
export { shellQuote };

/**
 * @typedef {Object} DirectionInquiryDeps
 * @property {() => any} getConfig - Runtime config accessor (server/config.js).
 * @property {{ readIssue: (workspace: string, bead_id: string) => Promise<any> }} bd
 * @property {{ conversationConfirm?: (input: any) => Promise<unknown>|unknown }} notifier
 * @property {import('./tmux-launcher.js').TmuxLauncherDeps['runSessionHub']} [runSessionHub]
 * @property {() => string|null} [resolveClaude]
 * @property {(runner: string) => string|null} [resolveRunner]
 * @property {(workspace: string, issue: any) => 'claude'|'codex'|'agy'|null} [currentRunner]
 * @property {(file_path: string) => { mtimeMs: number }} [statFile]
 * @property {() => number} [now]
 * @property {(ms: number) => Promise<unknown>} [sleep]
 * @property {{ recordInteractiveSession: (workspace: string, record: any) => ({ ok: boolean }|void) }} [store]
 * @property {(...args: any[]) => void} [log]
 * @property {string} [heartbeatPath]
 * @property {{ home_dir?: string, hostname?: string, fs?: any, now?: () => number }} [sessionRefOptions]
 * @property {(workspace: string, attempt_id: string) => any|Promise<any>} [readAttempt] - Injected queue-store lookup; omission reads as unavailable rather than importing the runtime back through a cycle.
 * @property {(workspace:string,bead_id:string)=>{attempt:any,window:any}} [currentInquiry]
 * @property {(session_id:string)=>Promise<boolean>} [sessionEnded]
 * @property {(workspace: string, bead_id: string) => boolean} [handoffPending] - Injected queue-store judgment (`holdsHandoffReservation`): whether this Bead's inquiry record still holds an unsettled handoff reservation. Omission reads as none pending; the store's own write guard still refuses the overwrite.
 * @property {(workspace: string, attempt_id: string) => boolean} [attemptSpent] - Injected queue-store judgment: whether a child attempt already carries this one as `resumed_from`. A paused conversation (UI-6kj0 §3.3) opens only on an unspent pause; omission reads as unspent.
 * @property {(pid: number) => { ok: true, identity: { pid: number, process_started_at: number } }|{ ok: false, reason: string }} [observeProcess]
 * @property {(file_path: string) => boolean} [existsSync]
 * @property {(config_enabled: boolean) => boolean} [autoLaunchEnabled] - The
 * shared switch over config.toml's own reading (UI-jbl1 §3.4).
 * @property {() => import('../conversation-settings.js').ConversationSettingValues} [conversationSettings] -
 * Read per launch for a fresh fallback's runtime.
 * @property {(runner: string) => string[]} [launchFlags] - Passed to the
 * launcher; defaults to the stored settings' model/effort flags.
 * @property {import('./tmux-launcher.js').TmuxLauncherDeps['agyModels']} [agyModels] -
 * Passed to the launcher; defaults to the process-wide agy model list.
 */

/**
 * Build the conversation launcher.
 *
 * @param {DirectionInquiryDeps} deps
 */
export function createDirectionInquiry(deps) {
  const log = deps.log || default_log;
  const observeProcess = deps.observeProcess || observeProcessIdentity;
  const existsSync =
    deps.existsSync || ((/** @type {string} */ p) => fs.existsSync(p));
  const launcher = createTmuxLauncher({
    ...(deps.runSessionHub ? { runSessionHub: deps.runSessionHub } : {}),
    ...(deps.resolveClaude ? { resolveClaude: deps.resolveClaude } : {}),
    ...(deps.resolveRunner ? { resolveRunner: deps.resolveRunner } : {}),
    ...(deps.statFile ? { statFile: deps.statFile } : {}),
    ...(deps.now ? { now: deps.now } : {}),
    ...(deps.heartbeatPath ? { heartbeatPath: deps.heartbeatPath } : {}),
    ...(deps.launchFlags ? { launchFlags: deps.launchFlags } : {}),
    ...(deps.agyModels ? { agyModels: deps.agyModels } : {}),
    log
  });
  const autoLaunchEnabled =
    deps.autoLaunchEnabled || conversationAutoLaunchEnabled;
  // Reserve a bead synchronously before either public entry reaches its first
  // `await`. Otherwise two calls in one tick both observe no owner and launch
  // duplicate panes before either can publish its marker. A paused attempt's
  // resume and a closed wait's resume take this SAME reservation (UI-6kj0
  // §3.3) through `reserve`, so a launch and a resume of one Bead can never
  // both proceed.
  /** @type {Set<string>} */
  const in_flight = new Set();

  /** Read automatic enablement and the shared tmux session name. */
  function readInquiryConfig() {
    /** @type {any} */
    let section;
    try {
      section = deps.getConfig()?.worker_direction_inquiry;
    } catch (err) {
      // Broken config cannot prove automatic launch was authorized. Read it as
      // disabled while retaining the default socket name for click responses.
      log('config read failed: %o', err);
      return { enabled: false, tmux_session: DEFAULT_INQUIRY_TMUX_SESSION };
    }
    const name = section?.tmux_session;
    /** @type {boolean} */
    let enabled = false;
    try {
      enabled = autoLaunchEnabled(section?.enabled === true) === true;
    } catch (err) {
      log('conversation switch read failed: %o', err);
    }
    return {
      enabled,
      tmux_session:
        typeof name === 'string' && name.length > 0
          ? name
          : DEFAULT_INQUIRY_TMUX_SESSION
    };
  }

  /**
   * Read an attempt through the injected queue-store seam.
   *
   * @param {string} workspace
   * @param {string} attempt_id
   */
  async function readAttempt(workspace, attempt_id) {
    try {
      if (!deps.readAttempt) {
        return null;
      }
      return await deps.readAttempt(workspace, attempt_id);
    } catch (err) {
      log('attempt read failed for %s: %o', attempt_id, err);
      return null;
    }
  }

  /**
   * The runner current execution settings name, without an attempt's own
   * session to follow. A name that is no registered runner is null, never
   * Claude (UI-6o70); with no resolver injected the lane default is claude.
   *
   * @param {string} workspace
   * @param {any} issue
   * @returns {'claude'|'codex'|'agy'|null}
   */
  function currentRunnerOf(workspace, issue) {
    if (typeof deps.currentRunner !== 'function') {
      return 'claude';
    }
    const runner = deps.currentRunner(workspace, issue);
    return runner === 'claude' || runner === 'codex' || runner === 'agy'
      ? runner
      : null;
  }

  /**
   * Choose the attempt's own session, else a fresh session of the same
   * provider. The worktree must exist too: Claude resolves `--resume` by the
   * cwd's project, so the session cannot be reopened anywhere else.
   *
   * @param {string} workspace
   * @param {any} issue
   * @param {any} attempt
   * @param {boolean} worktree_present
   * @returns {{ session_id: string|null, runner: 'claude'|'codex'|'agy'|null, source: 'attempt'|'fresh', fallback_reason: string|null }}
   * `runner` is null when the settings name no registered runner (UI-6o70).
   */
  function conversationTarget(workspace, issue, attempt, worktree_present) {
    const own = qualifyAttemptSession({
      attempt,
      options: deps.sessionRefOptions || {}
    });
    const runner = own.provider ?? currentRunnerOf(workspace, issue);
    if (own.ok && worktree_present) {
      return {
        session_id: own.session_id,
        runner,
        source: 'attempt',
        fallback_reason: null
      };
    }
    // A fresh fallback takes the configured runtime (UI-jbl1 §3.4); the
    // attempt's own session above always keeps its runtime.
    /** @type {'claude'|'codex'|'agy'|null} */
    let fresh_runner = runner;
    try {
      fresh_runner = freshConversationRuntime(
        (deps.conversationSettings || getConversationSettings)(),
        runner
      );
    } catch (err) {
      log('conversation settings read failed: %o', err);
    }
    return {
      session_id: null,
      runner: fresh_runner,
      source: 'fresh',
      fallback_reason: own.ok ? 'worktree_missing' : own.reason
    };
  }

  /**
   * One process per session id: the attempt's runner must be proven gone.
   * A recycled pid (different start time) is gone too.
   *
   * @param {any} attempt
   * @returns {string|null} The refusal reason, or null when the launch may go.
   */
  function runnerLivenessRefusal(attempt) {
    const identity = attempt?.process_identity;
    if (!identity || typeof identity.pid !== 'number') {
      return null;
    }
    /** @type {ReturnType<typeof observeProcessIdentity>} */
    let observed;
    try {
      observed = observeProcess(identity.pid);
    } catch (err) {
      log('runner observation failed for %s: %o', attempt.attempt_id, err);
      return 'runner_liveness_unknown';
    }
    if (!observed.ok) {
      return observed.reason === 'process_gone'
        ? null
        : 'runner_liveness_unknown';
    }
    const started_at = identity.started_at;
    if (
      typeof started_at === 'number' &&
      Math.abs(observed.identity.process_started_at - started_at) >
        DEFAULT_START_TOLERANCE_MS
    ) {
      return null;
    }
    return 'runner_alive';
  }

  /**
   * Create a uniform not-launched response.
   *
   * @param {string} reason
   * @param {{ stop?: string|null, sentence?: string|null, runner?: 'claude'|'codex'|'agy' }} [facts]
   * @returns {InquiryOutcome}
   */
  function refusal(reason, facts = {}) {
    return {
      launched: false,
      session: 'not_launched',
      reason,
      mode: 'fresh',
      fallback_reason: null,
      session_id: null,
      runner: facts.runner ?? 'claude',
      command: null,
      bridge_active: launcher.bridgeActive(),
      placement: null,
      tmux_session: null,
      tmux_window: null,
      stop: facts.stop ?? null,
      sentence: facts.sentence ?? null
    };
  }

  /**
   * Map the shared launcher result to the click response contract. The window
   * coordinates are the launcher's, since it alone chose the session.
   *
   * @param {import('./tmux-launcher.js').LaunchOutcome} outcome
   * @param {{ session_id: string|null, runner: 'claude'|'codex'|'agy', source: 'attempt'|'fresh', fallback_reason: string|null }} target
   * @param {{ tmux_session: string, bead_id: string, stop: string|null, sentence: string|null }} place
   * @param {string|null} launch_session_id
   * @returns {InquiryOutcome}
   */
  function inquiryOutcome(outcome, target, place, launch_session_id) {
    const same = target.session_id !== null;
    return {
      launched: outcome.session === 'launched',
      session: outcome.session,
      reason: outcome.session === 'not_launched' ? outcome.reason : null,
      mode: same ? 'resume' : 'fresh',
      source: target.source,
      fallback_reason: target.fallback_reason,
      session_id: same ? target.session_id : launch_session_id,
      runner: target.runner,
      command: same
        ? target.runner === 'codex'
          ? `codex resume ${shellQuote(/** @type {string} */ (target.session_id))}`
          : target.runner === 'agy'
            ? `agy --conversation ${shellQuote(/** @type {string} */ (target.session_id))}`
            : `claude --resume ${shellQuote(/** @type {string} */ (target.session_id))}`
        : target.runner === 'claude'
          ? `claude --session-id ${shellQuote(/** @type {string} */ (launch_session_id))}`
          : target.runner,
      bridge_active: launcher.bridgeActive(),
      placement:
        outcome.session === 'not_launched' ? null : (outcome.placement ?? null),
      tmux_session:
        outcome.session === 'not_launched'
          ? null
          : (outcome.tmux_session ?? place.tmux_session),
      tmux_window:
        outcome.session === 'not_launched'
          ? null
          : (outcome.tmux_window ?? place.bead_id),
      stop: place.stop,
      sentence: place.sentence
    };
  }

  /**
   * Build and launch one conversation.
   *
   * @param {any} input
   * @param {boolean} automatic
   * @param {ReturnType<typeof import('./session-review.js').manualReviewGate>} [review]
   * @returns {Promise<{ outcome: InquiryOutcome, title: string|null, repo: string, stop: string|null }>}
   */
  async function dispose(input, automatic, review) {
    const workspace = String(input.workspace ?? '');
    const bead_id = String(input.bead_id ?? '');
    const attempt_id = String(input.attempt_id ?? '');
    const awaiting_user = String(input.awaiting_user ?? '');
    const repo =
      typeof input.repo === 'string' && input.repo.length > 0
        ? input.repo
        : workspace;
    // A person's own pause opens only from a click (UI-6kj0 §3.3): pausing
    // launches nothing, so the automatic path never reads this flag.
    const paused = !automatic && input.paused === true;
    const attempt = await readAttempt(workspace, attempt_id);
    const recovery = paused
      ? null
      : (input.recovery ?? attempt?.cause_detail?.recovery ?? null);
    const stop = paused
      ? conversationStopLabel({ paused: true })
      : (conversationStopLabel({
          awaiting_user,
          recovery,
          blockers: attempt?.cause_detail?.blockers || []
        }) ??
        // A click may open any recovery wait; its label names the reason as is.
        (typeof recovery?.reason === 'string'
          ? `recovery:${recovery.reason}`
          : null));
    /** @type {any} */
    let issue = null;
    try {
      issue = await deps.bd.readIssue(workspace, bead_id);
    } catch (err) {
      log('bd read failed for %s: %o', bead_id, err);
    }
    const sentence = paused
      ? PAUSED_SITUATION
      : awaiting_user
        ? parkSentence(issue?.notes, awaiting_user)
        : recoverySentence(attempt?.cause_detail?.summary);
    const facts = { stop, sentence };
    const previous = attempt?.cause_detail?.conversation;
    const held =
      previous?.ended_by === 'hold' &&
      !attempt.cause_detail?.tool_failure &&
      (!attempt.worker_decision ||
        attempt.worker_decision.outcome?.action === 'ask');
    const reentry =
      !paused &&
      !attempt?.cause_detail?.tool_failure &&
      (held ||
        (!automatic &&
          (recovery?.reason === 'authority' ||
            awaiting_user ||
            attempt?.worker_decision?.outcome?.action === 'ask')));
    if (
      (automatic && held) ||
      (reentry && recoverConversationOpening(workspace, bead_id + ':inquiry'))
    ) {
      return {
        outcome: refusal('inquiry_in_flight', facts),
        title: null,
        repo,
        stop
      };
    }
    if (!issue || typeof issue !== 'object') {
      return {
        outcome: refusal('bd_unavailable', facts),
        title: null,
        repo,
        stop
      };
    }
    const title = typeof issue.title === 'string' ? issue.title : null;
    const attempt_repo =
      typeof attempt?.repo === 'string' && attempt.repo.length > 0
        ? attempt.repo
        : null;
    if (!attempt || attempt_repo === null) {
      return {
        outcome: refusal('attempt_unavailable', facts),
        title,
        repo,
        stop
      };
    }
    // The same reading for a stop `[워커로 이어가기]` may continue: one session
    // never gets both a conversation and a Worker.
    const stopped =
      !paused &&
      attempt.status === 'waiting' &&
      !!recovery &&
      recovery.reason !== 'provider';
    function continued() {
      if (!stopped) {
        return null;
      }
      const latest = deps.currentInquiry?.(workspace, bead_id)?.attempt;
      return deps.attemptSpent?.(workspace, attempt_id) === true ||
        (!!latest && latest.attempt_id !== attempt_id)
        ? 'already_resumed'
        : (latest ?? attempt).resume_reserved
          ? 'resume_reserved'
          : null;
    }
    const taken = continued();
    if (taken) {
      return { outcome: refusal(taken, facts), title, repo, stop };
    }
    // Read under the reservation: a resume that minted its child before this
    // click reserved has spent the pause, and a resume racing it now is
    // refused by that same reservation (UI-6kj0 §3.3).
    if (
      paused &&
      (!isUserPausedAttempt(attempt) ||
        deps.attemptSpent?.(workspace, attempt_id) === true)
    ) {
      return { outcome: refusal('not_paused', facts), title, repo, stop };
    }
    const worktree = path.join(attempt_repo, '.worktrees', bead_id);
    const checkout = attempt_repo;
    const config = readInquiryConfig();
    if (automatic && !config.enabled) {
      return { outcome: refusal('disabled', facts), title, repo, stop };
    }
    const worktree_present = existsSync(worktree);
    const chosen = conversationTarget(
      workspace,
      issue,
      attempt,
      worktree_present
    );
    if (chosen.runner === null) {
      return { outcome: refusal(UNKNOWN_RUNNER, facts), title, repo, stop };
    }
    const target = { ...chosen, runner: chosen.runner };
    if (
      reentry &&
      target.session_id &&
      deps.sessionEnded &&
      !(await deps.sessionEnded(target.session_id).catch(() => false))
    ) {
      return {
        outcome: refusal('runner_liveness_unknown', facts),
        title,
        repo,
        stop
      };
    }
    if (target.session_id !== null || attempt.cause_detail?.tool_failure) {
      const refused = runnerLivenessRefusal(attempt);
      if (refused !== null) {
        return {
          outcome: refusal(refused, { ...facts, runner: target.runner }),
          title,
          repo,
          stop
        };
      }
    }
    const review_env = review
      ? await review(
          target.session_id === null ? target.runner : null,
          target.session_id === null ? 'fresh' : 'resume',
          target.session_id
        )
      : null;
    if (review) {
      if (in_flight.has(bead_id)) {
        return {
          outcome: refusal('inquiry_in_flight', facts),
          title,
          repo,
          stop
        };
      }
      if (paused && deps.attemptSpent?.(workspace, attempt_id) === true) {
        return { outcome: refusal('not_paused', facts), title, repo, stop };
      }
      const taken = continued();
      if (taken) {
        return { outcome: refusal(taken, facts), title, repo, stop };
      }
      in_flight.add(bead_id);
    }
    try {
      if (
        attempt.cause_detail?.tool_failure &&
        (attempt.cause_detail.repair_recursive ||
          attempt.cause_detail.repair_superseded ||
          deps.attemptSpent?.(workspace, attempt_id))
      ) {
        return {
          outcome: refusal('attempt_unavailable', facts),
          title,
          repo,
          stop
        };
      }
      // A handoff reservation belongs to the reconcile pass that continues it
      // (UI-nuwy §3.4). Checked with no await left before the launch, so a new
      // window can neither reopen the handed-off session nor replace the record.
      if (deps.handoffPending?.(workspace, bead_id) === true) {
        return {
          outcome: refusal('handoff_pending', {
            ...facts,
            runner: target.runner
          }),
          title,
          repo,
          stop
        };
      }
      const result_format = await conversationResultFormat({
        implementation: isImplementationSource(attempt),
        runner: target.runner,
        row: bead_id,
        getConfig: deps.getConfig,
        home_dir: deps.sessionRefOptions?.home_dir
      });
      const reason = stopConversationReason(stop);
      const opening_id =
        isNoProgressStop(reason) || reentry ? randomUUID() : null;
      const entry = fillConversationEntry(
        {
          ...result_format,
          runtime: target.runner,
          reason,
          situation:
            [
              sentence,
              reentry
                ? (held ? '이전 보류는 지난 회차의 결정입니다. ' : '') +
                  '원래 미결 질문만 한 번 다시 묻고 새 사용자 답을 기다리세요. 지난 결정을 다시 발행하거나 작업을 시작하지 마세요.'
                : '',
              attempt.worker_decision?.outcome?.action === 'ask'
                ? '서버가 예약한 질문 ' +
                  attempt.worker_decision.outcome.question_id +
                  '만 한 번 묻는다. 실제 사용자 답과 최신 대상·권한을 대조한 뒤 BDUI_WORKER_DECISION_FILE의 원래 입력에 answer 참조만 추가하고 인계한다. 서버가 worker-decision.py로 답을 한 번 소비한다.'
                : '',
              attempt.cause_detail?.tool_failure
                ? [
                    '현재 시도의 도구 실패를 읽기로 진단한다. 정상 권한 거절, 인증·한도, 근거 부족이면 기존 문의로 둔다. 이 대화에서는 수리 Bead나 간선을 쓰지 않는다.',
                    '기록 ' +
                      attempt.cause_detail.tool_failure.record +
                      ' (0부터, ' +
                      (attempt.log_path || attempt_id) +
                      ')과 소유 저장소의 코드를 확인한다.',
                    (result_format.result_record_version === 1
                      ? '코드 결함이면 hold 발행기 출력 아래에 짧은 JSON 한 줄로 진단을 남긴다. attempt='
                      : '코드 결함이면 기존 나중에 결과 줄 아래에 짧은 JSON 한 줄로 진단을 남긴다. attempt=') +
                      attempt_id +
                      ', record=기록 번호, repo=등록 저장소 절대 경로, file=상대 경로, symbol=코드 식별자, action=인자를 제외한 도구 동작, signal=오류 출력의 고유 문구, reason=정상 거절과 구별한 원인. 같은 수리가 있으면 existing=그 ID. 전체 400자 이내.'
                  ].join('\n')
                : '',
              recovery?.self_repair_exhausted
                ? `자가 수리: 소진 — ${recovery.self_repair_exhausted}`
                : ''
            ]
              .filter(Boolean)
              .join('\n') || null,
          worktree,
          checkout
        },
        result_format.result_record_version === 1
          ? deps.sessionRefOptions?.home_dir
          : undefined
      );
      const block = entry + (opening_id ? `\n개설 표식: ${opening_id}\n` : '');
      const launch_session_id =
        target.session_id === null && target.runner === 'claude'
          ? randomUUID()
          : null;
      // agy takes its first input through `-i`; its conversation id is read
      // from the hub later, like codex's (UI-ufgo Phase 4).
      const command_args =
        target.runner === 'agy'
          ? agyConversationArgs({
              conversation_id: target.session_id,
              prompt: block
            })
          : target.session_id !== null
            ? target.runner === 'codex'
              ? ['resume', target.session_id, block]
              : ['--resume', target.session_id, block]
            : target.runner === 'claude'
              ? [
                  '--session-id',
                  /** @type {string} */ (launch_session_id),
                  block
                ]
              : [block];
      const cwd = worktree_present ? worktree : checkout;
      const conversation = {
        ...result_format,
        ...(reentry ? { reentry: { round: 1, opening_id } } : {}),
        stop: reason ?? ABSENT,
        wait_id: null,
        processed_message_at: null,
        message_excerpt: null,
        result: null,
        handoff: null,
        takeover_notified_at: null
      };
      const opened_at = deps.now ? deps.now() : Date.now();
      const launch_record = {
        bead_id,
        kind: 'inquiry',
        automatic,
        ...(opening_id ? { opening_id } : {}),
        provider: target.runner,
        session_id: target.session_id ?? launch_session_id,
        session_id_source:
          (target.session_id ?? launch_session_id) === null ? null : 'launch',
        mode: target.session_id === null ? 'fresh' : 'resume',
        source: target.source,
        fallback_reason: target.fallback_reason,
        attempt_id: attempt_id || null,
        cwd,
        conversation
      };
      // Both open in the inquiry session; only a click selects the window
      // (UI-1fss §4.4).
      const launched = await launchOnActiveLogin(target.runner, () =>
        launcher.launch({
          env: {
            ...CONVERSATION_FORCE_ENV,
            ...workerDecisionEnv(
              attempt.worker_decision,
              deps.sessionRefOptions?.home_dir
            ),
            ...(validWorkerDecision(attempt.worker_decision)
              ? { BDUI_ATTEMPT_ID: attempt.worker_decision.attempt_id }
              : {}),
            ...review_env,
            ...resultRecordEnv(result_format)
          },
          beforeOpen: () => {
            input.confirm?.();
            const current = deps.currentInquiry?.(workspace, bead_id);
            if (
              reentry &&
              (deps.attemptSpent?.(workspace, attempt_id) ||
                (current &&
                  (current.attempt?.attempt_id !== attempt_id ||
                    current.attempt.session_id !== attempt.session_id ||
                    current.attempt.repo !== attempt.repo ||
                    current.attempt.status !== attempt.status ||
                    current.attempt.withdrawn ||
                    current.attempt.control ||
                    current.window?.settled_at === null)) ||
                deps.handoffPending?.(workspace, bead_id) ||
                recoverConversationOpening(workspace, bead_id + ':inquiry'))
            ) {
              throw new Error('inquiry_in_flight');
            }
            return reserveConversationOpening(
              workspace,
              {
                ...launch_record,
                launched_at: opened_at
              },
              result_format.result_record_version
            );
          },
          marker: PANE_MARKER,
          key: bead_id,
          tmux_session: config.tmux_session,
          window_name: bead_id,
          cwd,
          commandArgs: command_args,
          runner: target.runner,
          placement: automatic ? 'inquiry' : (input.placement ?? 'user')
        })
      );
      if (launched.session === 'launched') {
        let recorded = true;
        try {
          const launched_at =
            result_format.result_record_version === 1 || reentry
              ? opened_at
              : deps.now
                ? deps.now()
                : Date.now();
          if (deps.store) {
            const stored = deps.store.recordInteractiveSession(workspace, {
              ...launch_record,
              forked_from: null,
              failure_class: null,
              tmux_session: launched.tmux_session,
              tmux_window: launched.tmux_window,
              pane_id: launched.pane_id,
              mux: launched.mux,
              cwd,
              launched_at,
              last_seen_alive_at: launched_at,
              settled_at: null,
              settled_by: null,
              state: 'live',
              exit_requested_at: null,
              defer_since: null,
              ...(typeof launched.codex_project_untrusted === 'boolean'
                ? { codex_project_untrusted: launched.codex_project_untrusted }
                : {})
            });
            recorded = stored?.ok !== false;
            if (
              recorded &&
              (opening_id || result_format.result_record_version === 1)
            ) {
              clearConversationOpening(workspace, `${bead_id}:inquiry`);
            }
          } else {
            log('interactive session store unavailable for %s', bead_id);
          }
        } catch (err) {
          recorded = false;
          log('interactive session record failed for %s: %o', bead_id, err);
        }
        if ((paused || stopped) && !recorded) {
          // Once the reservation is released only this record refuses a
          // Worker resume, so a window without one would share its session
          // with that resume (UI-6kj0 §3.3): close it and report the click
          // refused.
          try {
            await launcher.killWindow(
              launched.tmux_session,
              launched.tmux_window,
              { marker: PANE_MARKER, key: bead_id }
            );
          } catch (err) {
            log(
              'unrecorded conversation window close failed for %s: %o',
              bead_id,
              err
            );
          }
          return {
            outcome: refusal('record_failed', facts),
            title,
            repo,
            stop
          };
        }
      }
      return {
        outcome: {
          ...inquiryOutcome(
            launched,
            target,
            {
              tmux_session: config.tmux_session,
              bead_id,
              stop: stop ?? ABSENT,
              sentence
            },
            launch_session_id
          ),
          ...(input.confirm && uncertainConversationOpening(launched)
            ? { uncertain: true }
            : {})
        },
        title,
        repo,
        stop
      };
    } finally {
      if (review) {
        in_flight.delete(bead_id);
      }
    }
  }

  /**
   * Send the one `🙋 확인 필요` notification, no-throw.
   *
   * @param {Record<string, unknown>} input
   */
  async function announce(input) {
    try {
      await deps.notifier.conversationConfirm?.(input);
    } catch (err) {
      // Production notifier is no-throw; injected test/embedding fakes are not
      // bound by that contract and still must not fail attempt settlement.
      log('conversation confirm notify failed: %o', err);
    }
  }

  return {
    /**
     * Restore a stopped job as a plain conversation. There is no entry
     * prompt or result reader here. Only an explicit resume starts work.
     *
     * @param {string} workspace
     * @param {any} attempt
     * @param {()=>void} confirm
     * @param {ReturnType<typeof import('./session-review.js').manualReviewGate>} review
     * @returns {Promise<InquiryOutcome>}
     */
    async restoreForClick(workspace, attempt, confirm, review) {
      const { bead_id, attempt_id, runner, session_id } = attempt;
      const key = bead_id + ':inquiry';
      if (
        in_flight.has(bead_id) ||
        recoverConversationOpening(workspace, key)
      ) {
        return refusal('inquiry_in_flight');
      }
      in_flight.add(bead_id);
      try {
        const cwd = path.join(attempt.repo, '.worktrees', bead_id);
        const issue = await deps.bd.readIssue(workspace, bead_id);
        if (
          !issue ||
          issue.id !== bead_id ||
          issue.status === 'closed' ||
          !deps.store
        ) {
          return refusal('attempt_unavailable');
        }
        if (!existsSync(cwd)) {
          return refusal('worktree_missing');
        }
        const sessions_root =
          runner === 'codex'
            ? codexSessionsRoot({
                codex_account: attempt.codex_account,
                home_dir: deps.sessionRefOptions?.home_dir
              })
            : undefined;
        const own = qualifyAttemptSession({
          attempt,
          options: { ...deps.sessionRefOptions, sessions_root }
        });
        if (!own.ok) {
          return refusal(own.reason);
        }
        const reason = runnerLivenessRefusal(attempt);
        if (reason) {
          return refusal(reason);
        }
        if (
          !(await attemptWindowEnded(launcher, attempt)) ||
          !(await (deps.sessionEnded ?? launcher.sessionEnded)(session_id))
        ) {
          return refusal('runner_liveness_unknown');
        }
        await review(null, 'resume', session_id);
        const accounts = await restoreAccount(attempt, sessions_root);
        if (!accounts) {
          return refusal('account_changed');
        }
        const record = {
          bead_id,
          kind: 'inquiry',
          automatic: false,
          provider: runner,
          session_id,
          session_id_source: 'launch',
          mode: 'resume',
          source: 'attempt',
          attempt_id,
          cwd,
          conversation: null,
          opening_id: randomUUID(),
          launched_at: deps.now ? deps.now() : Date.now()
        };
        const { tmux_session } = readInquiryConfig();
        const opened = await launchOnActiveLogin(runner, () =>
          launcher.launch({
            ...accounts,
            marker: PANE_MARKER,
            key: bead_id,
            tmux_session,
            window_name: bead_id,
            runner,
            cwd,
            placement: 'inquiry',
            restore_only: true,
            conversation_flags: false,
            commandArgs:
              runner === 'agy'
                ? agyConversationArgs({ conversation_id: session_id })
                : [runner === 'codex' ? 'resume' : '--resume', session_id],
            beforeOpen: () => {
              confirm();
              if (
                deps.attemptSpent?.(workspace, attempt_id) ||
                deps.handoffPending?.(workspace, bead_id) ||
                recoverConversationOpening(workspace, key)
              ) {
                throw new Error('inquiry_in_flight');
              }
              return reserveConversationOpening(workspace, record, null);
            }
          })
        );
        if (opened.session === 'not_launched') {
          return refusal(opened.reason);
        }
        if (opened.session === 'launched') {
          const stored = deps.store.recordInteractiveSession(workspace, {
            ...record,
            tmux_session: opened.tmux_session,
            tmux_window: opened.tmux_window,
            pane_id: opened.pane_id,
            mux: opened.mux,
            state: 'live',
            settled_at: null,
            last_seen_alive_at: record.launched_at
          });
          if (stored?.ok === false) {
            return refusal('open_unconfirmed');
          }
          clearConversationOpening(workspace, key);
        }
        const pane_id = String(opened.pane_id);
        const started = await awaitRestored(
          launcher,
          attempt,
          pane_id,
          deps.sleep ??
            ((ms) => new Promise((resolve) => setTimeout(resolve, ms)))
        );
        if (started === 'gone') {
          return refusal('start_failed');
        }
        const focused = await focusAttemptWindow(
          launcher,
          attempt,
          async (pane) => {
            if (pane !== pane_id) {
              throw new Error('window_changed');
            }
          },
          pane_id
        ).catch(() => null);
        const outcome = inquiryOutcome(
          opened,
          { runner, session_id, source: 'attempt', fallback_reason: null },
          { bead_id, tmux_session, stop: null, sentence: null },
          null
        );
        return focused ? outcome : { ...outcome, reason: 'window_unavailable' };
      } finally {
        in_flight.delete(bead_id);
      }
    },

    /**
     * Launch automatically after the stopped record is durable, then send the
     * `🙋 확인 필요` notification unless the caller already spent it for this
     * attempt (`confirm: false`).
     *
     * @param {{ workspace: string, bead_id: string, attempt_id: string, repo: string|null, target_base: string|null, awaiting_user: string|null, recovery?: { reason: string }, confirm?: boolean }} input
     * @returns {Promise<InquiryOutcome|undefined>}
     */
    async onParkedAttempt(input) {
      const bead_id =
        input && typeof input.bead_id === 'string' ? input.bead_id : '';
      const awaiting_user =
        input && typeof input.awaiting_user === 'string'
          ? input.awaiting_user
          : '';
      if (
        bead_id.length === 0 ||
        (awaiting_user.length === 0 && !input.recovery?.reason)
      ) {
        return undefined;
      }
      if (in_flight.has(bead_id)) {
        return refusal('inquiry_in_flight');
      }
      in_flight.add(bead_id);
      try {
        const attempt = await readAttempt(input.workspace, input.attempt_id);
        const pin = attempt?.worker_decision;
        const decision = pin?.outcome;
        if (
          pin &&
          (!validWorkerDecision(pin) ||
            !['waiting', 'parked'].includes(attempt.status) ||
            !(
              (decision?.action === 'ask' &&
                decision.question_id &&
                input.confirm !== false) ||
              (decision?.action === 'repair' &&
                attempt.cause_detail?.tool_failure &&
                input.confirm === false)
            ))
        ) {
          return refusal('decision_unconfirmed');
        }
        if (pin && decision.action === 'ask') {
          if (
            !claimDecisionNotice(
              pin,
              decision,
              deps.sessionRefOptions?.home_dir
            )
          ) {
            return refusal('decision_already_reserved');
          }
        }
        const result = await dispose(input, true);
        if (input.confirm !== false) {
          await announce({
            ...(pin ? { worker_decision: decision } : {}),
            bead_id,
            title: result.title,
            awaiting_user: awaiting_user || null,
            repo: result.repo,
            ...result.outcome,
            stop: result.stop
          });
        }
        return result.outcome;
      } catch (err) {
        log('conversation launch failed for %s: %o', bead_id, err);
        return refusal('error');
      } finally {
        in_flight.delete(bead_id);
      }
    },

    /**
     * Launch from the stopped tile without consulting `enabled`.
     *
     * The liveness question is answered by the pane marker BEFORE any Bead or
     * attempt read: a `bd` that cannot be reached must not hide a session
     * that is already up, and the module reservation is not that evidence —
     * it is held while the launch is still being built, and that can still
     * end in a refusal, so answering `already_running` from it would name a
     * window nobody opened.
     *
     * A `paused` input is a person's own pause (UI-6kj0 §3.3): no question,
     * the stop label `paused`, and the attempt must still be that unspent
     * pause when read under the reservation.
     *
     * `placement: 'inquiry'` opens the same conversation in the detached session
     * and selects no window: whoever asked in an issue thread is not looking at
     * this machine (UI-n22x). `confirm` is then called right before the window
     * opens and throws when what they looked at is over.
     *
     * @param {{ workspace: string, bead_id: string, attempt_id: string, repo: string|null, awaiting_user: string|null, recovery?: { reason: string }, paused?: boolean, placement?: import('./tmux-launcher.js').LaunchPlacement, confirm?: () => void }} input
     * @param {ReturnType<typeof import('./session-review.js').manualReviewGate>} [review]
     * @returns {Promise<InquiryOutcome>}
     */
    async launchForClick(input, review) {
      const bead_id =
        input && typeof input.bead_id === 'string' ? input.bead_id : '';
      const awaiting_user =
        input && typeof input.awaiting_user === 'string'
          ? input.awaiting_user
          : '';
      if (
        bead_id.length === 0 ||
        (awaiting_user.length === 0 &&
          !input.recovery?.reason &&
          input.paused !== true)
      ) {
        return refusal('invalid_park');
      }
      const focused = await launcher.focusRunning(
        {
          marker: PANE_MARKER,
          key: bead_id,
          tmux_session: readInquiryConfig().tmux_session,
          window_name: bead_id,
          placement: input.placement ?? 'user'
        },
        review ? (pane) => review(null, 'conversation', pane) : undefined
      );
      if (!focused.ok) {
        return refusal('mux_unavailable');
      }
      const live = focused.outcome;
      if (live && live.session === 'already_running') {
        return {
          ...refusal('already_running'),
          session: 'already_running',
          reason: null,
          placement: live.placement ?? null,
          tmux_session: live.tmux_session ?? null,
          tmux_window: live.tmux_window ?? bead_id
        };
      }
      if (in_flight.has(bead_id)) {
        // A launch is mid-flight and its pane has not appeared yet. Saying
        // `already_running` would point at nothing; the honest answer lets the
        // next click read the settled state.
        return refusal('inquiry_in_flight');
      }
      if (!review) {
        in_flight.add(bead_id);
      }
      try {
        return (await dispose(input, false, review)).outcome;
      } catch (err) {
        if (err instanceof SessionReviewReply) {
          throw err;
        }
        log('conversation click failed for %s: %o', bead_id, err);
        return {
          ...refusal('error'),
          ...(input.confirm ? { uncertain: true } : {})
        };
      } finally {
        if (!review) {
          in_flight.delete(bead_id);
        }
      }
    },

    /**
     * Whether a launch (or a paused resume) holds this Bead's reservation.
     *
     * @param {string} bead_id
     */
    isInFlight(bead_id) {
      return in_flight.has(bead_id);
    },

    /**
     * Take this Bead's reservation synchronously for a paused attempt's or a
     * closed wait's resume, or a residue settlement (UI-6kj0 §3.3). False when
     * a launch or another holder has it; the caller must `release` exactly
     * what it took.
     *
     * @param {string} bead_id
     */
    reserve(bead_id) {
      if (in_flight.has(bead_id)) {
        return false;
      }
      in_flight.add(bead_id);
      return true;
    },

    /**
     * Give back a reservation `reserve` took.
     *
     * @param {string} bead_id
     */
    release(bead_id) {
      in_flight.delete(bead_id);
    },

    /** Probe the session hub's window listing at startup. */
    async probeTmux() {
      if (!readInquiryConfig().enabled) {
        return;
      }
      const listed = await launcher.probe();
      // Daemons normally run without `--debug`; startup reachability must use
      // console output or this operational failure disappears entirely.
      if (!listed.ok) {
        console.warn(
          `direction_inquiry: conversation windows unreachable: ${listed.error}`
        );
        return;
      }
      console.log('direction_inquiry: conversation windows reachable');
    }
  };
}

/**
 * Use the launch account recorded on the attempt, without changing the
 * machine's active login.
 *
 * @param {any} attempt
 * @param {string|undefined} sessions_root
 * @returns {Promise<Pick<import('./tmux-launcher.js').LaunchInput,'env'|'wrapper'>|null>}
 */
async function restoreAccount(attempt, sessions_root) {
  if (attempt.runner === 'claude' && attempt.claude_account) {
    const cswap_path = resolveCswapPath();
    return cswap_path
      ? sessionLaunchAccountOptions(
          { claude_account: attempt.claude_account, cswap_path },
          'claude'
        )
      : null;
  }
  if (attempt.runner === 'codex' && sessions_root) {
    return { env: { CODEX_HOME: path.dirname(sessions_root) } };
  }
  if (
    attempt.runner === 'agy' &&
    (attempt.agy_account || attempt.agy_slot_key)
  ) {
    const list = await listAgyAccounts();
    const slots = matchingAgySlots(list, attempt.agy_slot_key);
    if (slots?.length !== 1) {
      return null;
    }
    return attempt.agy_isolated
      ? { env: { DOTFILES_AGY_ACCOUNT: slots[0].name } }
      : activeAgySlot(list) === slots[0]
        ? {}
        : null;
  }
  return {};
}
