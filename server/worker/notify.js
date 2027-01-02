/**
 * Worker attempt lifecycle → Discord push (UI-2yoq, UI-9rrk).
 *
 * The worker had exactly one outward signal — the `emitQueueChanged` websocket
 * stream — so a queue nobody was looking at was a queue nobody heard from. This
 * module adds the transitions worth interrupting a human for: an attempt
 * STARTS, an attempt FAILS (with its cause), an attempt reaches `pr_wait` (the
 * point where the queue is waiting on a human's [머지] click), and the merge
 * that CLOSES the bead (UI-9rrk).
 *
 * Three properties are load-bearing:
 *
 *   - ONE ROUTE TABLE. {@link ROUTES} names the channel of every event and
 *     whether it rings (UI-r7q6). A question that already sits in the issue's
 *     Discord thread is not repeated here; everything else is posted whether or
 *     not the repository uses issue threads.
 *   - FIRE-AND-FORGET. The child is spawned detached with `stdio: 'ignore'` and
 *     immediately unref'd; nothing waits on its exit code. A missing `discord`
 *     CLI (ENOENT) surfaces as an async `error` event, which is logged and
 *     dropped.
 *   - NO-THROW. Every method is wrapped end to end, so no input and no
 *     environment can turn a notification into a queue-transition failure. The
 *     methods are `async`, and the returned promise ALWAYS resolves.
 *
 * The payload is PLAIN CONTENT, not an embed (UI-vb0t). Discord's push preview
 * carries a message's `content` and nothing else, so an embed — which is what
 * the CLI builds whenever a title flag is passed — reaches the notification
 * centre as the mention alone. Everything worth reading therefore goes in the
 * message body, starting with the transition and the bead on line one, and the
 * embed's colour bar is given up for it.
 *
 * Notification config is read per call, so toggling it does not need a server
 * restart.
 */
import { spawn } from 'node:child_process';
import path from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { externalJobIdentity } from '../../app/protocol.js';
import {
  UNKNOWN_FAILURE_TEXT,
  deliverySentence,
  directPrerequisiteLines,
  failureCauseSentence,
  priorWindowDelayLines,
  reportedFailureSummary,
  restoredWindowSentence
} from '../../app/utils/failure-sentences.js';
import {
  GITHUB_FAILURE_CLASS_LABELS,
  GITHUB_FAILURE_PHRASES,
  GITHUB_UNREACHABLE,
  GITHUB_WAIT_POINT_LABELS
} from '../../app/utils/github-wait.js';
import { debug } from '../logging.js';
import { noticeName } from './channel-notices.js';
import { createDiscordProgress, muteMentions } from './discord-progress.js';
import { humanWaitReason } from './human-wait-store.js';
import { sanitizeOutput } from './output-sanitize.js';
import { parseSessionRef, sessionResumeCommand } from './session-ref.js';

/** @import {MessageRef} from './discord-progress.js' */

const default_log = debug('worker:notify');

/**
 * Headline prefixes: the sender mark, then the transition. WHO ran it used to
 * be spelled out as "beads worker", which spent the first characters of every
 * push preview on a constant and pushed the bead out of view; one emoji says
 * the same thing in two columns. The transition's own emoji is what
 * distinguishes it at a glance now that the embed colour is gone (UI-vb0t
 * §3.1).
 */
export const SENDER = '🤖';

const TITLE = {
  started: `${SENDER} 🚀 시작`,
  resume: `${SENDER} 🚀 재개`,
  conflict: `${SENDER} 🚀 충돌 해결`,
  failed: `${SENDER} ❌ 실패`,
  pr_wait: `${SENDER} 📬 PR 제출`,
  merged: `${SENDER} ✅ 머지 완료`,
  landed: `${SENDER} ✅ 착지 완료`,
  awaiting_user: `${SENDER} ⏸️ 파킹`,
  condition_wait: `${SENDER} ⏳ 배포 조건 대기`,
  startup_wait: `${SENDER} ⏳ 시작 화면 대기`,
  prior_window_delay: `${SENDER} ⏳ 이전 창 정리 대기`,
  direct_prerequisite: `${SENDER} ⏸️ 직접 세션 재개 확인 필요`,
  startup_advance: `${SENDER} ⏩ 시작 화면 자동 진행`,
  hold: `${SENDER} ⏸️ 머지 보류`,
  github_wait: `${SENDER} ⏳ GitHub 연결 대기`,
  github_head_unreadable: `${SENDER} ⏸️ GitHub 확인 실패 보류`
};

const OPS_SEVERITIES = /** @type {const} */ ([
  'warning',
  'info',
  'failure',
  'outage',
  'recovery'
]);

/**
 * @typedef {typeof OPS_SEVERITIES[number]} OpsSeverity
 * @typedef {{ channel: 'ops', severity: OpsSeverity, message: string }
 *   | { channel: 'alert', severity?: never, message: string }} CreditNotice
 */

/**
 * `ops` holds waits that end by themselves and `log` what is already over.
 *
 * @typedef {{ to: 'worker'|'log', mention: boolean }
 *   | { to: 'ops', severity: OpsSeverity, mention: false }} Route
 */
/** @type {Route} */
const RING = { to: 'worker', mention: true };
/** @type {Route} */
const QUIET = { to: 'worker', mention: false };
/** @type {Route} */
const UPKEEP = { to: 'ops', severity: 'warning', mention: false };
/** @type {Route} */
const HISTORY = { to: 'log', mention: false };

/** Where each event goes and whether it rings (UI-r7q6 "알림이 가는 곳"). */
const ROUTES = Object.freeze({
  attempt_started: RING,
  pr_submitted: RING,
  merged: RING,
  landed: RING,
  attempt_failed: RING,
  // Rings unless the caller found the question in the issue's thread.
  failure: RING,
  notice: QUIET,
  // Stops only a person can end. No thread post stands for them.
  startup_wait: RING,
  result_unconfirmed: RING,
  hub_unconfirmed: RING,
  restored_window: RING,
  direct_prerequisite: RING,
  answer_unsettled: RING,
  conversation_unopened: RING,
  direct_placement: RING,
  account_refused: RING,
  github_unreadable: RING,
  prior_window_delay: RING,
  session_inquiry: RING,
  github_wait: UPKEEP,
  condition_wait: UPKEEP,
  account_waiting: UPKEEP,
  external_done: HISTORY,
  startup_advanced: HISTORY,
  conversation_resumed: HISTORY,
  conversation_takeover: HISTORY,
  // Posted only by a repository without issue threads.
  conversation_opened: RING,
  leaf_limit_question: RING
});

/** Refused-login outcomes that end without a person. */
const CLAUDE_REFUSAL_PASSING = new Set([
  'hub_window_closing',
  'worktree_still_owned',
  'provider_gate'
]);

/** How long a startup-screen push may wait for the thread lookup. */
const THREAD_LOOKUP_MS = 2000;

const CLAUDE_REFUSAL_WAIT = new Map([
  ['automatic_switch_disabled', '자동 계정 전환이 꺼져 있습니다.'],
  ['original_account_unconfirmed', '이전 세션의 계정을 확인할 수 없습니다.'],
  ['auto_resume_cap', '자동 재개 한도에 도달했습니다.'],
  ['claude_account_unavailable', '전환이 허용된 가용 계정이 없습니다.'],
  ['hub_owner_unconfirmed', '작업 창의 소유자를 확인할 수 없습니다.'],
  ['hub_window_unconfirmed', '새 세션의 시작을 확인할 수 없습니다.'],
  ['hub_window_closing', '이전 창의 작업 사본 반납을 기다립니다.'],
  ['worktree_still_owned', '이전 창의 작업 사본 반납을 기다립니다.'],
  ['worktree_missing', '기존 작업 사본을 찾을 수 없습니다.'],
  ['provider_gate', '전환할 공급자 계정이 보류되어 있습니다.'],
  ['cswap_unavailable', 'Claude 계정 실행에 필요한 cswap을 찾을 수 없습니다.']
]);

/**
 * The headline of a terminal failure push (UI-jbl1 §3.2): one `🙋 확인 필요`
 * transition shared with the conversation stop, with the failure class as its
 * suffix so the preview still says how urgent the wall is.
 *
 * @param {string|null} failure_class
 * @returns {string}
 */
function confirmFailureTitle(failure_class) {
  return failure_class
    ? `${SENDER} 🙋 확인 필요 · ${failure_class}`
    : `${SENDER} 🙋 확인 필요`;
}

/**
 * The headline of a session-owned human-needed row (UI-gske §3.3): the one
 * `🙋 확인 필요` transition, with the row kind as its suffix.
 */
const SESSION_INQUIRY_TITLE = `${SENDER} 🙋 확인 필요 · base-sync 사람 필요`;

/** The session-lane start line (UI-lbm5 §4.4). */
const SESSION_LANE_STARTED = '▶ 세션 레인 시작';

/** The body line of a failure push whose conversation did not open. */
const FAILURE_CONVERSATION_FALLBACK = '대화를 열지 못함 — [세션에서 해결]';

/**
 * The conversation-stage first lines (UI-nuwy §3.7, UI-5chz); `auto_proceed`
 * is the exit a `자동 진행` line started (UI-19sj §3.6). The specs fix these
 * words, so they carry no sender mark.
 */
const CONVERSATION_TITLE = {
  confirm: '🙋 확인 필요',
  resumed: '↪ 인계',
  auto_proceed: '↪ 자동 진행',
  takeover: '🙋 직접 마무리'
};

/**
 * The `이유:` value of a `🙋 확인 필요` push, read off the stop label the entry
 * block printed (`session-stall.js` `conversationStopLabel`).
 *
 * @param {unknown} stop
 * @returns {string|null}
 */
