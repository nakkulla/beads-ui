/**
 * Session transcript drawer (spec §5.6, mockup `worker-session-log.html`).
 *
 * A running tile (or a session-history row) opens this drawer as a modal
 * overlay above the lanes — the host owns the overlay/backdrop chrome, the
 * drawer only renders its own bar+body. It subscribes to the live append
 * stream via `subscribe-session-log` (server pushes a snapshot then per-event
 * appends into `sessionLogStore`), parses the raw stream with `parseTranscript`,
 * and renders assistant / thinking / tool / gate / phase / result / error lines.
 * The same viewer opens a Done/Failed session's persisted log (snapshot-only —
 * no appends ever fire for a finished attempt).
 *
 * Readability (UI-dixx): assistant and result bodies are markdown, so they go
 * through `renderMarkdown` (marked + DOMPurify) instead of `pre-wrap`; thinking
 * blocks — the only place a session says *why* — show as a dim one-liner that
 * expands; and the bar carries a current-stage chip sourced in three tiers
 * (see {@link stageOf}).
 *
 * Live-follow: the `⇣` pill auto-scrolls to the tail on each append while ON;
 * a manual scroll-up flips it OFF; clicking the pill toggles it back.
 *
 * Conversation view (UI-2dbn): what the session said is the main line, and each
 * run of tool/thinking lines between two narrative lines sits in one work
 * bundle whose summary a past bundle collapses to (see {@link blocksOf}).
 */
import { html, render } from 'lit-html';
import { hideResultRecord } from '../../../server/worker/result-record.js';
import { copyToClipboard } from '../../utils/clipboard.js';
import { renderMarkdown } from '../../utils/markdown.js';
import { formatRelativeTime } from '../../utils/relative-time.js';
import { showToast } from '../../utils/toast.js';
import {
  formatRecordedAt,
  promptBlockTemplate,
  promptStatusTemplate
} from '../prompt-block.js';
import { parseTranscript } from './transcript-render.js';

/**
 * @import { DisplayLine } from './transcript-render.js'
 */

/** A run of this many identical tool lines collapses into one group. */
const FOLD_AT = 5;

const LOG_STATUS = {
  loading: '세션 로그 불러오는 중…',
  refreshing: '세션 로그 갱신 중…',
  reconnecting: '세션 로그 다시 연결 중…',
  expired: '세션 로그 만료됨 · 보존 기간이 지났습니다',
  restricted: '세션 로그 접근 제한 · 저장소와 세션을 확인하세요',
  unreadable: '세션 로그를 읽지 못했습니다',
  delayed: '세션 로그 응답이 늦어지고 있습니다'
};

/**
 * A past work bundle with this many rows starts collapsed to its summary
 * (UI-2dbn §4.3); the trailing bundle and shorter ones start open.
 */
const WORK_FOLD_AT = 4;

/** How many tool names the work-bundle summary lists. */
const WORK_TOP_TOOLS = 3;

/** How many trailing tool lines the tier-3 stage guess votes over. */
const ACTIVITY_WINDOW = 10;

/** `Task #7 created …` in a TaskCreate tool_result — the only place the id appears. */
const TASK_ID_RE = /Task\s+#(\d+)/;

/** Publishing shell commands (tier-3 bucket). */
const PUBLISH_RE = /\bgh\s+pr\s+create\b|\bgit\s+push\b/;

/** Verification shell commands (tier-3 bucket). */
const VERIFY_RE = /\bnpm\s+(?:run\s+)?(?:test|tsc|lint|build)\b|\bvitest\b/;

/**
 * First non-empty line of a block, trimmed.
 *
 * @param {unknown} text
 * @returns {string}
 */
function firstLineOf(text) {
  if (typeof text !== 'string') {
    return '';
  }
  return (text.split(/\r?\n/).find((l) => l.trim().length > 0) || '').trim();
}

/**
 * @param {unknown} text
 * @returns {number}
 */
function lineCountOf(text) {
  if (typeof text !== 'string' || text.length === 0) {
    return 0;
  }
  return text.split(/\r?\n/).length;
}

/**
 * Tier 1 — the last stage the session named out loud. Consumes the parser's
 * existing gate/phase classification only; no new patterns.
 *
 * @param {DisplayLine[]} lines
 * @returns {string|null}
 */
function exactStage(lines) {
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i];
    if (line.kind === 'phase' || line.kind === 'gate') {
      return line.text || null;
    }
  }
  return null;
}

/**
 * Tier 2 — the task the session declared it is inside. `TaskCreate.input`
 * carries the wording but no id, and `TaskUpdate.input` carries the id but no
 * wording, so the two are joined through the `Task #N` the create's tool_result
 * echoes back. A create whose result never arrived (or never matched) is
 * dropped rather than guessed at.
 *
 * @param {DisplayLine[]} lines
 * @returns {string|null}
 */
function taskStage(lines) {
  /** @type {Map<string, { label: string, active: number }>} */
  const tasks = new Map();
  let step = 0;
  for (const line of lines) {
    if (line.kind !== 'tool') {
      continue;
    }
    step += 1;
    const input = /** @type {any} */ (line.input) || {};
    if (line.tool === 'TaskCreate') {
      const echoed = TASK_ID_RE.exec(line.output || line.result || '');
      const label = String(input.activeForm || input.subject || '').trim();
      if (!echoed || label.length === 0) {
        continue;
      }
      tasks.set(echoed[1], {
        label,
        active: input.status === 'in_progress' ? step : 0
      });
      continue;
    }
    if (line.tool !== 'TaskUpdate') {
      continue;
    }
    const task = tasks.get(String(input.taskId ?? ''));
    if (!task) {
      continue;
    }
    const relabel = input.activeForm || input.subject;
    if (typeof relabel === 'string' && relabel.trim().length > 0) {
      task.label = relabel.trim();
    }
    if (typeof input.status === 'string') {
      task.active = input.status === 'in_progress' ? step : 0;
    }
  }
  /** @type {{ label: string, active: number } | null} */
  let latest = null;
  for (const task of tasks.values()) {
    if (task.active > 0 && (!latest || task.active > latest.active)) {
      latest = task;
    }
  }
  return latest ? latest.label : null;
}

/**
 * The activity bucket a single tool line votes for, or null for a tool that
 * says nothing about the stage.
 *
 * @param {DisplayLine} line
 * @returns {string|null}
 */
function activityBucket(line) {
  if (line.tool === 'Bash') {
    const command = line.command || '';
    if (PUBLISH_RE.test(command)) {
      return '~ PR/게시 중';
    }
    return VERIFY_RE.test(command) ? '~ 검증 중' : null;
  }
  if (
    line.tool === 'Edit' ||
    line.tool === 'Write' ||
    line.tool === 'MultiEdit'
  ) {
    return '~ 구현 중';
  }
  if (line.tool === 'Read' || line.tool === 'Grep' || line.tool === 'Glob') {
    return '~ 탐색 중';
  }
  return null;
}

