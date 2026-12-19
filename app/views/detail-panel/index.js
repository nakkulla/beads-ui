import { html, render } from 'lit-html';
import { ifDefined } from 'lit-html/directives/if-defined.js';
import { conversationForRow, conversationRows } from '../../protocol.js';
import {
  isImplementationAttempt,
  latestImplementationAttempts
} from '../../utils/active-attempts.js';
import { formatAttemptTuple } from '../../utils/attempt-display.js';
import { createChipPresetToggle } from '../../utils/chip-preset-binding.js';
import { copyToClipboard } from '../../utils/clipboard.js';
import { resolveExecutionSettings } from '../../utils/execution-defaults.js';
import { disabledModelsOf } from '../../utils/model-visibility.js';
import {
  coerceTimestampMs,
  formatTimestampLocal
} from '../../utils/relative-time.js';
import { runResumeFlow } from '../../utils/resume-flow.js';
import { sessionRefDrawerInput } from '../../utils/session-ref.js';
import { showToast } from '../../utils/toast.js';
import {
  providerUsageBadges,
  sumAttemptUsage
} from '../../utils/token-usage.js';
import { createChipPopover } from '../chip-popover.js';
import { formatExecReceipt } from '../exec-format.js';
import {
  depCandidates as depCandidatesOf,
  filterDepCandidates,
  isBeadIdLike
} from '../monitor/dep-candidates.js';
import {
  ORCHESTRATION_KEYS,
  QUICK_FIX_ORCHESTRATION_KEYS,
  orchestrationEffortOptions
} from '../settings-dialog/session-model.js';
import { openDeferDialog } from '../worker/defer-dialog.js';
import { openDifficulty } from '../worker/difficulty.js';
import { runExternalWaitAction } from '../worker/external-wait-action.js';
import {
  externalJobNotesTemplate,
  externalWaitFeedbackTemplate,
  formatElapsed,
  interactiveSessionDiscordTemplate,
  placeMenuList,
  sharedResolutionProgress,
  waitReasonLines
} from '../worker/lanes.js';
import {
  candidatePlacement,
  placeLaneLabel,
  placeMenuLanes,
  placementTitle
} from '../worker/placement.js';
import {
  createPlanSkipMemory,
  placePlanFromPopup,
  planPlaceLanesOf
} from '../worker/plan-place.js';
import { createTranscriptDrawer } from '../worker/transcript-drawer.js';
import {
  externalCancelUnconfirmedLine,
  externalJobCapacityLines,
  externalJobDisplayName,
  externalJobElapsed,
  externalSpawnedTable
} from '../worker/wait-vocabulary.js';
import { artifactsTemplate } from './artifacts.js';
import { commentsTemplate } from './comments.js';
import {
  effectiveSettingsCardTemplate,
  summaryHeaderTemplate
} from './effective-settings-view.js';
import {
  buildImplPresetApplyPayload,
  buildThreeStatePayload
} from './effective-settings.js';
import { execAccountsTemplate } from './exec-accounts.js';
import {
  EXEC_KEYS,
  modelRunnerOf,
  normalizeImplTarget
} from './exec-settings.js';
import { createMdViewer } from './md-viewer.js';
import { sessionHistoryTemplate } from './session-history.js';
import { taskPromptTemplate } from './task-prompt.js';
import {
  WORKER_TIMELINE_PAGE,
  workerTimelineTemplate
} from './worker-timeline.js';

/**
 * @import { SessionRefView } from '../../../server/worker/session-ref.js'
 * @import { DepCandidate, DepCandidateModel } from '../monitor/dep-candidates.js'
 */

/**
 * Allowed status values (mirrors UPDATE_STATUS_ALLOWED in
 * server/ws/mutation-handlers.js).
 */
const STATUS_OPTIONS = [
  'open',
  'in_progress',
  'deferred',
  'resolved',
  'closed'
];

/**
 * The status select's guidance on a `deferred` issue (UI-ror1).
 */
export const DEFER_STATUS_NOTE = '되살리려면 open을 선택하세요.';

/**
 * Offer `deferred` only at its current value or an allowed origin (UI-ror1).
 *
 * @param {string} status
 * @param {unknown} [pr_url]
 * @returns {string[]}
 */
export function statusOptionsFor(status, pr_url) {
  if (status === 'deferred') {
    return ['deferred', 'open'];
  }
  return status === 'open' ||
    (status === 'resolved' &&
      typeof pr_url === 'string' &&
      pr_url.trim().length > 0)
    ? STATUS_OPTIONS
    : STATUS_OPTIONS.filter((s) => s !== 'deferred');
}

/** Allowed priority values (handleUpdatePriority accepts a number 0..4). */
const PRIORITY_OPTIONS = [0, 1, 2, 3, 4];
const CONTROLLER_AXES = [
  'orchestration_runtime',
  'orchestration_model',
  'orchestration_effort'
];

/**
 * Shared detail panel (spec §3). Opens as a right-side overlay from a board
 * card (and later a Worker tile). Composition: id/title/status/description,
 * dependencies (bd edges), workflow summary WITH raw receipt strings,
 * Artifacts (copy path / open md viewer), execution settings (12 keys +
 * workflow_mode), and a session-history seam (Phase 11). Reads the pushed
 * snapshot from the `detail:<id>` subscription store — no new list calls; the
 * exec-settings edit is the only mutation (via `transport`).
 */

/**
 * @typedef {Object} DetailPanelOptions
 * @property {(id: string) => string} [detailClientId]
 * @property {{ snapshotFor?: (client_id: string) => any[], subscribe?: (fn: (client_id: string) => void) => () => void }} [issueStores]
 * @property {ReturnType<typeof import('../../data/bead-detail-store.js').createBeadDetailStore>} [beadDetailStore]
 * @property {(type: string, payload: unknown) => Promise<unknown>} [transport]
 * @property {{ get: () => any, set?: (queue: any, root_dir?: string) => void, subscribe?: (fn: () => void) => () => void }} [queueStore] - Client worker-queue store (source of a bead's attempts).
 * @property {{ get: () => Array<Record<string, any>>|null, subscribe?: (fn: () => void) => () => void }} [pipelineStore] - Current Monitor projection, including external waits.
 * @property {{ get: () => any, set: (state: any) => void, subscribe?: (fn: () => void) => () => void }} [execPresetStore]
 * @property {{ get: () => any, subscribe?: (fn: () => void) => () => void }} [modelVisibilityStore] - Server-global
 * model visibility; its disabled list filters the editor's model choices.
 * @property {{ get: (id: string) => { lines: unknown[] } | null, subscribe: (fn: () => void) => () => void }} [sessionLogStore]
 * @property {() => string | null | undefined} [getWorkspacePath]
 * @property {{ open: (doc_path: string, open_options?: any) => Promise<void>|void, close: () => void, destroy: () => void }} [mdViewer] - Shared
 * md viewer owned by the app shell. When given, the panel neither mounts nor
 * destroys one of its own (spec §4).
 * @property {(id: string, root_dir?: string) => void} [onNavigate] - Navigate to
 * a dependency id. `root_dir` names the repo that owns it when the candidate
 * model knows one; the shell switches workspace first (UI-lx45 §4.1).
 * @property {() => DepCandidateModel | null} [depCandidates] - The 막는 이슈
 * 후보 모집단 for this tab (UI-lx45 §3.2). `null` means the aggregated channel
 * has no snapshot yet, which the section says out loud rather than guessing.
 * @property {(change: { type: string, a: string, b: string }) => void} [onDepChanged] - Called
 * exactly once per SAVED edge, including a failed readback (UI-lx45 §3.3).
 * @property {(fn: () => void) => () => void} [subscribeCandidates] - Subscribe to
 * the candidate snapshot; the panel re-renders on every callback.
 * @property {() => void} [onOpenExecPresets] - Close detail and open the
 * global execution-settings dialog.
 * @property {() => void} onClose - Invoked to request the overlay be closed.
 */

/**
 * @param {HTMLElement} mount_element
 * @param {DetailPanelOptions} options
 * @returns {{ load: (id: string) => void, clear: () => void, destroy: () => void, hasDraft: () => boolean }}
 */