export function conversationReasonText(stop) {
  if (typeof stop !== 'string' || stop.length === 0) {
    return null;
  }
  if (stop.startsWith('awaiting_user=')) {
    return `설계 충돌 · ${stop.slice('awaiting_user='.length)}`;
  }
  if (stop.endsWith(' (옛 기록)')) {
    return `옛 기록 · ${stop.slice(0, -' (옛 기록)'.length)}`;
  }
  if (stop === 'recovery:authority') {
    return '범위 충돌';
  }
  if (stop === 'recovery:no_progress') {
    return '같은 원인 반복';
  }
  return stop;
}

/**
 * Where a spec push says the window is, or how to open the one that is not.
 *
 * @param {ConversationConfirmInput} input
 */
function specWindowLine(input) {
  if (input.session === 'launched') {
    return `대화: Discord 스레드 · ${input.tmux_session}:${input.tmux_window}`;
  }
  return input.reason === 'disabled'
    ? '자동 열기 꺼짐 · Worker 탭 [스펙 작성 세션]'
    : `대화를 열지 못함 · ${input.reason || 'unknown'} — Worker 탭 [스펙 작성 세션]`;
}

/**
 * How much of a bead title the headline may spend. The first line is the whole
 * push preview budget, so a long title would push the transition and the id out
 * of view on a narrow notification.
 */
const TITLE_MAX = 60;

/**
 * The `close_reason` prefix a self-improvement hygiene Bead closes with when
 * the session found nothing to do (dotfiles-yn6rw). That close and the start of
 * any hygiene attempt are not pushed: most such sessions end this way, so the
 * pushes were noise. Every other hygiene close still is.
 */
const HYGIENE_IDLE_CLOSE_PREFIX = 'no-delta: 자동 마감 — 실행 항목 없음';

/**
 * One user-initiated terminal failure, as the four durable-write call sites
 * describe it (UI-jw27 §2). Only `bead_id` and `failure_class` are structural;
 * every other field is dropped from the body when absent.
 *
 * @typedef {Object} NeedsHumanInput
 * @property {string} bead_id
 * @property {string|null} [title]
 * @property {string} failure_class - The `클래스:` value, from the §2 vocabulary.
 * @property {string|null} [reason] - The failure's own cause code, unfolded.
 * @property {string|null} [reason_detail] - Human-readable tail for that code.
 * @property {string|null} [next_action] - The recommended next click, supplied
 * by the call site because only it knows which buttons that row draws.
 * @property {string|null} [pr_url]
 * @property {string|null} [repo]
 * @property {{ session?: string|null, reason?: string|null, tmux_session?: string|null, tmux_window?: string|null, startup?: { state: 'confirmed'|'unconfirmed', reason: string|null } }|null} [conversation] -
 * The automatic failure conversation's launch outcome (UI-jbl1 §3.1). Absent
 * or not launched prints the fallback line, and the session `not_due` prints
 * none; only the `needsHuman` push reads it.
 * @property {string|null} [incident] - What names this failure when its row has
 * no attempt: the manual operation it belongs to.
 */
/**
 * What the notice owner settled before a failure push leaves (UI-r7q6).
 *
 * @typedef {Object} FailurePushOptions
 * @property {boolean} [owns_window] - An existing window is investigating this failure.
 * @property {boolean} [mention] - False when the thread already asks.
 * @property {string|null} [attempt_id] - The issue's last attempt when the
 * failure happened. Without one the current last attempt is read.
 * @property {string} [key] - Names the failure when nothing else does.
 */

/**
 * @typedef {Object} NotifierDeps
 * @property {(repo?: string|null) => boolean} [discordOnly] - Whether this repository asks its questions in issue threads. It gates only the pushes that would repeat such a question; every other push goes out either way.
 * @property {Pick<import('./channel-notices.js').ChannelNotices, 'get'|'see'|'once'|'revise'>} [notices] - The server-global once record. A notifier built without one repeats a repeated event.
 * @property {(bead_id: string) => { attempt_id: string|null, thread_url: string|null }} [issueOf] - The issue's last attempt and saved Discord thread, from the execution records. Never a lookup outside this machine.
 * @property {(window: StartupWaitInput) => Promise<boolean>} [windowAsked] - Whether the issue's thread already waits for an answer to this window.
 * @property {ReturnType<typeof createDiscordProgress>} [discordProgress]
 * @property {() => any} getConfig - Runtime config accessor (server/config.js).
 * @property {(command: string, args: string[], options: any) => any} [spawnImpl]
 * @property {(...args: any[]) => void} [log]
 * @property {(bead_id: string) => Promise<string|null>} [resolveTitle] - Bead title source for the headline. Optional: a notifier built without one sends id-only headlines rather than failing.
 * @property {(bead_id: string, pr_url: string) => Promise<import('./merge-gate.js').MergeDecision|null>} [mergeDecision] - Whether the user still decides the merge of this PR (UI-yvny §3), read off the issue. Optional: without one only a caller that knows adds the line.
 * @property {(key: string, value: string) => Promise<unknown[]>} [listByMetadataField] - Same-rig bd rows carrying one metadata key=value, the source of the follow-up lines (UI-kd1x). Optional: a notifier built without one sends no follow-up lines.
 */

/**
 * @typedef {Object} StartupWaitInput
 * @property {string} [startup_fingerprint]
 * @property {string} [startup_event]
 * @property {string} bead_id
 * @property {string|null} [title]
 * @property {string} label
 * @property {string|null} [tmux_session]
 * @property {string|null} [tmux_window]
 * @property {string|null} [pane_id]
 * @property {string|null} [session_id]
 * @property {string|null} [attempt_id] - The attempt this window runs; null for
 * a conversation window, which only talks about one.
 * @property {string|null} [repo]
 */

/**
 * How long a follow-up lookup may hold a push before it goes out without one;
 * the production lookup also kills its `bd` child at this bound.
 */
export const FOLLOWUP_LOOKUP_TIMEOUT_MS = 5000;

/**
 * How many follow-ups a push names before `외 <k>건`: Discord refuses a whole
 * message over its length limit, so an unbounded list could cost the push.
 */
const FOLLOWUPS_SHOWN = 5;

/**
 * The follow-up lines of a handoff or park push (UI-kd1x): `후속 Bead <n>건`,
 * then one `<ID> — <제목>` line per issue whose `metadata.worker_created_from`
 * names this bead, at most `FOLLOWUPS_SHOWN` of them with titles cut like the
 * headline's. Pure; rows that do not verify are dropped, and no follow-up
 * leaves the body as it was.
 *
 * @param {unknown} rows - bd list rows.
 * @param {string} bead_id
 * @returns {string[]}
 */
export function followupLines(rows, bead_id) {
  if (!Array.isArray(rows)) {
    return [];
  }
  /** @type {string[]} */
  const items = [];
  for (const row of rows) {
    if (row === null || typeof row !== 'object') {
      continue;
    }
    const issue = /** @type {Record<string, any>} */ (row);
    const id = text(issue.id);
    if (
      id === null ||
      id === bead_id ||
      issue.metadata?.worker_created_from !== bead_id
    ) {
      continue;
    }
    const title = publicText(
      typeof issue.title === 'string'
        ? issue.title.replace(/[\r\n]+/g, ' ')
        : null
    );
    const chars = title === null ? [] : Array.from(title);
    const shown =
      chars.length > TITLE_MAX
        ? `${chars.slice(0, TITLE_MAX).join('')}…`
        : title;
    items.push(shown ? `${id} — ${shown}` : id);
  }
  if (items.length === 0) {
    return [];
  }
  const rest = items.length - FOLLOWUPS_SHOWN;
  return [
    `후속 Bead ${items.length}건`,
    ...items.slice(0, FOLLOWUPS_SHOWN),
    ...(rest > 0 ? [`외 ${rest}건`] : [])
  ];
}

/**
 * The `🙋 확인 필요` push (UI-nuwy §3.7): sent once per stopped attempt, after
 * the automatic conversation launch was attempted.
 *
 * @typedef {Object} ConversationConfirmInput
 * @property {Record<string,any>} [worker_decision]
 * @property {{ originals: string[] }} [spec_authoring]
 * @property {{ source_id: string, unread?: string[] }} [followup_spec_authoring]
 * @property {{ originals: string[] }} [direct_placement] - A small prerequisite
 * nothing queues by itself, with the work it blocks. No window belongs to it.
 * @property {string} bead_id
 * @property {string|null} [title]
 * @property {string|null} [stop] - The stop label the entry block printed.
 * @property {string|null} [sentence] - The session's own sentence.
 * @property {string|null} [session] - `launched`|`already_running`|`not_launched`.
 * @property {string|null} [reason] - Why no conversation opened.
 * @property {string|null} [tmux_session]
 * @property {string|null} [tmux_window]
 * @property {string|null} [repo]
 * @property {boolean} [answer_unsettled] - The open window holds a final answer
 * nothing will process. No question stands for it in the thread, so it is
 * pushed although the window is open.
 */

/**
 * The `🙋 확인 필요 · base-sync 사람 필요` push of a new session-owned row
 * (UI-gske §3.3): sent once, when the row is made.
 *
 * @typedef {Object} SessionInquiryCreatedInput
 * @property {string} repo - The workspace root the row belongs to.
 * @property {string} ref_tail - The set-aside ref's tail.
 * @property {string} summary - The question's first line.
 * @property {string|null} [link] - The registered session's Discord thread.
 */