/**
 * Tier 3 — a guess from what the session has been touching. Majority over the
 * trailing {@link ACTIVITY_WINDOW} tool lines so one stray tool cannot flip the
 * chip; a tie goes to whichever bucket signalled most recently.
 *
 * @param {DisplayLine[]} lines
 * @returns {string|null}
 */
function activityStage(lines) {
  const tools = lines.filter((l) => l.kind === 'tool').slice(-ACTIVITY_WINDOW);
  /** @type {Map<string, { count: number, last: number }>} */
  const buckets = new Map();
  tools.forEach((line, i) => {
    const bucket = activityBucket(line);
    if (!bucket) {
      return;
    }
    const seen = buckets.get(bucket) || { count: 0, last: -1 };
    seen.count += 1;
    seen.last = i;
    buckets.set(bucket, seen);
  });
  /** @type {{ label: string, count: number, last: number } | null} */
  let best = null;
  for (const [label, seen] of buckets) {
    if (
      !best ||
      seen.count > best.count ||
      (seen.count === best.count && seen.last > best.last)
    ) {
      best = { label, count: seen.count, last: seen.last };
    }
  }
  return best ? best.label : null;
}

/**
 * The current-stage chip: three sources in priority order, where a higher tier
 * short-circuits the ones below it. Tiers 1-2 are what the session said, tier 3
 * is inference — the `~` prefix and the chip colour keep that difference honest.
 * A finished session keeps its last known stage; this is not a live-only chip.
 *
 * @param {DisplayLine[]} lines
 * @returns {{ text: string, guess: boolean } | null}
 */
function stageOf(lines) {
  const exact = exactStage(lines);
  if (exact) {
    return { text: exact, guess: false };
  }
  const task = taskStage(lines);
  if (task) {
    return { text: task, guess: false };
  }
  const activity = activityStage(lines);
  return activity ? { text: activity, guess: true } : null;
}

/**
 * How long ago the session last moved, in the drawer's second-level register
 * (UI-rkly §2). `formatRelativeTime` floors everything under a minute to
 * "방금", which is exactly the resolution a heartbeat needs to show.
 *
 * @param {number|null|undefined} at - Epoch ms.
 * @param {number} now_ms
 * @returns {string}
 */
function formatAgo(at, now_ms) {
  if (typeof at !== 'number') {
    return '';
  }
  const seconds = Math.max(0, Math.floor((now_ms - at) / 1000));
  return seconds < 60 ? `${seconds}초 전` : formatRelativeTime(at, now_ms);
}

/**
 * Whether a top-level segment is work (tool line, same-tool group, subagent,
 * thinking) rather than narrative (UI-2dbn §4.3). Every other kind — including
 * one the parser does not know — is narrative and breaks a work bundle.
 *
 * @param {any} seg
 * @returns {boolean}
 */
function isWorkSegment(seg) {
  if (seg.kind === 'subagent' || seg.kind === 'group') {
    return true;
  }
  return seg.line.kind === 'tool' || seg.line.kind === 'thinking';
}

/**
 * @param {any} seg
 * @returns {boolean}
 */
function isToolSegment(seg) {
  return (
    isWorkSegment(seg) && (seg.kind !== 'line' || seg.line.kind === 'tool')
  );
}

/**
 * Gather each maximal run of work segments into one bundle (UI-2dbn §4.3). A
 * run with no tool-family segment (thinking only, e.g. the session-start line)
 * stays as plain segments — a bundle summary of "작업 0" says nothing.
 *
 * A bundle is followed by narrative exactly when it is not the last block,
 * because the run is maximal.
 *
 * @param {any[]} segments
 * @returns {Array<{ kind: 'seg', seg: any } | { kind: 'work', idx: number, segs: any[], default_open: boolean }>}
 */
function blocksOf(segments) {
  /** @type {Array<{ kind: 'seg', seg: any } | { kind: 'work', idx: number, segs: any[], default_open: boolean }>} */
  const out = [];
  let i = 0;
  while (i < segments.length) {
    if (!isWorkSegment(segments[i])) {
      out.push({ kind: 'seg', seg: segments[i] });
      i += 1;
      continue;
    }
    let j = i;
    while (j < segments.length && isWorkSegment(segments[j])) {
      j += 1;
    }
    const run = segments.slice(i, j);
    if (run.some(isToolSegment)) {
      const trailing = j === segments.length;
      out.push({
        kind: 'work',
        idx: run[0].idx,
        segs: run,
        default_open: trailing || run.length < WORK_FOLD_AT
      });
    } else {
      for (const seg of run) {
        out.push({ kind: 'seg', seg });
      }
    }
    i = j;
  }
  return out;
}

/**
 * The counts a work-bundle summary shows (UI-2dbn §4.3). A call is one tool
 * line, every line of a same-tool group, or one subagent (its child lines are
 * the subagent's own work). Names tie-break by first appearance, which the
 * stable sort keeps from the insertion order.
 *
 * @param {any[]} segs
 * @returns {{ calls: number, tools: Array<[string, number]>, thinking: number, failed: number }}
 */
function summarizeWork(segs) {
  let calls = 0;
  let thinking = 0;
  let failed = 0;
  /** @type {Map<string, number>} */
  const by_tool = new Map();
  /**
   * @param {string} name
   * @param {number} n
   */
  const tally = (name, n) => {
    calls += n;
    if (name.length > 0) {
      by_tool.set(name, (by_tool.get(name) || 0) + n);
    }
  };
  for (const seg of segs) {
    if (seg.kind === 'subagent') {
      tally('Agent', 1);
      if (seg.header && seg.header.line.is_error === true) {
        failed += 1;
      }
    } else if (seg.kind === 'group') {
      tally(seg.tool, seg.lines.length);
      failed += seg.lines.filter(
        (/** @type {{ line: DisplayLine }} */ entry) =>
          entry.line.is_error === true
      ).length;
    } else if (seg.line.kind === 'thinking') {
      thinking += 1;
    } else {
      tally(seg.line.tool || '', 1);
      if (seg.line.is_error === true) {
        failed += 1;
      }
    }
  }
  const tools = [...by_tool]
    .sort((a, b) => b[1] - a[1])
    .slice(0, WORK_TOP_TOOLS);
  return { calls, tools, thinking, failed };
}

/**
 * How a session that is not running ended, for the bar's state slot (UI-2dbn
 * §4.2): the last TOP-LEVEL `result` line decides — a subagent's `result` is
 * that subagent's conclusion, not the session's. `status: 'done'` is never
 * evidence, since an interactive session reads `done` for "not the current
 * session".
 *
 * @param {DisplayLine[]} lines
 * @param {string|undefined} status
 * @returns {'done'|'failed'|null}
 */
