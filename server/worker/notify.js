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
 * Two properties are load-bearing:
 *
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
import { priorWindowDelayLines } from '../../app/utils/failure-sentences.js';
import {
  GITHUB_FAILURE_CLASS_LABELS,
  GITHUB_FAILURE_PHRASES,
  GITHUB_UNREACHABLE,
  GITHUB_WAIT_POINT_LABELS
} from '../../app/utils/github-wait.js';
import { debug } from '../logging.js';
import { createDiscordProgress } from './discord-progress.js';
import { humanWaitReason } from './human-wait-store.js';
import { sanitizeOutput } from './output-sanitize.js';
import { parseSessionRef, sessionResumeCommand } from './session-ref.js';

const default_log = debug('worker:notify');

/**
 * Headline prefixes: the sender mark, then the transition. WHO ran it used to
 * be spelled out as "beads worker", which spent the first characters of every
 * push preview on a constant and pushed the bead out of view; one emoji says
 * the same thing in two columns. The transition's own emoji is what
 * distinguishes it at a glance now that the embed colour is gone (UI-vb0t
 * §3.1).
 */
const SENDER = '🤖';

const TITLE = {
  started: `${SENDER} 🚀 시작`,
  resume: `${SENDER} 🚀 재개`,
  conflict: `${SENDER} 🚀 충돌 해결`,
  failed: `${SENDER} ❌ 실패`,
  pr_wait: `${SENDER} 📬 PR 제출`,
  merged: `${SENDER} ✅ 머지 완료`,
  landed: `${SENDER} ✅ 착지 완료`,
  awaiting_user: `${SENDER} ⏸️ 파킹`,
  provider_hold: `${SENDER} ⏳ 공급자 보류`,
  condition_wait: `${SENDER} ⏳ 배포 조건 대기`,
  provider_recovered: `${SENDER} ✅ 공급자 회복`,
  provider_live_preempt: `${SENDER} 🔀 실행 중 계정 전환`,
  startup_wait: `${SENDER} ⏳ 시작 화면 대기`,
  prior_window_delay: `${SENDER} ⏳ 이전 창 정리 대기`,
  startup_advance: `${SENDER} ⏩ 시작 화면 자동 진행`,
  provider_disarmed: `${SENDER} 🚨 자동 재개 중단`,
  hold: `${SENDER} ⏸️ 머지 보류`,
  github_wait: `${SENDER} ⏳ GitHub 연결 대기`,
  github_head_unreadable: `${SENDER} ⏸️ GitHub 확인 실패 보류`
};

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
const FAILURE_CONVERSATION_FALLBACK = '대화를 열지 못함 — [세션에서 이어가기]';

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
 * or not launched prints the fallback line; only the `needsHuman` push reads it.
 */

/**
 * @typedef {Object} NotifierDeps
 * @property {()=>boolean} [discordOnly]
 * @property {ReturnType<typeof createDiscordProgress>} [discordProgress]
 * @property {() => any} getConfig - Runtime config accessor (server/config.js).
 * @property {(command: string, args: string[], options: any) => any} [spawnImpl]
 * @property {(...args: any[]) => void} [log]
 * @property {(bead_id: string) => Promise<string|null>} [resolveTitle] - Bead title source for the headline. Optional: a notifier built without one sends id-only headlines rather than failing.
 * @property {(key: string, value: string) => Promise<unknown[]>} [listByMetadataField] - Same-rig bd rows carrying one metadata key=value, the source of the follow-up lines (UI-kd1x). Optional: a notifier built without one sends no follow-up lines.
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
    const title = text(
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
 * @property {string} bead_id
 * @property {string|null} [title]
 * @property {string|null} [stop] - The stop label the entry block printed.
 * @property {string|null} [sentence] - The session's own sentence.
 * @property {string|null} [session] - `launched`|`already_running`|`not_launched`.
 * @property {string|null} [reason] - Why no conversation opened.
 * @property {string|null} [tmux_session]
 * @property {string|null} [tmux_window]
 * @property {string|null} [repo]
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
      session: ownerSession(record)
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
function repoLabel(repo) {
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
function headline(transition, bead_id, bead_title) {
  const id = String(bead_id);
  if (!bead_title) {
    return `${transition} — ${id}`;
  }
  // Counted in code POINTS, not UTF-16 units: slicing a title mid-surrogate
  // would put a broken character in the preview.
  const chars = Array.from(bead_title);
  const title =
    chars.length > TITLE_MAX
      ? `${chars.slice(0, TITLE_MAX).join('')}…`
      : bead_title;
  return `${transition} — ${id} ${title}`;
}

/**
 * The one conversation line of a terminal failure push (UI-jbl1 §3.2): where
 * the automatic conversation opened, else the click that still opens it.
 *
 * @param {NeedsHumanInput['conversation']} conversation
 * @returns {string}
 */