export function createDetailPanel(mount_element, options) {
  const issueStores = options.issueStores;
  const detailClientId = options.detailClientId || ((id) => 'detail:' + id);
  const onClose = options.onClose;
  const transport = options.transport;

  const onNavigate = options.onNavigate;
  const queueStore = options.queueStore;
  const pipelineStore = options.pipelineStore;
  const execPresetStore = options.execPresetStore;
  const modelVisibilityStore = options.modelVisibilityStore;
  const sessionLogStore = options.sessionLogStore;

  /** @type {string | null} */
  let current_id = null;
  /** @type {any} */
  let current = null;
  /** @type {{ root_dir: string, controller: AbortController }|null} */
  let defer_pending = null;

  function dismissDeferDialog() {
    defer_pending?.controller.abort();
    defer_pending = null;
  }
  /** @type {Record<string, string>} */
  let exec_local = {};
  let controller_notice = '';
  let controller_busy = false;
  let selected_preset_id = '';
  let applying_preset = false;
  let effective_expanded = false;
  /**
   * 레인 선택 메뉴가 열려 있는가 (UI-6g3t §6.2). 상세 패널은 한 번에 bead 하나만
   * 보여 주므로 Worker 탭의 `place_menu_bead_id`와 달리 불린 하나면 된다.
   */
  let place_menu_open = false;
  /**
   * The workspace `bd kv` session defaults — the `전역` layer of the card. Read
   * once per opened issue; an unreadable layer stays empty and every key falls
   * through to `기본` rather than showing a guess (spec §E/§F).
   *
   * @type {Record<string, string>}
   */
  let session_defaults = {};
  let defaults_request = 0;
  /** @type {{ claude: { accounts: any[], active: any }|null, codex: { accounts: any[], active: any }|null }} */
  let exec_account_catalog = { claude: null, codex: null };
  /**
   * The repo's `bd kv` account default layer, read beside the catalog on the
   * same request seq. Only its `usable` values change a label; a failed read
   * stays null and the panel keeps its current-login wording (UI-d3cb §6.2).
   *
   * @type {import('./exec-accounts.js').WorkspaceAccountsLayer|null}
   */
  let workspace_accounts = null;
  /** @type {string|null} */
  let exec_account_catalog_loaded_for = null;
  let exec_account_catalog_request_seq = 0;

  // Inline edit state. These live in the closure (not derived from `current`),
  // so an incoming subscription push re-render never wipes an open editor or the
  // in-flight draft value. An editor is closed only on explicit save/cancel.
  let editing_title = false;
  let editing_desc = false;
  let title_draft = '';
  let desc_draft = '';
  let label_draft = '';
  // 의존성 절의 인라인 편집 상태 (UI-lx45 §4.2). 목록은 포커스가 들어왔거나
  // 검색어가 남아 있을 때만 펴진다.
  let dep_query = '';
  let dep_list_open = false;

  function resetEditors() {
    editing_title = false;
    editing_desc = false;
    title_draft = '';
    desc_draft = '';
    label_draft = '';
    dep_query = '';
    dep_list_open = false;
  }

  function resetExecAccountCatalog() {
    exec_account_catalog = { claude: null, codex: null };
    workspace_accounts = null;
    exec_account_catalog_loaded_for = null;
    exec_account_catalog_request_seq += 1;
  }

  /**
   * @returns {Promise<import('./exec-accounts.js').WorkspaceAccountsLayer|null>}
   */
  async function fetchWorkspaceAccounts() {
    if (!transport) {
      return null;
    }
    try {
      const res = /** @type {any} */ (
        await Promise.resolve(transport('get-workspace-accounts', {}))
      );
      return res && typeof res.state === 'string' ? res : null;
    } catch {
      return null;
    }
  }

  /**
   * @param {string} endpoint
   * @returns {Promise<{ accounts: any[], active: any }|null>}
   */
  async function fetchExecAccountProvider(endpoint) {
    try {
      const response = await fetch(endpoint);
      if (!response.ok) {
        return null;
      }
      const payload = await response.json();
      if (
        !payload ||
        typeof payload !== 'object' ||
        !Array.isArray(payload.accounts)
      ) {
        return null;
      }
      const accounts = payload.accounts.filter(
        (/** @type {unknown} */ row) =>
          row !== null && typeof row === 'object' && !Array.isArray(row)
      );
      return {
        accounts,
        active:
          accounts.find(
            (/** @type {any} */ account) => account.active === true
          ) || null
      };
    } catch {
      return null;
    }
  }

  /**
   * @param {string} id
   */
  async function loadExecAccountCatalog(id) {
    exec_account_catalog_loaded_for = id;
    const seq = ++exec_account_catalog_request_seq;
    const [claude, codex, defaults] = await Promise.all([
      fetchExecAccountProvider('/api/claude-usage'),
      fetchExecAccountProvider('/api/codex-usage'),
      fetchWorkspaceAccounts()
    ]);
    if (seq !== exec_account_catalog_request_seq || id !== current_id) {
      return;
    }
    exec_account_catalog = { claude, codex };
    workspace_accounts = defaults;
    doRender();
  }

  // Comments state (UI-ucq6 §변경 3). Comments do not ride the issue snapshot,
  // so they are fetched once per issue and refetched only when the snapshot's
  // `comment_count` moves — that field is what carries an external (worker)
  // write into the client, via the server's periodic list refresh.
  /** @type {import('./comments.js').IssueComment[]} */
  let comments = [];
  /** @type {string|null} */
  let comments_loaded_for = null;
  /** @type {number|null} */
  let last_comment_count = null;
  let comments_error = false;
  let comments_loading = false;
  let comment_draft = '';
  let comment_sending = false;
  // Guards a late reply from an issue the reader has already left.
  let comments_request_seq = 0;
  /** @type {Set<string>} */
  const comments_expanded = new Set();

  function resetComments() {
    comments = [];
    comments_loaded_for = null;
    last_comment_count = null;
    comments_error = false;
    comments_loading = false;
    comment_draft = '';
    comment_sending = false;
    comments_request_seq += 1;
    comments_expanded.clear();
  }

  /**
   * Fetch the comment list for one issue.
   *
   * @param {string} id
   */
  async function fetchComments(id) {
    if (!transport) {
      return;
    }
    const seq = ++comments_request_seq;
    comments_loading = true;
    comments_error = false;
    try {
      const res = await Promise.resolve(transport('get-comments', { id }));
      if (seq !== comments_request_seq || id !== current_id) {
        return;
      }
      if (!Array.isArray(res)) {
        throw new Error('invalid comments');
      }
      comments = res;
      comments_error = false;
    } catch {
      if (seq !== comments_request_seq || id !== current_id) {
        return;
      }
      comments_error = true;
    }
    comments_loading = false;
    doRender();
  }

  /**
   * Fetch on first open, then only when `comment_count` actually moves. A
   * snapshot without the field stops the auto-refetch and keeps the first fetch
   * (fail-quiet) — an older server should lose freshness, not the section.
   */
  function syncComments() {
    if (!transport || !current_id) {
      return;
    }
    const count =
      current && typeof current.comment_count === 'number'
        ? current.comment_count
        : null;
    if (comments_loaded_for !== current_id) {
      comments_loaded_for = current_id;
      last_comment_count = count;
      void fetchComments(current_id);
      return;
    }
    if (count !== null && count !== last_comment_count) {
      last_comment_count = count;
      void fetchComments(current_id);
    }
  }

  /**
   * @param {string} comment_id
   */
  function toggleReport(comment_id) {
    if (comments_expanded.has(comment_id)) {
      comments_expanded.delete(comment_id);
    } else {
      comments_expanded.add(comment_id);
    }
    doRender();
  }

  /**
   * Re-render only at the empty↔non-empty boundary, which is the only thing the
   * draft drives in the template (the submit button). Rendering on every
   * keystroke would rewrite the textarea's `.value` and move the caret.
   *
   * @param {string} value
   */
  function onCommentDraftInput(value) {
    const was_blank = comment_draft.trim().length === 0;
    comment_draft = value;
    if (was_blank !== (value.trim().length === 0)) {
      doRender();
    }
  }

  /**
   * `handleAddComment` answers with the refreshed comment array and is the one
   * mutation handler that triggers no list refresh, so the reply payload — not
   * a refetch and not the `comment_count` path — is what updates the list.
   */
  async function submitComment() {
    const text = comment_draft.trim();
    if (!transport || !current_id || text.length === 0 || comment_sending) {
      return;
    }
    const id = current_id;
    comment_sending = true;
    doRender();
    let ok = false;
    try {
      const res = await Promise.resolve(transport('add-comment', { id, text }));
      // A successful add always yields at least the comment just written, so an
      // empty array is the transport's swallowed error rather than a result.
      if (Array.isArray(res) && res.length > 0) {
        ok = true;
        if (id === current_id) {
          comments_request_seq++;
          comments_loading = false;
          comments = res;
          comments_error = false;
          comment_draft = '';
          last_comment_count = res.length;
        }
      }
    } catch {
      ok = false;
    }
    if (!ok) {
      showToast('댓글 추가 실패', 'error');
    }
    if (id === current_id) {
      comment_sending = false;
    }
    doRender();
  }

  const comment_handlers = {
    onRetry: () => {
      if (current_id) {
        void fetchComments(current_id);
        doRender();
      }
    },
    onToggle: toggleReport,
    onDraftInput: onCommentDraftInput,
    onSubmit: submitComment
  };

  // md viewer lives in its own body-appended overlay mount, unless the shell
  // already owns a shared one — the stepper cells outside this panel open the
  // same instance (spec §4).
  const injected_md_viewer = options.mdViewer || null;
  /** @type {HTMLElement | null} */
  let mv_mount = null;
  if (!injected_md_viewer) {
    mv_mount = document.createElement('div');
    mv_mount.className = 'md-viewer-root';
    document.body.appendChild(mv_mount);
  }
  const md_viewer =
    injected_md_viewer ||
    createMdViewer(/** @type {HTMLElement} */ (mv_mount), {
      getWorkspacePath: options.getWorkspacePath || (() => '')
    });

  // Transcript drawer for a session-history row (Done/Failed → persisted log,
  // live attempt → live-follow). Opens as its own body-appended overlay so it
  // sits above the detail overlay (spec §5.6).
  const sl_mount = document.createElement('div');
  sl_mount.className = 'session-log-root';
  document.body.appendChild(sl_mount);
  const transcript_drawer = createTranscriptDrawer(sl_mount, {
    transport: transport
      ? (type, payload) => Promise.resolve(transport(type, payload))
      : undefined,
    sessionLogStore
  });

  // Task-prompt section state (UI-rxp3 §5). Collapsed by default, fetched on
  // first expand and cached per bead — a second open of the same issue does not
  // re-request, and switching issues drops it.
  let prompt_expanded = false;
  let prompt_loading = false;
  let prompt_error = false;
  /** @type {any} */
  let prompt_data = null;
  /** @type {string|null} */
  let prompt_loaded_for = null;
  // Guards a late reply from an issue the reader has already left.
  let prompt_request_seq = 0;

  /**
   * The cache key: the WORKSPACE plus the bead. A workspace switch leaves the
   * overlay open with the same `selected_id`, so a bead-only key would serve
   * the previous workspace's send for a same-id bead in the new one — and the
   * reply is resolved server-side against the connection's workspace, so the
   * two really are different records.
   *
   * @param {string} id
   * @returns {string}
   */
  function promptCacheKey(id) {
    const workspace =
      (options.getWorkspacePath && options.getWorkspacePath()) || '';
    return `${workspace}::${id}`;
  }

  function resetTaskPrompt() {
    prompt_expanded = false;
    prompt_loading = false;
    prompt_error = false;
    prompt_data = null;
    prompt_loaded_for = null;
    prompt_request_seq += 1;
  }

  /**
   * Fetch the bead's recorded send. The reply is either a record or the missing
   * shape carrying the default task prompt — both are rendered, neither is an
   * error.
   *
   * @param {string} id
   */
  async function fetchTaskPrompt(id) {
    if (!transport) {
      return;
    }
    const seq = ++prompt_request_seq;
    prompt_loading = true;
    prompt_error = false;
    doRender();
    try {
      const res = await Promise.resolve(
        transport('get-bead-prompt', { bead_id: id })
      );
      if (seq !== prompt_request_seq) {
        return;
      }
      // The production transport swallows failures into `[]`; an array is never
      // a valid reply here, so it stays a failure.
      if (!res || typeof res !== 'object' || Array.isArray(res)) {
        prompt_error = true;
      } else {
        prompt_data = res;
        prompt_loaded_for = promptCacheKey(id);
      }
    } catch {
      if (seq === prompt_request_seq) {
        prompt_error = true;
      }
    } finally {
      if (seq === prompt_request_seq) {
        prompt_loading = false;
        doRender();
      }
    }
  }

  // 세션 이력의 `session_ref` 행 (UI-4xzk §6.5). 키가 없는 이슈는 요청 자체가
  // 없고, 실패·빈 응답은 행 없음이다.
  /** @type {SessionRefView[]} */
  let session_refs = [];
  let refs_loading = false;
  let refs_failed = false;
  /** @type {string|null} */
  let session_refs_loaded_for = null;
  // Guards a late reply from an issue (or workspace) the reader has already left.
  let session_refs_request_seq = 0;

  /**
   * The cache key: workspace, bead, and the RAW contract value. The workspace
   * is in it for the same reason the prompt cache carries it — the same bead id
   * in another repo is another bead — and the raw value is, because a session
   * that just claimed the issue appends to it and the rows must follow.
   *
   * @param {string} id
   * @param {string} raw
   * @returns {string}
   */
  function sessionRefsCacheKey(id, raw) {
    const workspace =
      (options.getWorkspacePath && options.getWorkspacePath()) || '';
    return `${workspace}::${id}::${raw}`;
  }

  function resetSessionRefs() {
    refs_loading = false;
    refs_failed = false;
    session_refs = [];
    session_refs_loaded_for = null;
    session_refs_request_seq += 1;
  }

  /**
   * @param {string} id
   * @param {string} key
   */
  async function fetchSessionRefs(id, key) {
    if (!transport) {
      return;
    }
    const seq = ++session_refs_request_seq;
    refs_loading = true;
    refs_failed = false;
    /** @type {any} */
    let res;
    try {
      res = await Promise.resolve(
        transport('get-session-refs', { bead_id: id })
      );
    } catch {
      res = null;
    }
    if (seq !== session_refs_request_seq || key !== session_refs_loaded_for) {
      return;
    }
    refs_loading = false;
    refs_failed = !Array.isArray(res?.sessions);
    if (!refs_failed) {
      session_refs = res.sessions;
    }
    doRender();
  }

  /**
   * Request the bead's sessions once per (workspace, bead, contract value). A
   * bead without the key never reaches the server at all.
   */
  function syncSessionRefs() {
    if (!transport || !current_id) {
      return;
    }
    const metadata = current && current.metadata;
    const raw =
      metadata &&
      typeof metadata === 'object' &&
      typeof metadata.session_ref === 'string'
        ? metadata.session_ref
        : null;
    if (raw === null) {
      resetSessionRefs();
      return;
    }
    const key = sessionRefsCacheKey(current_id, raw);
    if (session_refs_loaded_for === key) {
      return;
    }
    // The previous key's rows describe another bead, workspace or session list;
    // they go before the new reply lands, not after.
    session_refs = [];
    session_refs_loaded_for = key;
    void fetchSessionRefs(current_id, key);
  }

  // Worker 이력 섹션 (record-timeline-retention §9). 세션 로그와 달리 이 이력은
  // `queue.json`이 아니라 bead의 영구 타임라인에 있으므로 여기서 물어야 한다.
  /** @type {import('./worker-timeline.js').WorkerTimelineEvent[]} */
  let worker_timeline = [];
  /**
   * The §7 attempt union of this bead. `queue.json`에서 이관된 레코드는
   * 클라이언트 queue store에 없으므로, 세션 이력과 총 사용량은 큐 ∪ 이 목록으로
   * 판정한다.
   *
   * @type {any[]}
   */
  let worker_attempts = [];
  let worker_timeline_shown = WORKER_TIMELINE_PAGE;
  /** @type {string|null} */
  let worker_timeline_loaded_for = null;
  // Guards a late reply from an issue (or workspace) the reader has already left.
  let worker_timeline_request_seq = 0;
  /** @type {ReturnType<NonNullable<DetailPanelOptions['beadDetailStore']>['subscribe']>|null} */
  let bead_detail = null;

  /**
   * Workspace + bead, for the same reason the prompt cache carries both: the
   * same bead id in another repo is another bead with another history.
   *
   * @param {string} id
   * @returns {string}
   */
  function workerTimelineCacheKey(id) {
    const workspace =
      (options.getWorkspacePath && options.getWorkspacePath()) || '';
    return `${workspace}::${id}`;
  }

  function resetWorkerTimeline() {
    bead_detail?.close();
    bead_detail = null;
    worker_timeline = [];
    worker_attempts = [];
    worker_timeline_shown = WORKER_TIMELINE_PAGE;
    worker_timeline_loaded_for = null;
    worker_timeline_request_seq += 1;
  }

  /**
   * @param {string} id
   * @param {string} key
   */
  async function fetchWorkerTimeline(id, key) {
    if (!transport) {
      return;
    }
    const seq = ++worker_timeline_request_seq;
    /** @type {any} */
    let res;
    try {
      res = await Promise.resolve(
        transport('get-bead-timeline', { bead_id: id })
      );
    } catch {
      res = null;
    }
    if (
      seq !== worker_timeline_request_seq ||
      key !== worker_timeline_loaded_for
    ) {
      return;
    }
    // A failure and an empty history are the same answer here: no section.
    worker_timeline = res && Array.isArray(res.events) ? res.events : [];
    worker_attempts = res && Array.isArray(res.attempts) ? res.attempts : [];
    worker_timeline_shown = WORKER_TIMELINE_PAGE;
    doRender();
  }

  /**
   * Ask once per (workspace, bead). The reply is short and the section is the
   * only place a finished attempt's history is readable at all, so it is
   * fetched on open rather than behind a toggle.
   */
  function syncWorkerTimeline() {
    if (!transport || !current_id) {
      return;
    }
    const key = workerTimelineCacheKey(current_id);
    if (worker_timeline_loaded_for === key) {
      return;
    }
    if (options.beadDetailStore) {
      resetWorkerTimeline();
      const root_dir = options.getWorkspacePath?.();
      if (root_dir) {
        worker_timeline_loaded_for = key;
        bead_detail = options.beadDetailStore.subscribe(
          { root_dir, bead_id: current_id },
          () => {
            const detail = bead_detail?.get();
            if (detail) {
              worker_timeline = detail.events.items;
              worker_timeline_shown = worker_timeline.length;
              worker_attempts = detail.attempts.items;
              doRender();
            }
          }
        );
      }
      return;
    }
    // The previous key's lines belong to another bead; they go before the new
    // reply lands, not after.
    worker_timeline = [];
    worker_attempts = [];
    worker_timeline_shown = WORKER_TIMELINE_PAGE;
    worker_timeline_loaded_for = key;
    void fetchWorkerTimeline(current_id, key);
  }

  function revealMoreWorkerTimeline() {
    worker_timeline_shown += WORKER_TIMELINE_PAGE;
    doRender();
  }

  function toggleTaskPrompt() {
    prompt_expanded = !prompt_expanded;
    if (
      prompt_expanded &&
      current_id &&
      prompt_loaded_for !== promptCacheKey(current_id)
    ) {
      prompt_data = null;
      void fetchTaskPrompt(current_id);
      return;
    }
    doRender();
  }

  /**
   * Every attempt record of this bead, `attempt_id` 기준 합집합 (§7).
   *
   * 큐 스냅샷만 읽으면 이관된 레코드가 통째로 빠진다 — 세션 이력과 총 사용량이
   * 타임라인만 남고 사라지는 자리가 여기다. 같은 id가 양쪽에 있으면 큐 쪽이
   * 이긴다: 살아 있는 행이 더 최신이다.
   *
   * @returns {Record<string, any>}
   */
  function attemptRecordsForBead() {
    /** @type {Record<string, any>} */
    const merged = {};
    for (const a of worker_attempts) {
      if (a && typeof a === 'object' && a.bead_id === current_id) {
        merged[String(a.attempt_id)] = a;
      }
    }
    if (options.beadDetailStore) {
      return merged;
    }
    const q = queueStore ? queueStore.get() : null;
    for (const a of q && q.attempts ? Object.values(q.attempts) : []) {
      const attempt = /** @type {any} */ (a);
      if (attempt && attempt.bead_id === current_id) {
        merged[String(attempt.attempt_id)] = attempt;
      }
    }
    return merged;
  }

  /**
   * Attempts recorded for the current bead, newest first — the queue store's
   * live rows and the transferred records this bead's history request carried.
   *
   * @returns {import('./session-history.js').SessionAttempt[]}
   */
  function attemptsForBead() {
    if (!current_id) {
      return [];
    }
    const attempts = Object.values(attemptRecordsForBead());
    return /** @type {any[]} */ (attempts)
      .sort((a, b) => (b.started_at || 0) - (a.started_at || 0))
      .map((a) => ({
        attempt_id: a.attempt_id,
        bead_id: a.bead_id,
        status: a.status,
        quickfix_lane: a.quickfix_lane === true,
        quickfix_landing: a.quickfix_landing ?? null,
        started_at: typeof a.started_at === 'number' ? a.started_at : null,
        runner: a.runner || null,
        model: a.model || null,
        effort: a.effort || a.observed_effort || null,
        speed: a.speed || null,
        session_id: a.session_id || null,
        resumed_from: a.resumed_from || null,
        continuation_mode: a.continuation_mode || null,
        dismissed_at:
          typeof a.dismissed_at === 'number' ? a.dismissed_at : null,
        cause: typeof a.cause === 'string' ? a.cause : null,
        cause_detail: a.cause_detail || null,
        exec_default_preset_id:
          typeof a.exec_default_preset_id === 'string'
            ? a.exec_default_preset_id
            : null,
        exec_default_preset_revision:
          typeof a.exec_default_preset_revision === 'number'
            ? a.exec_default_preset_revision
            : null,
        exec_values:
          a.exec_values && typeof a.exec_values === 'object'
            ? a.exec_values
            : null,
        usage: a.usage || null,
        usage_segments:
          a.runner === 'agy' && Array.isArray(a.usage_segments)
            ? a.usage_segments
            : [],
        usage_legs: Array.isArray(a.usage_legs) ? a.usage_legs : [],
        delegation_sessions: Array.isArray(a.delegation_sessions)
          ? a.delegation_sessions
          : [],
        // The server's own native-child observation (UI-mn5u §6.3). Dropping it
        // here made the rows unreachable from the real panel path even though
        // the snapshot carried them.
        codex_children: Array.isArray(a.codex_children) ? a.codex_children : []
      }));
  }

  /**
   * The issue's total token usage across every attempt (UI-d7pw §2.2). Uses the
   * SAME projection the worker lanes use, so the two surfaces can never report
   * different numbers for one bead.
   *
   * @returns {import('../../utils/token-usage.js').UsageProjection|null}
   */
  function totalUsageForBead() {
    if (!current_id) {
      return null;
    }
    if (options.beadDetailStore) {
      return bead_detail?.get().usage ?? null;
    }
    return sumAttemptUsage(
      attemptRecordsForBead(),
      current_id,
      runnerCatalog()
    );
  }

  /**
   * Which session rows have their token breakdown expanded ([τ 자세히],
   * UI-d7pw §2.2). Component-local and deliberately NOT persisted — an expanded
   * breakdown answers a question the reader is asking right now.
   *
   * @type {Set<string>}
   */
  const usage_expanded = new Set();

  /**
   * @param {string} attempt_id
   */
  function toggleUsageDetail(attempt_id) {
    if (usage_expanded.has(attempt_id)) {
      usage_expanded.delete(attempt_id);
    } else {
      usage_expanded.add(attempt_id);
    }
    doRender();
  }

  /**
   * @param {string} attempt_id
   */
  function openTranscript(attempt_id) {
    const q = queueStore ? queueStore.get() : null;
    const a = attemptRecordsForBead()[attempt_id] || q?.attempts?.[attempt_id];
    transcript_drawer.open({
      attempt_id,
      meta: a
        ? {
            runner: a.runner || undefined,
            model: a.model || undefined,
            effort: a.effort || undefined,
            status: a.status || undefined,
            session_id: a.session_id || undefined
          }
        : {}
    });
  }

  /**
   * @param {string} attempt_id
   * @param {string} launch_id
   */
  function openDelegationTranscript(attempt_id, launch_id) {
    const q = queueStore ? queueStore.get() : null;
    const attempt =
      attemptRecordsForBead()[attempt_id] || q?.attempts?.[attempt_id];
    /** @type {Array<Record<string, any>>} */
    const sessions =
      attempt && Array.isArray(attempt.delegation_sessions)
        ? attempt.delegation_sessions
        : [];
    const session = sessions.find(
      (candidate) =>
        candidate &&
        typeof candidate === 'object' &&
        candidate.launch_id === launch_id
    );
    if (!session) {
      return;
    }
    transcript_drawer.open({
      attempt_id,
      launch_id,
      meta: {
        runner: session.provider,
        ...(session.provider === 'agy'
          ? { label: `agy · ${session.role}` }
          : {}),
        role: session.role,
        ...(typeof session.agent_type === 'string'
          ? { agent_type: session.agent_type }
          : {}),
        model: session.model,
        effort: session.effort,
        session_id: session.session_id,
        status: session.status
      }
    });
  }

  /**
   * Manually resume a failed/orphaned attempt (spec §1). The flow — 지시
   * 다이얼로그, 충돌 1회 재시도, provider 경계, 거부 토스트 — 는
   * `runResumeFlow`가 소유하고(UI-6g3t §5.1), 이 화면은 대상 문맥과 재시도 없는
   * 전송 하나만 넘긴다. 전송마다 스토어의 revision을 새로 읽으므로, 충돌 응답의
   * 큐를 `adopt`가 채택한 것이 곧 다음 전송의 `expected_revision`이다. 서버가
   * 검증(§1.2의 여섯 거부)하고 디스패치하면 새 스냅샷이 이력 목록에 새 실행
   * attempt를 세운다.
   *
   * 세션 이력 행의 버튼은 착지 정산과 무관하므로 `kind`는 항상 `'session'`이다
   * (§5.4).
   *
   * @param {string} attempt_id
   */
  async function resumeAttempt(attempt_id) {
    if (!transport || !attempt_id) {
      return;
    }
    const send = transport;
    /** @returns {number} */
    const revision = () => {
      const q = queueStore ? queueStore.get() : null;
      return q && typeof q.revision === 'number' ? q.revision : 0;
    };
    const attempt =
      attemptRecordsForBead()[attempt_id] ||
      queueStore?.get()?.attempts?.[attempt_id] ||
      null;
    await runResumeFlow({
      context: {
        bead_id: attempt?.bead_id || current_id || '',
        kind: 'session',
        tuple: attempt ? formatAttemptTuple(attempt) : ''
      },
      transport: (payload) =>
        /** @type {any} */ (
          send('worker-attempt-resume', {
            attempt_id,
            expected_revision: revision(),
            ...payload
          })
        ),
      adopt: (response) => {
        if (response?.queue && queueStore?.set) {
          queueStore.set(response.queue);
        }
      }
    });
  }

  /**
   * `worker-queue-place` 하나로 이 이슈를 대기 큐에 넣는다 (UI-6g3t §6.4). 후보
   * 카드와 같은 op를 같은 규율로 보낸다 — `root_dir`는 싣지 않고(상세 패널은
   * 구독 중인 워크스페이스의 bead만 보이므로 서버가 세션의 선택을 쓴다), 병렬이면
   * `lane`을 생략해 맨 뒤에 붙인다.
   *
   * 결과 처리는 `resumeAttempt`와 같다: 응답의 큐를 먼저 채택해야 재시도의
   * `expected_revision`이 새 값이 되고, 충돌 재시도는 **정확히 한 번**이다.
   * 입장 거부는 CAS 충돌이 아니라 `applied:false`로 온다 — admission은 서버가
   * 그대로 소유하고, 이 경로는 진입점 하나를 더한 것뿐이다.
   *
   * @param {string} bead_id
   * @param {'parallel'|'s1'|'s2'|'s3'|'s4'|'s5'} lane
   */
  async function placeInQueue(bead_id, lane) {
    if (!transport || !bead_id) {
      return;
    }
    const send = transport;
    /** @returns {any} */
    const payload = () => {
      const q = queueStore ? queueStore.get() : null;
      return {
        bead_id,
        ...(lane === 'parallel' ? {} : { lane }),
        expected_revision: q && typeof q.revision === 'number' ? q.revision : 0
      };
    };
    /** @param {any} response */
    const adopt = (response) => {
      if (response?.queue && queueStore?.set) {
        queueStore.set(response.queue);
      }
    };
    let res = /** @type {any} */ (
      await Promise.resolve(send('worker-queue-place', payload()))
    );
    adopt(res);
    if (res && res.conflict) {
      res = /** @type {any} */ (
        await Promise.resolve(send('worker-queue-place', payload()))
      );
      adopt(res);
    }
    doRender();
    if (!res) {
      return;
    }
    if (res.applied === false && typeof res.admission_reason === 'string') {
      showToast(`대기 적재 거부: ${res.admission_reason}`, 'error', 2400);
      return;
    }
    if (res.reason === 'rejected') {
      showToast('대기 적재 거부: rejected', 'error', 2400);
      return;
    }
    if (res.applied === false) {
      return;
    }
    // 자리는 응답이 준 큐가 말한다 — 보낸 레인이 아니라 채택된 스냅샷에서 다시
    // 읽으므로, 서버가 다른 자리에 넣었어도 토스트가 사실을 말한다.
    const location = res.queue
      ? candidatePlacement({ id: bead_id }, res.queue).location
      : null;
    if (location && 'index' in location) {
      showToast(
        `${placeLaneLabel(location.lane)} 대기 #${location.index + 1}에 추가`,
        'success',
        2400
      );
    }
  }

  /**
   * `place_menu_open`을 열거나 곧장 적재한다 (§6.2). 직렬 레인이 있으면 자리를
   * 먼저 고르고, 병렬 하나뿐이면 한 번의 누름이 그대로 맨 뒤 적재다 — 후보
   * 카드와 같은 규칙이다.
   *
   * @param {string} bead_id
   * @param {import('../worker/lanes.js').PlaceMenuEntry[]|null} lanes
   */
  function onPlaceClick(bead_id, lanes) {
    if (lanes) {
      place_menu_open = true;
      doRender();
      return;
    }
    void placeInQueue(bead_id, 'parallel');
  }

  /**
   * `placeMenuList` 목록 안의 클릭. 마크업을 후보 카드와 공유하므로 좌표도 같은
   * `data-lane`에서 읽는다.
   *
   * @param {Event} event
   * @param {string} bead_id
   */
  function onPlaceLaneClick(event, bead_id) {
    const target = /** @type {HTMLElement|null} */ (event.target);
    const row = /** @type {HTMLElement|null} */ (
      target?.closest?.('.worker-card__place-lane') || null
    );
    const lane = row?.dataset.lane;
    if (!lane) {
      return;
    }
    if (lane !== 'parallel' && !/^s[1-5]$/.test(lane)) {
      return;
    }
    place_menu_open = false;
    doRender();
    void placeInQueue(
      bead_id,
      /** @type {'parallel'|'s1'|'s2'|'s3'|'s4'|'s5'} */ (lane)
    );
  }

  /**
   * Open one interactive session's transcript (UI-4xzk §6.5). The workspace is
   * the connection's own — the detail panel only ever shows the bead it is
   * subscribed to — so no `root_dir` rides along.
   *
   * @param {SessionRefView} view
   */
  function openSessionRef(view) {
    if (!view || !current_id) {
      return;
    }
    transcript_drawer.open(
      sessionRefDrawerInput(view, current_id, current && current.status)
    );
  }

  const session_handlers = {
    onOpen: openTranscript,
    onOpenDelegation: openDelegationTranscript,
    onResume: resumeAttempt,
    onToggleUsage: toggleUsageDetail,
    onOpenSessionRef: openSessionRef,
    onCopyResumeCommand: copyText
  };

  /**
   * Selected workspace preset settings. Missing or incompatible references are
   * deliberately ignored here: the detail UI must not imply a save/dispatch
   * path is viable when the server will fail closed.
   *
   * @returns {Record<string, any>}
   */
  function execDefaults() {
    const q = queueStore ? queueStore.get() : null;
    /** @type {Record<string, any>} */
    const values = { ...session_defaults };
    for (const key of [
      ...ORCHESTRATION_KEYS,
      ...QUICK_FIX_ORCHESTRATION_KEYS
    ]) {
      const value = q && /** @type {any} */ (q)[key];
      if (typeof value === 'string') {
        values[key] = value;
      }
    }
    return values;
  }

  /** Read the workspace session defaults for the card's `전역` layer. */
  async function loadSessionDefaults() {
    if (!transport) {
      return;
    }
    const request = ++defaults_request;
    try {
      const res = /** @type {any} */ (
        await Promise.resolve(transport('get-session-defaults', {}))
      );
      if (request !== defaults_request) {
        return;
      }
      session_defaults =
        res && res.values && typeof res.values === 'object' ? res.values : {};
    } catch {
      if (request !== defaults_request) {
        return;
      }
      // Fail-quiet: an unreadable workspace layer shows as `기본`, never as a
      // fabricated value.
      session_defaults = {};
    }
    doRender();
  }

  /**
   * The queue snapshot's `runner_catalog` decoration (UI-jrb3 §7) — the source
   * of the grouped model options and per-model effort lists. Null before the
   * first snapshot, which the editor degrades fail-quiet.
   *
   * @returns {any}
   */
  function runnerCatalog() {
    const q = queueStore ? queueStore.get() : null;
    return (q && /** @type {any} */ (q).runner_catalog) || null;
  }

  /** @returns {Record<string, any>|null} */
  function executionDefaults() {
    const q = queueStore ? queueStore.get() : null;
    return q && typeof q.execution_defaults === 'object'
      ? q.execution_defaults
      : null;
  }

  /**
   * The provider the orchestration leg resolves to on this exact
   * screen. This follows the same value resolution as the selects: optimistic
   * local edit, bead metadata, selected compatible workspace preset, then the
   * orchestration fallback.
   *
   * @returns {string|null}
   */
  function effectiveOrchestrationRuntime() {
    const metadata =
      current?.metadata && typeof current.metadata === 'object'
        ? current.metadata
        : {};
    const resolved = resolveExecutionSettings({
      pin: { ...metadata, ...exec_local },
      global: execDefaults(),
      execution_defaults: executionDefaults(),
      runner_catalog: runnerCatalog(),
      route: typeof metadata.route === 'string' ? metadata.route : null
    });
    const model = resolved.orchestration_model.value || '';
    return modelRunnerOf(runnerCatalog(), model);
  }

  /** @returns {{ revision: number, presets: any[] }|null} */
  function execPresetState() {
    const state = execPresetStore ? execPresetStore.get() : null;
    if (!state || typeof state.revision !== 'number') {
      return null;
    }
    return {
      revision: state.revision,
      presets: Array.isArray(state.presets) ? state.presets : []
    };
  }

  /**
   * Whether a preset cannot be applied. The COORDINATOR is the judge — it
   * annotates each preset against the live catalog, so the client never
   * re-derives a verdict that could disagree with the write boundary.
   *
   * @param {any} preset
   * @returns {boolean}
   */
  function presetIsIncompatible(preset) {
    return preset?.compatible === false;
  }

  /**
   * The preset context this issue's 판정 칩 reads (UI-wg68 §5.1). 상세는 언제나
   * 연결된 워크스페이스의 이슈이므로 카탈로그도 그 하나다.
   *
   * @returns {import('../../utils/chip-preset-binding.js').ChipPresetContext|null}
   */
  function chipPresetContext() {
    const state = execPresetStore ? execPresetStore.get() : null;
    if (!state || typeof state.revision !== 'number') {
      return null;
    }
    return {
      bindings: state.chip_bindings,
      quick_fix_bindings: state.quick_fix_chip_bindings,
      presets: Array.isArray(state.presets) ? state.presets : [],
      revision: state.revision,
      catalogOf: () => runnerCatalog(),
      isBusy: (bead_id, chip) => chip_preset_toggle.isBusy(bead_id, chip)
    };
  }

  /**
   * 상세 헤더의 바인딩된 칩 클릭 (§5.3). 연결된 워크스페이스의 이슈이므로
   * `root_dir`을 싣지 않는다 — 서버가 연결 워크스페이스를 쓴다.
   */
  const chip_preset_toggle = createChipPresetToggle({
    transport: (/** @type {any} */ type, /** @type {any} */ payload) =>
      transport ? transport(type, payload) : Promise.resolve(null),
    store: {
      get: () => (execPresetStore ? execPresetStore.get() : null),
      set: (/** @type {any} */ next) => execPresetStore?.set(next)
    },
    onChange: () => doRender(),
    toast: (/** @type {string} */ message, /** @type {any} */ kind) =>
      showToast(message, kind, 2600)
  });

  /** @param {any} res */
  function adoptExecPresets(res) {
    if (
      execPresetStore &&
      res &&
      typeof res.revision === 'number' &&
      Array.isArray(res.presets)
    ) {
      execPresetStore.set({ revision: res.revision, presets: res.presets });
    }
  }

  /**
   * The toast one failed `apply-impl-preset` earns, by the code the server
   * refused with. `preset_route_mismatch` names a profile mismatch the
   * dropdown normally prevents (design §5), so the copy has to explain what a
   * user cannot see: the preset belongs to the other profile.
   *
   * @param {unknown} code
   * @returns {string}
   */
  function presetApplyFailureMessage(code) {
    if (code === 'bd_readback_failed') {
      return '설정은 전송됐지만 적용 여부 확인이 필요합니다.';
    }
    if (code === 'preset_route_mismatch') {
      return '이 프리셋은 다른 계열이라 이 이슈에 적용할 수 없습니다.';
    }
    return '실행 프리셋 적용 실패';
  }

  async function applyImplPreset() {
    const state = execPresetState();
    const preset = state?.presets.find(
      (candidate) => candidate.id === selected_preset_id
    );
    if (
      !transport ||
      !current_id ||
      !state ||
      !preset ||
      presetIsIncompatible(preset) ||
      applying_preset
    ) {
      return;
    }
    applying_preset = true;
    doRender();
    try {
      const res = /** @type {any} */ (
        await Promise.resolve(
          transport(
            'apply-impl-preset',
            buildImplPresetApplyPayload(current_id, preset.id, state.revision)
          )
        )
      );
      if (res && res.conflict) {
        adoptExecPresets(res);
        showToast(
          '프리셋이 변경됐습니다. 최신 목록에서 다시 적용하세요.',
          'error',
          4000
        );
        return;
      }
      const issue = res && Array.isArray(res.issue) ? res.issue[0] : res?.issue;
      if (res && res.applied && issue && typeof issue === 'object') {
        current = issue;
        for (const key of EXEC_KEYS) {
          delete exec_local[key];
        }
        controller_notice = '';
        selected_preset_id = '';
        showToast('실행 프리셋을 적용했습니다.', 'success', 4000);
        return;
      }
      showToast(presetApplyFailureMessage(res && res.error), 'error', 4000);
    } catch (err) {
      showToast(
        presetApplyFailureMessage(
          err && typeof err === 'object'
            ? /** @type {any} */ (err).code
            : undefined
        ),
        'error',
        4000
      );
    } finally {
      applying_preset = false;
      doRender();
    }
  }

  /** @type {null | (() => void)} */
  let unsubscribe = null;
  if (issueStores && issueStores.subscribe) {
    // 현재 상세 구독의 변경만 읽는다 (UI-hhn9 §5.1): 선택이 없거나 다른 목록의
    // 알림이면 snapshot을 조회하지 않는다.
    unsubscribe = issueStores.subscribe((client_id) => {
      if (!current_id || client_id !== detailClientId(current_id)) {
        return;
      }
      refreshFromStore();
    });
  }
  /** @type {null | (() => void)} */
  let unsubscribe_queue = null;
  if (queueStore && typeof queueStore.subscribe === 'function') {
    // A new/updated attempt should refresh the session-history list.
    unsubscribe_queue = queueStore.subscribe(() => {
      if (current_id) {
        doRender();
      }
    });
  }
  /** @type {null | (() => void)} */
  let unsubscribe_pipeline = null;
  if (pipelineStore && typeof pipelineStore.subscribe === 'function') {
    unsubscribe_pipeline = pipelineStore.subscribe(() => {
      if (current_id) {
        doRender();
      }
    });
  }
  /** @type {null | (() => void)} */
  let unsubscribe_presets = null;
  /**
   * The aggregated candidate channel (UI-lx45 §3.2). 상세 패널의 public API는
   * `load`·`clear`·`destroy`뿐이라 재렌더 경로가 따로 없다 — 첫 snapshot이
   * 늦게 도착해도 화면이 `후보를 불러올 수 없음`에 멈추지 않도록 이 구독이
   * 갱신을 나른다.
   *
   * @type {null | (() => void)}
   */
  let unsubscribe_candidates = null;

  function releaseCandidates() {
    if (unsubscribe_candidates) {
      unsubscribe_candidates();
      unsubscribe_candidates = null;
    }
  }
  if (execPresetStore && typeof execPresetStore.subscribe === 'function') {
    unsubscribe_presets = execPresetStore.subscribe(() => {
      if (current_id) {
        doRender();
      }
    });
  }
  /** @type {(() => void) | null} */
  let unsubscribe_model_visibility = null;
  if (
    modelVisibilityStore &&
    typeof modelVisibilityStore.subscribe === 'function'
  ) {
    unsubscribe_model_visibility = modelVisibilityStore.subscribe(() => {
      if (current_id) {
        doRender();
      }
    });
  }

  /**
   * @param {KeyboardEvent} ev
   */
  function onKeydown(ev) {
    if (
      ev.key === 'Escape' &&
      !ev.defaultPrevented &&
      current_id &&
      !defer_pending
    ) {
      ev.preventDefault();
      onClose();
    }
  }
  document.addEventListener('keydown', onKeydown);

  /**
   * 헤더 `복잡` 칩의 사유 팝업 (UI-8x90 §5.1). 바깥 클릭·Esc 판정은 카드와 같은
   * 모듈이 소유한다. 패널을 닫는 클릭은 오버레이 backdrop이 받으므로
   * `.detail-summary` 안 클릭이 패널 닫힘으로 흐르지 않는 현행 규칙은 그대로다.
   */
  const chip_popover = createChipPopover(() => doRender());
  chip_popover.attach();
  /**
   * plan 묶음 팝업이 기억하는 마지막 일괄 배치 응답의 `skipped` (UI-ruwu §3).
   * 서버는 거절을 남기지 않으므로 이 기억이 `세션 필요` 표시의 유일한 재료다.
   */
  const plan_skips = createPlanSkipMemory();

  /**
   * Surface material of the plan popup (UI-ruwu §3). 저장소는 이 패널이 구독한
   * 워크스페이스이고, 큐 스냅샷이 없으면 출구 줄이 서지 않는다 (fail-quiet).
   *
   * @param {any} item
   * @returns {import('../worker/plan-place.js').PlanPlaceContext|null}
   */
  function planContextOf(item) {
    const root_dir =
      (options.getWorkspacePath && options.getWorkspacePath()) || '';
    const queue = queueStore ? queueStore.get() : null;
    const plan_path = item.plan_group ? String(item.plan_group.plan_path) : '';
    return {
      root_dir,
      transport: transport || undefined,
      lanes: queue ? planPlaceLanesOf(queue) : [],
      skipped: plan_skips.get(root_dir, plan_path)
    };
  }

  /**
   * Clicks inside the summary header popup (UI-ruwu §2·§3). 묶음 줄의 이슈 ID는 그
   * 이슈 상세로 가고, `plan 전체를 레인에 배치`는 단건 배치와 같은 revision 규율로
   * 보낸다. 이 패널은 Worker·Monitor의 클릭 위임 바깥이라 스스로 받는다.
   *
   * @param {Event} event
   */
  function onSummaryClick(event) {
    const target = /** @type {HTMLElement|null} */ (event.target);
    const place = /** @type {HTMLElement|null} */ (
      target?.closest?.('[data-action="plan-place"]') || null
    );
    if (place) {
      const lane_select = /** @type {HTMLSelectElement|null} */ (
        place.parentElement?.querySelector('[data-plan-lane]') || null
      );
      const root_dir = place.dataset.rootDir || '';
      void placePlanFromPopup({
        transport: transport
          ? (type, payload) => Promise.resolve(transport(type, payload))
          : undefined,
        showToast,
        memory: plan_skips,
        root_dir,
        plan_path: place.dataset.planPath || '',
        lane: lane_select ? lane_select.value : '',
        revision: () => {
          const q = queueStore ? queueStore.get() : null;
          return q && typeof q.revision === 'number' ? q.revision : 0;
        },
        adopt: (reply) => {
          if (reply?.queue && queueStore?.set) {
            queueStore.set(reply.queue, root_dir);
          }
        }
      }).then(() => doRender());
      return;
    }
    const open = /** @type {HTMLElement|null} */ (
      target?.closest?.('.worker-dep__open') || null
    );
    const dep_id = open?.dataset.depId || '';
    if (open && dep_id && onNavigate) {
      onNavigate(dep_id, open.dataset.rootDir || undefined);
    }
  }

  function refreshFromStore() {
    if (!current_id) {
      return;
    }
    if (issueStores && typeof issueStores.snapshotFor === 'function') {
      const snap = issueStores.snapshotFor(detailClientId(current_id)) || [];
      const found = snap.find((it) => it && it.id === current_id);
      current = found || snap[0] || current;
    }
    syncComments();
    syncSessionRefs();
    syncWorkerTimeline();
    doRender();
  }

  /**
   * @param {string} text
   */
  function copyText(text) {
    void copyToClipboard(text).then((ok) => {
      if (ok) {
        showToast('복사됨', 'success', 1200);
      } else {
        showToast('복사 실패', 'error', 1600);
      }
    });
  }

  /**
   * @param {Event} ev
   */
  function onCopyId(ev) {
    ev.preventDefault();
    ev.stopPropagation();
    if (current_id) {
      copyText(current_id);
    }
  }

  /**
   * @param {Event} ev
   * @param {string} path
   */
  function onCopyPath(ev, path) {
    ev.preventDefault();
    ev.stopPropagation();
    copyText(path);
  }

  /**
   * @param {Event} ev
   * @param {string} path
   * @param {'plan_pending'|'spec_draft'|null} missing_state
   */
  function onOpenDoc(ev, path, missing_state) {
    ev.preventDefault();
    ev.stopPropagation();
    void md_viewer.open(path, { missing_state });
  }

  function discardControllerDraft() {
    for (const key of CONTROLLER_AXES) {
      delete exec_local[key];
    }
    controller_notice = '';
    doRender();
  }

  /** Keep incompatible intermediate edits local. Unchanged pins and inherited
   * values must stay at their original layer.
   *
   * @param {string} key
   * @param {string} value
   */
  async function onControllerChange(key, value) {
    if (controller_busy || applying_preset || !current_id || !transport) {
      return;
    }
    const draft = exec_local;
    draft[key] = value;
    const controller = Object.fromEntries(
      CONTROLLER_AXES.filter((name) => Object.hasOwn(draft, name)).map(
        (name) => [name, draft[name]]
      )
    );
    const metadata = { ...current?.metadata, ...controller };
    const defaults = execDefaults();
    const prefix = metadata.route === 'quick_fix' ? 'quick_fix_' : '';
    /** @param {string} name */
    const field = (name) =>
      metadata[name] || defaults[prefix + name] || defaults[name];
    const runtime = field('orchestration_runtime');
    const model = field('orchestration_model');
    const effort = field('orchestration_effort');
    const catalog = runnerCatalog();
    const provider = modelRunnerOf(catalog, model);
    if (provider && runtime && runtime !== 'auto' && runtime !== provider) {
      controller_notice =
        '런타임과 모델이 맞지 않아 아직 저장하지 않았습니다. 두 항목을 함께 확인하세요.';
      doRender();
      return;
    }
    if (
      provider &&
      effort &&
      !orchestrationEffortOptions(catalog, provider, model).includes(effort)
    ) {
      controller_notice =
        '선택한 모델에 맞는 추론 강도를 고르면 변경한 항목을 함께 저장합니다.';
      doRender();
      return;
    }
    controller_notice = '';
    controller_busy = true;
    doRender();
    try {
      const payload =
        Object.keys(controller).length === 1
          ? { id: current_id, key, value }
          : { id: current_id, controller };
      const response = await transport('update-exec-settings', payload);
      if (draft !== exec_local) {
        return;
      }
      const issue = /** @type {any} */ (
        Array.isArray(response) ? response[0] : response
      );
      if (!issue || issue.id !== current_id) {
        throw Error('controller readback failed');
      }
      current = issue;
      for (const name of CONTROLLER_AXES) {
        delete exec_local[name];
      }
    } catch {
      if (draft === exec_local) {
        controller_notice =
          '총괄 설정 저장을 확인할 수 없습니다. 입력값을 유지했습니다.';
      }
    } finally {
      if (draft === exec_local) {
        controller_busy = false;
        doRender();
      }
    }
  }

  /**
   * Write one exec-setting key, optimistically first and authoritatively after
   * the readback.
   *
   * Resolves only once the server's `bd show` reply has been adopted, and
   * rejects — after restoring this key's prior draft value and toasting — when
   * it does not arrive (UI-sbum §4). The 추천 적용 path needs that: it writes two
   * keys in sequence and must not send the second one after the first failed.
   * The editor call sites ignore the result, so their behaviour is unchanged.
   *
   * @param {string} key
   * @param {string} value
   * @returns {Promise<void>}
   */
  async function onExecChange(key, value) {
    const had_previous = Object.hasOwn(exec_local, key);
    const previous = exec_local[key];
    exec_local[key] = value;
    doRender();
    if (!transport || !current_id) {
      return;
    }
    try {
      // THREE-STATE (spec §E): an explicit choice is a literal write and only
      // the editor's `(기본)` — carried here as an empty value — deletes the key.
      const res = await Promise.resolve(
        transport(
          'update-exec-settings',
          buildThreeStatePayload(
            current_id,
            key,
            value.length === 0 ? null : value
          )
        )
      );
      // Same readback contract as `onImplTargetChange`: the reply is a `bd show`
      // issue (object or single-item array), and the production transport
      // swallows rejections into `[]`, so anything else is a failure.
      const issue = Array.isArray(res) ? res[0] : res;
      if (!issue || typeof issue !== 'object' || !issue.id) {
        throw new Error('exec settings readback failed');
      }
      current = issue;
      delete exec_local[key];
      doRender();
    } catch (err) {
      if (had_previous) {
        exec_local[key] = previous;
      } else {
        delete exec_local[key];
      }
      doRender();
      showToast('실행 설정 변경 실패', 'error');
      throw err;
    }
  }

  /**
   * Run one of the two exec handlers where the caller has nothing to do with
   * the outcome. Both already restore their draft and toast, so the rejection
   * must be absorbed here rather than escaping as an unhandled one.
   *
   * @param {Promise<void>} pending
   */
  function fireAndForgetExec(pending) {
    void pending.catch(() => {});
  }

  /**
   * Save the three linked implementation controls as one optimistic group.
   * Runtime changes cannot leave a mismatched exact model or effort in the
   * local draft, so incompatible values reset to auto before the one mutation.
   *
   * Returns a promise that resolves once the readback is adopted and rejects
   * when it is not (UI-sbum §4) — the same contract as `onExecChange`, so the
   * 추천 적용 path can await both in order.
   *
   * @param {string} key
   * @param {string} value
   * @returns {Promise<void>}
   */
  async function onImplTargetChange(key, value) {
    const data = current || {};
    const metadata =
      data.metadata && typeof data.metadata === 'object' ? data.metadata : {};
    /** @type {Record<string, string|undefined>} */
    const target = {};
    for (const target_key of /** @type {const} */ ([
      'impl_runtime',
      'impl_model',
      'impl_effort'
    ])) {
      target[target_key] = Object.hasOwn(exec_local, target_key)
        ? exec_local[target_key]
        : typeof metadata[target_key] === 'string'
          ? metadata[target_key]
          : '';
    }
    target[key] = value;
    const normalized = normalizeImplTarget(
      /** @type {{ impl_runtime: string, impl_model: string, impl_effort: string }} */ (
        target
      ),
      runnerCatalog()
    );
    /** @type {Record<string, string|undefined>} */
    const previous = {};
    for (const target_key of /** @type {const} */ ([
      'impl_runtime',
      'impl_model',
      'impl_effort'
    ])) {
      previous[target_key] = exec_local[target_key];
      exec_local[target_key] = normalized[target_key] || '';
    }
    doRender();
    if (!transport || !current_id) {
      return;
    }
    return Promise.resolve(
      transport('update-impl-target', {
        id: current_id,
        ...normalized,
        orchestration_runtime: effectiveOrchestrationRuntime()
      })
    )
      .then((res) => {
        const issue = Array.isArray(res) ? res[0] : res;
        if (!issue || typeof issue !== 'object' || !issue.id) {
          throw new Error('implementation target readback failed');
        }
        current = issue;
        for (const target_key of [
          'impl_runtime',
          'impl_model',
          'impl_effort'
        ]) {
          delete exec_local[target_key];
        }
        doRender();
      })
      .catch((err) => {
        for (const target_key of [
          'impl_runtime',
          'impl_model',
          'impl_effort'
        ]) {
          if (previous[target_key] === undefined) {
            delete exec_local[target_key];
          } else {
            exec_local[target_key] = previous[target_key];
          }
        }
        doRender();
        showToast('구현 target 변경 실패', 'error');
        throw err;
      });
  }

  /**
   * Send an issue mutation and reconcile local state from the reply. A
   * successful reply is the fresh `bd show` issue object (has an `id`); the
   * production transport swallows rejections into `[]`, so anything that is not
   * an issue object is treated as failure. Returns whether it succeeded.
   *
   * `bd_readback_failed` is the one failure that is not a failure to write: the
   * mutation landed and only the confirming read did (UI-lx45 §6). It comes back
   * as `{ ok: false, saved: true }` so a caller that must react to the saved
   * edge can, while every caller that only asks "did it succeed" still sees a
   * value that is not `true`. Only the dependency ops read the object form.
   *
   * @param {string} type
   * @param {Record<string, unknown>} payload
   * @param {string} fail_message
   * @returns {Promise<boolean | { ok: false, saved: true }>}
   */
  async function sendMutation(type, payload, fail_message) {
    if (!transport || !current_id) {
      return false;
    }
    try {
      const res = await Promise.resolve(transport(type, payload));
      // `bd show --json` emits an object OR a single-item array depending on
      // the CLI version; the server passes it through unnormalized. An empty
      // array (the transport's swallowed-error value) stays a failure.
      const issue = Array.isArray(res) ? res[0] : res;
      if (issue && typeof issue === 'object' && /** @type {any} */ (issue).id) {
        current = issue;
        return true;
      }
      showToast(fail_message, 'error');
      return false;
    } catch (err) {
      if (
        err &&
        typeof err === 'object' &&
        /** @type {any} */ (err).code === 'bd_readback_failed'
      ) {
        showToast('저장됐으나 확인 실패 — 곧 갱신됩니다', 'error');
        return { ok: false, saved: true };
      }
      showToast(failToastText(fail_message, err), 'error');
      return false;
    }
  }

  /**
   * The 실패 토스트 문구. 서버가 실은 사유(`bd_error`의 stderr 등)가 있으면
   * 그대로 뒤에 붙인다 — 후보 밖 ID를 직접 걸 때 왜 거절됐는지는 bd만 알고
   * 있고, 그 문장을 버리면 사용자에게 남는 정보가 없다 (UI-k9e9).
   *
   * @param {string} fail_message
   * @param {unknown} err
   * @returns {string}
   */
  function failToastText(fail_message, err) {
    const detail =
      err &&
      typeof err === 'object' &&
      typeof (/** @type {any} */ (err).message) === 'string'
        ? /** @type {any} */ (err).message.trim()
        : '';
    return detail.length > 0 ? `${fail_message} — ${detail}` : fail_message;
  }

  /**
   * @param {string} selector
   */
  function focusEdit(selector) {
    setTimeout(() => {
      try {
        const el = /** @type {HTMLElement | null} */ (
          mount_element.querySelector(selector)
        );
        if (el && typeof el.focus === 'function') {
          el.focus();
        }
      } catch {
        // ignore focus errors
      }
    }, 0);
  }

  function startEditTitle() {
    editing_title = true;
    title_draft = (current && current.title) || '';
    doRender();
    focusEdit('.detail-edit__input[data-edit="title"]');
  }

  /**
   * @param {Event} ev
   */
  function onTitleInput(ev) {
    title_draft = /** @type {HTMLInputElement} */ (ev.target).value;
  }

  function cancelTitle() {
    editing_title = false;
    title_draft = '';
    doRender();
  }

  function saveTitle() {
    const value = title_draft;
    void sendMutation(
      'edit-text',
      { id: current_id, field: 'title', value },
      '제목 저장 실패'
    ).then((ok) => {
      if (ok === true) {
        editing_title = false;
        title_draft = '';
      }
      doRender();
    });
  }

  function startEditDesc() {
    editing_desc = true;
    desc_draft = (current && current.description) || '';
    doRender();
    focusEdit('.detail-edit__textarea[data-edit="description"]');
  }

  /**
   * @param {Event} ev
   */
  function onDescInput(ev) {
    desc_draft = /** @type {HTMLTextAreaElement} */ (ev.target).value;
  }

  function cancelDesc() {
    editing_desc = false;
    desc_draft = '';
    doRender();
  }

  function saveDesc() {
    const value = desc_draft;
    void sendMutation(
      'edit-text',
      { id: current_id, field: 'description', value },
      '설명 저장 실패'
    ).then((ok) => {
      if (ok === true) {
        editing_desc = false;
        desc_draft = '';
      }
      doRender();
    });
  }

  /**
   * Escape cancels the editor without bubbling to the panel-close listener;
   * Enter (input) / Ctrl+Enter (textarea) saves.
   *
   * @param {KeyboardEvent} ev
   * @param {() => void} save
   * @param {() => void} cancel
   * @param {boolean} multiline
   */
  function onEditorKeydown(ev, save, cancel, multiline) {
    if (ev.key === 'Escape') {
      ev.stopPropagation();
      cancel();
      return;
    }
    if (ev.key === 'Enter' && (!multiline || ev.ctrlKey || ev.metaKey)) {
      ev.preventDefault();
      save();
    }
  }

  /**
   * @param {Event} ev
   */
  function onStatusChange(ev) {
    const select = /** @type {HTMLSelectElement} */ (ev.target);
    const status = select.value;
    const revive = current?.status === 'deferred';
    if (revive || status === 'deferred' || defer_pending) {
      select.value = current?.status || '';
      if (
        !transport ||
        !current_id ||
        defer_pending ||
        (revive && status !== 'open')
      ) {
        return;
      }
      const bead_id = current_id;
      const root_dir = options.getWorkspacePath?.() || '';
      if (revive && !root_dir) {
        showToast('작업공간을 확인할 수 없습니다', 'error');
        return;
      }
      const controller = new AbortController();
      defer_pending = { root_dir, controller };
      doRender();
      void openDeferDialog(
        { mode: revive ? 'revive' : 'defer', bead_id, source: 'detail' },
        {
          signal: controller.signal,
          transport: (type, payload) =>
            transport(type, {
              ...payload,
              ...(root_dir ? { root_dir } : {})
            }),
          toast: showToast
        }
      )
        .then((result) => {
          if (
            controller.signal.aborted ||
            current_id !== bead_id ||
            !current ||
            !result.ok ||
            (options.getWorkspacePath?.() || '') !== root_dir
          ) {
            return;
          }
          if (result.res?.queue && queueStore?.set) {
            queueStore.set(result.res.queue, root_dir || undefined);
          }
          if (!revive) {
            current = { ...current, status: 'deferred' };
          } else if (
            result.res?.issue?.id === bead_id &&
            result.res.issue.status
          ) {
            current = result.res.issue;
          } else {
            if (result.res?.issue === null && result.res.status === 'open') {
              current = { ...current, status: result.res.status };
            }
            showToast(
              '보류를 해제했지만 이슈 상세를 다시 읽지 못했습니다.',
              'error'
            );
          }
        })
        .finally(() => {
          if (!controller.signal.aborted) {
            defer_pending = null;
            doRender();
          }
        });
      return;
    }
    void sendMutation(
      'update-status',
      { id: current_id, status },
      '상태 변경 실패'
    ).then(() => doRender());
  }

  /**
   * @param {Event} ev
   */
  function onPriorityChange(ev) {
    const priority = Number(/** @type {HTMLSelectElement} */ (ev.target).value);
    void sendMutation(
      'update-priority',
      { id: current_id, priority },
      '우선순위 변경 실패'
    ).then(() => doRender());
  }

  /**
   * @param {Event} ev
   */
  function onLabelInput(ev) {
    label_draft = /** @type {HTMLInputElement} */ (ev.target).value;
  }

  function addLabel() {
    const label = label_draft.trim();
    if (label.length === 0) {
      return;
    }
    void sendMutation(
      'label-add',
      { id: current_id, label },
      '라벨 추가 실패'
    ).then((ok) => {
      if (ok === true) {
        label_draft = '';
      }
      doRender();
    });
  }

  /**
   * @param {KeyboardEvent} ev
   */
  function onLabelKeydown(ev) {
    if (ev.key === 'Escape') {
      ev.stopPropagation();
      label_draft = '';
      doRender();
      return;
    }
    if (ev.key === 'Enter') {
      ev.preventDefault();
      addLabel();
    }
  }

  /**
   * @param {string} label
   */
  function removeLabel(label) {
    void sendMutation(
      'label-remove',
      { id: current_id, label },
      '라벨 제거 실패'
    ).then(() => doRender());
  }

  const artifact_handlers = { onCopyPath, onOpenDoc };

  /**
   * Normalize a bd dependency edge to a target id.
   *
   * @param {any} edge
   * @returns {string}
   */
  function edgeId(edge) {
    if (typeof edge === 'string') {
      return edge;
    }
    if (edge && typeof edge === 'object') {
      return String(
        edge.id || edge.to || edge.issue_id || edge.depends_on || ''
      );
    }
    return '';
  }

  /**
   * The bd edge type of one dependency entry.
   *
   * @param {any} edge
   * @returns {string}
   */
  function edgeType(edge) {
    return edge && typeof edge === 'object'
      ? String(edge.dependency_type || edge.type || '')
      : '';
  }

  /**
   * The 글리프 and 관계명 of a `나머지` chip (UI-8x90 §3). 라벨은 글리프+ID뿐이고
   * 관계명은 툴팁 첫 줄로 간다 — 같은 관계가 카드와 상세에서 같은 기호로 읽히는
   * 것이 그 표의 목적이다. 모르는 종류는 기호를 지어내지 않고 그 type 문자열을
   * 그대로 라벨에 쓰므로, 그 문자열이 곧 이 간선의 관계명이다.
   *
   * @param {string} type
   * @returns {{ glyph: string, relation: string }}
   */
  function otherEdgeGrammar(type) {
    switch (type) {
      case 'discovered-from':
        return { glyph: '↩ ', relation: '발견' };
      case 'parent-child':
        return { glyph: '⌸ ', relation: '상위' };
      case 'related':
        return { glyph: '↔ ', relation: '관련' };
      default:
        return type.length > 0
          ? { glyph: `${type} `, relation: type }
          : { glyph: '', relation: '' };
    }
  }

  /**
   * One dependency chip's tooltip (UI-8x90 §3): 관계명 첫 줄, 그 다음에 아는
   * 만큼의 `status · title`. 라벨에서 뺀 방향어가 여기로 왔으므로, 관계명이
   * 없는 간선(type을 못 읽은 문자열 간선)만 예전처럼 나머지 한 줄이다.
   *
   * @param {string} relation
   * @param {any} edge
   * @returns {string|undefined}
   */
  function depTitle(relation, edge) {
    const rest = edgeTitle(edge);
    /** @type {string[]} */
    const lines = [];
    if (relation.length > 0) {
      lines.push(relation);
    }
    if (rest) {
      lines.push(rest);
    }
    return lines.length > 0 ? lines.join('\n') : undefined;
  }

  /**
   * `status · title` for a chip's tooltip. 둘 다 있을 때만 말한다 — 반쪽짜리
   * 사실을 툴팁으로 주장하지 않는다.
   *
   * @param {any} edge
   * @returns {string|undefined}
   */
  function edgeTitle(edge) {
    if (!edge || typeof edge !== 'object') {
      return undefined;
    }
    const status = typeof edge.status === 'string' ? edge.status : '';
    const title = typeof edge.title === 'string' ? edge.title : '';
    return status.length > 0 && title.length > 0
      ? `${status} · ${title}`
      : undefined;
  }

  /** @returns {string} */
  function depWorkspacePath() {
    return (
      (options.getWorkspacePath && options.getWorkspacePath()) ||
      ''
    ).trim();
  }

  /** @returns {DepCandidateModel|null} */
  function candidateModel() {
    return options.depCandidates ? options.depCandidates() : null;
  }

  /**
   * One dependency op (UI-lx45 §3.3). `a`는 언제나 이 이슈다 — 상세 패널이
   * 편집하는 방향은 "이 이슈를 무엇이 막는가" 하나뿐이고, `root_dir`은 그
   * 피차단 이슈의 레포이므로 활성 워크스페이스와 같다.
   *
   * @param {'dep-add'|'dep-remove'} type
   * @param {string} b
   * @param {string} fail_message
   * @returns {Promise<void>}
   */
  async function sendDepOp(type, b, fail_message) {
    const root_dir = depWorkspacePath();
    const a = current_id;
    if (!a) {
      return;
    }
    if (root_dir.length === 0) {
      showToast('레포를 알 수 없어 의존을 바꿀 수 없습니다', 'error');
      return;
    }
    const result = await sendMutation(
      type,
      { a, b, view_id: a, root_dir },
      fail_message
    );
    // 저장된 간선마다 정확히 한 번 (§3.3): 확인 읽기만 실패한 경우도 쓰기는
    // 반영됐으므로 자동 교정이 이 사실을 놓치면 안 된다.
    const saved =
      result === true || (result !== false && result.saved === true);
    if (saved && options.onDepChanged) {
      options.onDepChanged({ type, a, b });
    }
    if (type === 'dep-add' && saved) {
      dep_query = '';
      dep_list_open = false;
    }
    doRender();
  }

  /**
   * @param {string} blocker_id
   */
  function unlinkDep(blocker_id) {
    if (!current_id) {
      return;
    }
    const ask = globalThis.confirm;
    if (
      typeof ask === 'function' &&
      !ask(`${blocker_id}가 ${current_id}를 막는 연결을 끊을까요?`)
    ) {
      return;
    }
    void sendDepOp('dep-remove', blocker_id, '의존 해제 실패');
  }

  /**
   * @param {DepCandidate} candidate
   */
  function addDep(candidate) {
    if (candidate.disabled) {
      return;
    }
    addDepId(candidate.bead_id);
  }

  /**
   * @param {string} bead_id
   */
  function addDepId(bead_id) {
    void sendDepOp('dep-add', bead_id, '의존 추가 실패');
  }

  /**
   * The 직접 추가 행의 ID (UI-k9e9), 없으면 `null`. 후보 그래프는 보이는
   * 워크스페이스의 레인 이슈뿐이라 다른 rig의 ID는 애초에 들어올 수 없다.
   * 그러니 형태만 보고 제출 경로를 열고, 존재·사이클 판정은 bd에 맡긴다.
   *
   * @param {DepCandidate[]} shown - `filterDepCandidates`가 남긴 후보. 정확히
   * 일치하는 항목이 있으면 그 행이 이미 같은 제출을 하므로 그리지 않는다.
   * @param {string[]} blocker_ids - 이미 이 이슈를 막는 `blocks` 선행 ID.
   * @returns {string|null}
   */
  function directDepId(shown, blocker_ids) {
    const typed = dep_query.trim();
    if (!isBeadIdLike(typed) || typed === current_id) {
      return null;
    }
    if (blocker_ids.includes(typed)) {
      return null;
    }
    return shown.some((candidate) => candidate.bead_id === typed)
      ? null
      : typed;
  }

  /**
   * @param {Event} ev
   */
  function onDepInput(ev) {
    dep_query = /** @type {HTMLInputElement} */ (ev.target).value;
    dep_list_open = true;
    doRender();
  }

  function onDepFocus() {
    if (!dep_list_open) {
      dep_list_open = true;
      doRender();
    }
  }

  /**
   * @param {KeyboardEvent} ev
   * @param {DepCandidate[]} shown
   * @param {string|null} direct_id
   */
  function onDepKeydown(ev, shown, direct_id) {
    if (ev.key === 'Escape') {
      // 패널 자체의 Escape(닫기)보다 먼저 잡는다 — 라벨 입력과 같은 문법이다.
      ev.stopPropagation();
      dep_query = '';
      dep_list_open = false;
      doRender();
      return;
    }
    if (ev.key === 'Enter') {
      ev.preventDefault();
      // 후보 하나가 남았을 때의 자동완성 문법이 먼저다 — 부분 입력으로 좁힌
      // 후보를 Enter로 넣던 경로가 직접 추가 때문에 바뀌면 안 된다.
      if (shown.length === 1 && !shown[0].disabled) {
        addDep(shown[0]);
      } else if (direct_id !== null) {
        addDepId(direct_id);
      }
    }
  }

  /**
   * @param {DepCandidate[]} shown
   * @param {string|null} direct_id
   */
  function depAddTemplate(shown, direct_id) {
    return html`<div class="detail-dep-add">
      <input
        class="ui-input detail-dep-add__input"
        aria-label="막는 이슈 추가"
        placeholder="막는 이슈 추가"
        .value=${dep_query}
        @focus=${onDepFocus}
        @input=${onDepInput}
        @keydown=${(/** @type {KeyboardEvent} */ ev) =>
          onDepKeydown(ev, shown, direct_id)}
      />
      ${dep_list_open || dep_query.length > 0
        ? html`<div class="detail-dep-add__list">
            ${shown.length === 0 && direct_id === null
              ? html`<div class="detail-dep-add__empty">후보 없음</div>`
              : shown.map(
                  (candidate) =>
                    html`<button
                      type="button"
                      class="op-btn detail-dep-add__cand"
                      data-dep-cand=${candidate.bead_id}
                      ?disabled=${candidate.disabled}
                      title=${ifDefined(candidate.reason)}
                      @click=${() => addDep(candidate)}
                    >
                      <span class="detail-dep-add__repo"
                        >${candidate.workspace_name}</span
                      >
                      <span class="detail-dep-add__id"
                        >${candidate.bead_id}</span
                      >
                      <span class="detail-dep-add__title"
                        >${candidate.title}</span
                      >
                    </button>`
                )}
            ${direct_id === null
              ? ''
              : html`<button
                  type="button"
                  class="op-btn detail-dep-add__cand"
                  data-dep-cand=${direct_id}
                  data-dep-direct="1"
                  @click=${() => addDepId(direct_id)}
                >
                  <span class="detail-dep-add__id">${direct_id}</span>
                  <span class="detail-dep-add__title">직접 추가</span>
                </button>`}
          </div>`
        : ''}
    </div>`;
  }

  /**
   * One chip of the 의존성 절.
   *
   * @param {{ id: string, label: string, kind: 'pred'|'succ'|'other', title: string|undefined }} chip
   * @param {Map<string, string>} root_by_id
   */
  function depChipTemplate(chip, root_by_id) {
    const root_dir = root_by_id.get(chip.id);
    const body = onNavigate
      ? html`<button
          type="button"
          class="detail-dep__link"
          title=${ifDefined(chip.title)}
          @click=${() =>
            root_dir === undefined
              ? onNavigate(chip.id)
              : onNavigate(chip.id, root_dir)}
        >
          ${chip.label}
        </button>`
      : html`<span class="detail-dep__link" title=${ifDefined(chip.title)}
          >${chip.label}</span
        >`;
    return html`<span
      class=${`ui-chip detail-dep detail-dep--${chip.kind}${
        onNavigate ? ' detail-dep--link' : ''
      }`}
      >${body}${chip.kind === 'pred'
        ? html`<button
            type="button"
            class="detail-dep__unlink"
            data-dep-b=${chip.id}
            aria-label=${'의존 해제: ' + chip.id}
            @click=${() => unlinkDep(chip.id)}
          >
            ✕
          </button>`
        : ''}</span
    >`;
  }

  /**
   * Read only server judgments belonging to the selected workspace.
   *
   * @returns {import('../../protocol.js').WaitReason[]}
   */
  function currentWaitReasons() {
    const root_dir = options.getWorkspacePath?.() || '';
    const workspace = (pipelineStore?.get() || []).find(
      (/** @type {Record<string, any>} */ entry) => entry.root_dir === root_dir
    );
    const reasons =
      queueStore?.get()?.wait_reasons ?? workspace?.wait_reasons ?? [];
    return reasons.filter(
      (/** @type {import('../../protocol.js').WaitReason} */ reason) =>
        reason.subject.root_dir === root_dir
    );
  }

  /**
   * Live-conversation material of the current bead for the 해결 line (UI-9w5l
   * 3.5); an absent record map reads as none (fail-quiet).
   *
   * @returns {Array<Record<string, any>>}
   */
  function currentConversations() {
    const root_dir = options.getWorkspacePath?.() || '';
    const workspace = (pipelineStore?.get() || []).find(
      (/** @type {any} */ entry) => entry.root_dir === root_dir
    );
    const queue = queueStore?.get();
    const records =
      (queue?.root_dir && queue.root_dir !== root_dir
        ? null
        : queue?.interactive_sessions) ??
      workspace?.interactive_sessions ??
      {};
    return Object.values(records)
      .filter((record) => conversationRows(record).includes(current_id))
      .map((record) => conversationForRow(record, current_id || ''))
      .map((record) => ({
        kind: record.kind,
        state: record.state,
        shared_resolution: record.shared_resolution,
        related: record.related,
        discord_state: record.discord_state,
        discord_url: record.discord_url ?? null,
        discord_pending: record.discord_pending === true,
        closing:
          record.state === 'exiting' ||
          (record.settled_at !== null && record.settled_at !== undefined),
        tmux_session: record.tmux_session,
        tmux_window: record.tmux_window
      }));
  }

  function sharedConversationsTemplate() {
    const views = /** @type {any[]} */ (
      currentConversations().filter((record) => record.shared_resolution)
    );
    return views.length
      ? html`<section>
          ${interactiveSessionDiscordTemplate(views)}${sharedResolutionProgress(
            views
          )}
        </section>`
      : '';
  }

  /** @type {Set<string>} */
  const external_pending = new Set();
  /**
   * Registered jobs whose completed sub-jobs are unfolded (`wait_id:job_id`).
   *
   * @type {Set<string>}
   */
  const spawned_open = new Set();

  /**
   * The detail panel is a sibling of the Worker/Monitor mounts, so their
   * delegated `data-external-wait-op` handlers never see these buttons; the
   * panel sends the same op and payload itself (UI-l48z §4.2).
   *
   * @param {Event} event
   */
  async function onExternalWaitOp(event) {
    const target = /** @type {HTMLElement|null} */ (event.target);
    const button = /** @type {HTMLButtonElement|null} */ (
      target?.closest('[data-external-wait-op]') || null
    );
    if (!button) {
      return;
    }
    event.stopPropagation();
    const root_dir = button.dataset.rootDir || '';
    const wait_id = button.dataset.waitId || '';
    const key = `${root_dir}:${wait_id}`;
    if (!transport || !root_dir || !wait_id || external_pending.has(key)) {
      return;
    }
    external_pending.add(key);
    button.disabled = true;
    try {
      await runExternalWaitAction(button, { transport });
    } finally {
      external_pending.delete(key);
      button.disabled = false;
      doRender();
    }
  }

  /**
   * Sub-job rows under one registered job (UI-q15q §3.6): open groups first,
   * then the completed fold and the omitted line. The last line takes `└`.
   *
   * @param {string} wait_id
   * @param {string} job_id
   * @param {unknown} spawned
   */
  function spawnedRowsTemplate(wait_id, job_id, spawned) {
    const table = externalSpawnedTable(spawned);
    if (!table) {
      return '';
    }
    const key = `${wait_id}:${job_id}`;
    const open = spawned_open.has(key);
    /** @type {Array<(branch: string) => import('lit-html').TemplateResult>} */
    const lines = table.open.map(
      (cell) => (branch) => spawnedCellRow(cell, branch)
    );
    if (table.completed_count > 0) {
      lines.push(
        (branch) =>
          html`<tr class="detail-external-wait__sub detail-external-wait__fold">
            <td colspan="8">
              <span class="detail-external-wait__branch" aria-hidden="true"
                >${branch}</span
              >&nbsp;<button
                type="button"
                class="op-btn op-btn--ghost detail-external-wait__fold-btn"
                aria-expanded=${open ? 'true' : 'false'}
                @click=${() => {
                  if (spawned_open.has(key)) {
                    spawned_open.delete(key);
                  } else {
                    spawned_open.add(key);
                  }
                  doRender();
                }}
              >
                완료 ${table.completed_count}개 ${open ? '▾' : '▸'}
              </button>
            </td>
          </tr>`
      );
      if (open) {
        lines.push(
          ...table.completed.map(
            (cell) => (/** @type {string} */ branch) =>
              spawnedCellRow(cell, branch)
          )
        );
      }
    }
    if (table.omitted > 0) {
      lines.push(
        (branch) =>
          html`<tr
            class="detail-external-wait__sub detail-external-wait__omitted"
          >
            <td colspan="8">
              <span class="detail-external-wait__branch" aria-hidden="true"
                >${branch}</span
              >&nbsp;완료 중 ${table.omitted}개는 목록에서 생략
            </td>
          </tr>`
      );
    }
    return html`${lines.map((line, index) =>
      line(index === lines.length - 1 ? '└' : '├')
    )}`;
  }

  /**
   * @param {import('../worker/wait-vocabulary.js').SpawnedCell} cell
   * @param {string} branch
   */
  function spawnedCellRow(cell, branch) {
    return html`<tr
      class="detail-external-wait__sub"
      data-spawned-group=${cell.group}
    >
      <td title=${ifDefined(cell.title || undefined)}>
        <span class="detail-external-wait__branch" aria-hidden="true"
          >${branch}</span
        >&nbsp;${cell.name || cell.id}
      </td>
      <td>${cell.state}</td>
      <td>${cell.elapsed}</td>
      <td>${cell.resources}</td>
      <td>${cell.id}</td>
      <td>${cell.exit}</td>
      <td></td>
      <td></td>
    </tr>`;
  }

  /**
   * The lines under the job table (UI-qbgj §3.6): the capacity lines of every
   * pending Slurm job — prefixed with the job number when the record has more
   * than one job — and the cancel-unconfirmed line of a takeover's local run.
   *
   * @param {import('../../protocol.js').ExternalWaitObservation} record
   * @returns {import('../worker/wait-vocabulary.js').ExternalJobNote[]}
   */
  function externalDetailNotes(record) {
    const several = record.jobs.length > 1;
    return record.jobs.flatMap((job) => {
      const capacity = externalJobCapacityLines(job, {
        now: Date.now(),
        read_time: true
      }).map((text, index) => ({
        text: several && index === 0 ? `${job.job_id} · ${text}` : text,
        tone: /** @type {const} */ ('muted')
      }));
      const cancel = externalCancelUnconfirmedLine(job);
      return cancel
        ? [...capacity, { text: cancel, tone: /** @type {const} */ ('warn') }]
        : capacity;
    });
  }

  /** Render expected-path observations on the consumer issue. */
  function externalJobsTemplate() {
    const root_dir = options.getWorkspacePath?.() || '';
    const workspace = (pipelineStore?.get() || []).find(
      (/** @type {Record<string, any>} */ entry) => entry.root_dir === root_dir
    );
    const record = (
      queueStore?.get()?.external_waits ??
      workspace?.external_waits ??
      []
    ).find(
      (
        /** @type {import('../../protocol.js').ExternalWaitObservation} */ row
      ) =>
        row.root_dir === root_dir &&
        row.bead_id === current_id &&
        ['hold', 'detached', 'completing'].includes(row.stage)
    );
    if (!record || !record.jobs.length) {
      return '';
    }
    const reason = currentWaitReasons().find(
      (entry) =>
        entry.kind === 'external_job' && entry.subject.bead_id === current_id
    );
    const labels = Array.isArray(current?.labels) ? current.labels : [];
    const lines = waitReasonLines(reason, {
      surface: 'detail',
      external_wait: record,
      session_preferred: labels.includes('session-preferred'),
      interactive_sessions: /** @type {any} */ (currentConversations())
    });
    return html`<section class="detail-external-wait">
      <div class="detail-section-label">외부 작업</div>
      ${lines.badge}${lines.body}
      <table class="detail-external-wait__jobs">
        <thead>
          <tr>
            <th>이름</th>
            <th>상태</th>
            <th>경과 / 제한</th>
            <th>자원</th>
            <th>번호</th>
            <th>exit</th>
            <th>expected 경로별 결과</th>
            <th>로그</th>
          </tr>
        </thead>
        <tbody>
          ${record.jobs.map(
            (
              /** @type {import('../../protocol.js').ExternalWaitObservation['jobs'][number]} */ job
            ) => {
              const local_run = job.adapter === 'sjob_local';
              const display =
                job.adapter === 'slurm' || local_run
                  ? externalJobDisplayName(job)
                  : { name: '', detail: '' };
              const number = String(
                job.job_id ?? (local_run ? job.local_id : job.pid) ?? ''
              );
              // 바로 실행으로 옮긴 잡은 번호 칸에 출처를, 자원 칸에 고른 자원을
              // 싣는다 (UI-qbgj §3.6).
              const number_cell =
                local_run && job.takeover_from?.job_id
                  ? `${number} · Slurm ${job.takeover_from.job_id}에서 전환`
                  : number;
              const resource_cell =
                local_run &&
                Number.isInteger(job.cpus) &&
                Number.isInteger(job.mem_gb)
                  ? `${job.cpus} CPU · ${job.mem_gb}G`
                  : '';
              const submitted = Date.parse(job.submitted_at);
              const end = job.terminal
                ? Date.parse(job.observed_at || '')
                : Date.now();
              return html`<tr class="detail-external-wait__job">
                  <td title=${ifDefined(display.detail || undefined)}>
                    ${[job.ssh_host, display.name || number]
                      .filter(Boolean)
                      .join(' ')}
                  </td>
                  <td>${job.state || ''}</td>
                  <td>${externalJobElapsed(submitted, end)}</td>
                  <td>${resource_cell}</td>
                  <td>${number_cell}</td>
                  <td>${job.terminal?.exit_code ?? ''}</td>
                  <td>
                    ${(job.terminal?.expected_results || []).map(
                      (result) =>
                        html`<div>
                          <code>${result.path}</code> ·
                          ${result.exists ? '존재' : '없음'}${result.size ===
                          null
                            ? ''
                            : ` · ${result.size} bytes`}
                          ${result.mtime === null
                            ? ''
                            : ` · mtime ${result.mtime}`}
                        </div>`
                    )}
                  </td>
                  <td>
                    ${job.log_path
                      ? html`<button
                          type="button"
                          class="op-btn detail-external-wait__log"
                          title="클릭하면 복사"
                          @click=${() => copyText(job.log_path)}
                        >
                          ${job.log_path}
                        </button>`
                      : ''}
                  </td>
                </tr>
                ${spawnedRowsTemplate(record.wait_id, number, job.spawned)}`;
            }
          )}
        </tbody>
      </table>
      ${externalJobNotesTemplate(
        externalDetailNotes(record)
      )}${externalWaitFeedbackTemplate(record)}
      ${lines.actions
        ? html`<div
            class="detail-external-wait__ops"
            @click=${onExternalWaitOp}
          >
            ${lines.actions}
          </div>`
        : ''}
      ${lines.times}
    </section>`;
  }

  /**
   * Material for the 선행 대기 참고 줄 (UI-cmx3 §7). 조건이 거짓이면 `null`이고 줄 자체가
   * 그려지지 않는다. 재료는 `queueStore` 스냅샷(`attempts`·`admission`·
   * `bead_blocked_by`)과 이슈 구독의 `dependencies` 간선뿐이라 새 조회가 없다.
   *
   * @param {any} data
   * @returns {{ t0: number|null, t1: number|null, elapsed_ms: number|null }|null}
   */
  function prerequisiteWaitRef(data) {
    if (!current_id) {
      return null;
    }
    const q = queueStore ? queueStore.get() : null;
    const attempts =
      q && q.attempts && typeof q.attempts === 'object' ? q.attempts : {};
    // 이미 재개된 일시정지는 현재 실행이 아니라 이력이다: 재개 attempt가
    // `resumed_from`으로 가리키는 부모는 `paused`로 보존되므로 (`active-attempts.js`와
    // 같은 규칙) 여기서 제외하지 않으면 옛 일시정지 하나가 참고 줄을 영구히 지운다.
    const resumed_from_ids = new Set(
      Object.values(attempts)
        .map((entry) => /** @type {any} */ (entry)?.resumed_from)
        .filter((attempt_id) => typeof attempt_id === 'string')
    );
    for (const entry of Object.values(attempts)) {
      const attempt = /** @type {any} */ (entry);
      if (
        attempt &&
        attempt.bead_id === current_id &&
        isImplementationAttempt(attempt) &&
        (attempt.status === 'running' ||
          (attempt.status === 'paused' &&
            !resumed_from_ids.has(attempt.attempt_id)))
      ) {
        return null;
      }
    }
    const latest = latestImplementationAttempts(attempts).get(current_id);
    const waiting =
      latest &&
      latest.status === 'waiting' &&
      latest.cause === 'prerequisite_unmet'
        ? latest
        : null;
    const admission_record =
      q && q.admission && typeof q.admission === 'object'
        ? q.admission[current_id]
        : null;
    const admission =
      admission_record && admission_record.reason === 'prerequisite_unmet'
        ? admission_record
        : null;
    if (!waiting && !admission) {
      return null;
    }
    const t0 = coerceTimestampMs(
      waiting ? waiting.finished_at : admission ? admission.at : null
    );
    /** @type {string[]} */
    const frozen = [];
    const raw_blockers = waiting
      ? waiting.cause_detail && Array.isArray(waiting.cause_detail.blockers)
        ? waiting.cause_detail.blockers
        : []
      : admission && Array.isArray(admission.blockers)
        ? admission.blockers
        : [];
    for (const blocker of raw_blockers) {
      const id = blocker && typeof blocker === 'object' ? blocker.id : blocker;
      if (typeof id === 'string' && id.length > 0) {
        frozen.push(id);
      }
    }
    // 해제 판정의 재료는 큐 스냅샷의 `bead_blocked_by`다. 키가 없으면 (재시작
    // 직후 등) 아무것도 해제됐다고 주장하지 않는다 (fail-quiet, §10).
    const blocked_map =
      q && q.bead_blocked_by && typeof q.bead_blocked_by === 'object'
        ? q.bead_blocked_by
        : null;
    /** @type {number|null} */
    let t1 = null;
    if (blocked_map && Object.hasOwn(blocked_map, current_id)) {
      const open = Array.isArray(blocked_map[current_id])
        ? blocked_map[current_id]
        : [];
      const deps = Array.isArray(data.dependencies) ? data.dependencies : [];
      for (const edge of deps) {
        const id = edgeId(edge);
        if (
          edgeType(edge) !== 'blocks' ||
          !frozen.includes(id) ||
          open.includes(id)
        ) {
          continue;
        }
        const closed_at = coerceTimestampMs(
          edge && typeof edge === 'object' ? edge.closed_at : null
        );
        if (closed_at !== null && (t1 === null || closed_at > t1)) {
          t1 = closed_at;
        }
      }
    }
    const since = t1 ?? t0;
    const elapsed_ms = since === null ? null : Math.max(0, Date.now() - since);
    if (t0 === null && t1 === null) {
      return null;
    }
    return { t0, t1, elapsed_ms };
  }

  /**
   * One reference line under the dependency chips — 재료가 없는 조각은 빼고
   * (fail-quiet), 판정 글리프·색·임계·툴팁·클릭은 없다 (UI-cmx3 §7).
   *
   * @param {any} data
   */
  function prerequisiteRefTemplate(data) {
    const ref = prerequisiteWaitRef(data);
    if (!ref) {
      return '';
    }
    /** @type {string[]} */
    const parts = [];
    if (ref.t0 !== null) {
      parts.push(`선행 대기 시작 ${formatTimestampLocal(ref.t0)}`);
    }
    if (ref.t1 !== null) {
      parts.push(`해제 ${formatTimestampLocal(ref.t1)}`);
    }
    if (ref.elapsed_ms !== null) {
      parts.push(
        ref.t1 !== null
          ? `해제 후 ${formatElapsed(ref.elapsed_ms)}`
          : `${formatElapsed(ref.elapsed_ms)} 경과`
      );
    }
    if (parts.length === 0) {
      return '';
    }
    return html`<div class="detail-dep__ref">${parts.join(' · ')}</div>`;
  }

  /**
   * The 의존성 절 (UI-lx45 §4). 선행(`dependencies` 중 `blocks`)·후행
   * (`dependents` 중 `blocks`)·나머지(`dependencies` 중 그 외)를 한 절에 두고,
   * 종류는 글리프(UI-8x90 §3)와 색 티어로 구분한다. 편집은 선행 한 방향뿐이다.
   *
   * @param {any} data
   */
  function depsTemplate(data) {
    const wait_reasons = currentWaitReasons().filter(
      (reason) => reason.subject.bead_id === current_id
    );
    const deps = Array.isArray(data.dependencies) ? data.dependencies : [];
    const dependents = Array.isArray(data.dependents) ? data.dependents : [];
    /** @type {Array<{ id: string, label: string, kind: 'pred'|'succ'|'other', title: string|undefined }>} */
    const chips = [];
    for (const edge of deps) {
      const id = edgeId(edge);
      if (id.length > 0 && edgeType(edge) === 'blocks') {
        chips.push({
          id,
          label: `⛓ ${id}`,
          kind: 'pred',
          title: depTitle('막는', edge)
        });
      }
    }
    // 역방향 관계 중 `blocks`만 싣는다 (§4.1): 나머지는 같은 간선이
    // `dependencies` 쪽에도 있어 중복되고, 역방향 말머리가 정의돼 있지 않다.
    for (const edge of dependents) {
      const id = edgeId(edge);
      if (id.length > 0 && edgeType(edge) === 'blocks') {
        chips.push({
          id,
          label: `→ ${id}`,
          kind: 'succ',
          title: depTitle('막히는', edge)
        });
      }
    }
    for (const edge of deps) {
      const id = edgeId(edge);
      const type = edgeType(edge);
      if (id.length > 0 && type !== 'blocks') {
        const grammar = otherEdgeGrammar(type);
        chips.push({
          id,
          label: `${grammar.glyph}${id}`,
          kind: 'other',
          title: depTitle(grammar.relation, edge)
        });
      }
    }

    const model = candidateModel();
    /** @type {Map<string, string>} */
    const root_by_id = new Map();
    if (model) {
      for (const issue of model.issues) {
        if (!root_by_id.has(issue.bead_id)) {
          root_by_id.set(issue.bead_id, issue.root_dir);
        }
      }
    }
    const shown =
      model && current_id
        ? filterDepCandidates(depCandidatesOf(current_id, model), dep_query)
        : [];
    const direct_id = directDepId(
      shown,
      chips.filter((chip) => chip.kind === 'pred').map((chip) => chip.id)
    );
    return html`
      <div class="detail-section-label">의존성</div>
      ${chips.length === 0
        ? html`<div class="detail-empty">의존성 없음</div>`
        : html`<div class="detail-deps">
            ${chips.map(
              (chip) =>
                html`${depChipTemplate(chip, root_by_id)}${chip.kind === 'pred'
                  ? wait_reasons
                      .filter((reason) =>
                        reason.targets.some((target) => target.id === chip.id)
                      )
                      .map(
                        (reason) =>
                          html`<span class="detail-dep__wait"
                            >${waitReasonLines(reason).badge}${reason.headline
                              ? html`<span>${reason.headline}</span>`
                              : ''}</span
                          >`
                      )
                  : ''}`
            )}
          </div>`}
      ${prerequisiteRefTemplate(data)}
      ${model === null
        ? html`<div class="detail-empty">후보를 불러올 수 없음</div>`
        : depAddTemplate(shown, direct_id)}
    `;
  }

  /**
   * @param {any} data
   */
  function workflowTemplate(data) {
    const md = data.metadata || {};
    const wf = data.workflow || {};
    const stages = wf.stages || {};
    const specStale = stages.spec && stages.spec.stale;
    const implStale = stages.impl && stages.impl.stale;
    // 접미는 판정이 `stale`이라고 말할 때만 붙는다. `unknown`은 투영을 못 읽어
    // 판정 자체가 없다는 뜻이므로 아무 주장도 하지 않는다 (UI-r7or §5.5).
    const quick_fix_stale = wf.quick_fix_review?.state === 'stale';
    const plan = stages.plan || null;
    // Derived route remains available for workflow layout, but display names
    // the missing metadata pin instead of exposing the fallback value.
    const route_derived = wf.route_source === 'derived';
    const route_label = wf.route || md.route || '—';
    // 나열 형식 계획은 `{ units }`로 정규화돼 온다 (UI-ruwu §5): kind 한 줄 대신
    // `P<a>:<kind>; ...`와 main unit별 사유 줄을 같은 키로 보인다.
    /** @type {Array<{ unit: string, kind: string, reason: string|null }>|null} */
    const planned_execution_units = Array.isArray(wf.planned_execution?.units)
      ? wf.planned_execution.units
      : null;
    const planned_execution_reason = planned_execution_units
      ? planned_execution_units
          .filter((entry) => entry.kind === 'main')
          .map((entry) => `${entry.unit}:${entry.reason}`)
          .join('; ')
      : wf.planned_execution?.kind === 'main'
        ? wf.planned_execution.reason
        : '';
    return html`
      <div class="detail-section-label">워크플로우</div>
      <div class="detail-kv">
        <span class="detail-kv__k">route</span>
        <span
          class="detail-kv__v${route_derived ? ' detail-kv__v--derived' : ''}"
          title=${route_derived ? 'route 미핀 (metadata unset)' : 'route'}
          >${route_derived ? 'unset' : route_label}</span
        >
      </div>
      ${wf.route !== 'quick_fix' || Object.hasOwn(md, 'spec_review')
        ? html`<div class="detail-kv">
            <span class="detail-kv__k">spec_review</span>
            <span class="detail-kv__v"
              >${stages.spec?.receipt || md.spec_review || '없음'}${specStale
                ? ' · stale'
                : ''}</span
            >
          </div>`
        : ''}
      ${wf.route === 'full_plan' || plan
        ? html`<div class="detail-kv">
              <span class="detail-kv__k">plan_review</span>
              <span class="detail-kv__v"
                >${plan?.receipt || '없음'}${plan?.review_state === 'incomplete'
                  ? ' · 불완전(앵커 불일치)'
                  : ''}</span
              >
            </div>
            <div class="detail-kv">
              <span class="detail-kv__k">plan_approval</span>
              <span class="detail-kv__v"
                >${plan?.approval_receipt || '없음'}${plan?.approval_state ===
                'stale'
                  ? ' · stale'
                  : plan?.approval_state === 'unknown'
                    ? ' · unknown'
                    : ''}</span
              >
            </div>`
        : ''}
      ${wf.route !== 'quick_fix' || Object.hasOwn(md, 'impl_review')
        ? html`<div class="detail-kv">
            <span class="detail-kv__k">impl_review</span>
            <span class="detail-kv__v"
              >${md.impl_review || '없음'}${implStale ? ' · stale' : ''}</span
            >
          </div>`
        : ''}
      ${wf.resolver
        ? html`<div class="detail-kv">
            <span class="detail-kv__k">↳ 충돌 해소</span>
            <span
              class="detail-kv__v detail-kv__v--resolver detail-kv__v--wrap"
              title=${`resolver-self:${wf.resolver.attempt} · ${wf.resolver.prior_sha} → ${wf.resolver.sha}`}
              >${`${wf.resolver.prior_sha.slice(0, 7)} → ${wf.resolver.sha.slice(0, 7)}`}</span
            >
          </div>`
        : ''}
      ${wf.route === 'quick_fix' || Object.hasOwn(md, 'quick_fix_review')
        ? html`<div class="detail-kv">
            <span class="detail-kv__k">quick_fix_review</span>
            <span class="detail-kv__v"
              >${md.quick_fix_review || '없음'}${quick_fix_stale
                ? ' · stale'
                : ''}</span
            >
          </div>`
        : ''}
      ${wf.planned_execution
        ? html`<div class="detail-kv">
              <span class="detail-kv__k">planned_execution</span>
              <span class="detail-kv__v"
                >${planned_execution_units
                  ? planned_execution_units
                      .map((entry) => `${entry.unit}:${entry.kind}`)
                      .join('; ')
                  : wf.planned_execution.kind}</span
              >
            </div>
            ${planned_execution_reason
              ? html`<div class="detail-kv">
                  <span class="detail-kv__k">planned_execution_reason</span>
                  <span class="detail-kv__v detail-kv__v--wrap"
                    >${planned_execution_reason}</span
                  >
                </div>`
              : ''}`
        : ''}
      ${wf.exec_receipt
        ? html`<div class="detail-kv">
            <span class="detail-kv__k">exec_receipt</span>
            <span class="detail-kv__v detail-kv__v--wrap"
              >${formatExecReceipt(wf.exec_receipt)}</span
            >
          </div>`
        : ''}
      ${wf.impl_entry
        ? html`<div class="detail-kv">
            <span class="detail-kv__k">impl_entry</span>
            <span class="detail-kv__v"
              >${`${wf.impl_entry.actor}@${wf.impl_entry.sha}`}</span
            >
          </div>`
        : ''}
      ${md.pr_url
        ? html`<div class="detail-kv">
            <span class="detail-kv__k">pr_url</span>
            <span class="detail-kv__v detail-kv__v--wrap">${md.pr_url}</span>
          </div>`
        : ''}
    `;
  }

  /**
   * Workflow metadata enum keys editable from the panel (§6). Empty = unset
   * (the key is removed; route falls back to derivation at resolution time).
   * merge_policy/drift_policy는 축 폐기(worker-phase2 §2) — 모든 세션이
   * PR-stop이므로 더 이상 편집 대상이 아니다.
   */
  /** @type {Record<'route', string[]>} */
  const WORKFLOW_META_OPTIONS = {
    route: ['quick_fix', 'spec_backed', 'full_plan']
  };

  /**
   * @param {'route'} key
   * @param {Event} ev
   */
  async function onWorkflowMetaChange(key, ev) {
    const value = /** @type {HTMLSelectElement} */ (ev.target).value;
    if (
      key === 'route' &&
      current &&
      current.metadata &&
      current.metadata.route === 'full_plan' &&
      value !== 'full_plan'
    ) {
      // 저장된 plan 포기·마커 정리는 세션 계약 소유 — UI는 metadata만 바꾼다.
      const proceed = window.confirm(
        `full_plan → ${value || '(미설정)'} 전환: 저장된 plan 승인은 포기되며, plan 파일·마커 정리는 세션 계약이 수행합니다. 계속할까요?`
      );
      if (!proceed) {
        doRender();
        return;
      }
    }
    await sendMutation(
      'update-workflow-meta',
      { id: current_id, key, value },
      '워크플로우 메타 변경 실패'
    );
    doRender();
  }

  /**
   * Editable workflow metadata selects (route).
   *
   * @param {any} data
   */
  function workflowMetaTemplate(data) {
    const md = data.metadata || {};
    /**
     * @param {'route'} key
     * @param {string} unset_label
     */
    const row = (key, unset_label) => {
      const opts = WORKFLOW_META_OPTIONS[key];
      const value = typeof md[key] === 'string' ? md[key] : '';
      return html`<div class="detail-kv">
        <span class="detail-kv__k">${key}</span>
        <select
          class="ui-select ui-select--bare detail-kv__v detail-kv__v--sel"
          aria-label=${key}
          data-edit=${`wfmeta-${key}`}
          @change=${(/** @type {Event} */ ev) => onWorkflowMetaChange(key, ev)}
        >
          <option value="" ?selected=${!opts.includes(value)}>
            ${unset_label}
          </option>
          ${opts.map(
            (o) =>
              html`<option value=${o} ?selected=${value === o}>${o}</option>`
          )}
        </select>
      </div>`;
    };
    return html` ${row('route', '(unset)')} `;
  }

  /**
   * @param {string} title
   * @param {import('../../utils/token-usage.js').UsageProjection|null} total_usage
   */
  function titleTemplate(title, total_usage) {
    if (editing_title) {
      return html`
        <div class="detail-edit">
          <input
            class="ui-input detail-edit__input"
            data-edit="title"
            aria-label="제목 편집"
            .value=${title_draft}
            @input=${onTitleInput}
            @keydown=${(/** @type {KeyboardEvent} */ ev) =>
              onEditorKeydown(ev, saveTitle, cancelTitle, false)}
          />
          <div class="detail-edit__actions">
            <button
              type="button"
              class="op-btn detail-edit__save"
              data-edit="title-save"
              @click=${saveTitle}
            >
              저장
            </button>
            <button
              type="button"
              class="op-btn detail-edit__cancel"
              data-edit="title-cancel"
              @click=${cancelTitle}
            >
              취소
            </button>
          </div>
        </div>
      `;
    }
    return html`
      <div class="detail-title-row">
        <h2 class="detail-overlay__title">${title}</h2>
        ${providerUsageBadges(total_usage).map(
          (badge) =>
            html`<span class="detail-usage-total" title=${badge.tooltip}
              >${badge.label}</span
            >`
        )}
        <button
          type="button"
          class="op-btn op-btn--icon op-btn--ghost detail-edit-btn"
          data-edit="title"
          aria-label="제목 편집"
          @click=${startEditTitle}
        >
          ✎
        </button>
      </div>
    `;
  }

  /**
   * Read-only created/updated rows (UX v3 spec §1): local-timezone absolute
   * times via the shared `formatTimestampLocal` helper.
   *
   * @param {{ created_at?: number | string, updated_at?: number | string }} data
   */
  function timesTemplate(data) {
    const created = formatTimestampLocal(data.created_at);
    const updated = formatTimestampLocal(data.updated_at);
    if (!created && !updated) {
      return html``;
    }
    return html`
      ${created
        ? html`<div class="detail-kv">
            <span class="detail-kv__k">생성</span>
            <span class="detail-kv__v detail-kv__v--time">${created}</span>
          </div>`
        : ''}
      ${updated
        ? html`<div class="detail-kv">
            <span class="detail-kv__k">수정</span>
            <span class="detail-kv__v detail-kv__v--time">${updated}</span>
          </div>`
        : ''}
    `;
  }

  /**
   * @param {string} status
   * @param {number | ''} priority_val
   * @param {unknown} pr_url
   */
  function propsTemplate(status, priority_val, pr_url) {
    const deferred = status === 'deferred';
    const status_select = html`<select
      class="ui-select ui-select--bare detail-kv__v detail-kv__v--sel"
      aria-label="status"
      data-edit="status"
      ?disabled=${defer_pending !== null}
      @change=${onStatusChange}
    >
      ${statusOptionsFor(status, pr_url).map(
        (s) => html`<option value=${s} ?selected=${s === status}>${s}</option>`
      )}
    </select>`;
    return html`
      <div class="detail-section-label">속성 (수정 가능)</div>
      <div class="detail-kv">
        <span class="detail-kv__k">status</span>
        ${deferred
          ? html`<span class="detail-kv__vgroup"
              >${status_select}<span
                class="detail-kv__note detail-kv__defer-note"
                >${DEFER_STATUS_NOTE}</span
              ></span
            >`
          : status_select}
      </div>
      <div class="detail-kv">
        <span class="detail-kv__k">priority</span>
        <select
          class="ui-select ui-select--bare detail-kv__v"
          aria-label="priority"
          data-edit="priority"
          @change=${onPriorityChange}
        >
          ${PRIORITY_OPTIONS.map(
            (p) =>
              html`<option value=${String(p)} ?selected=${p === priority_val}>
                P${p}
              </option>`
          )}
        </select>
      </div>
    `;
  }

  /**
   * @param {string} description
   */
  function descTemplate(description) {
    return html`
      <div class="detail-title-row">
        <div class="detail-overlay__section-label">설명</div>
        ${editing_desc
          ? ''
          : html`<button
              type="button"
              class="op-btn op-btn--icon op-btn--ghost detail-edit-btn"
              data-edit="description"
              aria-label="설명 편집"
              @click=${startEditDesc}
            >
              ✎
            </button>`}
      </div>
      ${editing_desc
        ? html`<div class="detail-edit">
            <textarea
              class="detail-edit__textarea"
              data-edit="description"
              aria-label="설명 편집"
              rows="6"
              .value=${desc_draft}
              @input=${onDescInput}
              @keydown=${(/** @type {KeyboardEvent} */ ev) =>
                onEditorKeydown(ev, saveDesc, cancelDesc, true)}
            ></textarea>
            <div class="detail-edit__actions">
              <button
                type="button"
                class="op-btn detail-edit__save"
                data-edit="description-save"
                @click=${saveDesc}
              >
                저장
              </button>
              <button
                type="button"
                class="op-btn detail-edit__cancel"
                data-edit="description-cancel"
                @click=${cancelDesc}
              >
                취소
              </button>
            </div>
          </div>`
        : html`<div class="detail-overlay__desc">
            ${description || '(설명 없음)'}
          </div>`}
    `;
  }

  /**
   * Read-only notes block (UI-yp64 §4). notes is where the gate receipt
   * lineage and REVISE findings live, so a parked bead's card click has to end
   * somewhere that actually shows them. Read-only on purpose: `bd`'s `--notes`
   * replaces rather than appends, so an editor here is an overwrite accident.
   * Absent/blank notes render nothing at all (fail-quiet).
   *
   * @param {any} data
   */
  function notesTemplate(data) {
    const notes = typeof data.notes === 'string' ? data.notes : '';
    if (notes.trim().length === 0) {
      return html``;
    }
    return html`
      <div class="detail-overlay__section-label">노트</div>
      <div class="detail-overlay__notes">${notes}</div>
    `;
  }

  /**
   * @param {any} data
   */
  function labelsTemplate(data) {
    const labels = Array.isArray(data.labels) ? data.labels : [];
    return html`
      <div class="detail-section-label">라벨</div>
      <div class="detail-labels">
        ${labels.map(
          (/** @type {string} */ label) =>
            html`<span class="ui-chip detail-label-chip"
              >${label}<button
                type="button"
                class="detail-label-chip__x"
                data-label=${label}
                aria-label=${'라벨 제거: ' + label}
                @click=${() => removeLabel(label)}
              >
                ×
              </button></span
            >`
        )}
        <span class="detail-label-add">
          <input
            class="ui-input detail-label-add__input"
            aria-label="라벨 추가"
            placeholder="라벨 추가"
            .value=${label_draft}
            @input=${onLabelInput}
            @keydown=${onLabelKeydown}
          />
          <button
            type="button"
            class="op-btn detail-label-add__btn"
            @click=${addLabel}
          >
            추가
          </button>
        </span>
      </div>
    `;
  }

  function template() {
    if (!current_id) {
      return html``;
    }
    const data = current || {};
    const id = String(data.id || current_id);
    const title = data.title || '(제목 없음)';
    const total_usage = totalUsageForBead();
    const status = data.status || 'open';
    /** @type {number | ''} */
    const priority_val =
      typeof data.priority === 'number'
        ? Math.max(0, Math.min(4, data.priority))
        : '';
    const description = data.description || '';
    // 대기 배치 (§6.2·§6.3): 큐 스냅샷이 없으면(워커 큐를 구독하지 않는 화면)
    // 그리지 않고, 닫힌 bead에도 그리지 않는다 — 넣을 자리가 없는 처분이다.
    const queue_snapshot = queueStore ? queueStore.get() : null;
    const placement =
      queue_snapshot && status !== 'closed'
        ? candidatePlacement({ ...data, id }, queue_snapshot)
        : null;
    const place_lanes = queue_snapshot ? placeMenuLanes(queue_snapshot) : null;
    const effective = {
      ...data,
      metadata: { ...(data.metadata || {}), ...exec_local }
    };
    return html`
      <div class="detail-overlay" role="dialog" aria-modal="true">
        <div class="detail-overlay__backdrop" @click=${() => onClose()}></div>
        <div class="detail-overlay__panel">
          <div class="detail-overlay__bar">
            <button
              type="button"
              class="op-btn op-btn--ghost detail-overlay__id"
              title="ID 복사"
              @click=${onCopyId}
            >
              ${id}
            </button>
            ${placement
              ? html`<button
                  type="button"
                  class="op-btn op-btn--primary detail-overlay__place"
                  data-bead-id=${id}
                  ?disabled=${!placement.placeable}
                  title=${placementTitle(placement)}
                  @click=${() => onPlaceClick(id, place_lanes)}
                >
                  ↴ 대기로
                </button>`
              : ''}
            <button
              type="button"
              class="op-btn op-btn--icon op-btn--ghost detail-overlay__close"
              aria-label="닫기"
              @click=${() => onClose()}
            >
              ✕
            </button>
          </div>
          ${placement && place_menu_open && place_lanes
            ? html`<div
                class="place-menu detail-overlay__place-menu"
                @click=${(/** @type {Event} */ event) =>
                  onPlaceLaneClick(event, id)}
              >
                ${placeMenuList(place_lanes, id)}
                <button
                  type="button"
                  class="op-btn op-btn--icon worker-card__place-cancel"
                  data-bead-id=${id}
                  title="레인 선택 취소"
                  aria-label="레인 선택 취소"
                  @click=${() => {
                    place_menu_open = false;
                    doRender();
                  }}
                >
                  ✕
                </button>
              </div>`
            : ''}
          ${titleTemplate(title, total_usage)}
          ${summaryHeaderTemplate(effective, {
            planContext: planContextOf,
            onPopupClick: onSummaryClick,
            onChipToggle: (chip_key) =>
              chip_popover.toggle({ bead_id: id, chip_key }),
            isChipOpen: (chip_key) =>
              chip_popover.isOpen({ bead_id: id, chip_key }),
            // 바인딩된 칩은 카드와 같은 op를 부른다 (UI-wg68 §5.3).
            chipPresets: chipPresetContext(),
            onChipPresetToggle: (chip_key) => {
              void chip_preset_toggle.toggle(id, chip_key);
            }
          })}
          ${queueStore?.get()?.difficulty_supported
            ? html`<button
                type="button"
                class="op-btn"
                @click=${() =>
                  openDifficulty(transport, {
                    id,
                    root_dir: options.getWorkspacePath?.() || null
                  })}
              >
                난이도와 자동 배정 · JEV 재판정
              </button>`
            : ''}
          ${effectiveSettingsCardTemplate(
            {
              metadata: effective.metadata,
              route: effective.workflow?.route,
              review_selections: effective.workflow?.review_selections,
              controller_runtime: session_refs.find((entry) => entry.current)
                ?.provider,
              workspace_values: execDefaults(),
              catalog: runnerCatalog(),
              execution_defaults: executionDefaults(),
              disabled_models: disabledModelsOf(modelVisibilityStore),
              expanded: effective_expanded,
              presets: execPresetState()?.presets || [],
              presets_loaded: execPresetState() !== null,
              preset_id: selected_preset_id,
              controller_notice,
              controller_busy: controller_busy || applying_preset,
              preset_busy: applying_preset || controller_busy
            },
            {
              onToggle: (open) => {
                effective_expanded = open;
                doRender();
              },
              onControllerDiscard: discardControllerDraft,
              onEdit: (key, value) => {
                if (CONTROLLER_AXES.includes(key)) {
                  void onControllerChange(key, value ?? '');
                  return;
                }
                if (
                  key === 'impl_runtime' ||
                  key === 'impl_model' ||
                  key === 'impl_effort'
                ) {
                  fireAndForgetExec(onImplTargetChange(key, value ?? ''));
                  return;
                }
                fireAndForgetExec(onExecChange(key, value ?? ''));
              },
              onPresetSelect: (id) => {
                selected_preset_id = id;
                doRender();
              },
              onPresetApply: () => void applyImplPreset()
            }
          )}
          ${execAccountsTemplate({
            md: effective.metadata,
            worker_attempts,
            catalog: exec_account_catalog,
            workspace_defaults: workspace_accounts,
            handlers: {
              onExecChange: (
                /** @type {string} */ key,
                /** @type {string} */ value
              ) => fireAndForgetExec(onExecChange(key, value))
            }
          })}
          ${propsTemplate(status, priority_val, data.metadata?.pr_url)}
          ${timesTemplate(data)} ${descTemplate(description)}
          ${commentsTemplate(comments, comment_handlers, {
            expanded: comments_expanded,
            draft: comment_draft,
            sending: comment_sending,
            loading: comments_loading,
            error: comments_error
          })}
          ${notesTemplate(data)} ${labelsTemplate(data)}
          ${externalJobsTemplate()} ${depsTemplate(data)}
          ${workflowTemplate(data)} ${workflowMetaTemplate(data)}
          ${artifactsTemplate(data, artifact_handlers)}
          ${taskPromptTemplate(
            {
              expanded: prompt_expanded,
              loading: prompt_loading,
              error: prompt_error,
              data: prompt_data
            },
            { onToggle: toggleTaskPrompt }
          )}
          ${bead_detail?.get().loading
            ? html`<div class="ui-notice" role="status">
                세션과 워커 이력
                ${worker_timeline.length ? '갱신 중' : '불러오는 중…'}
              </div>`
            : ''}
          ${refs_loading || refs_failed
            ? html`<div class="ui-notice" role="status">
                ${refs_loading
                  ? '참조 세션 불러오는 중…'
                  : '참조 세션 조회 실패'}
                ${refs_failed
                  ? html`<button
                      type="button"
                      class="op-btn detail-history-read"
                      @click=${() => {
                        if (current_id && session_refs_loaded_for) {
                          void fetchSessionRefs(
                            current_id,
                            session_refs_loaded_for
                          );
                          doRender();
                        }
                      }}
                    >
                      다시 불러오기
                    </button>`
                  : ''}
              </div>`
            : ''}
          ${(refs_loading ||
            refs_failed ||
            bead_detail?.get().loading ||
            bead_detail?.get().failed) &&
          !attemptsForBead().length &&
          !session_refs.length
            ? ''
            : sessionHistoryTemplate(
                attemptsForBead(),
                session_handlers,
                {
                  total: total_usage,
                  expanded: usage_expanded,
                  catalog: runnerCatalog()
                },
                session_refs
              )}
          ${bead_detail?.get().attempts.cursor
            ? html`<button
                type="button"
                class="op-btn detail-history-read"
                ?disabled=${bead_detail.get().loading}
                @click=${() => bead_detail?.more('attempts')}
              >
                세션 이력 더 보기
              </button>`
            : ''}
          ${sharedConversationsTemplate()}
          ${workerTimelineTemplate(
            { events: worker_timeline, shown: worker_timeline_shown },
            { onMore: revealMoreWorkerTimeline }
          )}
          ${bead_detail?.get().events.cursor
            ? html`<button
                type="button"
                class="op-btn detail-history-read"
                ?disabled=${bead_detail.get().loading}
                @click=${() => bead_detail?.more('events')}
              >
                Worker 이력 더 보기
              </button>`
            : ''}
          ${bead_detail?.get().failed
            ? html`<button
                type="button"
                class="op-btn detail-history-read"
                @click=${() => bead_detail?.retry()}
              >
                이력 조회 재시도
              </button>`
            : ''}
        </div>
      </div>
    `;
  }

  function doRender() {
    render(template(), mount_element);
  }

  return {
    hasDraft: () =>
      !!(
        controller_notice ||
        controller_busy ||
        comment_draft ||
        label_draft ||
        (editing_title && title_draft !== (current?.title || '')) ||
        (editing_desc && desc_draft !== (current?.description || ''))
      ),
    /**
     * @param {string} id
     */
    load(id) {
      if (
        defer_pending &&
        (id !== current_id ||
          defer_pending.root_dir !== (options.getWorkspacePath?.() || ''))
      ) {
        dismissDeferDialog();
      }
      if (id !== current_id) {
        session_defaults = {};
        exec_local = {};
        controller_notice = '';
        controller_busy = false;
        place_menu_open = false;
        selected_preset_id = '';
        effective_expanded = false;
        resetEditors();
        resetComments();
        resetTaskPrompt();
        resetSessionRefs();
        resetWorkerTimeline();
        resetExecAccountCatalog();
      }
      current_id = id;
      current = null;
      if (!unsubscribe_candidates && options.subscribeCandidates) {
        unsubscribe_candidates = options.subscribeCandidates(() => {
          if (current_id) {
            doRender();
          }
        });
      }
      refreshFromStore();
      void loadSessionDefaults();
      if (exec_account_catalog_loaded_for !== id) {
        void loadExecAccountCatalog(id);
      }
    },
    clear() {
      dismissDeferDialog();
      current_id = null;
      defaults_request++;
      session_defaults = {};
      current = null;
      exec_local = {};
      controller_notice = '';
      controller_busy = false;
      place_menu_open = false;
      selected_preset_id = '';
      applying_preset = false;
      effective_expanded = false;
      resetEditors();
      resetComments();
      resetTaskPrompt();
      resetSessionRefs();
      resetWorkerTimeline();
      resetExecAccountCatalog();
      releaseCandidates();
      md_viewer.close();
      transcript_drawer.close();
      render(html``, mount_element);
    },
    destroy() {
      dismissDeferDialog();
      if (unsubscribe) {
        unsubscribe();
        unsubscribe = null;
      }
      if (unsubscribe_queue) {
        unsubscribe_queue();
        unsubscribe_queue = null;
      }
      if (unsubscribe_pipeline) {
        unsubscribe_pipeline();
        unsubscribe_pipeline = null;
      }
      if (unsubscribe_presets) {
        unsubscribe_presets();
        unsubscribe_presets = null;
      }
      if (unsubscribe_model_visibility) {
        unsubscribe_model_visibility();
        unsubscribe_model_visibility = null;
      }
      releaseCandidates();
      document.removeEventListener('keydown', onKeydown);
      chip_popover.detach();
      if (!injected_md_viewer) {
        md_viewer.destroy();
        if (mv_mount && mv_mount.parentNode) {
          mv_mount.parentNode.removeChild(mv_mount);
        }
      }
      transcript_drawer.destroy();
      if (sl_mount.parentNode) {
        sl_mount.parentNode.removeChild(sl_mount);
      }
      current_id = null;
      current = null;
      resetExecAccountCatalog();
      selected_preset_id = '';
      applying_preset = false;
      resetComments();
      resetTaskPrompt();
      resetSessionRefs();
      resetWorkerTimeline();
      render(html``, mount_element);
    }
  };
}