function finishedState(lines, status) {
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i];
    const is_child =
      typeof line.parent_tool_use_id === 'string' &&
      line.parent_tool_use_id.length > 0;
    if (line.kind === 'result' && !is_child) {
      return line.success ? 'done' : 'failed';
    }
  }
  return status === 'failed' ? 'failed' : null;
}

/**
 * The colour modifier of a gate verdict: only the verdict word carries colour.
 *
 * @param {string} verdict
 * @returns {string}
 */
function verdictClass(verdict) {
  if (verdict === 'APPROVE') {
    return ' sv__verdict--ok';
  }
  return verdict === 'REVISE' ? ' sv__verdict--warn' : '';
}

/**
 * @typedef {Object} DrawerMeta
 * @property {string} [runner] - claude/codex/ccx.
 * @property {string} [model]
 * @property {string} [role]
 * @property {string} [agent_type] - Claude subagent type (UI-2mpn §6.1).
 * @property {string} [effort]
 * @property {string} [worktree] - Worktree path shown in the bar.
 * @property {string} [status] - running/done/failed (for the bar label).
 * @property {string} [session_id] - Runner session id (claude session_id /
 * codex thread_id) for `--resume`; shown short (first 8) + click-to-copy (§2).
 * @property {string} [label] - Bar text replacing the attempt id (UI-4xzk
 * §6.2). An interactive session's key is a synthetic `session:…` string, which
 * says less to a reader than `claude · a1b2c3d4`.
 * @property {string} [resume_command] - Terminal command that reattaches to
 * this session; adds a copy button beside the session id.
 */

/**
 * One interactive session's transcript, addressed by the bead that recorded it
 * (UI-4xzk §4.3). Carried verbatim into the subscribe payload — the server
 * authorizes the read against that bead's own `session_ref` value.
 *
 * @typedef {Object} DrawerSessionRef
 * @property {string} bead_id
 * @property {string} provider
 * @property {string} session_id
 */

/**
 * @typedef {Object} DrawerOpenInput
 * @property {string} attempt_id
 * @property {string} [launch_id]
 * @property {DrawerSessionRef} [session_ref]
 * @property {string} [root_dir]
 * @property {DrawerMeta} [meta]
 * @property {boolean} [hide_prompt]
 */

/**
 * @param {HTMLElement} mount_element
 * @param {{
 *   transport?: (type: string, payload?: unknown) => Promise<any>,
 *   sessionLogStore?: { get: (id: string) => { lines: unknown[], last_event_at?: number|null, status?: import('../../data/session-log-store.js').LogStatus } | null, subscribe: (fn: () => void) => () => void, watch?: import('../../data/live-session-logs.js').Watch },
 *   onClose?: () => void
 * }} [options]
 * @returns {{ open: (input: DrawerOpenInput) => void, updateMeta: (meta: DrawerMeta) => void, close: () => void, isOpen: () => boolean, destroy: () => void }}
 */