/**
 * Wait-reason verdicts (`action_required`, `overdue`) send nothing (UI-9w5l
 * §3.6): the card's badge and its 해결 line say it on screen. This pass only
 * retires suppression keys a past wait-reason push left behind, keeping the
 * other producers' keys — external completion (`external_wait:*`) and
 * redispatch (`<bead>:redispatch:*`) — exactly as they stand.
 *
 * @param {{ workspace: string, wait_reasons?: import('./wait-judgment.js').WaitReason[], now: number, store: Pick<ReturnType<typeof import('./queue-store.js').createQueueStore>, 'claimWaitNotifications'> & Partial<Pick<ReturnType<typeof import('./queue-store.js').createQueueStore>, 'snapshot'>> }} input
 */
export async function notifyWaitReasons(input) {
  input.store.claimWaitNotifications(
    input.workspace,
    Object.keys(
      input.store.snapshot?.(input.workspace).wait_notified || {}
    ).filter(
      (key) => key.startsWith('external_wait:') || key.includes(':redispatch:')
    ),
    input.now
  );
}

/**
 * Completion is a one-shot event, unlike a rearmable overdue judgment.
 * Preserve the other producer's active keys when claiming this event.
 *
 * @param {{ workspace: string, repo: string, record: import('./external-wait/store.js').WaitRecord, store: Pick<ReturnType<typeof import('./queue-store.js').createQueueStore>, 'snapshot'|'claimWaitNotifications'|'recordTimelineEvent'>, notifier: Pick<ReturnType<typeof createNotifier>, 'externalWaitCompleted'>, now?: number }} input
 */
export async function notifyExternalWaitCompleted(input) {
  const { workspace, record, store } = input;
  const at = input.now ?? Date.now();
  const key = `external_wait:${record.wait_id}:complete`;
  const keys = Object.keys(store.snapshot(workspace).wait_notified || {});
  if (
    !store.claimWaitNotifications(workspace, [...keys, key], at).includes(key)
  ) {
    return;
  }
  const headline = record.jobs
    .map((job) => `${externalJobIdentity(job)} ${job.state}`)
    .join(' · ');
  if (
    await input.notifier.externalWaitCompleted({
      bead_id: record.bead_id,
      headline,
      repo: input.repo,
      session: ownerSession(record),
      // A session with no usable resume command still owns its own wait.
      ...(record.owner?.kind === 'session' ? { session_owned: true } : {})
    })
  ) {
    store.recordTimelineEvent(workspace, {
      bead_id: record.bead_id,
      kind: 'wait_notified',
      seq: key,
      at,
      summary: `외부 작업 완료 · ${headline}`,
      detail: record.wait_id
    });
  }
}

/**
 * The owning session's label and resume command for a session-owned wait, or
 * null (fail-quiet) for a worker owner, a malformed ref, or an unsafe id.
 *
 * @param {import('./external-wait/store.js').WaitRecord} record
 * @returns {{ label: string, resume_command: string }|null}
 */
function ownerSession(record) {
  const owner = record.owner;
  if (!owner || owner.kind !== 'session') {
    return null;
  }
  const entries = parseSessionRef(owner.session_ref);
  const entry = entries[entries.length - 1];
  if (!entry) {
    return null;
  }
  const resume_command = sessionResumeCommand(entry);
  if (resume_command === null) {
    return null;
  }
  return {
    label: `${entry.provider} ${entry.session_id.slice(0, 8)}`,
    resume_command
  };
}

/**
 * The repo's display label — its basename. One operator watches many
 * workspaces, so a bare bead id is not enough to place a notification.
 *
 * @param {unknown} repo
 * @returns {string|null}
 */
export function repoLabel(repo) {
  if (typeof repo !== 'string' || repo.length === 0) {
    return null;
  }
  const name = path.basename(repo);
  return name.length > 0 ? name : null;
}

/**
 * A non-empty trimmed string, or null. Every notification field is optional in
 * practice (a resumed attempt has no bead title, a failure has no PR), so the
 * message builders drop absent fields instead of printing `null`.
 *
 * @param {unknown} value
 * @returns {string|null}
 */