function failureConversationLine(conversation) {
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
 *   attemptStarted: (input: { bead_id: string, title?: string|null, runner?: string|null, model?: string|null, effort?: string|null, speed?: string|null, repo?: string|null, kind?: string|null, decision?: string|null, session_lane?: { tmux_session?: string|null, tmux_window?: string|null }|null, hygiene?: boolean }) => Promise<void>,
 *   conversationConfirm: (input: ConversationConfirmInput) => Promise<boolean>,
 *   conversationTakeover: (input: { bead_id: string }) => Promise<boolean>,
 *   conversationResumed: (input: { bead_id: string, title?: string|null, decision?: string|null, action?: string|null, repo?: string|null, auto_proceed?: boolean }) => Promise<boolean>,
 *   attemptFailed: (input: { bead_id: string, cause: string, repo?: string|null, cause_detail?: { reason: string, command: string|null }|null }) => Promise<void>,
 *   prWaitEntered: (input: { bead_id: string, pr_url?: string|null, repo?: string|null }) => Promise<void>,
 *   mergeCompleted: (input: { bead_id: string, pr_url?: string|null, repo?: string|null }) => Promise<void>,
 *   quickfixLanded: (input: { bead_id: string, title?: string|null, head_sha?: string|null, close_kind?: string|null, close_reason?: string|null, hygiene?: boolean, repo?: string|null, self_improvement?: { changed: boolean, changed_count?: number|null, protected?: string[]|null, reason?: string|null } }) => Promise<void>,
 *   awaitingUser: (input: { bead_id: string, title?: string|null, awaiting_user?: string|null, stale_kind?: string|null, branch?: string|null, session?: string|null, reason?: string|null, mode?: string|null, fallback_reason?: string|null, session_id?: string|null, tmux_session?: string|null, tmux_window?: string|null, redispatch_refusal?: string|null, bridge_active?: boolean, repo?: string|null }) => Promise<void>,
 *   providerHoldEntered: (input: { bead_id: string, runner: string, kind: string, detail: string, summary: string, account?: string|null, resets_at?: number|null, auto_switch?: 'none'|'cap'|'unconfigured'|'disabled'|null, cross_runner?: boolean, cross_candidate_probe?: boolean, repo?: string|null }) => Promise<void>,
 *   accountRefused: (input: { bead_id: string, attempt_id: string, outcome: string, repo?: string|null }) => Promise<void>,
 *   conditionWaitEntered: (input: { bead_id: string, summary?: string|null, release: string, repo?: string|null }) => Promise<void>,
 *   githubHold: (input: { bead_id: string, reason: string, since: number, wait_point?: string|null, failure_class?: string|null, pr_url?: string|null, repo?: string|null }) => Promise<void>,
 *   providerRecovered: (input: { bead_id: string, runner: string, duration_ms: number, resumed_beads?: string[], refusal?: string|null, switched_from?: string|null, switched_to?: string|null, candidate_accounts?: string[], repo?: string|null }) => Promise<void>,
 *   providerAutoResumeDisarmed: (input: { bead_id: string, runner: string, reason: string, repo?: string|null }) => Promise<void>,
 *   providerLivePreempt: (input: { bead_id: string, runner: string, from: string, to: string, window: string, pct: number, repo?: string|null }) => Promise<void>,
 *   enabled: () => boolean,
 *   startupWait: (input: { bead_id: string, title?: string|null, label: string, tmux_session?: string|null, tmux_window?: string|null, repo?: string|null }) => Promise<void>,
 *   priorWindowDelay: (input: { bead_id: string, window: Parameters<typeof priorWindowDelayLines>[0], repo?: string|null }) => Promise<void>,
 *   leafLimitQuestion: (input: { bead_id: string, repo?: string|null, text: string }) => Promise<boolean>,
 *   resultUnconfirmed: (input: { bead_id: string, repo?: string|null, first_line?: string|null, terminal_kind?: NonNullable<import('./runner/session.js').RunnerVerdict['terminal_result']>['kind']|null }) => Promise<boolean>,
 *   startupAutoAdvance: (input: { bead_id: string, title?: string|null, heading: string, choice: string, tmux_session?: string|null, tmux_window?: string|null, repo?: string|null }) => Promise<void>,
 *   needsHuman: (input: NeedsHumanInput) => Promise<void>,
 *   hold: (input: NeedsHumanInput) => Promise<void>,
 *   factWaitConfirmed: (row: import('./human-wait-store.js').HumanWaitRecord) => Promise<boolean>,
 *   externalWaitCompleted: (input: { bead_id: string, headline: string, repo: string, session?: { label: string, resume_command: string }|null }) => Promise<boolean>,
 *   sessionInquiryCreated: (input: SessionInquiryCreatedInput) => Promise<boolean>,
 *   codexCreditNotice: (input: { channel: 'ops'|'alert', message: string }) => boolean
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
   * @param {boolean} [worker]
   * @returns {string[]|null}
   */
  function resolveCmd(worker = true) {
    if (worker && deps.discordOnly?.()) {
      return null;
    }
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
   * The message is the ONLY argument: no title flag (which would make the CLI
   * build an embed the push preview drops), no colour flag (embed-only), and no
   * quiet flag — a message with no mention does not reach the notification
   * centre at all under a mention-only channel setting (UI-vb0t §3.1).
   *
   * The argv is passed IN, not resolved here: the caller has to know whether
   * notifications are on before it does any work, so it reads the config first
   * and hands the result down.
   *
   * @param {string[]} cmd
   * @param {string} message
   * @param {boolean} [log_exit]
   */
  function send(cmd, message, log_exit = false) {
    try {
      const child = spawnImpl(cmd[0], [...cmd.slice(1), message], {
        stdio: 'ignore',
        detached: true
      });
      if (child && typeof child.on === 'function') {
        // ENOENT (no `discord` on PATH) arrives here, not as a spawn throw.
        child.on('error', (/** @type {any} */ err) => {
          log('notify spawn error: %o', err);
        });
        if (log_exit) {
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
   * @param {unknown} bead_id
   * @returns {Promise<string[]>}
   */
  async function lookupFollowupLines(bead_id) {
    if (typeof deps.listByMetadataField !== 'function') {
      return [];
    }
    const id = String(bead_id);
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
   * The body the two PR-side notifications share: the headline, the PR url when
   * one was observed, and the repo label. Everything but the headline is
   * dropped when absent rather than printed empty.
   *
   * @param {string} transition
   * @param {{ bead_id: string, pr_url?: string|null, repo?: string|null }} input
   * @param {string|null} bead_title
   */
  function prBody(transition, input, bead_title) {
    const lines = [headline(transition, input.bead_id, bead_title)];
    const pr_url = text(input.pr_url);
    if (pr_url) {
      lines.push(pr_url);
    }
    const repo = repoLabel(input.repo);
    if (repo) {
      lines.push(`리포: ${repo}`);
    }
    return lines.join('\n');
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
   * One conversation-stage push; the caller builds the lines.
   *
   * @param {string} label
   * @param {() => Promise<string[]>} build
   * @returns {Promise<boolean>}
   */
  async function sendConversation(label, build) {
    try {
      const cmd = resolveCmd();
      if (!cmd) {
        return false;
      }
      return send(cmd, (await build()).join('\n'));
    } catch (err) {
      log('%s notification failed: %o', label, err);
      return false;
    }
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
   */
  async function sendFailure(input, kind) {
    try {
      const cmd = resolveCmd();
      if (!cmd) {
        return;
      }
      const bead_title =
        text(input.title) ?? (await lookupTitle(input.bead_id));
      const failure_class = text(input.failure_class);
      const title =
        kind === 'hold' ? TITLE.hold : confirmFailureTitle(failure_class);
      const lines = [headline(title, input.bead_id, bead_title)];
      if (failure_class) {
        lines.push(`클래스: ${failure_class}`);
      }
      const reason = text(input.reason);
      if (reason) {
        const detail = firstLine(input.reason_detail);
        lines.push(`사유: ${reason}${detail ? ` — ${detail}` : ''}`);
      }
      const next_action = text(input.next_action);
      if (next_action) {
        lines.push(`다음: ${next_action}`);
      }
      if (kind === 'needs_human') {
        lines.push(failureConversationLine(input.conversation));
      }
      const pr_url = text(input.pr_url);
      if (pr_url) {
        lines.push(pr_url);
      }
      const repo = repoLabel(input.repo);
      if (repo) {
        lines.push(`리포: ${repo}`);
      }
      send(cmd, lines.join('\n'));
    } catch (err) {
      log('failure notification failed: %o', err);
    }
  }

  return {
    async manualDeploy(message, edit = null) {
      const cmd = resolveCmd(false);
      /** @param {string[]|null} args */
      const workerBot = (args) =>
        args?.length === 3 &&
        args[0] === 'discord' &&
        args[1] === '--channel' &&
        args[2] === 'worker';
      if (workerBot(cmd)) {
        try {
          const result = await discordProgress(message, edit, () =>
            workerBot(resolveCmd(false))
          );
          if (result) {
            return result;
          }
        } catch {
          // A rejected transport can include credentials. Keep only the outcome.
        }
        log('manual deployment Discord delivery unconfirmed');
      } else if (cmd && !edit) {
        send(cmd, message, true);
      }
      return null;
    },
    conversationConfirm(input) {
      if (
        input.worker_decision &&
        (input.worker_decision.action !== 'ask' ||
          !/^[0-9a-f]{64}$/.test(input.worker_decision.question_id))
      ) {
        return Promise.resolve(false);
      }
      return sendConversation('conversationConfirm', async () => {
        if (input.followup_spec_authoring) {
          const { source_id, unread } = input.followup_spec_authoring;
          if (unread) {
            return [
              `후속 스펙 작성 대상 조회 실패 — 출처 ${source_id}`,
              ...unread
            ];
          }
          return [
            `🙋 후속 스펙 작성 필요 — ${input.bead_id} (출처: ${source_id})`,
            input.session === 'launched'
              ? `대화: Discord 스레드 · ${input.tmux_session}:${input.tmux_window}`
              : input.reason === 'disabled'
                ? '자동 기동 꺼짐 · Worker 탭 [스펙 작성 세션]'
                : `대화를 열지 못함 · ${input.reason || 'unknown'} — Worker 탭 [스펙 작성 세션]`
          ];
        }
        if (input.spec_authoring) {
          return [
            `🙋 스펙 확정 필요 — ${input.bead_id} (막힌: ${input.spec_authoring.originals.join(', ')})`,
            input.session === 'launched'
              ? `대화: Discord 스레드 · ${input.tmux_session}:${input.tmux_window}`
              : `대화를 열지 못함 · ${input.reason || 'unknown'} — Worker 탭 [스펙 작성 세션]`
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
        const sentence = firstLine(input.sentence);
        if (sentence) {
          lines.push(`세션: ${sentence}`);
        }
        if (
          input.session === 'launched' ||
          input.session === 'already_running'
        ) {
          const place = [text(input.tmux_session), text(input.tmux_window)]
            .filter(Boolean)
            .join(':');
          lines.push(`대화: Discord 스레드 · ${place || '?'}`);
        } else {
          lines.push(
            `대화를 열지 못함 · ${text(input.reason) ?? 'unknown'} — Worker 탭 [세션에서 이어가기]`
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
      return sendConversation('conversationTakeover', async () => [
        `${CONVERSATION_TITLE.takeover} — ${input.bead_id}`,
        'Worker는 정산만 관찰'
      ]);
    },
    // The `↪ 인계` push of a handoff that runs a row's exit rather
    // than resuming an attempt (UI-18a5 §3.4): headline, decision, then what
    // ran. It does not look at the conversation kind — the scheduler sends it
    // once, when the exit started. A `자동 진행` exit (UI-19sj §3.6) has its
    // own title and the same body.
    conversationResumed(input) {
      return sendConversation('conversationResumed', async () => {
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
        const decision = firstLine(input.decision);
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
      });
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
          const child = spawnImpl(cmd[0], [...cmd.slice(1), message], {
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
      try {
        const cmd = resolveCmd(!input.session);
        if (!cmd) {
          return false;
        }
        const summary =
          `✅ 외부 작업 완료 · ${input.bead_id} · ${input.headline}${
            input.session ? ` · 세션 ${input.session.label}` : ''
          }`
            .replace(/\s+/g, ' ')
            .trim();
        return send(
          cmd,
          input.session
            ? `${summary}\n${input.session.resume_command}`
            : summary
        );
      } catch (err) {
        log('external wait completion notification failed: %o', err);
        return false;
      }
    },
    async attemptStarted(input) {
      try {
        if (input.hygiene === true) {
          return;
        }
        // Config FIRST, before any lookup: notifications being off has to stay
        // a pure no-op, not a `bd show` whose result is thrown away.
        const cmd = resolveCmd();
        if (!cmd) {
          return;
        }
        // The dispatch snapshot already carries the title; only the resumed and
        // conflict launches have to go and read it.
        const bead_title =
          text(input.title) ?? (await lookupTitle(input.bead_id));
        const kind = String(input.kind ?? '');
        const lines = [headline(startedTitle(kind), input.bead_id, bead_title)];
        // The session-lane variant (UI-lbm5 §4.4): the one line that says
        // where the window opened, sent once at launch. Its later answer
        // waits are never pushed from here.
        const lane = input.session_lane;
        if (lane) {
          const place = [text(lane.tmux_session), text(lane.tmux_window)]
            .filter(Boolean)
            .join(':');
          lines.push(
            place ? `${SESSION_LANE_STARTED} · ${place}` : SESSION_LANE_STARTED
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
          const decision = firstLine(input.decision);
          if (decision) {
            lines.push(`결정: ${decision}`);
          }
          if (exec.length > 0) {
            lines.push(`실행: ${exec}`);
          }
          if (repo) {
            lines.push(`리포: ${repo}`);
          }
          send(cmd, lines.join('\n'));
          return;
        }
        if (repo) {
          lines.push(`리포: ${repo}`);
        }
        if (exec.length > 0) {
          lines.push(`실행: ${exec}`);
        }
        send(cmd, lines.join('\n'));
      } catch (err) {
        log('attemptStarted failed: %o', err);
      }
    },

    async attemptFailed(input) {
      try {
        const cmd = resolveCmd();
        if (!cmd) {
          return;
        }
        const bead_title = await lookupTitle(input.bead_id);
        const lines = [headline(TITLE.failed, input.bead_id, bead_title)];
        const cause = text(input.cause);
        lines.push(`사유: ${cause ?? 'unknown'}`);
        const repo = repoLabel(input.repo);
        if (repo) {
          lines.push(`리포: ${repo}`);
        }
        // The blocker path's evidence (UI-2o4z): the guard that fired and the
        // command it matched, so the push says what the banner says.
        const detail = input.cause_detail;
        if (detail) {
          const reason = text(detail.reason);
          if (reason) {
            lines.push(`가드: ${reason}`);
          }
          const command = text(detail.command);
          if (command) {
            lines.push(`명령: ${command}`);
          }
        }
        send(cmd, lines.join('\n'));
      } catch (err) {
        log('attemptFailed failed: %o', err);
      }
    },

    async prWaitEntered(input) {
      try {
        const cmd = resolveCmd();
        if (!cmd) {
          return;
        }
        const bead_title = await lookupTitle(input.bead_id);
        send(
          cmd,
          [
            prBody(TITLE.pr_wait, input, bead_title),
            ...(await lookupFollowupLines(input.bead_id))
          ].join('\n')
        );
      } catch (err) {
        log('prWaitEntered failed: %o', err);
      }
    },

    // The park itself is announced whether or not an inquiry session came up
    // (UI-7uid §3.5): a `worker_notify` that is on says the bead stopped and
    // what is waiting on the user, and the session line is one of its fields —
    // never its precondition.
    async awaitingUser(input) {
      try {
        const cmd = resolveCmd();
        if (!cmd) {
          return;
        }
        // The trigger already read the bead to fill the prompt, so the title
        // rides the input; the lookup is only the fallback.
        const bead_title =
          text(input.title) ?? (await lookupTitle(input.bead_id));
        const lines = [
          headline(TITLE.awaiting_user, input.bead_id, bead_title)
        ];
        const stale_kind = text(input.stale_kind);
        lines.push(
          `파킹: ${text(input.awaiting_user) ?? 'unknown'}${
            stale_kind ? ` (${stale_kind})` : ''
          }`
        );
        lines.push(
          `문의 세션: ${text(input.branch) ?? 'generic'} · ${inquirySessionLine(input)}`
        );
        const redispatch_refusal = text(input.redispatch_refusal);
        if (redispatch_refusal) {
          lines.push(`재디스패치 거부 · ${redispatch_refusal}`);
        }
        if (
          input.session !== 'launched' &&
          input.session !== 'already_running'
        ) {
          // The manual escape hatch stays the answer whenever no session came
          // up, so the push names it instead of leaving a dead end.
          lines.push('처분: Worker 탭 [세션에서 이어가기] · [폐기]');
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
        lines.push(...(await lookupFollowupLines(input.bead_id)));
        send(cmd, lines.join('\n'));
      } catch (err) {
        log('awaitingUser failed: %o', err);
      }
    },

    async providerHoldEntered(input) {
      try {
        const cmd = resolveCmd();
        if (!cmd) {
          return;
        }
        const bead_title = await lookupTitle(input.bead_id);
        const lines = [
          headline(TITLE.provider_hold, input.bead_id, bead_title),
          `공급자: ${input.runner} / ${input.kind} / ${input.detail}`,
          `요약: ${input.summary}`
        ];
        if (input.kind === 'usage_limit') {
          lines.push(`계정: ${text(input.account) ?? 'unknown'}`);
          if (typeof input.resets_at === 'number') {
            lines.push(`리셋: ${new Date(input.resets_at).toISOString()}`);
          }
          // Why the limit stayed on this account (§8.3). `cap` is omitted: the
          // disarmed notification already owns that sentence.
          if (input.cross_runner === true) {
            lines.push(
              input.cross_candidate_probe === true
                ? '계정 전환: 세션 리프 한도 — 전환 가능한 계정이 확인되면 같은 세션 재개'
                : '계정 전환: 안 함 — 세션 리프 한도, 회복 때 같은 세션 재개'
            );
          } else if (input.runner === 'agy') {
            lines.push(
              input.cross_candidate_probe
                ? '계정 전환: 허용 계정에서 원래 모델을 확인하면 재개'
                : '계정 전환: 안 함 — 활성 계정 회복 뒤 재개'
            );
          } else if (input.auto_switch === 'none') {
            lines.push('계정 전환: 안 함 — 허용 계정 중 사용 가능한 계정 없음');
          } else if (input.auto_switch === 'unconfigured') {
            lines.push('계정 전환: 안 함 — 전환 허용 계정 미지정');
          } else if (input.auto_switch === 'disabled') {
            lines.push('계정 전환: 안 함 — 기다림 모드');
          }
        }
        const repo = repoLabel(input.repo);
        if (repo) {
          lines.push(`리포: ${repo}`);
        }
        send(cmd, lines.join('\n'));
      } catch (err) {
        log('providerHoldEntered failed: %o', err);
      }
    },

    async accountRefused(input) {
      try {
        const cmd = resolveCmd();
        if (!cmd) {
          return;
        }
        const lines = [
          headline(`${SENDER} ⏸️ Claude 로그인 거부`, input.bead_id, null),
          `시도: ${input.attempt_id}`,
          input.outcome === 'switched'
            ? '계정 전환 뒤 같은 작업 사본에서 새 세션을 시작했습니다.'
            : (CLAUDE_REFUSAL_WAIT.get(input.outcome) ??
              '자동 전환이 중단됐습니다. Worker에서 시도 상태를 확인해 주세요.')
        ];
        const repo = repoLabel(input.repo);
        if (repo) {
          lines.push(`리포: ${repo}`);
        }
        send(cmd, lines.join('\n'), true);
      } catch (err) {
        log('accountRefused failed: %o', err);
      }
    },

    // A `[deploy]` exit 75 (dotfiles-rnyd9): the script refused on an outside
    // condition and the Worker reruns it on the contract interval. A wait, not
    // a failure, so it rides the plain channel like the provider hold; the
    // caller claims it once per chain and builds the release sentence.
    async conditionWaitEntered(input) {
      try {
        const cmd = resolveCmd();
        if (!cmd) {
          return;
        }
        const bead_title = await lookupTitle(input.bead_id);
        const lines = [
          headline(TITLE.condition_wait, input.bead_id, bead_title)
        ];
        const summary = firstLine(input.summary);
        if (summary) {
          lines.push(`사유: ${summary}`);
        }
        const release = text(input.release);
        if (release) {
          lines.push(`다음: ${release}`);
        }
        const repo = repoLabel(input.repo);
        if (repo) {
          lines.push(`리포: ${repo}`);
        }
        send(cmd, lines.join('\n'));
      } catch (err) {
        log('conditionWaitEntered failed: %o', err);
      }
    },

    // A merge-queue GitHub hold (UI-aui8 §3.6, §3.8): the connection wait once
    // it outlasts its notify setting, or a hold whose PR head was never read.
    // A system wait like the provider hold, so it rides the plain channel; the
    // caller marks the hold before it calls, once per hold.
    async githubHold(input) {
      try {
        const cmd = resolveCmd();
        if (!cmd) {
          return;
        }
        const waiting = input.reason === GITHUB_UNREACHABLE;
        const bead_title = await lookupTitle(input.bead_id);
        const lines = [
          headline(
            waiting ? TITLE.github_wait : TITLE.github_head_unreadable,
            input.bead_id,
            bead_title
          )
        ];
        const failure_class = text(input.failure_class);
        if (!waiting) {
          lines.push(
            `사유: ${GITHUB_FAILURE_PHRASES[String(failure_class)] ?? GITHUB_FAILURE_PHRASES.unknown}`
          );
        }
        const pr_url = text(input.pr_url);
        if (pr_url) {
          lines.push(pr_url);
        }
        if (typeof input.since === 'number' && Number.isFinite(input.since)) {
          lines.push(
            `${waiting ? '대기' : '보류'} 시작: ${new Date(input.since).toISOString()}`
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
        send(cmd, lines.join('\n'));
      } catch (err) {
        log('githubHold failed: %o', err);
      }
    },

    async providerRecovered(input) {
      try {
        const cmd = resolveCmd();
        if (!cmd) {
          return;
        }
        const bead_title = await lookupTitle(input.bead_id);
        const lines = [
          headline(TITLE.provider_recovered, input.bead_id, bead_title),
          `공급자: ${input.runner}`,
          `보류: ${Math.max(0, Math.round(input.duration_ms / 1000))}초`
        ];
        const resumed = Array.isArray(input.resumed_beads)
          ? input.resumed_beads.filter((value) => typeof value === 'string')
          : [];
        if (resumed.length > 0) {
          lines.push(`자동 재개: ${resumed.join(', ')}`);
        }
        const refusal = text(input.refusal);
        if (refusal) {
          lines.push(`재개 거부: ${refusal}`);
        }
        if (text(input.switched_from) && text(input.switched_to)) {
          lines.push(
            `계정 전환: ${text(input.switched_from)} → ${text(input.switched_to)}`
          );
        }
        if (input.candidate_accounts?.length) {
          lines.push(
            `전환 후보 프로브 통과: ${input.candidate_accounts.join(', ')}`
          );
        }
        const repo = repoLabel(input.repo);
        if (repo) {
          lines.push(`리포: ${repo}`);
        }
        send(cmd, lines.join('\n'));
      } catch (err) {
        log('providerRecovered failed: %o', err);
      }
    },

    async providerLivePreempt(input) {
      try {
        const cmd = resolveCmd();
        if (!cmd) {
          return;
        }
        const bead_title = await lookupTitle(input.bead_id);
        const lines = [
          headline(TITLE.provider_live_preempt, input.bead_id, bead_title),
          `공급자: ${input.runner}`,
          `계정 전환: ${input.from} → ${input.to}`,
          `사용량: ${input.window} ${input.pct}%`
        ];
        const repo = repoLabel(input.repo);
        if (repo) {
          lines.push(`리포: ${repo}`);
        }
        send(cmd, lines.join('\n'));
      } catch (err) {
        log('providerLivePreempt failed: %o', err);
      }
    },

    // Whether a push would go out now; a caller that stamps a once-only
    // push as sent asks this first so a disabled notifier stamps nothing.
    enabled() {
      return resolveCmd() !== null;
    },

    leafLimitQuestion(input) {
      return sendConversation('leafLimitQuestion', async () => {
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
      return sendConversation('resultUnconfirmed', async () => {
        const title = await lookupTitle(input.bead_id);
        const lines = [
          headline('결과 미확인', input.bead_id, title),
          '자동 구현 창이 5분 동안 유휴 상태입니다. 실행 창과 작업 결과를 확인해 주세요.'
        ];
        const first_line = firstLine(
          sanitizeOutput(stripVTControlCharacters(input.first_line ?? ''))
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

    async priorWindowDelay(input) {
      try {
        const cmd = resolveCmd();
        if (!cmd) {
          return;
        }
        const bead_title = await lookupTitle(input.bead_id);
        const lines = [
          headline(TITLE.prior_window_delay, input.bead_id, bead_title),
          ...priorWindowDelayLines(input.window)
        ];
        const repo = repoLabel(input.repo);
        if (repo) {
          lines.push(`리포: ${repo}`);
        }
        send(cmd, lines.join('\n'));
      } catch (err) {
        log('priorWindowDelay failed: %o', err);
      }
    },

    async startupWait(input) {
      // UI-ahzh §3.5, every interactive window since UI-e5cq §3.6: one push
      // per startup-screen fingerprint that outlived five minutes. It only
      // says where to choose.
      try {
        const cmd = resolveCmd();
        if (!cmd) {
          return;
        }
        const bead_title =
          text(input.title) ?? (await lookupTitle(input.bead_id));
        const lines = [
          headline(TITLE.startup_wait, input.bead_id, bead_title),
          `시작 화면 대기 · ${input.label}`
        ];
        const place = [text(input.tmux_session), text(input.tmux_window)]
          .filter(Boolean)
          .join(':');
        if (place) {
          lines.push(`대화 세션 창 ${place}`);
        }
        lines.push('대화 세션 창에서 선택해야 시작됩니다');
        const repo = repoLabel(input.repo);
        if (repo) {
          lines.push(`리포: ${repo}`);
        }
        send(cmd, lines.join('\n'));
      } catch (err) {
        log('startupWait failed: %o', err);
      }
    },

    async startupAutoAdvance(input) {
      // UI-e5cq §3.6: only an unclassified screen the hub answered with its
      // preselected row is pushed, once per fingerprint, so a person can check
      // what was chosen and add the screen to the hub's table.
      try {
        const cmd = resolveCmd();
        if (!cmd) {
          return;
        }
        const bead_title =
          text(input.title) ?? (await lookupTitle(input.bead_id));
        const lines = [
          headline(TITLE.startup_advance, input.bead_id, bead_title),
          '시작 화면 자동 진행'
        ];
        const heading = text(input.heading);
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
        send(cmd, lines.join('\n'));
      } catch (err) {
        log('startupAutoAdvance failed: %o', err);
      }
    },

    async providerAutoResumeDisarmed(input) {
      if (input.reason !== 'auto_resume_cap') {
        return;
      }
      try {
        const cmd = resolveCmd();
        if (!cmd) {
          return;
        }
        const bead_title = await lookupTitle(input.bead_id);
        const lines = [
          headline(TITLE.provider_disarmed, input.bead_id, bead_title),
          `공급자: ${input.runner}`,
          '사유: 진척 없는 자동 재개 2회 연속(커밋 없음)',
          '다음: ↻ 이어하기로 수동 재개'
        ];
        const repo = repoLabel(input.repo);
        if (repo) {
          lines.push(`리포: ${repo}`);
        }
        send(cmd, lines.join('\n'));
      } catch (err) {
        log('providerAutoResumeDisarmed failed: %o', err);
      }
    },

    // Deploy state is deliberately NOT reported: `runCleanup` returns success
    // with the deploy absent, done synchronously, or merely launched, and no
    // single one of those can be read off the success path (UI-9rrk spec).
    //
    // The caller AWAITS this one — the detached deploy may restart the process,
    // and the spawn has to have happened by then (UI-vb0t §3.4).
    async mergeCompleted(input) {
      try {
        // Config first here above all: this is the one path a caller awaits, so
        // a disabled notifier must not make the cleanup wait on a `bd show`.
        const cmd = resolveCmd();
        if (!cmd) {
          return;
        }
        const bead_title = await lookupTitle(input.bead_id);
        send(cmd, prBody(TITLE.merged, input, bead_title));
      } catch (err) {
        log('mergeCompleted failed: %o', err);
      }
    },

    // A quick_fix lands directly on the base without a PR, so the merge
    // transition above never fires for its terminal success.
    async quickfixLanded(input) {
      try {
        if (
          input.hygiene === true &&
          typeof input.close_reason === 'string' &&
          input.close_reason.startsWith(HYGIENE_IDLE_CLOSE_PREFIX)
        ) {
          return;
        }
        const cmd = resolveCmd();
        if (!cmd) {
          return;
        }
        const bead_title =
          text(input.title) ?? (await lookupTitle(input.bead_id));
        const lines = [headline(TITLE.landed, input.bead_id, bead_title)];
        const head_sha = text(input.head_sha);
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
        lines.push(...selfImprovementLines(input.self_improvement));
        lines.push(...(await lookupFollowupLines(input.bead_id)));
        send(cmd, lines.join('\n'));
      } catch (err) {
        log('quickfixLanded failed: %o', err);
      }
    },

    // Every user-initiated terminal failure (UI-jw27 §1·§2, UI-jbl1 §3.2). The
    // call sites are the durable terminal WRITES, so a re-observation pass that
    // finds an existing record sends nothing and a restart cannot produce a
    // burst.
    async needsHuman(input) {
      await sendFailure(input, 'needs_human');
    },
    sessionInquiryCreated(input) {
      return sendConversation('sessionInquiryCreated', async () => {
        const lines = [`${SESSION_INQUIRY_TITLE}`];
        const repo = repoLabel(input.repo);
        if (repo) {
          lines.push(`리포: ${repo}`);
        }
        const ref_tail = text(input.ref_tail);
        if (ref_tail) {
          lines.push(`보관: ${ref_tail}`);
        }
        const summary = firstLine(input.summary);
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
    async hold(input) {
      await sendFailure(input, 'hold');
    },
    // Codex credit notices (UI-9y1k §4.1): the first consumption of an
    // account-day goes to `ops` (maintenance, no mention) and the daily cap to
    // `alert`. The channel flag rides in front of the message, which stays the
    // last argument like every other push.
    codexCreditNotice(input) {
      try {
        const cmd = resolveCmd(false);
        if (!cmd) {
          return false;
        }
        const channel = input.channel === 'alert' ? 'alert' : 'ops';
        return send([...cmd, '--channel', channel], String(input.message));
      } catch (err) {
        log('codexCreditNotice failed: %o', err);
        return false;
      }
    }
  };
}