export function createTranscriptDrawer(mount_element, options = {}) {
  const { transport, sessionLogStore, onClose } = options;

  /** @type {string | null} */
  let attempt_id = null;
  /** @type {string | null} */
  let launch_id = null;
  /**
   * The interactive session this drawer opened, when it opened one instead of
   * an attempt (UI-4xzk §6.2).
   *
   * @type {DrawerSessionRef | null}
   */
  let session_ref = null;
  /** @type {string | null} */
  let subscription_id = null;
  /** @type {import('../../data/live-session-logs.js').Stream|undefined} */
  let stream;
  let subscription_failed = false;
  /**
   * Which workspace the open attempt belongs to (UI-eey2 §9.5). The monitor
   * opens sessions of repos this connection is NOT pointed at, so both reads
   * carry it; absent keeps the server's own connection scope.
   *
   * @type {string | null}
   */
  let root_dir = null;
  /**
   * Whether the attempt-prompt toggle is suppressed for this session. An
   * analyzer run has a run id, not an attempt id, so `get-attempt-prompt` would
   * answer "기록 없음" for a prompt that is actually stored under the analysis
   * channel — the opener owns that surface instead.
   *
   * @type {boolean}
   */
  let hide_prompt = false;
  /** @type {DrawerMeta} */
  let meta = {};
  let follow = true;
  /** @type {Set<number>} */
  const expanded = new Set();
  /** @type {Set<number>} */
  const unfolded = new Set();
  /**
   * Work bundles the reader opened or closed, keyed by the bundle's first
   * segment idx. A choice here outlives re-renders and beats the default rule.
   *
   * @type {Map<number, boolean>}
   */
  const bundle_open = new Map();
  /** @type {null | (() => void)} */
  let storeOff = null;
  /** @type {ReturnType<typeof setInterval> | null} */
  let heartbeat = null;
  // The attempt's recorded send (UI-rxp3 §5), collapsed by default and fetched
  // on first expand. Scoped to the open attempt: opening another one drops it.
  let prompt_expanded = false;
  let prompt_loading = false;
  let prompt_error = false;
  /** @type {any} */
  let prompt_data = null;
  /** @type {string|null} */
  let prompt_loaded_for = null;

  function resetPrompt() {
    prompt_expanded = false;
    prompt_loading = false;
    prompt_error = false;
    prompt_data = null;
    prompt_loaded_for = null;
  }

  /**
   * Fetch the open attempt's send. Workspace scope is the server's: the request
   * resolves against the connection's verified workspace, the same one
   * `subscribe-session-log` reads, so an attempt of another workspace simply
   * comes back missing.
   *
   * @param {string} id
   */
  async function fetchPrompt(id) {
    if (!transport) {
      return;
    }
    const opening = subscription_id;
    prompt_loading = true;
    prompt_error = false;
    doRender();
    try {
      const res = await Promise.resolve(
        transport('get-attempt-prompt', {
          attempt_id: id,
          ...(root_dir ? { root_dir } : {})
        })
      );
      if (attempt_id !== id || opening !== subscription_id) {
        return;
      }
      if (!res || typeof res !== 'object' || Array.isArray(res)) {
        prompt_error = true;
      } else {
        prompt_data = res;
        prompt_loaded_for = id;
      }
    } catch {
      if (attempt_id === id && opening === subscription_id) {
        prompt_error = true;
      }
    } finally {
      if (attempt_id === id && opening === subscription_id) {
        prompt_loading = false;
        doRender();
      }
    }
  }

  function togglePrompt() {
    prompt_expanded = !prompt_expanded;
    if (prompt_expanded && attempt_id && prompt_loaded_for !== attempt_id) {
      void fetchPrompt(attempt_id);
      return;
    }
    doRender();
  }

  /**
   * The sent-prompt panel under the bar. Rendered only while expanded — the body is
   * the transcript's, and a prompt pinned above it would push the log down.
   *
   * @returns {import('lit-html').TemplateResult|''}
   */
  function promptTemplate() {
    if (!prompt_expanded) {
      return '';
    }
    const status = promptStatusTemplate({
      loading: prompt_loading,
      error: prompt_error
    });
    if (status) {
      return html`<div class="sv__prompt" data-seam="attempt-prompt">
        ${status}
      </div>`;
    }
    if (!prompt_data) {
      return '';
    }
    if (prompt_data.missing) {
      return html`<div class="sv__prompt" data-seam="attempt-prompt">
        <div class="prompt-block__status">
          기록 없음 — 프롬프트 기록 이전에 실행된 attempt입니다
        </div>
      </div>`;
    }
    const recorded_at = formatRecordedAt(prompt_data.recorded_at);
    return html`<div class="sv__prompt" data-seam="attempt-prompt">
      ${recorded_at
        ? html`<div class="prompt-block__meta">${recorded_at} 발송</div>`
        : ''}
      ${typeof prompt_data.task_prompt === 'string'
        ? promptBlockTemplate('과업 (user)', prompt_data.task_prompt)
        : ''}
      ${typeof prompt_data.system_prompt === 'string'
        ? promptBlockTemplate(
            '시스템 계약 (--append-system-prompt)',
            prompt_data.system_prompt
          )
        : ''}
    </div>`;
  }

  /**
   * @returns {import('./transcript-render.js').DisplayLine[]}
   */
  function currentLines() {
    if (!subscription_id || !sessionLogStore) {
      return [];
    }
    const rec = sessionLogStore.get(subscription_id);
    return parseTranscript(rec ? rec.lines : []);
  }

  /**
   * When the session last moved (epoch ms), or null for a log with no known
   * time (an old snapshot, or a store without the field).
   *
   * @returns {number|null}
   */
  function lastEventAt() {
    if (!subscription_id || !sessionLogStore) {
      return null;
    }
    const rec = sessionLogStore.get(subscription_id);
    const at = rec ? rec.last_event_at : null;
    return typeof at === 'number' ? at : null;
  }

  function isLive() {
    return (
      meta.status === 'running' &&
      !(
        session_ref?.provider === 'hermes' &&
        finishedState(currentLines(), meta.status) !== null
      )
    );
  }

  /**
   * The heartbeat's elapsed label has to move on its own — a session can go
   * minutes without emitting an event, and a frozen "3초 전" reads as a dead
   * drawer. Only a live attempt gets the ticker, and it stops the moment the
   * attempt stops being live (or the drawer closes).
   */
  function syncHeartbeat() {
    if (isLive() && attempt_id) {
      if (!heartbeat) {
        heartbeat = setInterval(() => doRender(), 1000);
      }
      return;
    }
    stopHeartbeat();
  }

  function stopHeartbeat() {
    if (heartbeat) {
      clearInterval(heartbeat);
      heartbeat = null;
    }
  }

  /**
   * Group consecutive same-tool lines so a 30-file read sweep does not bury the
   * one line that says what the session is doing. Anything shorter than
   * {@link FOLD_AT} renders as before — folding two lines hides more than it
   * saves.
   *
   * Runs over already-positioned entries rather than the raw list, so the SAME
   * rule applies inside a subagent fold: a child's read sweep collapses within
   * its own group and never joins a run outside it (UI-2mpn §6.4).
   *
   * @param {Array<{ idx: number, line: import('./transcript-render.js').DisplayLine }>} entries
   * @returns {any[]}
   */
  function foldRuns(entries) {
    /** @type {any[]} */
    const out = [];
    let i = 0;
    while (i < entries.length) {
      const { idx, line } = entries[i];
      if (line.kind === 'tool') {
        let j = i;
        while (
          j < entries.length &&
          entries[j].line.kind === 'tool' &&
          entries[j].line.tool === line.tool
        ) {
          j += 1;
        }
        if (j - i >= FOLD_AT && !unfolded.has(idx)) {
          out.push({
            kind: 'group',
            idx,
            tool: line.tool || '',
            lines: entries.slice(i, j)
          });
          i = j;
          continue;
        }
      }
      out.push({ kind: 'line', idx, line });
      i += 1;
    }
    return out;
  }

  /**
   * Split the transcript into top-level segments, folding every Claude subagent
   * under the `Agent` call that launched it (UI-2mpn §6.4).
   *
   * A child line is never dropped — it is moved: the `Agent` line becomes the
   * group's header and each line tagged with its launch id renders inside,
   * collapsed until clicked. Children whose header is behind the snapshot
   * boundary still group, under an anonymous header, because a line that says
   * whose work it is beats a line mixed into the parent's.
   *
   * @param {import('./transcript-render.js').DisplayLine[]} lines
   * @returns {any[]}
   */
  function segmentsOf(lines) {
    /** @type {any[]} */
    const slots = [];
    /** @type {Map<string, any>} */
    const by_launch = new Map();
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      const parent = line.parent_tool_use_id;
      if (typeof parent === 'string' && parent.length > 0) {
        let seg = by_launch.get(parent);
        if (!seg) {
          seg = {
            kind: 'subagent',
            idx: i,
            launch_id: parent,
            agent_type: null,
            header: null,
            lines: []
          };
          by_launch.set(parent, seg);
          slots.push(seg);
        }
        seg.lines.push({ idx: i, line });
        continue;
      }
      if (
        line.kind === 'tool' &&
        line.tool === 'Agent' &&
        typeof line.launch_id === 'string' &&
        line.launch_id.length > 0
      ) {
        const agent_type = subagentTypeOf(line);
        const existing = by_launch.get(line.launch_id);
        if (existing) {
          existing.header = { idx: i, line };
          existing.agent_type = agent_type;
          continue;
        }
        const seg = {
          kind: 'subagent',
          idx: i,
          launch_id: line.launch_id,
          agent_type,
          header: { idx: i, line },
          lines: []
        };
        by_launch.set(line.launch_id, seg);
        slots.push(seg);
        continue;
      }
      slots.push({ kind: 'entry', idx: i, line });
    }
    /** @type {any[]} */
    const out = [];
    let i = 0;
    while (i < slots.length) {
      if (slots[i].kind !== 'entry') {
        out.push(slots[i]);
        i += 1;
        continue;
      }
      let j = i;
      while (j < slots.length && slots[j].kind === 'entry') {
        j += 1;
      }
      out.push(...foldRuns(slots.slice(i, j)));
      i = j;
    }
    return out;
  }

  /**
   * The `subagent_type` an `Agent` tool line was called with, or null.
   *
   * @param {import('./transcript-render.js').DisplayLine} line
   * @returns {string|null}
   */
  function subagentTypeOf(line) {
    const input = /** @type {any} */ (line.input);
    return input && typeof input.subagent_type === 'string'
      ? input.subagent_type
      : null;
  }

  /**
   * The tool line the session is inside right now: the last tool line that
   * never got its result back. A finished session (a `result` line landed)
   * has none by definition.
   *
   * Completion is the PRESENCE of `result`, not its truthiness — a tool that
   * finished with empty output would otherwise look pending forever. And tools
   * do not always finish in order (one turn can open several), so a completed
   * tail tool means keep looking, not stop.
   *
   * @param {import('./transcript-render.js').DisplayLine[]} lines
   * @returns {import('./transcript-render.js').DisplayLine | null}
   */
  function pendingTool(lines) {
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i];
      if (line.kind === 'result' || line.kind === 'error') {
        return null;
      }
      if (line.kind === 'tool' && !Object.hasOwn(line, 'result')) {
        return line;
      }
    }
    return null;
  }

  /**
   * The latest narrative the session produced. Thinking blocks are where a
   * session says why it is doing what it is doing, so the "지금" bar shows the
   * newest one even when no tool is open.
   *
   * @param {import('./transcript-render.js').DisplayLine[]} lines
   * @returns {import('./transcript-render.js').DisplayLine | null}
   */
  function lastThinking(lines) {
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      if (lines[i].kind === 'thinking') {
        return lines[i];
      }
    }
    return null;
  }

  /**
   * @param {number} idx
   * @param {import('./transcript-render.js').DisplayLine} line
   * @returns {import('lit-html').TemplateResult | string}
   */
  function lineTemplate(idx, line) {
    if (line.kind === 'gate') {
      if (!line.gate || !line.verdict) {
        return html`<div class="sv__gate">${line.text}</div>`;
      }
      return html`<div class="sv__gate" title=${line.text || ''}>
        <span class="sv__gate-name">${line.gate}</span>
        ${line.reviewer
          ? html`<span class="sv__gate-reviewer">${line.reviewer}</span>`
          : ''}
        <span class="sv__verdict${verdictClass(line.verdict)}"
          >${line.verdict}</span
        >
      </div>`;
    }
    if (line.kind === 'phase') {
      return html`<div class="sv__phase">${line.text}</div>`;
    }
    if (line.kind === 'result') {
      // The verdict lives in the card head; the report body is markdown in the
      // body colour, so a long report no longer reads as one green block.
      return html`<div
        class="sv__result${line.success
          ? ' sv__result--ok'
          : ' sv__result--fail'}"
      >
        <div class="sv__result-head">${line.success ? '✓ 완료' : '✗ 실패'}</div>
        ${line.text
          ? html`<div class="sv__result-body">
              ${renderMarkdown(hideResultRecord(line.text))}
            </div>`
          : ''}
      </div>`;
    }
    if (line.kind === 'thinking') {
      const is_expanded = expanded.has(idx);
      return html`<div
        class="sv__think${is_expanded ? ' sv__think--expanded' : ''}"
        role="button"
        tabindex="0"
        title="펼치기"
        @click=${() => toggleExpand(idx)}
      >
        <span class="sv__think-line">💭 ${firstLineOf(line.text)}</span>
        ${is_expanded
          ? html`<pre class="sv__think-expand">${line.text}</pre>`
          : ''}
      </div>`;
    }
    if (line.kind === 'compaction') {
      const is_expanded = expanded.has(idx);
      return html`<div
        class="sv__compaction sv__work${is_expanded ? ' sv__work--open' : ''}"
      >
        <button
          type="button"
          class="op-btn sv__work-sum"
          aria-expanded=${is_expanded ? 'true' : 'false'}
          @click=${() => toggleExpand(idx)}
        >
          <span class="sv__work-caret" aria-hidden="true"
            >${is_expanded ? '▾' : '▸'}</span
          >
          <span class="sv__work-title">자동 압축</span>
        </button>
        ${is_expanded
          ? html`<div class="sv__work-rows">
              <pre class="sv__think-expand">${line.text}</pre>
            </div>`
          : ''}
      </div>`;
    }
    if (line.kind === 'user') {
      // What a person typed (UI-4xzk §5.4). Never through `renderMarkdown` —
      // an instruction is prose, and a stray `#` or `_` is a character, not
      // formatting. Long prompts collapse the way thinking blocks do so one
      // paste cannot fill the drawer.
      const is_expanded = expanded.has(idx);
      return html`<div
        class="sv__line sv__line--user${is_expanded
          ? ' sv__line--expanded'
          : ''}"
        role="button"
        tabindex="0"
        title="펼치기"
        @click=${() => toggleExpand(idx)}
      >
        <div class="sv__user-bubble">
          <span class="sv__user-who">사람 입력</span>
          <span class="sv__user-line">▷ ${firstLineOf(line.text)}</span>
          ${is_expanded
            ? html`<pre class="sv__user-expand">${line.text}</pre>`
            : ''}
        </div>
      </div>`;
    }
    if (line.kind === 'error') {
      return html`<div class="sv__error">⛔ ${line.text}</div>`;
    }
    if (line.kind === 'blocker') {
      return html`<div class="sv__error">⛔ ${line.text}</div>`;
    }
    if (line.kind === 'tool') {
      const is_expanded = expanded.has(idx);
      // A heredoc folded onto one nowrap line is unreadable; show its opening
      // line and say how much is hidden.
      const command_lines =
        line.tool === 'Bash' ? lineCountOf(line.command) : 0;
      const detail =
        line.tool === 'Bash'
          ? command_lines > 1
            ? firstLineOf(line.command)
            : line.command
          : line.path || line.command || '';
      // The detail is ellipsized to keep the row one line; the title carries
      // what the ellipsis cut, including a heredoc's hidden lines.
      const detail_full = line.tool === 'Bash' ? line.command || '' : detail;
      return html`<div
        class="sv__tool${line.is_error === true
          ? ' sv__tool--error'
          : ''}${is_expanded ? ' sv__tool--expanded' : ''}"
        role="button"
        tabindex="0"
        @click=${() => toggleExpand(idx)}
      >
        <span class="sv__tool-line">
          <span class="sv__tool-icon">${line.icon}</span>
          <span class="sv__tool-name">${line.tool}</span>
          ${detail
            ? html`<span class="sv__tool-detail" title=${detail_full}
                >${detail}</span
              >`
            : ''}
          ${command_lines > 1
            ? html`<span class="sv__tool-more">⋯ ${command_lines}줄</span>`
            : ''}
          ${typeof line.added === 'number'
            ? html`<span class="sv__diff-add">+${line.added}</span>`
            : ''}
          ${typeof line.removed === 'number'
            ? html`<span class="sv__diff-del">−${line.removed}</span>`
            : ''}
          ${line.result
            ? html`<span
                class="sv__tool-out"
                title=${hideResultRecord(line.result)}
                >${hideResultRecord(line.result)}</span
              >`
            : ''}
        </span>
        ${is_expanded
          ? html`<pre class="sv__tool-expand">${expandTemplate(line)}</pre>`
          : ''}
      </div>`;
    }
    // assistant — session output is untrusted, and renderMarkdown sanitizes
    // through DOMPurify before it reaches the DOM.
    return html`<div class="sv__as">
      ${renderMarkdown(hideResultRecord(line.text || ''))}
    </div>`;
  }

  /**
   * The expanded tool pane: the call, then its output under a `출력` label.
   *
   * @param {import('./transcript-render.js').DisplayLine} line
   * @returns {import('lit-html').TemplateResult}
   */
  function expandTemplate(line) {
    let call = '';
    if (
      line.tool === 'Bash' &&
      typeof line.command === 'string' &&
      line.command.length > 0
    ) {
      // Verbatim, not the JSON-escaped input blob — the command is the thing
      // the reader came to read.
      call = line.command;
    } else if (line.input !== undefined) {
      try {
        call = `input: ${JSON.stringify(line.input, null, 2)}`;
      } catch {
        /* ignore */
      }
    }
    const output =
      typeof line.output === 'string' && line.output.length > 0
        ? line.output
        : '';
    return html`${call}${output
      ? html`<span class="sv__tool-expand-label">출력</span>${hideResultRecord(
            output
          )}`
      : ''}`;
  }

  function template() {
    if (!attempt_id) {
      return html``;
    }
    const lines = currentLines();
    // runner/model/effort stay inline; the worktree path is its own element so
    // ≤640px can hide it (title keeps the full path) without dropping the rest.
    const metaBits = (
      launch_id
        ? [meta.agent_type, meta.model, meta.effort]
        : [meta.runner, meta.model, meta.effort]
    )
      .filter(Boolean)
      .join(' · ');
    const session_id = meta.session_id || '';
    const follow_label = `라이브 따라가기 ${follow ? 'ON' : 'OFF'}`;
    const live = isLive();
    const buffer = subscription_id
      ? sessionLogStore?.get(subscription_id)
      : null;
    const state = buffer
      ? buffer.status
      : subscription_failed
        ? 'unreadable'
        : 'loading';
    const busy =
      state === 'loading' || state === 'refreshing' || state === 'reconnecting';
    const notice = state
      ? LOG_STATUS[state]
      : lines.length
        ? ''
        : buffer?.lines.length
          ? '표시할 기록 없음 · 현재 보기에서 지원하는 기록이 없습니다'
          : live
            ? '세션 실행 중 · 첫 기록을 기다리고 있습니다'
            : '세션 로그 없음';
    const ago = live ? formatAgo(lastEventAt(), Date.now()) : '';
    const finished = live ? null : finishedState(lines, meta.status);
    const title = meta.label || (launch_id ? meta.role || '' : attempt_id);
    const show_prompt = !(launch_id || hide_prompt);
    const has_info = Boolean(
      metaBits ||
      session_id ||
      meta.resume_command ||
      show_prompt ||
      meta.worktree
    );
    // Only a live attempt has a "지금" — a paused or finished session's dangling
    // tool line is history, and pinning it would claim work that is not running.
    const pending = live ? pendingTool(lines) : null;
    const thinking = live ? lastThinking(lines) : null;
    const stage = stageOf(lines);
    return html`<div class="sv" data-attempt-id=${attempt_id}>
      <div class="sv__bar">
        <div class="sv__head">
          ${live
            ? html`<span
                class="sv__state sv__live"
                title="세션이 진행 중입니다"
                aria-label=${ago ? `진행 중 · 마지막 이벤트 ${ago}` : '진행 중'}
                ><span class="sv__live-dot" aria-hidden="true"></span>${ago
                  ? html`<span class="sv__live-ago">${ago}</span>`
                  : ''}</span
              >`
            : finished === 'done'
              ? html`<span class="sv__state sv__state--done">✓ 완료</span>`
              : finished === 'failed'
                ? html`<span class="sv__state sv__state--failed">✗ 실패</span>`
                : ''}
          <span class="sv__id" title=${title}>${title}</span>
          ${stage
            ? html`<span
                class="sv__stage${stage.guess ? ' sv__stage--guess' : ''}"
                title=${stage.text}
                >${stage.text}</span
              >`
            : ''}
          <button
            type="button"
            class="ui-chip sv__follow${follow ? ' sv__follow--on' : ''}"
            aria-pressed=${follow ? 'true' : 'false'}
            aria-label=${follow_label}
            @click=${toggleFollow}
          >
            <span class="sv__follow-full">⇣ 따라가기</span>
            <span class="sv__follow-short">⇣ ${follow ? 'ON' : 'OFF'}</span>
          </button>
          <button
            type="button"
            class="op-btn op-btn--icon op-btn--ghost sv__close"
            aria-label="닫기"
            @click=${() => close()}
          >
            ✕
          </button>
        </div>
        ${has_info
          ? html`<div class="sv__info">
              ${metaBits ? html`<span class="sv__meta">${metaBits}</span>` : ''}
              ${session_id
                ? html`<button
                    type="button"
                    class="op-btn op-btn--ghost sv__session"
                    title=${session_id}
                    aria-label=${`세션 ID 복사: ${session_id}`}
                    @click=${() => copyValue(session_id)}
                  >
                    ⧉ ${session_id.slice(0, 8)}
                  </button>`
                : ''}
              ${meta.resume_command
                ? html`<button
                    type="button"
                    class="op-btn op-btn--ghost sv__resume-cmd"
                    title=${meta.resume_command}
                    aria-label=${`재개 명령 복사: ${meta.resume_command}`}
                    @click=${() => copyValue(meta.resume_command || '')}
                  >
                    ⧉ 재개 명령
                  </button>`
                : ''}
              ${show_prompt
                ? html`<button
                    type="button"
                    class="op-btn op-btn--ghost sv__prompt-toggle${prompt_expanded
                      ? ' sv__prompt-toggle--on is-active'
                      : ''}"
                    data-seam="attempt-prompt-toggle"
                    aria-pressed=${prompt_expanded ? 'true' : 'false'}
                    aria-label="발송 프롬프트 보기"
                    title="이 세션에 실제로 보낸 시스템·과업 프롬프트"
                    @click=${togglePrompt}
                  >
                    ✉ 프롬프트
                  </button>`
                : ''}
              ${meta.worktree
                ? html`<span class="sv__wt" title=${meta.worktree}
                    >${meta.worktree}</span
                  >`
                : ''}
            </div>`
          : ''}
      </div>
      ${show_prompt ? promptTemplate() : ''}
      ${notice
        ? html`<div class="sv__log-status ui-notice" role="status">
            ${notice}
            ${stream && (state === 'unreadable' || state === 'delayed')
              ? html`<button
                  type="button"
                  class="op-btn sv__reload"
                  @click=${stream.reload}
                >
                  다시 불러오기
                </button>`
              : ''}
          </div>`
        : ''}
      <div class="sv__body" aria-busy=${busy ? 'true' : 'false'}>
        ${blocksOf(segmentsOf(lines)).map((block) =>
          block.kind === 'work'
            ? workTemplate(block)
            : segmentTemplate(block.seg)
        )}
      </div>
      ${pending || thinking
        ? html`<div class="sv__now">
            <span class="sv__now-label"
              ><span class="sv__now-dot" aria-hidden="true"></span>지금</span
            >
            ${pending
              ? html`<span class="sv__now-name">${pending.tool}</span>
                  <span class="sv__now-detail"
                    >${pending.tool === 'Bash'
                      ? firstLineOf(pending.command)
                      : pending.path || pending.command || ''}</span
                  >`
              : ''}
            ${thinking
              ? html`<span class="sv__now-think"
                  >💭 ${firstLineOf(thinking.text)}</span
                >`
              : ''}
          </div>`
        : ''}
    </div>`;
  }

  /**
   * One top-level segment outside or inside a work bundle — the same renderer
   * either way, so folding rules do not depend on where a segment lands.
   *
   * @param {any} seg
   */
  function segmentTemplate(seg) {
    if (seg.kind === 'subagent') {
      return subagentTemplate(seg);
    }
    return seg.kind === 'group'
      ? groupTemplate(seg)
      : lineTemplate(seg.idx, seg.line);
  }

  /**
   * One work bundle (UI-2dbn §4.3): a one-line summary, and the rows while
   * open. The reader's own toggle wins over the default rule.
   *
   * @param {{ idx: number, segs: any[], default_open: boolean }} block
   */
  function workTemplate(block) {
    const chosen = bundle_open.get(block.idx);
    const is_open = typeof chosen === 'boolean' ? chosen : block.default_open;
    const summary = summarizeWork(block.segs);
    // A native button: a collapsed bundle hides rows by default, so its toggle
    // has to answer Enter/Space as well as a click.
    return html`<div class="sv__work${is_open ? ' sv__work--open' : ''}">
      <button
        type="button"
        class="op-btn sv__work-sum"
        aria-expanded=${is_open ? 'true' : 'false'}
        @click=${() => toggleBundle(block.idx, is_open)}
      >
        <span class="sv__work-caret" aria-hidden="true"
          >${is_open ? '▾' : '▸'}</span
        >
        <span class="sv__work-title">작업 ${summary.calls}</span>
        ${summary.tools.length > 0
          ? html`<span class="sv__work-tools"
              >${summary.tools
                .map(([name, count]) => `${name} ${count}`)
                .join(' · ')}</span
            >`
          : ''}
        ${summary.thinking > 0
          ? html`<span class="sv__work-think">생각 ${summary.thinking}</span>`
          : ''}
        ${summary.failed > 0
          ? html`<span class="sv__work-err">✗ ${summary.failed}</span>`
          : ''}
      </button>
      ${is_open
        ? html`<div class="sv__work-rows">
            ${block.segs.map(segmentTemplate)}
          </div>`
        : ''}
    </div>`;
  }

  /**
   * @param {number} idx
   * @param {boolean} is_open - What the bundle shows right now.
   */
  function toggleBundle(idx, is_open) {
    bundle_open.set(idx, !is_open);
    doRender();
  }

  /**
   * @param {{ idx: number, tool: string, lines: Array<{ idx: number, line: import('./transcript-render.js').DisplayLine }> }} seg
   */
  function groupTemplate(seg) {
    return html`<div
      class="sv__group"
      role="button"
      tabindex="0"
      title="펼치기"
      @click=${() => unfoldGroup(seg.idx)}
    >
      <span class="sv__group-icon">${seg.lines[0].line.icon}</span>
      <span class="sv__group-name">${seg.tool}</span>
      <span class="sv__group-count">${seg.lines.length}</span>
      <span class="sv__group-caret" aria-hidden="true">▸</span>
    </div>`;
  }

  /**
   * One folded Claude subagent (UI-2mpn §6.4): the `Agent` call as the header,
   * its child lines indented under it, collapsed by default.
   *
   * @param {{ idx: number, launch_id: string, agent_type: string|null, header: { idx: number, line: import('./transcript-render.js').DisplayLine }|null, lines: Array<{ idx: number, line: import('./transcript-render.js').DisplayLine }> }} seg
   */
  function subagentTemplate(seg) {
    const open = unfolded.has(seg.idx);
    const header = seg.header ? seg.header.line : null;
    // No header means the snapshot began mid-subagent, so nothing is known
    // about how it ended — the state glyph is omitted rather than guessed.
    const state = !header
      ? ''
      : header.is_error === true
        ? '✗'
        : typeof header.result === 'string'
          ? '✓'
          : '⟳';
    const detail = header && header.command ? header.command : '';
    return html`<div class="sv__sub${open ? ' sv__sub--open' : ''}">
      <div
        class="sv__sub-head"
        role="button"
        tabindex="0"
        title="펼치기"
        @click=${() => unfoldGroup(seg.idx)}
      >
        <span class="sv__sub-icon" aria-hidden="true">🤖</span>
        <span class="sv__sub-name">${seg.agent_type || 'subagent'}</span>
        ${detail ? html`<span class="sv__sub-detail">${detail}</span>` : ''}
        <span class="sv__sub-count">${seg.lines.length}줄</span>
        ${state
          ? html`<span
              class="sv__sub-state${state === '✓'
                ? ' sv__sub-state--ok'
                : state === '✗'
                  ? ' sv__sub-state--bad'
                  : ''}"
              >${state}</span
            >`
          : ''}
        ${open
          ? ''
          : html`<span class="sv__sub-caret" aria-hidden="true">▸</span>`}
      </div>
      ${open
        ? html`<div class="sv__sub-body">
            ${foldRuns(seg.lines).map((child) =>
              child.kind === 'group'
                ? groupTemplate(child)
                : lineTemplate(child.idx, child.line)
            )}
          </div>`
        : ''}
    </div>`;
  }

  /**
   * @param {number} idx
   */
  function unfoldGroup(idx) {
    unfolded.add(idx);
    doRender();
  }

  function doRender() {
    const offset = follow
      ? undefined
      : mount_element.querySelector('.sv__body')?.scrollTop;
    render(template(), mount_element);
    syncHeartbeat();
    if (follow) {
      scrollToTail();
    } else if (offset !== undefined) {
      const body = mount_element.querySelector('.sv__body');
      if (body && body.scrollTop !== offset) {
        body.scrollTop = offset;
      }
    }
  }

  function scrollToTail() {
    const body = mount_element.querySelector('.sv__body');
    if (body) {
      body.scrollTop = body.scrollHeight;
    }
  }

  /**
   * @param {number} idx
   */
  function toggleExpand(idx) {
    if (expanded.has(idx)) {
      expanded.delete(idx);
    } else {
      expanded.add(idx);
    }
    doRender();
  }

  function toggleFollow() {
    follow = !follow;
    doRender();
  }

  /**
   * Copy one bar value — the full session id, or the resume command — to the
   * clipboard (Board `복사됨`/`복사 실패` toast convention).
   *
   * @param {string} value
   */
  function copyValue(value) {
    void copyToClipboard(value).then((ok) => {
      if (ok) {
        showToast('복사됨', 'success', 1200);
      } else {
        showToast('복사 실패', 'error', 1600);
      }
    });
  }

  /**
   * Merge fresh meta into the open drawer (spec §2 late arrival): the session id
   * lands on the stream's first event, so a drawer opened before that must be
   * refreshed from the attempt record without re-opening (which would reset
   * follow/expand state).
   *
   * @param {DrawerMeta} next
   */
  function updateMeta(next) {
    if (!attempt_id || !next) {
      return;
    }
    meta = { ...meta, ...next };
    doRender();
  }

  /**
   * A manual scroll-up (away from the tail) auto-disables live-follow.
   *
   * @param {Event} ev
   */
  function onScroll(ev) {
    const body = /** @type {HTMLElement} */ (ev.target);
    if (!body || !body.classList || !body.classList.contains('sv__body')) {
      return;
    }
    const atBottom =
      body.scrollHeight - body.scrollTop - body.clientHeight <= 4;
    if (!atBottom && follow) {
      follow = false;
      doRender();
    }
  }

  mount_element.addEventListener('scroll', onScroll, true);

  /**
   * Close on an outside mousedown — the contract the other popovers already use
   * (workspace picker, usage meter, board label menu). `mousedown` rather than
   * `click`: the hosts open the drawer from a delegated click handler, so a
   * document-level click listener would close the drawer the same gesture just
   * opened.
   *
   * Two surfaces sit ABOVE an open drawer and must not close what they sit on:
   * a native `dialog` and the body-level md viewer.
   *
   * @param {MouseEvent} ev
   */
  function onDocMousedown(ev) {
    const target = /** @type {HTMLElement|null} */ (ev.target);
    if (!target || typeof target.closest !== 'function') {
      return;
    }
    if (mount_element.contains(target)) {
      return;
    }
    if (target.closest('dialog') || target.closest('.md-viewer-root')) {
      return;
    }
    close();
  }

  let outside_close_bound = false;

  function bindOutsideClose() {
    if (outside_close_bound) {
      return;
    }
    document.addEventListener('mousedown', onDocMousedown);
    outside_close_bound = true;
  }

  function unbindOutsideClose() {
    if (!outside_close_bound) {
      return;
    }
    document.removeEventListener('mousedown', onDocMousedown);
    outside_close_bound = false;
  }

  /**
   * @param {DrawerOpenInput} input
   */
  function open(input) {
    const next_id = input && input.attempt_id;
    if (!next_id) {
      return;
    }
    const next_launch_id =
      typeof input.launch_id === 'string' && input.launch_id.length > 0
        ? input.launch_id
        : null;
    const next_session_ref =
      input.session_ref && typeof input.session_ref === 'object'
        ? input.session_ref
        : null;
    // The two variants are exclusive on the wire (`bad_request` server-side), so
    // a caller passing both has a bug. Dropping one silently would open SOME
    // transcript and hide which — refuse instead.
    if (next_launch_id && next_session_ref) {
      return;
    }
    const previous_subscription_id = stream ? null : subscription_id;
    stream?.stop();
    subscription_failed = false;
    attempt_id = next_id;
    launch_id = next_launch_id;
    session_ref = next_session_ref;
    subscription_id = launch_id
      ? `session-log:${attempt_id}:${launch_id}`
      : `session-log:${attempt_id}`;
    // Switching rows inside an open drawer replaces the subscription rather
    // than adding one: the server keys a subscription by (connection,
    // client_id), so a new id leaves the old listener pushing forever.
    if (
      transport &&
      previous_subscription_id &&
      previous_subscription_id !== subscription_id
    ) {
      void Promise.resolve(
        transport('unsubscribe-session-log', { id: previous_subscription_id })
      ).catch(() => {});
    }
    root_dir =
      typeof input.root_dir === 'string' && input.root_dir.length > 0
        ? input.root_dir
        : null;
    meta = input.meta || {};
    hide_prompt = input.hide_prompt === true;
    follow = true;
    expanded.clear();
    unfolded.clear();
    bundle_open.clear();
    resetPrompt();
    if (!storeOff && sessionLogStore) {
      storeOff = sessionLogStore.subscribe(doRender);
    }
    stream = sessionLogStore?.watch?.(
      input,
      () => isLive() && !finishedState(currentLines(), meta.status),
      close,
      (status) => updateMeta({ status })
    );
    if (stream) {
      subscription_id = stream.id;
    } else if (transport) {
      const current = subscription_id;
      void Promise.resolve(
        transport('subscribe-session-log', {
          id: subscription_id,
          attempt_id,
          ...(launch_id ? { launch_id } : {}),
          ...(session_ref ? { session_ref } : {}),
          ...(root_dir ? { root_dir } : {})
        })
      ).catch(() => {
        if (subscription_id === current) {
          subscription_failed = true;
          doRender();
        }
      });
    }
    bindOutsideClose();
    doRender();
  }

  function close() {
    const id = subscription_id;
    unbindOutsideClose();
    attempt_id = null;
    launch_id = null;
    session_ref = null;
    subscription_id = null;
    root_dir = null;
    hide_prompt = false;
    expanded.clear();
    unfolded.clear();
    bundle_open.clear();
    resetPrompt();
    stopHeartbeat();
    if (stream) {
      stream.stop();
      stream = undefined;
    } else if (transport && id) {
      void Promise.resolve(transport('unsubscribe-session-log', { id })).catch(
        () => {}
      );
    }
    render(html``, mount_element);
    if (onClose) {
      onClose();
    }
  }

  return {
    open,
    updateMeta,
    close,
    isOpen() {
      return attempt_id !== null;
    },
    destroy() {
      stream?.stop();
      stream = undefined;
      stopHeartbeat();
      unbindOutsideClose();
      if (storeOff) {
        storeOff();
        storeOff = null;
      }
      mount_element.removeEventListener('scroll', onScroll, true);
      attempt_id = null;
      launch_id = null;
      session_ref = null;
      subscription_id = null;
      root_dir = null;
      hide_prompt = false;
      bundle_open.clear();
      render(html``, mount_element);
    }
  };
}