function text(value) {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * The first line of a multi-line diagnostic, trimmed. A failure tail is quoted
 * as ONE line (UI-jw27 §1): a script's output pasted whole would push the class
 * and the next action out of the notification preview it exists to fill.
 *
 * @param {unknown} value
 * @returns {string|null}
 */
function firstLine(value) {
  const trimmed = text(value);
  return trimmed === null ? null : (text(trimmed.split('\n')[0]) ?? null);
}

/**
 * An absolute path on this machine, not the path of a URL. iCloud keeps a space
 * in `Mobile Documents`, and a registered repository lives under it.
 */
const LOCAL_PATH =
  /(?<![\w:/.~])(?:~|\/(?:Users|home|private|tmp|var|opt|Volumes))\/(?:[^\s'"`)\],]|(?<=\/Mobile) (?=Documents\/))+/g;

/**
 * Free text as a post may carry it: no credentials, and a local path cut to its
 * last name.
 *
 * @param {unknown} value
 * @returns {string|null}
 */
export function publicText(value) {
  const raw = text(value);
  return raw === null
    ? null
    : sanitizeOutput(raw).replace(LOCAL_PATH, (found) => path.basename(found));
}

/** @param {unknown} value */
export function publicLine(value) {
  return publicText(firstLine(value));
}

/**
 * A failure cause the way the issue card says it, with the code behind it. A
 * code without a sentence stays as it is.
 *
 * @param {unknown} code
 * @returns {string|null}
 */
export function reasonText(code) {
  const raw = publicLine(code);
  if (raw === null) {
    return null;
  }
  const sentence = failureCauseSentence(raw);
  return sentence === '' || sentence === UNKNOWN_FAILURE_TEXT
    ? raw
    : `${sentence} (${raw})`;
}

/**
 * A moment on the server's own clock, such as `12월 24일 23:00`.
 *
 * @param {number} at
 */
export function localTime(at) {
  const date = new Date(at);
  const clock = [date.getHours(), date.getMinutes()]
    .map((part) => String(part).padStart(2, '0'))
    .join(':');
  return `${date.getMonth() + 1}월 ${date.getDate()}일 ${clock}`;
}

/**
 * The body form of the maintenance channel (`discord --help` "유지보수 본문
 * 규약").
 *
 * @param {string} happened
 * @param {string} impact
 * @param {string} todo - `없음` when nobody has to act.
 */
function upkeepLines(happened, impact, todo) {
  return [`무슨 일 · ${happened}`, `영향 · ${impact}`, `할 일 · ${todo}`];
}

/** @param {unknown} session */
function windowOpened(session) {
  return session === 'launched' || session === 'already_running';
}

/**
 * Whether this command posts to `#beads-worker` as the bot, the one transport
 * that returns a message number.
 *
 * @param {string[]|null} cmd
 */
function isWorkerBot(cmd) {
  return (
    cmd?.length === 3 &&
    cmd[0] === 'discord' &&
    cmd[1] === '--channel' &&
    cmd[2] === 'worker'
  );
}

/**
 * Set on a push about work a session outside the Worker delivered (UI-r7q6).
 *
 * @typedef {{ provider: string|null, followups: { id: string, title: string|null }[] }} DirectSession -
 * Its follow-ups come from the scan that found the delivery, not from a lookup.
 */

/**
 * The `실행:` line of a direct session. No record holds its model.
 *
 * @param {DirectSession|undefined} session
 */
function directSessionLines(session) {
  if (!session) {
    return [];
  }
  return [`실행: 직접 세션${session.provider ? ` (${session.provider})` : ''}`];
}

/** How many protected paths a landing notice names before `외 <k>개`. */
const PROTECTED_PATHS_SHOWN = 5;

/**
 * The extra body lines of a self-improvement auto landing notice (UI-jlov
 * spec §4.2). Pure; a malformed input adds nothing so the notice stays as it
 * was.
 *
 * @param {unknown} self_improvement - `{ changed, changed_count?, protected?, reason? }`
 * @returns {string[]} lines to append after the repo line, empty when absent.
 */
export function selfImprovementLines(self_improvement) {
  if (self_improvement === null || typeof self_improvement !== 'object') {
    return [];
  }
  const si = /** @type {Record<string, unknown>} */ (self_improvement);
  if (typeof si.changed !== 'boolean') {
    return [];
  }
  const label = '자기개선 자동 수정';
  if (!si.changed) {
    return [label];
  }
  const count = si.changed_count;
  const first =
    typeof count === 'number' && Number.isInteger(count) && count >= 0
      ? `${label} · 바뀐 파일 ${count}개`
      : label;
  const paths = si.protected;
  if (Array.isArray(paths) && paths.every((p) => typeof p === 'string')) {
    if (paths.length === 0) {
      return [first, '보호 경로: 없음'];
    }
    const shown = paths
      .slice(0, PROTECTED_PATHS_SHOWN)
      .map((p) => p.replace(/[\r\n]+/g, ' '))
      .join(', ');
    const rest = paths.length - PROTECTED_PATHS_SHOWN;
    return [
      first,
      `⚠ 보호 경로 수정: ${shown}${rest > 0 ? ` 외 ${rest}개` : ''}`
    ];
  }
  const reason = text(si.reason);
  return [
    first,
    reason ? `보호 경로: 확인 못 함 (${reason})` : '보호 경로: 확인 못 함'
  ];
}

/**
 * The push preview's first line: the transition, then the bead it is about.
 * Without the id and title here a notification says only that SOMETHING moved,
 * which is the whole failure this format exists to fix (UI-vb0t §3.2).
 *
 * @param {string} transition
 * @param {unknown} bead_id
 * @param {string|null} bead_title
 * @returns {string}
 */
export function headline(transition, bead_id, bead_title) {
  const id = String(bead_id);
  const shown = publicText(bead_title);
  if (!shown) {
    return `${transition} — ${id}`;
  }
  // Counted in code POINTS, not UTF-16 units: slicing a title mid-surrogate
  // would put a broken character in the preview.
  const chars = Array.from(shown);
  const title =
    chars.length > TITLE_MAX ? `${chars.slice(0, TITLE_MAX).join('')}…` : shown;
  return `${transition} — ${id} ${title}`;
}

/**
 * The one conversation line of a terminal failure push (UI-jbl1 §3.2): where
 * the automatic conversation opened, else the click that still opens it.
 *
 * @param {NeedsHumanInput['conversation']} conversation
 * @param {FailurePushOptions} [options]
 * @returns {string}
 */
function failureConversationLine(conversation, options) {
  if (
    conversation?.session === 'already_running' &&
    options?.owns_window === false
  ) {
    return '대화: Discord 스레드';
  }
  if (
    conversation?.session === 'launched' ||
    conversation?.session === 'already_running'
  ) {
    const place = [
      text(conversation.tmux_session),
      text(conversation.tmux_window)
    ]
      .filter(Boolean)
      .join(':');
    return conversation.startup?.state === 'unconfirmed'
      ? `대화: 시작 확인 못함 · ${conversation.startup.reason} · ${place || '?'}`
      : `대화: Discord 스레드 · ${place || '?'}`;
  }
  return FAILURE_CONVERSATION_FALLBACK;
}

/**
 * Build the attempt-lifecycle notifier the scheduler fires on dispatch, on
 * failure, and on `pr_wait` entry, and the PR actions fire on merge cleanup.
 *
 * @param {NotifierDeps} deps
 * @returns {{
 *   manualDeploy: import('./manual-deploy-notifications.js').SendNotice,
 *   attemptStarted: (input: { bead_id: string, title?: string|null, runner?: string|null, model?: string|null, effort?: string|null, speed?: string|null, repo?: string|null, kind?: string|null, decision?: string|null, session_lane?: { tmux_session?: string|null, tmux_window?: string|null }|null, hygiene?: boolean, attempt_id?: string|null }) => Promise<void>,
 *   conversationConfirm: (input: ConversationConfirmInput) => Promise<boolean>,
 *   conversationTakeover: (input: { bead_id: string }) => Promise<boolean>,
 *   conversationResumed: (input: { bead_id: string, title?: string|null, decision?: string|null, action?: string|null, repo?: string|null, auto_proceed?: boolean }) => Promise<boolean>,
 *   attemptFailed: (input: { bead_id: string, cause: string, repo?: string|null, cause_detail?: { reason: string, command: string|null }|null }) => Promise<void>,
 *   prWaitEntered: (input: { bead_id: string, title?: string|null, pr_url?: string|null, merge_decision_wait?: boolean, merge_decision_reason?: string|null, repo?: string|null, direct_session?: DirectSession }) => Promise<void>,
 *   mergeCompleted: (input: { bead_id: string, title?: string|null, pr_url?: string|null, repo?: string|null, direct_session?: DirectSession }) => Promise<void>,
 *   quickfixLanded: (input: { bead_id: string, direct_session?: DirectSession, title?: string|null, head_sha?: string|null, close_kind?: string|null, close_reason?: string|null, hygiene?: boolean, repo?: string|null, self_improvement?: { changed: boolean, changed_count?: number|null, protected?: string[]|null, reason?: string|null } }) => Promise<void>,
 *   awaitingUser: (input: { bead_id: string, title?: string|null, awaiting_user?: string|null, stale_kind?: string|null, branch?: string|null, session?: string|null, reason?: string|null, mode?: string|null, fallback_reason?: string|null, session_id?: string|null, tmux_session?: string|null, tmux_window?: string|null, redispatch_refusal?: string|null, bridge_active?: boolean, repo?: string|null }, options?: FailurePushOptions) => Promise<void>,
 *   accountRefused: (input: { bead_id: string, attempt_id: string, outcome: string, repo?: string|null }) => Promise<void>,
 *   conditionWaitEntered: (input: { bead_id: string, summary?: string|null, release: string, repo?: string|null }) => Promise<void>,
 *   githubHold: (input: { bead_id: string, reason: string, since: number, wait_point?: string|null, failure_class?: string|null, pr_url?: string|null, repo?: string|null }) => Promise<void>,
 *   enabled: () => boolean,
 *   startupWait: (input: StartupWaitInput) => Promise<void>,
 *   priorWindowDelay: (input: { bead_id: string, window: Parameters<typeof priorWindowDelayLines>[0], repo?: string|null }) => Promise<void>,
 *   hubUnconfirmed: (input: { bead_id: string, pane_id: string, reason: string }) => Promise<boolean>,
 *   restoredWindow: (input: { bead_id: string, pane_id: string, reason?: string }) => Promise<boolean>,
 *   directPrerequisite: (input: { bead_id: string, code: string }) => Promise<void>,
 *   leafLimitQuestion: (input: { bead_id: string, repo?: string|null, text: string }) => Promise<boolean>,
 *   resultUnconfirmed: (input: { bead_id: string, repo?: string|null, delivery_reason?:string, first_line?: string|null, terminal_kind?: NonNullable<import('./runner/session.js').RunnerVerdict['terminal_result']>['kind']|null }) => Promise<boolean>,
 *   startupAutoAdvance: (input: { bead_id: string, title?: string|null, heading: string, choice: string, tmux_session?: string|null, tmux_window?: string|null, repo?: string|null }) => Promise<void>,
 *   needsHuman: (input: NeedsHumanInput, options?: FailurePushOptions) => Promise<void>,
 *   hold: (input: NeedsHumanInput, options?: FailurePushOptions) => Promise<void>,
 *   factWaitConfirmed: (row: import('./human-wait-store.js').HumanWaitRecord) => Promise<boolean>,
 *   externalWaitCompleted: (input: { bead_id: string, headline: string, repo: string, session?: { label: string, resume_command: string }|null, session_owned?: boolean }) => Promise<boolean>,
 *   sessionInquiryCreated: (input: SessionInquiryCreatedInput) => Promise<boolean>,
 *   codexCreditNotice: (input: CreditNotice) => boolean,
 *   postNotice: (input: { name: string, text: string, mention?: boolean, bead_id?: string }) => Promise<boolean>,
 *   canRevise: () => boolean,
 *   reviseNotice: (name: string, text: string) => Promise<boolean>
 * }}
 */
export function createNotifier(deps) {
  const discordProgress = deps.discordProgress ?? createDiscordProgress();
  const spawnImpl =
    deps.spawnImpl ||
    ((
      /** @type {string} */ c,
      /** @type {string[]} */ a,
      /** @type {any} */ o
    ) => spawn(c, a, o));
  const log = deps.log || default_log;

  /**
   * The configured argv, or null when notifications are off. A config read that
   * throws counts as off — a broken config must not push, and must not throw
   * into the scheduler either.
   *
   * @returns {string[]|null}
   */
  function resolveCmd() {
    /** @type {any} */
    let section;
    try {
      section = deps.getConfig()?.worker_notify;
    } catch (err) {
      log('config read failed: %o', err);
      return null;
    }
    if (!section || section.enabled !== true) {
      return null;
    }
    const cmd = section.cmd;
    if (
      !Array.isArray(cmd) ||
      cmd.length === 0 ||
      !cmd.every(
        (/** @type {unknown} */ a) => typeof a === 'string' && a.length > 0
      )
    ) {
      return null;
    }
    return cmd.slice();
  }

  /**
   * Spawn the notification command without a shell and forget it.
   *
   * The message is the last argument, with no title flag (which would make the
   * CLI build an embed the push preview drops) and no colour flag (embed-only).
   * Mentions written inside it are defused here, the one place every command
   * push passes.
   *
   * @param {string[]} cmd
   * @param {string} message
   */
  function send(cmd, message) {
    try {
      const child = spawnImpl(
        cmd[0],
        [...cmd.slice(1), muteMentions(message)],
        {
          stdio: 'ignore',
          detached: true
        }
      );
      if (child && typeof child.on === 'function') {
        // ENOENT (no `discord` on PATH) arrives here, not as a spawn throw.
        child.on('error', (/** @type {any} */ err) => {
          log('notify spawn error: %o', err);
        });
        child.on(
          'exit',
          (
            /** @type {number|null} */ code,
            /** @type {string|null} */ signal
          ) => {
            if (code !== 0) {
              log('notify exited unsuccessfully: %s %s', code, signal);
            }
          }
        );
      }
      if (child && typeof child.unref === 'function') {
        child.unref();
      }
      return true;
    } catch (err) {
      log('notify spawn failed: %o', err);
      return false;
    }
  }

  /**
   * Post to one channel. A quiet `#beads-worker` post goes through the bot,
   * which returns the number a later edit needs; any other configured command
   * takes `-q` instead and returns none.
   *
   * @param {Route} route
   * @param {string} message
   * @param {boolean} mention
   * @returns {Promise<MessageRef|boolean|null>} Falsy when the outcome is
   * unknown.
   */
  async function deliver(route, message, mention) {
    const cmd = resolveCmd();
    if (!cmd) {
      return null;
    }
    if (route.to !== 'worker') {
      const args = [...cmd, '--channel', route.to];
      if (route.to === 'ops') {
        args.push('--severity', route.severity);
      }
      return send(args, message);
    }
    if (mention) {
      return send(cmd, message);
    }
    if (!isWorkerBot(cmd)) {
      return send([...cmd, '-q'], message);
    }
    const posted = await discordProgress(
      message,
      null,
      () => isWorkerBot(resolveCmd()),
      false
    );
    if (!posted) {
      log('quiet Discord post unconfirmed');
    }
    return posted;
  }

  /**
   * The issue's last attempt and saved thread. A failed read costs the thread
   * line and the once record of a failure, never the push.
   *
   * @param {string|null} bead_id
   */
  function issueFacts(bead_id) {
    if (bead_id !== null && typeof deps.issueOf === 'function') {
      try {
        return deps.issueOf(bead_id);
      } catch (err) {
        log('issue record read failed: %o', err);
      }
    }
    return { attempt_id: null, thread_url: null };
  }

  /**
   * Send one event where {@link ROUTES} says. With a name it is sent once for
   * good, and an event that happens while notifications are off is recorded as
   * seen so that turning them on replays nothing. Config is read FIRST, before
   * any lookup: off has to stay a no-op, not a `bd show` thrown away.
   *
   * @param {keyof typeof ROUTES} event
   * @param {{ bead_id?: string|null, name?: string|null, mention?: boolean }} post
   * @param {() => Promise<string[]>|string[]} build
   * @returns {Promise<boolean>} Whether this call sent it.
   */
  async function announce(event, post, build) {
    const { bead_id = null, name = null } = post;
    const route = ROUTES[event];
    try {
      if (resolveCmd() === null) {
        if (name !== null) {
          deps.notices?.see(name);
        }
        return false;
      }
      if (name !== null && deps.notices?.get(name)) {
        return false;
      }
      const lines = await build();
      const { thread_url } = issueFacts(bead_id);
      const message = [
        ...lines,
        ...(thread_url ? [`스레드: ${thread_url}`] : [])
      ].join('\n');
      const leave = () =>
        deliver(route, message, post.mention ?? route.mention);
      return name !== null && deps.notices
        ? await deps.notices.once(name, leave)
        : !!(await leave());
    } catch (err) {
      log('%s notification failed: %o', event, err);
      return false;
    }
  }

  /**
   * @param {unknown} repo
   */
  function usesThreads(repo) {
    try {
      return (
        deps.discordOnly?.(typeof repo === 'string' ? repo : null) === true
      );
    } catch (err) {
      log('thread mode read failed: %o', err);
      return false;
    }
  }

  /**
   * The once name of a failure: the issue's last attempt, the failure kind and
   * the cause. A row without any attempt is told apart by its operation or PR;
   * one with neither by the key the notice owner saved it under.
   *
   * @param {{ bead_id: string, incident?: string|null, pr_url?: string|null }} input
   * @param {string} kind
   * @param {unknown} reason
   * @param {FailurePushOptions} [options]
   */
  function failureName(input, kind, reason, options = {}) {
    const attempt_id =
      options.attempt_id ??
      issueFacts(input.bead_id).attempt_id ??
      text(input.incident) ??
      text(input.pr_url) ??
      text(options.key);
    return attempt_id === null
      ? null
      : noticeName.failed({
          bead_id: String(input.bead_id),
          attempt_id,
          kind,
          reason: text(reason)
        });
  }

  /**
   * The bead title for a headline, or null. A lookup that is absent, fails, or
   * answers nothing is fail-quiet: the push goes out with the id alone rather
   * than waiting on or failing over a decoration.
   *
   * @param {unknown} bead_id
   * @returns {Promise<string|null>}
   */
  async function lookupTitle(bead_id) {
    if (typeof deps.resolveTitle !== 'function') {
      return null;
    }
    try {
      return text(await deps.resolveTitle(String(bead_id)));
    } catch (err) {
      log('title lookup failed: %o', err);
      return null;
    }
  }

  /**
   * The follow-up lines for a bead, or none. Absent, failed, or slow lookups
   * are fail-quiet: the push goes out without the lines rather than waiting on
   * or failing over them, because the landing path awaits this push.
   *
   * @param {{ bead_id: string, direct_session?: DirectSession }} input
   * @returns {Promise<string[]>}
   */
  async function lookupFollowupLines({ bead_id, direct_session }) {
    const id = String(bead_id);
    if (direct_session) {
      return followupLines(
        direct_session.followups.map((row) => ({
          ...row,
          metadata: { worker_created_from: id }
        })),
        id
      );
    }
    if (typeof deps.listByMetadataField !== 'function') {
      return [];
    }
    /** @type {ReturnType<typeof setTimeout>|undefined} */
    let timer;
    try {
      const rows = await Promise.race([
        deps.listByMetadataField('worker_created_from', id),
        new Promise((_, reject) => {
          timer = setTimeout(
            () => reject(new Error('follow-up lookup timed out')),
            FOLLOWUP_LOOKUP_TIMEOUT_MS
          );
          timer.unref?.();
        })
      ]);
      return followupLines(rows, id);
    } catch (err) {
      log('follow-up lookup failed: %o', err);
      return [];
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Whether the merge of a submitted PR waits for the user (UI-yvny §3). A
   * caller that knows says so; for the others the issue is asked, unless the
   * answer can change no post. An absent or failed lookup is fail-quiet: the
   * PR is announced without the line.
   *
   * @param {{ bead_id: string, merge_decision_wait?: boolean, merge_decision_reason?: string|null }} input
   * @param {string|null} pr_url
   * @returns {Promise<import('./merge-gate.js').MergeDecision>}
   */
  async function mergeDecisionOfPush(input, pr_url) {
    const { merge_decision_wait } = input;
    if (merge_decision_wait !== undefined) {
      return {
        pending: merge_decision_wait,
        reason: input.merge_decision_reason ?? null
      };
    }
    try {
      const decision =
        pr_url !== null &&
        deps.mergeDecision &&
        resolveCmd() !== null &&
        !deps.notices?.get(noticeName.prSubmitted(pr_url))
          ? await deps.mergeDecision(input.bead_id, pr_url)
          : null;
      return decision ?? { pending: false, reason: null };
    } catch (err) {
      log('merge decision lookup failed: %o', err);
      return { pending: false, reason: null };
    }
  }

  /**
   * The body the two PR-side notifications share: the headline, the PR url when
   * one was observed, and the repo label. Everything but the headline is
   * dropped when absent rather than printed empty.
   *
   * @param {string} transition
   * @param {{ bead_id: string, title?: string|null, pr_url?: string|null, repo?: string|null, direct_session?: DirectSession }} input
   */
  async function prBody(transition, input) {
    const bead_title = text(input.title) ?? (await lookupTitle(input.bead_id));
    const lines = [headline(transition, input.bead_id, bead_title)];
    const pr_url = publicLine(input.pr_url);
    if (pr_url) {
      lines.push(pr_url);
    }
    const repo = repoLabel(input.repo);
    if (repo) {
      lines.push(`리포: ${repo}`);
    }
    lines.push(...directSessionLines(input.direct_session));
    return lines;
  }

  /**
   * The launch kinds are transitions of their own, not a prefix on a shared
   * one, so that the first thing read is what actually happened (UI-vb0t §3.2).
   *
   * @param {string} kind
   * @returns {string}
   */
  function startedTitle(kind) {
    if (kind === 'resume') {
      return TITLE.resume;
    }
    if (kind === 'conflict') {
      return TITLE.conflict;
    }
    if (kind === 'conversation_return') {
      return CONVERSATION_TITLE.resumed;
    }
    return TITLE.started;
  }

  /**
   * The `질의 세션:` value (UI-7uid §3.5). One vocabulary, three outcomes: the
   * session was started here, one was already running, or none was started.
   * Refusal vocabulary includes missing Bead/park/attempt material
   * (`bd_unavailable`, `park_facts_missing`, `attempt_unavailable`) and launch
   * failures; fresh-fork fallback separately includes
   * `attempt_transcript_missing`.
   *
   * @param {{ session?: string|null, reason?: string|null, mode?: string|null, fallback_reason?: string|null, session_id?: string|null, tmux_session?: string|null, tmux_window?: string|null }} input
   * @returns {string}
   */
  function inquirySessionLine(input) {
    if (input.session === 'already_running') {
      return `already_running · ${text(input.tmux_window) ?? '?'}`;
    }
    if (input.session === 'launched') {
      if (input.mode === 'fork') {
        return `launched · fork ${(text(input.session_id) ?? '?').slice(0, 8)}`;
      }
      return `launched · fresh (${text(input.fallback_reason) ?? 'unknown'})`;
    }
    return `not_launched · ${text(input.reason) ?? 'unknown'}`;
  }

  /**
   * Share failure rows while keeping the transition in the headline. The
   * `needs_human` kind titles itself from the class and carries the one
   * conversation line (UI-jbl1 §3.2); `hold` keeps its own title and body.
   *
   * @param {NeedsHumanInput} input
   * @param {'needs_human'|'hold'} kind
   * @param {FailurePushOptions} [options]
   */
  async function sendFailure(input, kind, options) {
    const failure_class = text(input.failure_class);
    await announce(
      'failure',
      {
        bead_id: input.bead_id,
        name: failureName(input, failure_class ?? kind, input.reason, options),
        mention: options?.mention
      },
      async () => {
        const bead_title =
          text(input.title) ?? (await lookupTitle(input.bead_id));
        const title =
          kind === 'hold' ? TITLE.hold : confirmFailureTitle(failure_class);
        const lines = [headline(title, input.bead_id, bead_title)];
        if (failure_class) {
          lines.push(`클래스: ${failure_class}`);
        }
        const reason = reasonText(input.reason);
        if (reason) {
          // The card drops a detail that only repeats the code; so does this.
          const detail = publicLine(
            reportedFailureSummary(input.reason_detail, input.reason)
          );
          lines.push(`사유: ${reason}${detail ? ` — ${detail}` : ''}`);
        }
        const next_action = text(input.next_action);
        if (next_action) {
          lines.push(`다음: ${next_action}`);
        }
        if (
          kind === 'needs_human' &&
          input.conversation?.session !== 'not_due'
        ) {
          lines.push(failureConversationLine(input.conversation, options));
        }
        const pr_url = publicLine(input.pr_url);
        if (pr_url) {
          lines.push(pr_url);
        }
        const repo = repoLabel(input.repo);
        if (repo) {
          lines.push(`리포: ${repo}`);
        }
        return lines;
      }
    );
  }

  /**
   * Whether the issue's thread already waits for an answer to this startup
   * screen. A window that cannot be matched, a failed read and one slower than
   * two seconds all answer no, so the push rings.
   *
   * @param {StartupWaitInput} input
   */
  async function askedInThread(input) {
    if (typeof deps.windowAsked !== 'function' || !usesThreads(input.repo)) {
      return false;
    }
    /** @type {ReturnType<typeof setTimeout>|undefined} */
    let timer;
    try {
      return await Promise.race([
        deps.windowAsked(input),
        new Promise((resolve) => {
          timer = setTimeout(() => resolve(false), THREAD_LOOKUP_MS);
          timer.unref?.();
        })
      ]);
    } catch (err) {
      log('startup question lookup failed: %o', err);
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    async manualDeploy(message, edit = null) {
      const cmd = resolveCmd();
      if (isWorkerBot(cmd)) {
        try {
          const result = await discordProgress(message, edit, () =>
            isWorkerBot(resolveCmd())
          );
          if (result) {
            return result;
          }
        } catch {
          // A rejected transport can include credentials. Keep only the outcome.
        }
        log('manual deployment Discord delivery unconfirmed');
      } else if (cmd && !edit) {
        send(cmd, message);
      }
      return null;
    },
    /**
     * Post one named `#beads-worker` notice of the caller's own text, quiet
     * unless asked. {@link reviseNotice} rewrites it later. A notice about one
     * issue names it, and its saved thread is linked.
     *
     * @param {{ name: string, text: string, mention?: boolean, bead_id?: string }} input
     */
    postNotice(input) {
      return announce(
        'notice',
        { bead_id: input.bead_id, name: input.name, mention: input.mention },
        () => [input.text]
      );
    },
    /**
     * Whether a posted notice can be rewritten at all: only the bot's own posts
     * can, and only while it is the configured command.
     */
    canRevise() {
      return !!deps.notices && isWorkerBot(resolveCmd());
    },
    /**
     * Rewrite a named notice in full. False when it cannot be edited: no
     * message number, another command, or notifications off.
     *
     * @param {string} name
     * @param {string} content
     */
    async reviseNotice(name, content) {
      if (!deps.notices || !isWorkerBot(resolveCmd())) {
        return false;
      }
      return deps.notices.revise(name, content, (body, message) =>
        discordProgress(body, message, () => isWorkerBot(resolveCmd()))
      );
    },
    conversationConfirm(input) {
      if (
        input.worker_decision &&
        (input.worker_decision.action !== 'ask' ||
          !/^[0-9a-f]{64}$/.test(input.worker_decision.question_id))
      ) {
        return Promise.resolve(false);
      }
      const opened = windowOpened(input.session);
      const unsettled = opened && input.answer_unsettled === true;
      // An open window asks in the issue's thread itself.
      if (opened && !unsettled && usesThreads(input.repo)) {
        return Promise.resolve(false);
      }
      /** @type {keyof typeof ROUTES} */
      const event = input.direct_placement
        ? 'direct_placement'
        : unsettled
          ? 'answer_unsettled'
          : opened
            ? 'conversation_opened'
            : 'conversation_unopened';
      return announce(event, { bead_id: input.bead_id }, async () => {
        if (input.direct_placement) {
          return [
            `🙋 선행을 대기열에 올려야 함 — ${input.bead_id} (막힌: ${input.direct_placement.originals.join(', ')}) · 자동 배치 꺼짐`
          ];
        }
        if (input.followup_spec_authoring) {
          const { source_id, unread } = input.followup_spec_authoring;
          if (unread) {
            return [
              `후속 스펙 작성 대상 조회 실패 — 출처 ${source_id}`,
              // Each entry leads with a repository root; its name is enough.
              ...unread.map((entry) => {
                const [root, ...rest] = entry.split(' · ');
                return [path.basename(root), ...rest].join(' · ');
              })
            ];
          }
          return [
            `🙋 후속 스펙 작성 필요 — ${input.bead_id} (출처: ${source_id})`,
            specWindowLine(input)
          ];
        }
        if (input.spec_authoring) {
          return [
            `🙋 스펙 확정 필요 — ${input.bead_id} (막힌: ${input.spec_authoring.originals.join(', ')})`,
            specWindowLine(input)
          ];
        }
        const bead_title =
          text(input.title) ?? (await lookupTitle(input.bead_id));
        const lines = [
          headline(CONVERSATION_TITLE.confirm, input.bead_id, bead_title)
        ];
        const reason = conversationReasonText(input.stop);
        if (reason) {
          lines.push(`이유: ${reason}`);
        }
        const sentence = publicLine(input.sentence);
        if (sentence) {
          lines.push(`세션: ${sentence}`);
        }
        if (opened) {
          const place = [text(input.tmux_session), text(input.tmux_window)]
            .filter(Boolean)
            .join(':');
          lines.push(`대화: Discord 스레드 · ${place || '?'}`);
        } else {
          lines.push(
            `대화를 열지 못함 · ${text(input.reason) ?? 'unknown'} — Worker 탭 [이어하기]`
          );
        }
        const repo = repoLabel(input.repo);
        if (repo) {
          lines.push(`리포: ${repo}`);
        }
        return lines;
      });
    },
    conversationTakeover(input) {
      return announce(
        'conversation_takeover',
        { bead_id: input.bead_id },
        () => [
          `${CONVERSATION_TITLE.takeover} — ${input.bead_id}`,
          'Worker는 정산만 관찰'
        ]
      );
    },
    // The `↪ 인계` push of a handoff that runs a row's exit rather
    // than resuming an attempt (UI-18a5 §3.4): headline, decision, then what
    // ran. It does not look at the conversation kind — the scheduler sends it
    // once, when the exit started. A `자동 진행` exit (UI-19sj §3.6) has its
    // own title and the same body.
    conversationResumed(input) {
      return announce(
        'conversation_resumed',
        { bead_id: input.bead_id },
        async () => {
          const bead_title =
            text(input.title) ?? (await lookupTitle(input.bead_id));
          const lines = [
            headline(
              input.auto_proceed === true
                ? CONVERSATION_TITLE.auto_proceed
                : CONVERSATION_TITLE.resumed,
              input.bead_id,
              bead_title
            )
          ];
          const decision = publicLine(input.decision);
          if (decision) {
            lines.push(`결정: ${decision}`);
          }
          const action = text(input.action);
          if (action) {
            lines.push(`실행: ${action}`);
          }
          const repo = repoLabel(input.repo);
          if (repo) {
            lines.push(`리포: ${repo}`);
          }
          return lines;
        }
      );
    },
    async factWaitConfirmed(row) {
      const cmd = resolveCmd();
      if (!cmd) {
        return false;
      }
      const message = [
        `${SENDER} ⏸️ 사실 대기 · ${row.bead_id} · ${repoLabel(row.root_dir)}`,
        humanWaitReason(row),
        `다음 확인일 ${row.check_date} (${row.check_timezone})`,
        row.resume_verification,
        '사실을 확인한 뒤 보류 카드에서 ↺ 보류 풀기를 누르세요.'
      ]
        .filter(Boolean)
        .join('\n');
      try {
        return await new Promise((resolve) => {
          const args = [...cmd.slice(1), muteMentions(message)];
          const child = spawnImpl(cmd[0], args, {
            stdio: 'ignore',
            timeout: 15_000,
            killSignal: 'SIGKILL'
          });
          child.once('error', (/** @type {Error} */ error) => {
            log('fact wait notification error: %o', error);
            resolve(false);
          });
          child.once('exit', (/** @type {number|null} */ code) =>
            resolve(code === 0)
          );
        });
      } catch (error) {
        log('fact wait notification failed: %o', error);
        return false;
      }
    },
    async externalWaitCompleted(input) {
      const { session } = input;
      const summary =
        `✅ 외부 작업 완료 · ${input.bead_id} · ${input.headline}${
          session ? ` · 세션 ${session.label}` : ''
        }`
          .replace(/\s+/g, ' ')
          .trim();
      if (!session && input.session_owned !== true) {
        return announce('external_done', { bead_id: input.bead_id }, () => [
          summary
        ]);
      }
      const cmd = resolveCmd();
      return cmd
        ? send(cmd, session ? `${summary}\n${session.resume_command}` : summary)
        : false;
    },
    async attemptStarted(input) {
      if (input.hygiene === true) {
        return;
      }
      const attempt_id = text(input.attempt_id);
      await announce(
        'attempt_started',
        {
          bead_id: input.bead_id,
          name: attempt_id === null ? null : noticeName.started(attempt_id)
        },
        async () => {
          // The dispatch snapshot already carries the title; only the resumed
          // and conflict launches have to go and read it.
          const bead_title =
            text(input.title) ?? (await lookupTitle(input.bead_id));
          const kind = String(input.kind ?? '');
          const lines = [
            headline(startedTitle(kind), input.bead_id, bead_title)
          ];
          // The session-lane variant (UI-lbm5 §4.4): the one line that says
          // where the window opened, sent once at launch. Its later answer
          // waits are never pushed from here.
          const lane = input.session_lane;
          if (lane) {
            const place = [text(lane.tmux_session), text(lane.tmux_window)]
              .filter(Boolean)
              .join(':');
            lines.push(
              place
                ? `${SESSION_LANE_STARTED} · ${place}`
                : SESSION_LANE_STARTED
            );
          }
          const repo = repoLabel(input.repo);
          // `<runner> <model> / <effort> / <speed>`: the runner leads because a model name
          // alone no longer says which CLI ran (`sol` is codex, `opus` claude),
          // and it is the only part that is always resolved. Every piece is
          // omitted when absent, so a legacy caller still reads `model / effort`.
          const exec = [
            [text(input.runner), text(input.model)].filter(Boolean).join(' '),
            text(input.effort),
            text(input.speed)
          ]
            .filter(Boolean)
            .join(' / ');
          if (kind === 'conversation_return') {
            // UI-nuwy §3.7 fixes this push's order: headline, decision, exec.
            const decision = publicLine(input.decision);
            if (decision) {
              lines.push(`결정: ${decision}`);
            }
            if (exec.length > 0) {
              lines.push(`실행: ${exec}`);
            }
            if (repo) {
              lines.push(`리포: ${repo}`);
            }
            return lines;
          }
          if (repo) {
            lines.push(`리포: ${repo}`);
          }
          if (exec.length > 0) {
            lines.push(`실행: ${exec}`);
          }
          return lines;
        }
      );
    },

    async attemptFailed(input) {
      await announce(
        'attempt_failed',
        {
          bead_id: input.bead_id,
          name: failureName(input, 'attempt', input.cause)
        },
        async () => {
          const bead_title = await lookupTitle(input.bead_id);
          const lines = [headline(TITLE.failed, input.bead_id, bead_title)];
          lines.push(`사유: ${reasonText(input.cause) ?? 'unknown'}`);
          const repo = repoLabel(input.repo);
          if (repo) {
            lines.push(`리포: ${repo}`);
          }
          // The blocker path's evidence (UI-2o4z): the guard that fired and the
          // command it matched, so the push says what the banner says.
          const detail = input.cause_detail;
          if (detail) {
            const reason = publicText(detail.reason);
            if (reason) {
              lines.push(`가드: ${reason}`);
            }
            const command = publicText(detail.command);
            if (command) {
              lines.push(`명령: ${command}`);
            }
          }
          return lines;
        }
      );
    },

    // A PR whose merge waits for the user is named apart (UI-yvny §3): the wait
    // can start after the PR was announced, and is news then. Its post says
    // everything the plain one does, so the plain name is spent with it and
    // neither a later run nor the end of the wait submits the PR again.
    async prWaitEntered(input) {
      const pr_url = text(input.pr_url);
      const decision = await mergeDecisionOfPush(input, pr_url);
      if (decision.pending && pr_url !== null) {
        deps.notices?.see(noticeName.prSubmitted(pr_url));
      }
      const reason = publicLine(decision.reason);
      await announce(
        'pr_submitted',
        {
          bead_id: input.bead_id,
          name:
            pr_url === null
              ? null
              : noticeName.prSubmitted(pr_url, decision.pending)
        },
        async () => [
          ...(await prBody(TITLE.pr_wait, input)),
          ...(decision.pending
            ? [`병합 결정 대기${reason ? ` — ${reason}` : ''}`]
            : []),
          ...(await lookupFollowupLines(input))
        ]
      );
    },

    // The park itself is announced whether or not an inquiry session came up
    // (UI-7uid §3.5): a `worker_notify` that is on says the bead stopped and
    // what is waiting on the user, and the session line is one of its fields —
    // never its precondition.
    async awaitingUser(input, options) {
      const name = failureName(
        input,
        'awaiting_user',
        text(input.redispatch_refusal) ?? input.awaiting_user,
        options
      );
      const { bead_id } = input;
      await announce(
        'failure',
        { bead_id, name, mention: options?.mention },
        async () => {
          // The trigger already read the bead to fill the prompt, so the title
          // rides the input; the lookup is only the fallback.
          const bead_title = text(input.title) ?? (await lookupTitle(bead_id));
          const lines = [headline(TITLE.awaiting_user, bead_id, bead_title)];
          const stale_kind = text(input.stale_kind);
          lines.push(
            `파킹: ${text(input.awaiting_user) ?? 'unknown'}${
              stale_kind ? ` (${stale_kind})` : ''
            }`
          );
          lines.push(
            `문의 세션: ${text(input.branch) ?? 'generic'} · ${inquirySessionLine(input)}`
          );
          const redispatch_refusal = reasonText(input.redispatch_refusal);
          if (redispatch_refusal) {
            lines.push(`재디스패치 거부 · ${redispatch_refusal}`);
          }
          if (!windowOpened(input.session)) {
            // The manual escape hatch stays the answer whenever no session came
            // up, so the push names it instead of leaving a dead end.
            lines.push('처분: Worker 탭 [이어하기] · [폐기]');
          }
          lines.push(
            `브리지: ${
              input.bridge_active === true
                ? '활성'
                : '비활성 — 질문은 대화 세션 창에서 직접 답'
            }`
          );
          const repo = repoLabel(input.repo);
          if (repo) {
            lines.push(`리포: ${repo}`);
          }
          lines.push(...(await lookupFollowupLines(input)));
          return lines;
        }
      );
    },

    async accountRefused(input) {
      const { bead_id, outcome } = input;
      const title = headline(`${SENDER} ⏸️ Claude 로그인 거부`, bead_id, null);
      const repo = repoLabel(input.repo);
      const tail = repo ? [`리포: ${repo}`] : [];
      if (CLAUDE_REFUSAL_PASSING.has(outcome)) {
        await announce('account_waiting', { bead_id }, () => [
          title,
          ...upkeepLines(
            `Claude 로그인이 거부됐습니다. ${CLAUDE_REFUSAL_WAIT.get(outcome)}`,
            '다른 계정으로 잇는 일이 그때까지 미뤄집니다.',
            '없음'
          ),
          `시도: ${input.attempt_id}`,
          ...tail
        ]);
        return;
      }
      await announce('account_refused', { bead_id }, () => [
        title,
        `시도: ${input.attempt_id}`,
        CLAUDE_REFUSAL_WAIT.get(outcome) ??
          '자동 전환이 중단됐습니다. Worker에서 시도 상태를 확인해 주세요.',
        ...tail
      ]);
    },

    // A `[deploy]` exit 75 (dotfiles-rnyd9): the script refused on an outside
    // condition and the Worker reruns it on the contract interval. A wait that
    // ends by itself, so it goes to maintenance; the caller claims it once per
    // chain and builds the release sentence.
    async conditionWaitEntered(input) {
      const { bead_id } = input;
      await announce('condition_wait', { bead_id }, async () => {
        const bead_title = await lookupTitle(bead_id);
        const summary = publicLine(input.summary);
        const release = text(input.release);
        const repo = repoLabel(input.repo);
        return [
          headline(TITLE.condition_wait, bead_id, bead_title),
          ...upkeepLines(
            `배포 스크립트가 외부 조건이 맞지 않아 배포를 멈췄습니다.${summary ? ` ${summary}` : ''}`,
            '이 이슈의 배포가 조건이 맞을 때까지 미뤄집니다.',
            `없음${release ? ` — ${release}` : ''}`
          ),
          ...(repo ? [`리포: ${repo}`] : [])
        ];
      });
    },

    // A merge-queue GitHub hold (UI-aui8 §3.6, §3.8): the connection wait once
    // it outlasts its notify setting, or a hold whose PR head was never read.
    // The first ends by itself and goes to maintenance; the second needs a
    // person. The caller marks the hold before it calls, once per hold.
    async githubHold(input) {
      const { bead_id } = input;
      const waiting = input.reason === GITHUB_UNREACHABLE;
      await announce(
        waiting ? 'github_wait' : 'github_unreadable',
        { bead_id },
        async () => {
          const bead_title = await lookupTitle(bead_id);
          const failure_class = text(input.failure_class);
          const lines = waiting
            ? [
                headline(TITLE.github_wait, bead_id, bead_title),
                ...upkeepLines(
                  'GitHub에 연결하지 못했습니다.',
                  '이 PR의 병합이 연결이 돌아올 때까지 미뤄집니다.',
                  '없음 — 연결되면 자동으로 이어집니다'
                )
              ]
            : [
                headline(TITLE.github_head_unreadable, bead_id, bead_title),
                `사유: ${GITHUB_FAILURE_PHRASES[String(failure_class)] ?? GITHUB_FAILURE_PHRASES.unknown}`
              ];
          const pr_url = publicLine(input.pr_url);
          if (pr_url) {
            lines.push(pr_url);
          }
          if (typeof input.since === 'number' && Number.isFinite(input.since)) {
            lines.push(
              `${waiting ? '대기' : '보류'} 시작: ${localTime(input.since)}`
            );
          }
          const wait_point = text(input.wait_point);
          if (wait_point) {
            lines.push(
              `마지막 실패 지점: ${GITHUB_WAIT_POINT_LABELS[wait_point] ?? wait_point}`
            );
          }
          if (failure_class) {
            lines.push(
              `분류: ${GITHUB_FAILURE_CLASS_LABELS[failure_class] ?? failure_class} (${failure_class})`
            );
          }
          const repo = repoLabel(input.repo);
          if (repo) {
            lines.push(`리포: ${repo}`);
          }
          return lines;
        }
      );
    },

    // Whether a push would go out now; a caller that stamps a once-only
    // push as sent asks this first so a disabled notifier stamps nothing.
    enabled() {
      return resolveCmd() !== null;
    },

    leafLimitQuestion(input) {
      // The window's own question sits in the issue's thread.
      if (usesThreads(input.repo)) {
        return Promise.resolve(false);
      }
      const { bead_id } = input;
      return announce('leaf_limit_question', { bead_id }, async () => {
        const title = await lookupTitle(input.bead_id);
        const lines = [headline('하위 한도 질문', input.bead_id, title)];
        if (input.text !== '하위 한도 질문') {
          lines.push(input.text);
        }
        const repo = repoLabel(input.repo);
        if (repo) {
          lines.push(`리포: ${repo}`);
        }
        return lines;
      });
    },

    resultUnconfirmed(input) {
      const { bead_id } = input;
      return announce('result_unconfirmed', { bead_id }, async () => {
        const title = await lookupTitle(input.bead_id);
        if (input.delivery_reason) {
          return [
            headline('반영 확인 필요', bead_id, title),
            deliverySentence(input.delivery_reason)
          ];
        }
        const lines = [
          headline('결과 미확인', input.bead_id, title),
          '자동 구현 창이 5분 동안 유휴 상태입니다. 실행 창과 작업 결과를 확인해 주세요.'
        ];
        const first_line = publicLine(
          stripVTControlCharacters(input.first_line ?? '')
        );
        if (first_line) {
          if (input.terminal_kind === 'success') {
            lines.push('성공 줄을 읽었으나 게시 증거를 확인하지 못했습니다.');
          } else if (!input.terminal_kind) {
            lines.push('결과 줄을 읽지 못했습니다.');
          }
          const chars = Array.from(first_line);
          const preview =
            chars.length > 160
              ? chars.slice(0, 159).join('') + '…'
              : first_line;
          lines.push(`마지막 답 첫 줄: ${preview}`);
        }
        const repo = repoLabel(input.repo);
        if (repo) {
          lines.push(`리포: ${repo}`);
        }
        return lines;
      });
    },

    hubUnconfirmed({ bead_id, pane_id, reason }) {
      return announce('hub_unconfirmed', { bead_id }, async () => [
        headline(
          `${SENDER} ⏸️ 세션 연결 확인 필요`,
          bead_id,
          await lookupTitle(bead_id)
        ),
        reason === 'query_failed'
          ? '5분 동안 원래 실행 프로세스가 살아 있는지 확인하지 못했습니다.'
          : `5분 동안 세션 허브에서 창 상태를 확인하지 못했습니다 (${publicLine(reason) || '응답 없음'}).`,
        `Herdr에서 ${pane_id} 창을 확인해 주세요.`
      ]);
    },

    restoredWindow({ bead_id, pane_id, reason }) {
      return announce('restored_window', { bead_id }, async () => [
        headline(
          `${SENDER} ⏸️ 복원된 창 정리 대기`,
          bead_id,
          await lookupTitle(bead_id)
        ),
        /^[\w:.-]+$/u.test(pane_id) ? `Herdr 창 ${pane_id}` : 'Herdr 복원 창',
        restoredWindowSentence(reason)
      ]);
    },

    async directPrerequisite({ bead_id, code }) {
      await announce('direct_prerequisite', { bead_id }, async () => [
        headline(
          TITLE.direct_prerequisite,
          bead_id,
          await lookupTitle(bead_id)
        ),
        ...directPrerequisiteLines(code)
      ]);
    },

    async priorWindowDelay(input) {
      await announce(
        'prior_window_delay',
        { bead_id: input.bead_id },
        async () => {
          const bead_title = await lookupTitle(input.bead_id);
          const lines = [
            headline(TITLE.prior_window_delay, input.bead_id, bead_title),
            ...priorWindowDelayLines(input.window)
          ];
          const repo = repoLabel(input.repo);
          if (repo) {
            lines.push(`리포: ${repo}`);
          }
          return lines;
        }
      );
    },

    async startupWait(input) {
      // UI-ahzh §3.5, every interactive window since UI-e5cq §3.6: one push
      // per startup-screen fingerprint that outlived five minutes. It only
      // says where to choose. The thread can hold the same screen's question
      // already, and then this push does not ring a second time.
      const mention = resolveCmd() === null || !(await askedInThread(input));
      const { bead_id } = input;
      await announce('startup_wait', { bead_id, mention }, async () => {
        const bead_title = text(input.title) ?? (await lookupTitle(bead_id));
        const lines = [
          headline(TITLE.startup_wait, bead_id, bead_title),
          `시작 화면 대기 · ${input.label}`
        ];
        const place = [text(input.tmux_session), text(input.tmux_window)]
          .filter(Boolean)
          .join(':');
        if (place) {
          lines.push(`대화 세션 창 ${place}`);
        }
        lines.push(
          !mention && input.startup_fingerprint
            ? '이슈 스레드의 폴더 신뢰 요청에서 선택하세요'
            : '대화 세션 창에서 선택해야 시작됩니다'
        );
        const repo = repoLabel(input.repo);
        if (repo) {
          lines.push(`리포: ${repo}`);
        }
        return lines;
      });
    },

    // UI-e5cq §3.6: only an unclassified screen the hub answered with its
    // preselected row is pushed, once per fingerprint, so a person can check
    // what was chosen and add the screen to the hub's table.
    async startupAutoAdvance(input) {
      await announce(
        'startup_advanced',
        { bead_id: input.bead_id },
        async () => {
          const bead_title =
            text(input.title) ?? (await lookupTitle(input.bead_id));
          const lines = [
            headline(TITLE.startup_advance, input.bead_id, bead_title),
            '시작 화면 자동 진행'
          ];
          const heading = publicLine(input.heading);
          if (heading) {
            lines.push(`화면: ${heading}`);
          }
          lines.push(`고른 행: ${input.choice}`);
          const place = [text(input.tmux_session), text(input.tmux_window)]
            .filter(Boolean)
            .join(':');
          if (place) {
            lines.push(`대화 세션 창 ${place}`);
          }
          const repo = repoLabel(input.repo);
          if (repo) {
            lines.push(`리포: ${repo}`);
          }
          return lines;
        }
      );
    },

    // Deploy state is deliberately NOT reported: `runCleanup` returns success
    // with the deploy absent, done synchronously, or merely launched, and no
    // single one of those can be read off the success path (UI-9rrk spec).
    //
    // The caller AWAITS this one — the detached deploy may restart the process,
    // and the spawn has to have happened by then (UI-vb0t §3.4).
    async mergeCompleted(input) {
      const pr_url = text(input.pr_url);
      await announce(
        'merged',
        {
          bead_id: input.bead_id,
          name: pr_url === null ? null : noticeName.merged(pr_url)
        },
        () => prBody(TITLE.merged, input)
      );
    },

    // A quick_fix lands directly on the base without a PR, so the merge
    // transition above never fires for its terminal success.
    async quickfixLanded(input) {
      if (
        input.hygiene === true &&
        typeof input.close_reason === 'string' &&
        input.close_reason.startsWith(HYGIENE_IDLE_CLOSE_PREFIX)
      ) {
        return;
      }
      const { bead_id } = input;
      const head_sha = text(input.head_sha);
      const attempt_id =
        head_sha === null ? issueFacts(bead_id).attempt_id : null;
      const name =
        head_sha !== null
          ? noticeName.landed(head_sha)
          : attempt_id !== null
            ? noticeName.closedUnchanged(attempt_id)
            : null;
      await announce('landed', { bead_id, name }, async () => {
        const bead_title = text(input.title) ?? (await lookupTitle(bead_id));
        const lines = [headline(TITLE.landed, bead_id, bead_title)];
        const close_kind = text(input.close_kind);
        if (head_sha) {
          lines.push(`착지: ${head_sha}`);
        } else if (close_kind) {
          lines.push(`종결: ${close_kind}`);
        }
        const repo = repoLabel(input.repo);
        if (repo) {
          lines.push(`리포: ${repo}`);
        }
        lines.push(...directSessionLines(input.direct_session));
        lines.push(...selfImprovementLines(input.self_improvement));
        lines.push(...(await lookupFollowupLines(input)));
        return lines;
      });
    },

    // Every user-initiated terminal failure (UI-jw27 §1·§2, UI-jbl1 §3.2). The
    // call sites are the durable terminal WRITES, so a re-observation pass that
    // finds an existing record sends nothing and a restart cannot produce a
    // burst.
    async needsHuman(input, options) {
      await sendFailure(input, 'needs_human', options);
    },
    sessionInquiryCreated(input) {
      return announce('session_inquiry', {}, () => {
        const lines = [`${SESSION_INQUIRY_TITLE}`];
        const repo = repoLabel(input.repo);
        if (repo) {
          lines.push(`리포: ${repo}`);
        }
        const ref_tail = text(input.ref_tail);
        if (ref_tail) {
          lines.push(`보관: ${ref_tail}`);
        }
        const summary = publicLine(input.summary);
        if (summary) {
          lines.push(`질문: ${summary}`);
        }
        const link = text(input.link);
        if (link) {
          lines.push(link);
        }
        return lines;
      });
    },
    async hold(input, options) {
      await sendFailure(input, 'hold', options);
    },
    // Codex credit notices (UI-9y1k §4.1): the first consumption of an
    // account-day goes to `ops` (maintenance, no mention) and the daily cap to
    // `alert`. The channel flag rides in front of the message, which stays the
    // last argument like every other push.
    codexCreditNotice(input) {
      try {
        const args = ['--channel'];
        if (input.channel === 'alert') {
          args.push('alert');
        } else {
          const { severity } = input;
          if (!OPS_SEVERITIES.includes(severity)) {
            log('codexCreditNotice: missing or invalid ops severity');
            return false;
          }
          args.push('ops', '--severity', severity);
        }
        const cmd = resolveCmd();
        return cmd !== null && send([...cmd, ...args], String(input.message));
      } catch (err) {
        log('codexCreditNotice failed: %o', err);
        return false;
      }
    }
  };
}
