/**
 * @import { MessageType } from './protocol.js'
 */
import { html, render } from 'lit-html';
import { createActionFeedback } from './data/action-feedback.js';
import {
  AUTO_POOL_SCHEMA,
  createAutoPoolStore,
  isAutoPoolSnapshot
} from './data/auto-pool-store.js';
import {
  createAutomationScheduleStore,
  isAutomationScheduleSnapshot
} from './data/automation-schedule-store.js';
import { createBeadDetailStore } from './data/bead-detail-store.js';
import {
  bindRecoveryStatus,
  createReadNotice,
  isReadRequest,
  timedRead
} from './data/channel-recovery.js';
import { closedRangeSince, normalizeDoneRange } from './data/closed-range.js';
import {
  createCodexCreditStore,
  isCodexCreditSnapshot
} from './data/codex-credit-store.js';
import { createDisplayPolicyStore } from './data/display-policy-store.js';
import { createExecPresetStore } from './data/exec-preset-store.js';
import {
  createExternalWaitSettingsStore,
  isExternalWaitSettingsSnapshot,
  takeoverRatioOf
} from './data/external-wait-settings-store.js';
import {
  createLimitPolicySettingsStore,
  isLimitPolicySnapshot,
  limitPolicyStateOf
} from './data/limit-policy-settings-store.js';
import { createLiveSessionLogs } from './data/live-session-logs.js';
import { createModelVisibilityStore } from './data/model-visibility-store.js';
import { createMonitorPipelineStore } from './data/monitor-pipeline-store.js';
import { createSubscriptionIssueStores } from './data/subscription-issue-stores.js';
import { createSubscriptionStore } from './data/subscriptions-store.js';
import {
  createTimingSettingsStore,
  isTimingSnapshot,
  queueGraceSecondsOf
} from './data/timing-settings-store.js';
import { createWorkerQueueStore } from './data/worker-queue-store.js';
import { createHashRouter } from './router.js';
import { createStore } from './state.js';
import { createActivityIndicator } from './utils/activity-indicator.js';
import { debug } from './utils/logging.js';
import { showToast } from './utils/toast.js';
import { ADR_SNAPSHOT_KEY, createAdrView } from './views/adr/index.js';
import { createCompareView } from './views/compare/index.js';
import { createDetailPanel } from './views/detail-panel/index.js';
import { createMdViewer } from './views/detail-panel/md-viewer.js';
import { createFatalErrorDialog } from './views/fatal-error-dialog.js';
import { createHelpDialog } from './views/help-dialog/index.js';
import { createMaintenanceView } from './views/maintenance/index.js';
import { depCandidateModel } from './views/monitor/dep-candidates.js';
import {
  MONITOR_PIPELINE_KEY,
  createMonitorView
} from './views/monitor/index.js';
import { createTopNav } from './views/nav.js';
import { createNewIssueDialog } from './views/new-issue-dialog.js';
import { createSettingsDialog } from './views/settings-dialog/index.js';
import { createSettingsTransport } from './views/settings-dialog/save-confirmation.js';
import { createUsageMeter } from './views/usage-meter.js';
import { createWorkerView } from './views/worker.js';
import { bindTakeoverRatioSource } from './views/worker/external-wait-takeover-dialog.js';
import { bindQueueGraceSource } from './views/worker/lane-model.js';
import { createLaunchRequests } from './views/worker/launch-feedback.js';
import { createWorkspacePicker } from './views/workspace-picker.js';
import { createWsClient } from './ws.js';

/**
 * Read the server-rendered bootstrap config. Label visibility is NOT part of
 * it — that policy is per-workspace and arrives over the `display-policy`
 * subscription instead.
 *
 * @returns {{ workspace_config: { default_workspace: string | null } }}
 */
export function readBootstrapConfig() {
  const bootstrap = /** @type {any} */ (window).__BDUI_BOOTSTRAP__;

  const default_workspace =
    typeof bootstrap?.workspace_config?.default_workspace === 'string' &&
    bootstrap.workspace_config.default_workspace.length > 0
      ? bootstrap.workspace_config.default_workspace
      : null;

  return {
    workspace_config: {
      default_workspace
    }
  };
}

/**
 * @param {{ setState: (patch: { config?: any }) => void }} store
 * @param {(message: string, details: unknown) => void} log_error
 * @returns {Promise<void>}
 */
export async function refreshConfigSnapshot(store, log_error) {
  try {
    const response = await fetch('/api/config');
    const config = await response.json();
    store.setState({ config });
  } catch (err) {
    log_error('config refresh failed', err);
  }
}

/**
 * Worker subscription keys (spec §5.1) and their bd list-adapter types. Since
 * the Board tab retired (UI-p7s2 §7) these are the repo's only issue lists: the
 * candidate lane reads ready/blocked, the running tiles' execution pins read
 * in-progress, the PR-wait rows' type/label/priority material reads resolved,
 * the completed lane reads closed, and the 보류 shelf reads deferred.
 *
 * @type {ReadonlyArray<[string, string]>}
 */
const WORKER_SUBS = [
  ['tab:worker:ready', 'ready-issues'],
  ['tab:worker:blocked', 'blocked-issues'],
  ['tab:worker:in-progress', 'in-progress-issues'],
  ['tab:worker:resolved', 'resolved-issues'],
  ['tab:worker:closed', 'closed-issues'],
  // 보류 선반의 재료 (UI-p7s2 §3.1). 이 구독의 유일한 소비자가 워커 탭이고,
  // 탭이 활성일 때만 사는 생명주기는 다른 다섯과 같다.
  ['tab:worker:deferred', 'deferred-issues']
];

/** Worker-owned client id for session-completed closed issues. */
const WORKER_CLOSED_CLIENT_ID = 'tab:worker:closed';
const WORKER_DONE_RANGE_KEY = 'bdui.worker.done-range';

/**
 * Client id of the monitor tab's aggregated pipeline subscription (UI-nprg).
 *
 * The monitor no longer reads the connection's `in_progress` issue list nor its
 * worker queue: it subscribes to ONE server-global aggregation covering every
 * visible workspace, so manual (non-worker) in_progress beads no longer appear
 * there — the tab answers "워커 파이프라인이 어디까지 갔는가", not "무엇이
 * in_progress인가".
 */
const MONITOR_PIPELINE_CLIENT_ID = MONITOR_PIPELINE_KEY;

/** Client id for the singleton per-workspace worker-queue subscription. */
const WORKER_QUEUE_CLIENT_ID = 'worker:queue';

/**
 * Client id for the singleton per-workspace display-policy subscription:
 * subscribed once at bootstrap, resubscribed only on a workspace switch or
 * reconnect.
 */
const DISPLAY_POLICY_CLIENT_ID = 'ui:display-policy';

/** Client id for the singleton server-global execution-preset subscription. */
const EXEC_PRESETS_CLIENT_ID = 'exec:presets';

/** Client id for the singleton server-global model-visibility subscription. */
const MODEL_VISIBILITY_CLIENT_ID = 'model-visibility';

/** Client id for the singleton server-global auto-pool subscription. */
const AUTO_POOL_CLIENT_ID = 'auto-pool';

/** Client id for the singleton server-global timing-settings subscription. */
const TIMING_SETTINGS_CLIENT_ID = 'timing-settings';

/** Client id for the singleton server-global limit-policy settings subscription. */
const LIMIT_POLICY_SETTINGS_CLIENT_ID = 'limit-policy-settings';

/** Client id for the singleton server-global external-wait settings subscription. */
const EXTERNAL_WAIT_SETTINGS_CLIENT_ID = 'external-wait-settings';

/** Client id for the singleton server-global Codex credit subscription. */
const CODEX_CREDITS_CLIENT_ID = 'codex-credits';

/** Client id for the singleton server-global automation schedule subscription. */
const AUTOMATION_SCHEDULE_CLIENT_ID = 'automation-schedule';

/**
 * Publish the sticky header's measured height as `--app-header-h`.
 *
 * The header wraps at narrow widths, so its height is not a constant; the CSS
 * fallback only covers the first frame before this observer attaches. Every
 * viewport-derived height in the stylesheet (`--lane-max-h`, the app shell's
 * minimum) subtracts this value, so a stale number shows up as a lane that
 * overshoots the fold or a scrollbar that never goes away.
 *
 * @param {HTMLElement|null} header_element
 * @returns {() => void} Detaches the observer.
 */
function trackHeaderHeight(header_element) {
  if (!header_element) {
    return () => {};
  }

  /**
   * @param {number} height
   */
  function publish(height) {
    document.documentElement.style.setProperty(
      '--app-header-h',
      `${Math.round(height)}px`
    );
  }

  publish(header_element.getBoundingClientRect().height);

  if (typeof ResizeObserver !== 'function') {
    return () => {};
  }

  const observer = new ResizeObserver((entries) => {
    for (const entry of entries) {
      publish(entry.contentRect.height + measureVerticalEdges(header_element));
    }
  });
  observer.observe(header_element);

  return () => observer.disconnect();
}

/**
 * Border + padding the `contentRect` of a `ResizeObserver` entry leaves out.
 *
 * @param {HTMLElement} element
 */
function measureVerticalEdges(element) {
  const style = getComputedStyle(element);
  const parts = [
    style.paddingTop,
    style.paddingBottom,
    style.borderTopWidth,
    style.borderBottomWidth
  ];

  return parts.reduce((sum, part) => sum + (parseFloat(part) || 0), 0);
}

/**
 * A minimal replace-only store for the ADR snapshot. The payload has no partial
 * patches (`app/protocol.md`), so there is nothing for a dedicated data module
 * to reconcile — subscribers just re-render the last push.
 *
 * @returns {{ get: () => ({ workspaces: any[] }|null), set: (value: { workspaces: any[] }) => void, subscribe: (fn: () => void) => () => void }}
 */
function createAdrStore() {
  /** @type {{ workspaces: any[] }|null} */
  let value = null;
  /** @type {Set<() => void>} */
  const listeners = new Set();
  return {
    get: () => value,
    set(next) {
      value = next;
      for (const fn of listeners) {
        try {
          fn();
        } catch {
          // a broken subscriber must not stop the others
        }
      }
    },
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    }
  };
}

/**
 * Bootstrap the control-tower shell (Worker / Monitor / 비교 / ADR) with a
 * shared detail overlay.
 *
 * @param {HTMLElement} root_element - The container element to render into.
 * @param {{
 *   client: ReturnType<typeof createWsClient>,
 *   work: ReturnType<typeof import('./next/work-mode.js').createWorkMode>,
 *   gotoIssue: (id: string) => void,
 *   requestWorkspace: (id: string) => void,
 *   closeIssue: () => boolean,
 *   ready: (getState: () => import('./state.js').AppState, selectIssue: (id: string) => void, change: (root: string) => Promise<boolean>) => void
 * }} [preview]
 */
export function bootstrap(root_element, preview) {
  const log = debug('main');
  log('bootstrap start');

  trackHeaderHeight(
    /** @type {HTMLElement|null} */ (document.querySelector('.app-header'))
  );

  // Render route shells (nav + workspace picker live in the header).
  const shell = html`
    <section id="worker-root" class="route worker"></section>
    <section id="monitor-root" class="route monitor" hidden></section>
    <section id="compare-root" class="route compare" hidden></section>
    <section id="maintenance-root" class="route maintenance" hidden></section>
    <section id="adr-root" class="route adr" hidden></section>
    <section id="detail-panel" class="route detail" hidden></section>
  `;
  render(shell, root_element);

  /** @type {HTMLElement|null} */
  const global_nav_mount = document.getElementById('global-nav');
  /** @type {HTMLElement|null} */
  const repo_nav_mount = document.getElementById('top-nav');
  /** @type {HTMLElement|null} */
  const repo_scope_mount = document.getElementById('repo-scope');
  /** @type {HTMLElement|null} */
  const usage_mount = document.getElementById('usage-meter');
  /** @type {HTMLElement|null} */
  const worker_root = document.getElementById('worker-root');
  /** @type {HTMLElement|null} */
  const monitor_root = document.getElementById('monitor-root');
  /** @type {HTMLElement|null} */
  const compare_root = document.getElementById('compare-root');
  /** @type {HTMLElement|null} */
  const maintenance_root = document.getElementById('maintenance-root');
  /** @type {HTMLElement|null} */
  const adr_root = document.getElementById('adr-root');
  /** @type {HTMLElement|null} */
  const detail_mount = document.getElementById('detail-panel');

  /** @type {(() => void)|undefined} */
  let onAccountChange;
  /** @type {ReturnType<typeof createUsageMeter>|null} */
  let usage_meter = null;
  root_element.addEventListener('claude-relogin-guide', (event) => {
    const account_key = /** @type {CustomEvent<unknown>} */ (event).detail;
    if (typeof account_key === 'string') {
      void usage_meter?.focusClaudeRelogin(account_key);
    }
  });

  if (
    worker_root &&
    monitor_root &&
    compare_root &&
    maintenance_root &&
    adr_root &&
    detail_mount
  ) {
    /** @type {HTMLElement|null} */
    const header_loading = document.getElementById('header-loading');
    const activity = createActivityIndicator(header_loading);
    const fatal_dialog = createFatalErrorDialog(root_element);

    /**
     * Show a blocking dialog when a backend command fails.
     *
     * @param {unknown} err
     * @param {string} context
     */
    function showFatalFromError(err, context) {
      /** @type {string} */
      let message = 'Request failed';
      /** @type {string} */
      let detail = '';

      if (err && typeof err === 'object') {
        const any = /** @type {{ message?: unknown, details?: unknown }} */ (
          err
        );
        if (typeof any.message === 'string' && any.message.length > 0) {
          message = any.message;
        }
        if (typeof any.details === 'string') {
          detail = any.details;
        } else if (any.details && typeof any.details === 'object') {
          try {
            detail = JSON.stringify(any.details, null, 2);
          } catch {
            detail = '';
          }
        }
      } else if (typeof err === 'string' && err.length > 0) {
        message = err;
      }

      const title =
        context && context.length > 0
          ? `Failed to load ${context}`
          : 'Request failed';

      fatal_dialog.open(title, message, detail);
    }

    const client = preview?.client ?? createWsClient();
    const connection_notice = document.createElement('span');
    connection_notice.className = 'ui-notice';
    connection_notice.hidden = true;
    connection_notice.setAttribute('role', 'status');
    header_loading?.after(connection_notice);
    if (client.getState?.() === 'connecting') {
      connection_notice.hidden = false;
      connection_notice.textContent = '서버 연결 중…';
    }

    let restoring = false;
    let owner_generation = 0;
    const tracked_send = activity.wrapSend((type, payload) => {
      if (isReadRequest(type)) {
        return client.send(type, payload);
      }
      if (restoring) {
        return Promise.reject(new Error('상태 갱신 중에는 변경할 수 없습니다'));
      }
      const owner = owner_generation;
      return client.send(type, payload).then((result) => {
        if (owner !== owner_generation) {
          throw new Error('저장소 또는 계정 변경 전의 응답입니다');
        }
        return result;
      });
    });
    const subscriptions = createSubscriptionStore(tracked_send);
    const sub_issue_stores = createSubscriptionIssueStores();
    const bead_detail_store = createBeadDetailStore((type, payload) =>
      tracked_send(/** @type {MessageType} */ (type), payload)
    );
    client.on('bead-detail-changed', bead_detail_store.invalidate);
    const worker_queue_store = createWorkerQueueStore();
    const monitor_pipeline_store = createMonitorPipelineStore();
    /** @type {Set<string>} */
    let pipeline_roots = new Set();
    const launches = createLaunchRequests(refreshActiveQueue);
    const feedback = createActionFeedback(
      () => store.getState().workspace.current?.path,
      refreshActiveQueue
    );
    const userSend = feedback.wrap((type, payload) =>
      tracked_send(/** @type {MessageType} */ (type), payload)
    );
    const worker_read = createReadNotice(worker_root, '워커 대기열', () => {
      clearWorkerQueueChannel();
      ensureWorkerQueueChannel(true);
    });
    const monitor_read = createReadNotice(monitor_root, '모니터', () => {
      clearMonitorPipelineChannel();
      ensureMonitorPipelineChannel(true);
    });
    const adr_read = createReadNotice(adr_root, '설계 결정', () => {
      clearAdrChannel();
      ensureAdrChannel(true);
    });
    /** @param {string} root */
    function refreshActiveQueue(root) {
      if (restoring || client.getState?.() !== 'open') {
        return false;
      }
      if (
        worker_queue_unsub &&
        root === store.getState().workspace.current?.path
      ) {
        clearWorkerQueueChannel();
        ensureWorkerQueueChannel(true);
        return true;
      }
      if (monitor_pipeline_unsub) {
        clearMonitorPipelineChannel();
        ensureMonitorPipelineChannel(true);
        return true;
      }
      return false;
    }
    bindRecoveryStatus(
      worker_root,
      '.worker-top, .worker-lanes-host',
      worker_queue_store
    );
    bindRecoveryStatus(monitor_root, '.mon', monitor_pipeline_store);
    const display_policy_store = createDisplayPolicyStore();
    const exec_preset_store = createExecPresetStore();
    const model_visibility_store = createModelVisibilityStore();
    const auto_pool_store = createAutoPoolStore();
    const timing_settings_store = createTimingSettingsStore();
    // Worker 탭의 유예 남은 초는 서버가 쓰는 값을 따른다 (UI-ny0h §3.5); 값이
    // 아직 없으면 lane-model의 20초 대체값이 남는다.
    bindQueueGraceSource(() => queueGraceSecondsOf(timing_settings_store));
    const external_wait_settings_store = createExternalWaitSettingsStore();
    // 한도 대응 전역 설정(UI-giog §4.2): 저장소 창·일괄 창도 적용 범위를 읽어
    // 행을 잠그므로 앱 시작 때 구독한다.
    const limit_policy_settings_store = createLimitPolicySettingsStore();
    // 사용량 카드의 ★와 머리 줄(UI-32oq §4.4)은 같은 설정 채널을 읽고 쓴다.
    function mountUsageMeter() {
      if (usage_mount && !usage_meter) {
        usage_meter = createUsageMeter(usage_mount, {
          onAccountChange: () => onAccountChange?.()
        });
        usage_meter.bindLimitPolicy({
          store: limit_policy_settings_store,
          transport: userSend
        });
      }
    }
    if (!preview) {
      mountUsageMeter();
    }
    const codex_credit_store = createCodexCreditStore();
    // 모니터 데크의 일회성 자동화 예약(UI-c4ic3). 서버 전역 한 건이다.
    const automation_schedule_store = createAutomationScheduleStore();
    // `▶ 바로 실행` 확인 창의 기본 자원 비율은 서버 전역 설정을 따른다
    // (UI-qbgj §3.6); 값이 아직 없으면 창이 80%로 읽는다.
    bindTakeoverRatioSource(() =>
      takeoverRatioOf(external_wait_settings_store)
    );
    const logs = createLiveSessionLogs({
      connectedRoot: () => store.getState().workspace.current?.path,
      queueFor: (root, monitor) =>
        monitor
          ? monitor_pipeline_store.get()?.find((row) => row.root_dir === root)
          : root === store.getState().workspace.current?.path
            ? worker_queue_store.get()
            : null,
      send: tracked_send
    });
    const session_log_store = logs.store;
    const adr_store = createAdrStore();

    client.on('impl-presets-snapshot', (payload) => {
      const snapshot = /** @type {any} */ (payload);
      if (
        snapshot &&
        typeof snapshot.revision === 'number' &&
        Array.isArray(snapshot.presets)
      ) {
        exec_preset_store.set({
          revision: snapshot.revision,
          presets: snapshot.presets,
          chip_bindings: snapshot.chip_bindings,
          ...(snapshot.assignment_version === 1
            ? { assignment_version: 1 }
            : {}),
          quick_fix_chip_bindings: snapshot.quick_fix_chip_bindings
        });
      }
    });

    // 활성 모델 채널(UI-ooc0 §3.3)의 push. 서버 전역이라 워크스페이스 전환에도
    // 비우지 않고, 스냅샷을 통째로 교체한다.
    client.on('model-visibility-snapshot', (payload) => {
      const snapshot = /** @type {any} */ (payload);
      if (
        snapshot &&
        typeof snapshot.revision === 'number' &&
        Array.isArray(snapshot.disabled_models) &&
        snapshot.runners &&
        typeof snapshot.runners === 'object'
      ) {
        model_visibility_store.set({
          revision: snapshot.revision,
          disabled_models: snapshot.disabled_models,
          runners: snapshot.runners
        });
      }
    });

    // auto 후보 채널(UI-1800)의 push. 서버 전역이라 워크스페이스 전환에도
    // 비우지 않고, 스냅샷을 통째로 교체한다.
    client.on('auto-pool-snapshot', (payload) => {
      if (isAutoPoolSnapshot(payload)) {
        auto_pool_store.set({
          schema: payload.schema,
          revision: payload.revision,
          runtimes: payload.runtimes,
          choices: payload.choices
        });
      }
    });

    // 타이밍 설정 채널(UI-ny0h §3.4)의 push. 서버 전역이라 워크스페이스 전환에도
    // 비우지 않고, 스냅샷을 통째로 교체한다.
    client.on('timing-settings-snapshot', (payload) => {
      if (isTimingSnapshot(payload)) {
        timing_settings_store.set({
          revision: payload.revision,
          values: payload.values,
          overrides: payload.overrides,
          fields: payload.fields
        });
      }
    });

    // 활성 계정 자동 전환 설정 채널(UI-giog §4.2, UI-32oq §4.1)의 push. 서버
    // 전역이라 워크스페이스 전환에도 비우지 않고, 스냅샷을 통째로 교체한다.
    client.on('limit-policy-settings-snapshot', (payload) => {
      if (isLimitPolicySnapshot(payload)) {
        limit_policy_settings_store.set(limitPolicyStateOf(payload));
      }
    });

    // 외부 작업 설정 채널(UI-qbgj §3.6)의 push. 서버 전역이라 워크스페이스
    // 전환에도 비우지 않고, 스냅샷을 통째로 교체한다.
    client.on('external-wait-settings-snapshot', (payload) => {
      if (isExternalWaitSettingsSnapshot(payload)) {
        external_wait_settings_store.set({
          revision: payload.revision,
          values: payload.values,
          overrides: payload.overrides,
          fields: payload.fields
        });
      }
    });

    // Codex 크레딧 채널(UI-9y1k §4.5)의 push. 서버 전역이라 워크스페이스
    // 전환에도 비우지 않고, 사용량 관측으로 오늘 소모가 바뀔 때도 온다.
    client.on('codex-credits-snapshot', (payload) => {
      if (isCodexCreditSnapshot(payload)) {
        codex_credit_store.set({
          revision: payload.revision,
          date: typeof payload.date === 'string' ? payload.date : '',
          default_daily_cap: payload.default_daily_cap,
          accounts: payload.accounts
        });
      }
    });

    // 자동화 예약 채널(UI-c4ic3)의 push. 서버 전역이라 워크스페이스 전환에도
    // 비우지 않고, 예약·취소·시각 도래·재시작의 놓친 켜기마다 온다.
    client.on('automation-schedule-snapshot', (payload) => {
      if (isAutomationScheduleSnapshot(payload)) {
        automation_schedule_store.set({
          on_at: payload.on_at,
          off_at: payload.off_at,
          missed_on_at: payload.missed_on_at
        });
      }
    });

    // ADR 채널(UI-8uz7 §6)의 push. 서버 전역이며 스냅샷을 통째로 교체한다.
    client.on('adr-snapshot', (payload) => {
      const p = /** @type {any} */ (payload);
      if (!p || !Array.isArray(p.workspaces)) {
        return;
      }
      adr_store.set({ workspaces: p.workspaces });
      adr_read.end();
    });

    // Route the aggregated monitor pipeline snapshot (UI-nprg) into its store.
    // No workspace guard, unlike the worker queue: this payload is deliberately
    // server-global and each entry names its own repo, so there is no "wrong
    // workspace" to drop.
    /** @param {boolean} patch */
    function adoptPipelineFeedback(patch) {
      const entries = monitor_pipeline_store.get() || [];
      const roots = new Set(entries.map((row) => row.root_dir));
      for (const root of pipeline_roots) {
        if (
          !roots.has(root) &&
          !(
            worker_queue_unsub &&
            root === store.getState().workspace.current?.path
          )
        ) {
          launches.snapshot(root, {}, patch);
        }
      }
      pipeline_roots = roots;
      for (const row of entries) {
        launches.snapshot(row.root_dir, row, patch);
        feedback.snapshot(row.root_dir, row, patch);
      }
    }
    client.on('monitor-pipeline-snapshot', (payload) => {
      const p = /** @type {any} */ (payload);
      if (!p || !Array.isArray(p.workspaces)) {
        return;
      }
      try {
        // `workspaces_state` (UI-qrfo §4) covers every visible repo including
        // the ones with an empty pipeline, so it is kept ALONGSIDE the heavy
        // array rather than derived from it. A server that omits it leaves the
        // store's empty default in place.
        monitor_pipeline_store.set(p.workspaces, p.workspaces_state, p.seq);
        monitor_read.end();
        adoptPipelineFeedback(false);
        monitor_pipeline_recovering = false;
        logs.refresh(true);
      } catch {
        // ignore
      }
    });

    client.on('monitor-pipeline-patch', (payload) => {
      const p = /** @type {any} */ (payload);
      if (!p || monitor_pipeline_recovering) {
        return;
      }
      if (monitor_pipeline_store.applyPatch(p)) {
        adoptPipelineFeedback(true);
        logs.refresh(true);
      } else {
        log('monitor-pipeline patch sequence mismatch; resubscribing');
        clearMonitorPipelineChannel();
        monitor_pipeline_recovering = true;
        ensureMonitorPipelineChannel(true);
      }
    });

    // Route label/metadata display-policy snapshots into the client-side policy
    // store read by the worker cards, the label filter, and the settings panel.
    client.on('display-policy-snapshot', (payload) => {
      const p = /** @type {any} */ (payload);
      if (preview && p?.id !== displayPolicyId()) {
        return;
      }
      if (p && p.policy && typeof p.policy === 'object') {
        try {
          display_policy_store.set(p.policy);
        } catch {
          // ignore
        }
      }
    });

    // Route session-log (transcript) pushes: a snapshot on subscribe, then live
    // appends for a running attempt (spec §5.6).
    client.on('session-log-snapshot', logs.snapshot);
    client.on('session-log-append', logs.append);

    // Route per-subscription push envelopes to the owning store.
    client.on('snapshot', (payload) => {
      const p = /** @type {any} */ (payload);
      const id = p && typeof p.id === 'string' ? p.id : '';
      const store = id ? sub_issue_stores.getStore(id) : null;
      if (store && p && p.type === 'snapshot') {
        try {
          store.applyPush(p);
        } catch {
          // ignore
        }
      }
    });
    client.on('upsert', (payload) => {
      const p = /** @type {any} */ (payload);
      const id = p && typeof p.id === 'string' ? p.id : '';
      const store = id ? sub_issue_stores.getStore(id) : null;
      if (store && p && p.type === 'upsert') {
        try {
          store.applyPush(p);
        } catch {
          // ignore
        }
      }
    });
    client.on('delete', (payload) => {
      const p = /** @type {any} */ (payload);
      const id = p && typeof p.id === 'string' ? p.id : '';
      const store = id ? sub_issue_stores.getStore(id) : null;
      if (store && p && p.type === 'delete') {
        try {
          store.applyPush(p);
        } catch {
          // ignore
        }
      }
    });

    // --- Detail subscription lifecycle (shared by the overlay) ---
    /** @type {null | (() => Promise<void>)} */
    let unsub_detail = null;
    /** @type {string | null} */
    let last_detail_sub_key = null;
    /** @type {string | null} */
    let pending_detail_sub_key = null;
    /** @type {string | null} */
    let pending_detail_id = null;
    /** @type {() => void} */
    let resolve_workspace_bootstrap = () => {};
    const workspace_bootstrap_ready = new Promise((resolve) => {
      resolve_workspace_bootstrap = () => resolve(undefined);
    });
    let workspace_bootstrap_done = false;
    let is_switching_workspace = false;
    let workspace_change_sequence = 0;

    /**
     * @param {string} id
     * @returns {string}
     */
    function detailSubscriptionKey(id) {
      const workspace_path = store.getState().workspace.current?.path || '';
      return `${workspace_path}\0${id}`;
    }

    /** @param {string} id */
    function detailClientId(id) {
      return preview ? `detail:${owner_generation}:${id}` : `detail:${id}`;
    }

    function resetDetailSubscription() {
      if (unsub_detail) {
        void unsub_detail().catch(() => {});
        unsub_detail = null;
      }
      last_detail_sub_key = null;
      pending_detail_sub_key = null;
    }

    /**
     * @param {string} id
     */
    async function subscribeSelectedDetail(id) {
      const key = detailSubscriptionKey(id);
      if (key === last_detail_sub_key || key === pending_detail_sub_key) {
        return;
      }
      pending_detail_sub_key = key;
      const client_id = detailClientId(id);
      const spec = { type: 'issue-detail', params: { id } };
      try {
        sub_issue_stores.register(client_id, spec);
      } catch (err) {
        log('register detail store failed: %o', err);
      }
      try {
        const unsub = await subscriptions.subscribeList(client_id, spec);
        const state = store.getState();
        if (state.selected_id !== id || detailSubscriptionKey(id) !== key) {
          await unsub().catch(() => {});
          return;
        }
        if (unsub_detail) {
          await unsub_detail().catch(() => {});
        }
        unsub_detail = unsub;
        last_detail_sub_key = key;
      } catch (err) {
        log('detail subscribe failed: %o', err);
        showFatalFromError(err, 'issue details');
      } finally {
        if (pending_detail_sub_key === key) {
          pending_detail_sub_key = null;
        }
      }
    }

    /**
     * @param {string} id
     */
    function scheduleDetailSubscription(id) {
      pending_detail_id = id;
      const run = () => {
        if (pending_detail_id !== id || store.getState().selected_id !== id) {
          return;
        }
        pending_detail_id = null;
        void subscribeSelectedDetail(id);
      };
      if (!workspace_bootstrap_done) {
        void workspace_bootstrap_ready.then(run);
        return;
      }
      run();
    }

    /** @type {Set<string>} */
    const pending_subscriptions = new Set();

    /**
     * Per-lane subscription generation. A `subscribe-list` is asynchronous, so
     * its result can land AFTER the tab that asked for it was torn down; storing
     * that unsub would make the next `ensure*` read "already subscribed" and skip
     * forever, leaving the lane silently dataless. Each teardown bumps its lane's
     * counter, and a completion whose captured generation no longer matches is
     * released instead of stored.
     *
     * @type {{ worker: number }}
     */
    const sub_generation = { worker: 0 };

    /**
     * Store a completed subscription, or release it when its lane moved on.
     *
     * @param {Map<string, () => Promise<void>>} unsubs
     * @param {'worker'} lane
     * @param {number} generation
     * @param {string} client_id
     * @param {() => Promise<void>} unsub
     * @returns {boolean} Whether it was kept.
     */
    function keepOrRelease(unsubs, lane, generation, client_id, unsub) {
      if (generation !== sub_generation[lane]) {
        void unsub().catch(() => {});
        return false;
      }
      unsubs.set(client_id, unsub);
      return true;
    }

    /**
     * Bring every lane's subscriptions in line with the view on screen right
     * now. Idempotent — each `ensure*` skips what it already holds — so it is
     * safe to call from a subscription completion that arrived too late to be
     * kept: releasing that one leaves the lane empty, and nothing else would
     * ask again (the re-entry that raced it was skipped by the pending guard).
     */
    // The unified settings dialog edits worker-queue state (orchestration,
    // slots), so the queue channel must be live while it is open — including
    // from the Monitor view, whose route alone would not hold it.
    let settings_dialog_open = false;

    function syncSubscriptionsToView() {
      if (!workspace_bootstrap_done) {
        return;
      }
      const state = store.getState();
      ensureWorkerSubscriptions(state.view === 'worker');
      ensureMonitorPipelineChannel(pipelineChannelWanted(state));
      ensureAdrChannel(state.view === 'adr');
      ensureWorkerQueueChannel(
        state.view === 'worker' ||
          settings_dialog_open ||
          Boolean(state.selected_id)
      );
    }

    // 완료 레인 기간 (UI-p7s2 §5): `closed-issues` 구독이 이 범위에서 나온
    // `params.since`를 싣고, 첫 구독과 모든 재구독(워크스페이스 전환 포함)에
    // 적용된다.
    /** @type {import('./data/closed-range.js').DoneRange} */
    let worker_done_range = 'today';
    try {
      const raw = window.localStorage.getItem(WORKER_DONE_RANGE_KEY);
      if (raw !== null) {
        worker_done_range = normalizeDoneRange(raw);
      }
    } catch {
      // ignore storage errors
    }

    /**
     * The current 완료 레인 subscription spec: a `closed-issues` list filtered
     * by `params.since` for the selected range ('all' drops the filter).
     *
     * @returns {{ type: string, params?: { since: number } }}
     */
    function workerClosedSpec() {
      const since = closedRangeSince(worker_done_range);
      return since === undefined
        ? { type: 'closed-issues' }
        : { type: 'closed-issues', params: { since } };
    }

    /**
     * Keep the Worker session-completion source aligned with the completed-lane
     * range.
     *
     * @param {string} range
     */
    async function setWorkerDoneRange(range) {
      const next = normalizeDoneRange(range);
      if (next === worker_done_range) {
        return;
      }
      worker_done_range = next;
      const unsub = worker_unsubs.get(WORKER_CLOSED_CLIENT_ID);
      if (!unsub) {
        return;
      }
      worker_unsubs.delete(WORKER_CLOSED_CLIENT_ID);
      await unsub().catch(() => {});
      const spec = workerClosedSpec();
      try {
        sub_issue_stores.register(WORKER_CLOSED_CLIENT_ID, spec);
      } catch (err) {
        log('register %s store failed: %o', WORKER_CLOSED_CLIENT_ID, err);
      }
      try {
        const new_unsub = await subscriptions.subscribeList(
          WORKER_CLOSED_CLIENT_ID,
          spec
        );
        worker_unsubs.set(WORKER_CLOSED_CLIENT_ID, new_unsub);
      } catch (err) {
        log('re-subscribe %s failed: %o', WORKER_CLOSED_CLIENT_ID, err);
        showFatalFromError(err, 'worker');
      }
    }

    // --- Worker subscription lifecycle (candidate lanes + queue channel) ---
    /** @type {Map<string, () => Promise<void>>} */
    const worker_unsubs = new Map();
    /** @type {(() => Promise<unknown>) | null} */
    let worker_queue_unsub = null;
    let worker_queue_recovering = false;

    /**
     * @param {boolean} active
     */
    function ensureWorkerSubscriptions(active) {
      if (!active) {
        clearWorkerSubscriptions();
        return;
      }
      for (const [client_id, type] of WORKER_SUBS) {
        if (
          worker_unsubs.has(client_id) ||
          pending_subscriptions.has(client_id)
        ) {
          continue;
        }
        const spec =
          client_id === WORKER_CLOSED_CLIENT_ID ? workerClosedSpec() : { type };
        try {
          sub_issue_stores.register(client_id, spec);
        } catch (err) {
          log('register %s store failed: %o', client_id, err);
        }
        pending_subscriptions.add(client_id);
        const generation = sub_generation.worker;
        let released = false;
        void subscriptions
          .subscribeList(client_id, spec)
          .then((unsub) => {
            released = !keepOrRelease(
              worker_unsubs,
              'worker',
              generation,
              client_id,
              unsub
            );
          })
          .catch((err) => {
            log('subscribe %s failed: %o', client_id, err);
            showFatalFromError(err, 'worker');
          })
          .finally(() => {
            pending_subscriptions.delete(client_id);
            if (released) {
              syncSubscriptionsToView();
            }
          });
      }
    }

    function clearWorkerSubscriptions() {
      sub_generation.worker += 1;
      for (const [client_id] of WORKER_SUBS) {
        const unsub = worker_unsubs.get(client_id);
        if (unsub) {
          void unsub().catch(() => {});
          worker_unsubs.delete(client_id);
        }
        try {
          sub_issue_stores.unregister(client_id);
        } catch (err) {
          log('unregister %s failed: %o', client_id, err);
        }
      }
    }

    /**
     * The per-workspace worker-queue channel (reuses the authenticated ws).
     * The detail overlay joins Worker as a reader for durable cleanup-failure
     * controls; the Monitor remains on its server-global pipeline aggregation.
     *
     * @param {boolean} active
     */
    function ensureWorkerQueueChannel(active) {
      if (!active) {
        clearWorkerQueueChannel();
        return;
      }
      if (worker_queue_unsub) {
        return;
      }
      const recovering = worker_queue_recovering;
      const unsubscribe = () =>
        tracked_send('unsubscribe-worker-queue', {
          id: WORKER_QUEUE_CLIENT_ID
        });
      worker_queue_unsub = unsubscribe;
      worker_read.begin(
        Boolean(worker_queue_store.get() || worker_queue_store.retained())
      );
      void tracked_send('subscribe-worker-queue', {
        format: 'summary',
        id: WORKER_QUEUE_CLIENT_ID
      }).catch((err) => {
        log('subscribe-worker-queue failed: %o', err);
        if (worker_queue_unsub === unsubscribe) {
          worker_read.fail();
        }
        if (recovering && worker_queue_unsub === unsubscribe) {
          worker_queue_unsub = null;
          showFatalFromError(err, 'worker');
        }
      });
    }

    function clearWorkerQueueChannel() {
      worker_read.end();
      worker_queue_recovering = false;
      if (worker_queue_unsub) {
        void worker_queue_unsub().catch(() => {});
        worker_queue_unsub = null;
      }
    }

    // --- Monitor pipeline channel lifecycle (UI-nprg) ---
    /** @type {(() => Promise<unknown>) | null} */
    let monitor_pipeline_unsub = null;
    let monitor_pipeline_passive = false;
    let monitor_pipeline_recovering = false;

    /**
     * Does anything on screen need the aggregated pipeline right now?
     *
     * 두 소비자가 있다: 모니터 탭 자신과, 어느 탭에서 열렸든 상세 패널의 의존성
     * 후보 목록(UI-lx45 §3.2). 네 호출 지점이 같은 술어를 읽어야 상세를 연 채
     * 탭을 옮겨도 후보가 비거나 낡지 않는다 — 채널을 끊어도 store는 비워지지
     * 않으므로, 술어가 갈리면 오래된 snapshot이 남는다.
     *
     * @param {{ view: 'worker'|'monitor'|'compare'|'adr'|'maintenance', selected_id: string | null }} state
     * @returns {boolean}
     */
    function pipelineChannelWanted(state) {
      // 설정 창의 대상 선택·여러 저장소·다른 저장소의 큐는 모니터 행을 읽는다
      // (UI-32oq §4.4) — 창이 열린 동안은 어느 탭에서든 구독한다.
      return (
        state.view === 'monitor' ||
        state.selected_id != null ||
        settings_dialog_open
      );
    }

    /**
     * The monitor's aggregated pipeline channel. Server-global: it is NOT
     * cleared on a workspace switch, because the aggregation already spans
     * every visible workspace — dropping it there would blank the tab and then
     * re-fetch the identical payload.
     *
     * @param {boolean} active
     */
    function ensureMonitorPipelineChannel(active) {
      if (!active) {
        clearMonitorPipelineChannel();
        return;
      }
      const state = store.getState();
      const passive =
        settings_dialog_open &&
        state.view !== 'monitor' &&
        state.selected_id == null;
      if (monitor_pipeline_unsub && (!monitor_pipeline_passive || passive)) {
        return;
      }
      const recovering = monitor_pipeline_recovering;
      const unsubscribe = () =>
        tracked_send('unsubscribe-monitor-pipeline', {
          id: MONITOR_PIPELINE_CLIENT_ID
        });
      monitor_pipeline_unsub = unsubscribe;
      monitor_pipeline_passive = passive;
      monitor_read.begin(
        Boolean(
          monitor_pipeline_store.get() || monitor_pipeline_store.retained()
        )
      );
      void tracked_send('subscribe-monitor-pipeline', {
        format: 'summary',
        id: MONITOR_PIPELINE_CLIENT_ID,
        ...(passive ? { passive: true } : {})
      }).catch((err) => {
        log('subscribe-monitor-pipeline failed: %o', err);
        if (monitor_pipeline_unsub === unsubscribe) {
          monitor_read.fail();
        }
        if (recovering && monitor_pipeline_unsub === unsubscribe) {
          monitor_pipeline_unsub = null;
          showFatalFromError(err, 'monitor');
        }
      });
    }

    function clearMonitorPipelineChannel() {
      monitor_read.end();
      monitor_pipeline_passive = false;
      monitor_pipeline_recovering = false;
      if (monitor_pipeline_unsub) {
        void monitor_pipeline_unsub().catch(() => {});
        monitor_pipeline_unsub = null;
      }
    }

    // --- ADR channel lifecycle (UI-8uz7 §7) ---
    /** @type {(() => Promise<unknown>) | null} */
    let adr_unsub = null;

    /**
     * The ADR observation channel. Server-global like the monitor pipeline and
     * only wanted while the tab is on screen: the server arms one fs watch per
     * visible workspace for as long as a subscriber exists, so leaving the tab
     * must release it.
     *
     * @param {boolean} active
     */
    function ensureAdrChannel(active) {
      if (!active) {
        clearAdrChannel();
        return;
      }
      if (adr_unsub) {
        return;
      }
      adr_read.begin(!!adr_store.get(), true);
      void tracked_send('subscribe-adr', { id: ADR_SNAPSHOT_KEY }).catch(
        (err) => {
          log('subscribe-adr failed: %o', err);
          adr_read.fail();
        }
      );
      adr_unsub = () =>
        tracked_send('unsubscribe-adr', { id: ADR_SNAPSHOT_KEY });
    }

    function clearAdrChannel() {
      adr_read.end();
      if (adr_unsub) {
        void adr_unsub().catch(() => {});
        adr_unsub = null;
      }
    }

    // --- Display-policy subscription lifecycle (bootstrap singleton) ---
    /** @type {(() => Promise<unknown>) | null} */
    let display_policy_unsub = null;

    function displayPolicyId() {
      return preview
        ? DISPLAY_POLICY_CLIENT_ID + ':' + owner_generation
        : DISPLAY_POLICY_CLIENT_ID;
    }

    /**
     * Subscribe to the per-workspace display-policy channel exactly once. Not
     * tied to any tab — the worker cards, the label filter, and the settings
     * panel all read the same policy.
     */
    function subscribeDisplayPolicy() {
      if (display_policy_unsub) {
        return;
      }
      const id = displayPolicyId();
      void tracked_send('subscribe-display-policy', { id }).catch((err) => {
        log('subscribe-display-policy failed: %o', err);
      });
      display_policy_unsub = () =>
        tracked_send('unsubscribe-display-policy', { id });
    }

    /**
     * Tear down the display-policy subscription and drop the cached policy (it
     * is per-workspace, so a switch must not carry it over).
     */
    function clearDisplayPolicySubscription() {
      if (display_policy_unsub) {
        void display_policy_unsub().catch(() => {});
        display_policy_unsub = null;
      }
      display_policy_store.clear();
    }

    // --- Execution-preset subscription lifecycle (server-global singleton) ---
    /** @type {(() => Promise<unknown>) | null} */
    let exec_presets_unsub = null;

    function subscribeExecPresets() {
      if (exec_presets_unsub) {
        return;
      }
      void tracked_send('subscribe-impl-presets', {
        id: EXEC_PRESETS_CLIENT_ID
      }).catch((err) => {
        log('subscribe-impl-presets failed: %o', err);
      });
      exec_presets_unsub = () =>
        tracked_send('unsubscribe-impl-presets', {
          id: EXEC_PRESETS_CLIENT_ID
        });
    }

    // --- Model-visibility subscription lifecycle (server-global singleton) ---
    let model_visibility_subscribed = false;

    function subscribeModelVisibility() {
      if (model_visibility_subscribed) {
        return;
      }
      model_visibility_subscribed = true;
      void tracked_send('subscribe-model-visibility', {
        id: MODEL_VISIBILITY_CLIENT_ID
      }).catch((err) => {
        log('subscribe-model-visibility failed: %o', err);
        // 구독에 실패하면 모든 모델이 보인다(스펙 §8) — 이전 스냅샷으로 계속
        // 숨기지 않고 비우며, 다음 재연결이 다시 구독하도록 플래그를 푼다.
        model_visibility_store.clear();
        model_visibility_subscribed = false;
      });
    }

    // --- Auto-pool subscription lifecycle (server-global singleton) ---
    let auto_pool_subscribed = false;

    function subscribeAutoPool() {
      if (auto_pool_subscribed) {
        return;
      }
      auto_pool_subscribed = true;
      void tracked_send('subscribe-auto-pool', {
        schema: AUTO_POOL_SCHEMA,
        id: AUTO_POOL_CLIENT_ID
      }).catch((err) => {
        log('subscribe-auto-pool failed: %o', err);
        auto_pool_store.clear();
        auto_pool_subscribed = false;
      });
    }

    // --- Timing-settings subscription lifecycle (server-global singleton) ---
    let timing_settings_subscribed = false;

    function subscribeTimingSettings() {
      if (timing_settings_subscribed) {
        return;
      }
      timing_settings_subscribed = true;
      void tracked_send('subscribe-timing-settings', {
        id: TIMING_SETTINGS_CLIENT_ID
      }).catch((err) => {
        log('subscribe-timing-settings failed: %o', err);
        // 구독에 실패하면(구 서버 등) 값 없음으로 두어 각 화면이 기본값으로 읽게
        // 하고, 다음 재연결이 다시 구독하도록 플래그를 푼다.
        timing_settings_store.clear();
        timing_settings_subscribed = false;
      });
    }

    // --- Limit-policy settings subscription lifecycle (server-global) ---
    let limit_policy_settings_subscribed = false;

    function subscribeLimitPolicySettings() {
      if (limit_policy_settings_subscribed) {
        return;
      }
      limit_policy_settings_subscribed = true;
      void tracked_send('subscribe-limit-policy-settings', {
        id: LIMIT_POLICY_SETTINGS_CLIENT_ID
      }).catch((err) => {
        log('subscribe-limit-policy-settings failed: %o', err);
        // 구 서버 등으로 구독이 실패하면 값 없음으로 두어 두 러너의 활성 계정
        // 자동 전환을 끔으로 읽게 하고, 다음 재연결이 다시 구독하도록 플래그를 푼다.
        limit_policy_settings_store.clear();
        limit_policy_settings_subscribed = false;
      });
    }

    // --- External-wait settings subscription lifecycle (server-global) ---
    let external_wait_settings_subscribed = false;

    function subscribeExternalWaitSettings() {
      if (external_wait_settings_subscribed) {
        return;
      }
      external_wait_settings_subscribed = true;
      void tracked_send('subscribe-external-wait-settings', {
        id: EXTERNAL_WAIT_SETTINGS_CLIENT_ID
      }).catch((err) => {
        log('subscribe-external-wait-settings failed: %o', err);
        // 구 서버 등으로 구독이 실패하면 값 없음으로 두어 확인 창이 기본 비율로
        // 읽게 하고, 다음 재연결이 다시 구독하도록 플래그를 푼다.
        external_wait_settings_store.clear();
        external_wait_settings_subscribed = false;
      });
    }

    // --- Codex credit subscription lifecycle (server-global) ---
    let codex_credits_subscribed = false;

    function subscribeCodexCredits() {
      if (codex_credits_subscribed) {
        return;
      }
      codex_credits_subscribed = true;
      void tracked_send('subscribe-codex-credits', {
        id: CODEX_CREDITS_CLIENT_ID
      }).catch((err) => {
        log('subscribe-codex-credits failed: %o', err);
        // 구 서버 등으로 구독이 실패하면 값 없음으로 두어 크레딧 행을 그리지
        // 않고, 다음 재연결이 다시 구독하도록 플래그를 푼다.
        codex_credit_store.clear();
        codex_credits_subscribed = false;
      });
    }

    // --- Automation schedule subscription lifecycle (server-global) ---
    let automation_schedule_subscribed = false;

    function subscribeAutomationSchedule() {
      if (automation_schedule_subscribed) {
        return;
      }
      automation_schedule_subscribed = true;
      void tracked_send('subscribe-automation-schedule', {
        id: AUTOMATION_SCHEDULE_CLIENT_ID
      }).catch((err) => {
        log('subscribe-automation-schedule failed: %o', err);
        // 구 서버 등으로 구독이 실패하면 값 없음으로 두어 데크가 예약 버튼을
        // 그리지 않고, 다음 재연결이 다시 구독하도록 플래그를 푼다.
        automation_schedule_store.clear();
        automation_schedule_subscribed = false;
      });
    }

    /**
     * Re-establish the per-workspace push subscriptions on a NEW socket after a
     * reconnect.
     *
     * A reconnected socket starts on the server's default workspace, and the
     * client has no automatic workspace restore. Subscribing before repointing
     * it would deliver the DEFAULT workspace's data and let that snapshot
     * overwrite what the user is actually looking at, so the workspace is
     * restored first and both channels resubscribe after it — one
     * `set-workspace` for all of them.
     */
    async function resubscribeAfterReconnect() {
      // The old socket is gone, so there is nothing to unsubscribe from — only
      // the guards and the now-unowned cached policy to release. Dropping the
      // per-lane unsub maps is what makes the list channels come back: their
      // entries close over the DEAD socket, and `ensure*Subscriptions` reads a
      // populated map as "already subscribed", so leaving them would freeze the
      // active tab's data until a workspace switch. Bumping the generations with
      // them keeps an in-flight pre-reconnect subscribe from re-populating the
      // maps behind the fresh ones.
      display_policy_unsub = null;
      display_policy_store.clear();
      exec_presets_unsub = null;
      exec_preset_store.clear();
      // The last snapshot stays: filtering by it until the new one lands beats
      // flashing every hidden model back into the selectors.
      model_visibility_subscribed = false;
      auto_pool_subscribed = false;
      timing_settings_subscribed = false;
      limit_policy_settings_subscribed = false;
      external_wait_settings_subscribed = false;
      codex_credits_subscribed = false;
      automation_schedule_subscribed = false;
      worker_queue_unsub = null;
      worker_queue_recovering = false;
      monitor_pipeline_unsub = null;
      monitor_pipeline_passive = false;
      monitor_pipeline_recovering = false;
      adr_unsub = null;
      worker_unsubs.clear();
      sub_generation.worker += 1;
      void settings_dialog.refreshGrades();
      subscribeExecPresets();
      subscribeModelVisibility();
      subscribeAutoPool();
      subscribeTimingSettings();
      subscribeLimitPolicySettings();
      subscribeExternalWaitSettings();
      subscribeCodexCredits();
      subscribeAutomationSchedule();
      const selected = store.getState().workspace.current?.path;
      if (selected) {
        try {
          const response = await client.send('set-workspace', {
            path: selected
          });
          if (
            response?.workspace?.root_dir &&
            response.workspace.root_dir !== selected
          ) {
            logs.reset();
            worker_queue_store.clear();
            throw new Error('선택한 저장소를 복원하지 못했습니다');
          }
        } catch (err) {
          log('workspace restore after reconnect failed: %o', err);
          connection_notice.textContent =
            '저장소 복원 실패 · 연결과 저장소 선택을 확인하세요';
          connection_notice.hidden = false;
          return;
        }
      }
      restoring = false;
      connection_notice.textContent = '';
      connection_notice.hidden = true;
      subscribeDisplayPolicy();
      syncSubscriptionsToView();
      bead_detail_store.reconnect();
    }

    // --- Workspace management ---
    function resetWorkspaceDisplay() {
      if (!workspace_bootstrap_done) {
        return;
      }
      const selected = store.getState().selected_id;
      if (preview && selected) {
        sub_issue_stores.unregister(detailClientId(selected));
        store.setState({
          selected_id: null,
          worker: { selected_parent_id: null }
        });
      }
      owner_generation += 1;
      logs.reset();
      settings_dialog.close();
      worker_queue_store.clear();
      worker_view.closeCardHistory();
      monitor_view.closeCardHistory();
    }

    /**
     * Clear all subscriptions and stores, then re-establish for the active view.
     */
    async function clearAndResubscribe() {
      log('clearing all subscriptions for workspace switch');
      clearWorkerSubscriptions();
      clearWorkerQueueChannel();
      worker_queue_store.clear();
      // The display policy is a bootstrap singleton whose contents are
      // per-workspace — clear + resubscribe so the new workspace's policy loads.
      clearDisplayPolicySubscription();
      subscribeDisplayPolicy();
      resetDetailSubscription();
      const s = store.getState();
      if (s.selected_id) {
        try {
          sub_issue_stores.unregister(detailClientId(s.selected_id));
        } catch {
          // ignore
        }
      }
      const current_state = store.getState();
      syncSubscriptionsToView();
      if (current_state.selected_id) {
        scheduleDetailSubscription(current_state.selected_id);
      }
    }

    /**
     * @param {string} workspace_path
     * @param {() => boolean} [accept_response]
     * @returns {Promise<boolean>}
     */
    async function handleWorkspaceChange(
      workspace_path,
      accept_response = () => true
    ) {
      if (
        preview &&
        workspace_path !== store.getState().workspace.current?.path
      ) {
        if (!preview.work.canLeave()) {
          return false;
        }
        preview.work.reset();
      }
      log('requesting workspace switch to %s', workspace_path);
      const sequence = ++workspace_change_sequence;
      is_switching_workspace = true;
      try {
        const request = client.send('set-workspace', { path: workspace_path });
        let deadline = 0;
        /** @type {Promise<any>} */
        const observed = new Promise((resolve) => {
          deadline = window.setTimeout(() => {
            if (
              sequence !== workspace_change_sequence ||
              client.getState?.() !== 'open'
            ) {
              return;
            }
            void timedRead(client.send('list-workspaces', {}))
              .then((list) => {
                if (
                  list?.current?.root_dir === workspace_path &&
                  typeof list.current.db_path === 'string'
                ) {
                  resolve({ changed: true, workspace: list.current });
                }
              })
              .catch(() => {});
          }, 30000);
        });
        const result = await Promise.race([request, observed]).finally(() =>
          window.clearTimeout(deadline)
        );
        log('workspace switch result: %o', result);
        if (sequence !== workspace_change_sequence || !accept_response()) {
          return false;
        }
        if (
          result?.workspace?.root_dir === workspace_path &&
          typeof result.workspace.db_path === 'string'
        ) {
          if (store.getState().workspace.current?.path !== workspace_path) {
            resetWorkspaceDisplay();
            restoring = false;
          }
          store.setState({
            workspace: {
              current: {
                path: result.workspace.root_dir,
                database: result.workspace.db_path
              }
            }
          });
          window.localStorage.setItem('beads-ui.workspace', workspace_path);
          if (result.changed) {
            await clearAndResubscribe();
            showToast(
              'Switched to ' + getProjectName(workspace_path),
              'success',
              2000
            );
          }
          return true;
        }
        if (preview) {
          throw new Error('선택한 저장소를 확인하지 못했습니다');
        }
        return false;
      } catch (err) {
        log('workspace switch failed: %o', err);
        showToast('Failed to switch workspace', 'error', 3000);
        throw err;
      } finally {
        if (sequence === workspace_change_sequence) {
          is_switching_workspace = false;
        }
      }
    }

    let workspace_picker_request = 0;
    let workspace_picker_view_revision = 0;
    /** @type {'worker'|'monitor'|'compare'|'adr'|'maintenance'|null} */
    let workspace_picker_observed_view = null;

    /**
     * Switch a project selected from a cross-workspace view and open that
     * project's Worker.
     *
     * @param {string} workspace_path
     */
    async function handleWorkspacePickerChange(workspace_path) {
      const request = ++workspace_picker_request;
      const started_view = store.getState().view;
      const opens_worker =
        started_view === 'monitor' ||
        started_view === 'compare' ||
        started_view === 'adr';
      const view_revision = workspace_picker_view_revision;
      const switched = await handleWorkspaceChange(
        workspace_path,
        () => request === workspace_picker_request
      );
      const state = store.getState();
      if (
        switched &&
        opens_worker &&
        request === workspace_picker_request &&
        view_revision === workspace_picker_view_revision &&
        state.view === started_view &&
        state.workspace.current?.path === workspace_path
      ) {
        router.gotoView('worker');
      }
    }

    /**
     * @param {string} workspace_path
     */
    async function handleWorkspaceGitPull(workspace_path) {
      log('requesting workspace git pull for %s', workspace_path);
      try {
        const result = await client.send('git-pull-workspace', {});
        log('workspace git pull result: %o', result);

        const status = /** @type {any} */ (result)?.status;
        if (status === 'up_to_date') {
          showToast('Already up to date', 'success', 2000);
          return;
        }
        if (status === 'stash_pop_conflict') {
          showToast(
            'Git pulled, but stash pop conflicted (check git stash list)',
            'warning',
            4000
          );
          throw Object.assign(new Error('stash_pop_conflict'), {
            code: 'stash_pop_conflict'
          });
        }
        showToast(
          'Git pulled ' + getProjectName(workspace_path),
          'success',
          2000
        );
      } catch (err) {
        log('workspace git pull failed: %o', err);
        const code = /** @type {any} */ (err)?.code;
        const detail = /** @type {any} */ (err)?.message;
        if (
          code === 'stash_pop_conflict' ||
          detail === 'ws disconnected' ||
          code === 'timeout'
        ) {
          throw err;
        }
        if (code === 'rebase_conflict') {
          showToast(
            'Git pull conflicts — reverted (manual resolve required)',
            'error',
            4000
          );
          throw err;
        }
        if (code === 'rebase_conflict_abort_failed') {
          showToast(
            "Git pull conflicts AND rebase --abort failed — repo left mid-rebase, run 'git rebase --abort' manually",
            'error',
            6000
          );
          throw err;
        }
        if (code === 'busy') {
          showToast(
            'Git pull skipped: another operation is running',
            'warning',
            3000
          );
          throw err;
        }
        const reason = detail ? `: ${detail}` : '';
        showToast(`Git pull failed${reason}`, 'error', 3000);
        throw err;
      }
    }

    /**
     * Toggle whether a workspace shows in the picker (spec §6). The hidden set
     * is server-global, so after the toggle we re-request the workspace list to
     * pick up the authoritative `hidden` array for every client.
     *
     * @param {string} workspace_path
     * @param {boolean} visible
     */
    async function handleWorkspaceVisibilityChange(workspace_path, visible) {
      log(
        'setting workspace visibility %s → %s',
        workspace_path,
        String(visible)
      );
      try {
        await userSend('set-workspace-visibility', {
          path: workspace_path,
          visible
        });
        await loadWorkspaces();
      } catch (err) {
        log('workspace visibility update failed: %o', err);
        showToast('Failed to update project visibility', 'error', 3000);
      }
    }

    /**
     * @param {string} path
     * @returns {string}
     */
    function getProjectName(path) {
      if (!path) return 'Unknown';
      const parts = path.split('/').filter(Boolean);
      return parts.length > 0 ? parts[parts.length - 1] : 'Unknown';
    }

    /** @type {((roots: string[]) => void)|undefined} */
    let setCompareWorkspaceScope;

    /**
     * Load available workspaces from server and update state.
     */
    async function loadWorkspaces() {
      try {
        const result = await client.send('list-workspaces', {});
        log('workspaces loaded: %o', result);
        if (result && Array.isArray(result.workspaces)) {
          /** @type {import('./state.js').WorkspaceInfo[]} */
          const available = result.workspaces.map((/** @type {any} */ ws) => ({
            path: ws.path,
            database: ws.database,
            pid: ws.pid,
            version: ws.version
          }));
          const current = result.current
            ? {
                path: result.current.root_dir,
                database: result.current.db_path
              }
            : null;
          const hidden = Array.isArray(result.hidden)
            ? result.hidden.filter(
                (/** @type {unknown} */ p) => typeof p === 'string'
              )
            : [];
          setCompareWorkspaceScope?.(
            available
              .filter((workspace) => !hidden.includes(workspace.path))
              .map((workspace) => workspace.path)
          );
          store.setState({ workspace: { current, available, hidden } });

          // The saved manual pick wins over the configured default_workspace;
          // the default only applies when no valid saved value exists (spec
          // 2026-07-17-last-workspace-restore-design). A workspace hidden from
          // the picker is not a valid saved value (spec
          // 2026-07-20-hidden-workspace-restore-guard).
          const savedWorkspace =
            window.localStorage.getItem('beads-ui.workspace');

          if (savedWorkspace) {
            const savedExists = available.some(
              (/** @type {{ path: string }} */ ws) => ws.path === savedWorkspace
            );
            if (!savedExists || hidden.includes(savedWorkspace)) {
              window.localStorage.removeItem('beads-ui.workspace');
            } else if (current && savedWorkspace !== current.path) {
              log('restoring saved workspace preference: %s', savedWorkspace);
              await handleWorkspaceChange(savedWorkspace);
            }
          }
        }
      } catch (err) {
        log('failed to load workspaces: %o', err);
      }
    }

    client.on('workspace-changed', (payload) => {
      log('workspace-changed event: %o', payload);
      if (payload && payload.root_dir) {
        if (store.getState().workspace.current?.path !== payload.root_dir) {
          preview?.work.reset();
          resetWorkspaceDisplay();
        }
        store.setState({
          workspace: {
            current: {
              path: payload.root_dir,
              database: payload.db_path
            }
          }
        });
        void loadWorkspaces();
        void clearAndResubscribe();
      }
    });

    // --- WebSocket connectivity toasts ---
    /** @type {boolean} */
    let had_disconnect = false;
    let compare_connected = true;
    /** @type {((known: boolean) => void)|undefined} */
    let setCompareConnection;
    if (typeof client.onConnection === 'function') {
      /** @type {(s: 'connecting'|'open'|'closed'|'reconnecting') => void} */
      const onConn = (s) => {
        log('ws state %s', s);
        connection_notice.textContent =
          s === 'open' && !had_disconnect
            ? ''
            : s === 'connecting' && !had_disconnect
              ? '서버 연결 중…'
              : '다시 연결 중…';
        connection_notice.hidden = !connection_notice.textContent;
        compare_connected = s === 'open';
        setCompareConnection?.(compare_connected);
        if (s === 'reconnecting' || s === 'closed') {
          restoring = true;
          launches.disconnect();
          logs.pause();
          worker_queue_store.suspend();
          monitor_pipeline_store.suspend();
          had_disconnect = true;
          showToast('Connection lost. Reconnecting…', 'error', 4000);
        } else if (s === 'open' && had_disconnect) {
          had_disconnect = false;
          showToast('Reconnected', 'success', 2200);
          void refreshConfigSnapshot(store, (message, err) => {
            log(`${message}: %o`, err);
          });
          void resubscribeAfterReconnect();
        }
      };
      client.onConnection(onConn);
    }

    // Load last-view from storage (worker/monitor/compare/adr only; a stored
    // 'board' from the retired tab falls back to worker — UI-p7s2 §7.1).
    /** @type {'worker'|'monitor'|'compare'|'adr'|'maintenance'} */
    let last_view = 'worker';
    try {
      const raw_view = window.localStorage.getItem('beads-ui.view');
      if (
        raw_view === 'worker' ||
        raw_view === 'monitor' ||
        raw_view === 'compare' ||
        raw_view === 'adr' ||
        raw_view === 'maintenance'
      ) {
        last_view = raw_view;
      }
    } catch (err) {
      log('view parse error: %o', err);
    }

    const store = createStore({
      config: readBootstrapConfig(),
      view: last_view
    });
    workspace_picker_observed_view = store.getState().view;
    store.subscribe((state) => {
      if (state.view !== workspace_picker_observed_view) {
        workspace_picker_observed_view = state.view;
        workspace_picker_view_revision += 1;
      }
    });

    // Route worker-queue snapshots (unified push protocol; distinct top-level
    // event type) into the client-side queue store. Registered here rather than
    // with the other push handlers because the workspace guard below reads
    // `store`; nothing can push a queue snapshot before the first
    // `subscribe-worker-queue`, which only goes out further down.
    //
    // Defense layer against a stale server-side subscription: a snapshot
    // addressed to another workspace is dropped — but only once a workspace is
    // actually selected. The bootstrap snapshot arrives while `current` is still
    // null and nothing would re-send it, so an unconditional check would leave
    // the first Worker render empty.
    client.on('worker-queue-snapshot', (payload) => {
      const p = /** @type {any} */ (payload);
      if (!p || !p.queue) {
        return;
      }
      const current_path = store.getState().workspace.current?.path;
      if (
        typeof current_path === 'string' &&
        current_path.length > 0 &&
        p.root_dir !== current_path
      ) {
        log('dropping worker-queue snapshot for %s', String(p.root_dir));
        return;
      }
      try {
        worker_queue_store.setSnapshot(p);
        worker_read.end();
        launches.snapshot(p.root_dir, p.queue);
        feedback.snapshot(p.root_dir, p.queue);
        worker_queue_recovering = false;
        logs.refresh(false);
      } catch {
        // ignore
      }
    });

    client.on('worker-queue-patch', (payload) => {
      const p = /** @type {any} */ (payload);
      if (!p || worker_queue_recovering) {
        return;
      }
      const current_path = store.getState().workspace.current?.path;
      if (
        typeof current_path === 'string' &&
        current_path.length > 0 &&
        p.root_dir !== current_path
      ) {
        log('dropping worker-queue patch for %s', String(p.root_dir));
        return;
      }
      if (worker_queue_store.applyPatch(p)) {
        const queue = worker_queue_store.get();
        if (queue) {
          launches.snapshot(p.root_dir, queue, true);
          feedback.snapshot(p.root_dir, queue, true);
        }
        logs.refresh(false);
      } else {
        log('worker-queue patch sequence mismatch; resubscribing');
        clearWorkerQueueChannel();
        worker_queue_recovering = true;
        ensureWorkerQueueChannel(true);
      }
    });

    const router = createHashRouter(store);
    const gotoIssue = preview?.gotoIssue ?? router.gotoIssue;
    if (!window.location.hash && last_view === 'maintenance') {
      window.history.replaceState(null, '', '#/maintenance');
    }
    router.start();

    // Request types whose caller must distinguish a valid empty result or render
    // the server rejection verbatim propagate instead of becoming `[]`.
    const PROPAGATED_ERROR_TYPES = new Set([
      'worker-attempt-retry-now',
      'worker-queue-start-now',
      'get-comments',
      'dep-add',
      'dep-remove',
      'impl-preset-create',
      'impl-preset-update',
      'impl-preset-delete',
      'apply-impl-preset',
      'apply-impl-preset-global',
      'get-session-defaults',
      'set-session-defaults',
      'set-worker-url-common',
      'worker-placement-rejudge',
      // 데크의 ⏰ 예약은 서버의 거부 사유(지난 시각 등)를 토스트로 보인다.
      'automation-schedule-set',
      'automation-schedule-cancel'
    ]);

    /**
     * @param {string} type
     * @param {unknown} payload
     * @param {{ retained: () => unknown }} [source] - The channel the action's card reads.
     */
    const transport = async (type, payload, source) => {
      try {
        if (source?.retained() && !isReadRequest(type)) {
          throw new Error('상태 갱신 중에는 변경할 수 없습니다');
        }
        const result = userSend(type, payload);
        return await (type.startsWith('get-') ? timedRead(result) : result);
      } catch (err) {
        if (PROPAGATED_ERROR_TYPES.has(type)) {
          throw err;
        }
        return [];
      }
    };

    /** @type {import('./views/worker/placement-refresh.js').PlacementRefreshSubscribe} */
    const subscribePlacementRefresh = (onProgress, onDisconnect) => {
      const off_progress = client.on(
        'worker-placement-refresh-progress',
        onProgress
      );
      const off_connection = client.onConnection((state) => {
        if (state === 'closed' || state === 'reconnecting') {
          onDisconnect();
        }
      });
      return () => {
        off_progress();
        off_connection();
      };
    };

    createTopNav(
      { global_element: global_nav_mount, repo_element: repo_nav_mount },
      store,
      router
    );

    const workspace_mount = document.getElementById('workspace-picker');
    if (workspace_mount) {
      createWorkspacePicker(
        workspace_mount,
        store,
        handleWorkspacePickerChange,
        handleWorkspaceGitPull,
        handleWorkspaceVisibilityChange
      );
    }

    // Global New Issue dialog mounted at root so it is always available.
    const new_issue_dialog = createNewIssueDialog(root_element, tracked_send);
    try {
      const btn_new = /** @type {HTMLButtonElement|null} */ (
        document.getElementById('new-issue-btn')
      );
      if (btn_new) {
        btn_new.addEventListener('click', () => new_issue_dialog.open());
      }
    } catch {
      // ignore missing header
    }

    // Unified settings dialog: ONE nav-bar ⚙ opens 세션 / Worker / 표시
    // (spec §D). Its label pills are drawn from the labels actually present in
    // the loaded worker data, WITHOUT the policy applied — an already-hidden
    // label has to stay clickable, otherwise hiding one would be irreversible.
    const settings_dialog = createSettingsDialog(root_element, {
      preview: Boolean(preview),
      working: preview?.work.working,
      policyStore: display_policy_store,
      queueStore: worker_queue_store,
      implPresetStore: exec_preset_store,
      modelVisibilityStore: model_visibility_store,
      autoPoolStore: auto_pool_store,
      timingSettingsStore: timing_settings_store,
      externalWaitSettingsStore: external_wait_settings_store,
      limitPolicySettingsStore: limit_policy_settings_store,
      codexCreditStore: codex_credit_store,
      transport: feedback.wrap(
        createSettingsTransport({
          send: tracked_send,
          connectedRoot: () =>
            workspace_bootstrap_done
              ? store.getState().workspace.current?.path
              : undefined,
          initialWorkspace: workspace_bootstrap_ready,
          queueFor: (root) =>
            root === store.getState().workspace.current?.path
              ? worker_queue_store.get()
              : monitor_pipeline_store
                  .getWorkspacesState()
                  .find((row) => row.root_dir === root),
          refresh: (type) => {
            if (
              type === 'conversation-settings-set' ||
              type === 'relay-defaults-set'
            ) {
              return tracked_send(
                type === 'conversation-settings-set'
                  ? 'conversation-settings-get'
                  : 'relay-defaults-get',
                {}
              );
            }
            if (type === 'display-policy-set') {
              return tracked_send('subscribe-display-policy', {
                id: displayPolicyId()
              });
            }
            if (type.startsWith('impl-preset-')) {
              return tracked_send('subscribe-impl-presets', {
                id: EXEC_PRESETS_CLIENT_ID
              });
            }
            if (type === 'auto-pool-set') {
              return tracked_send('subscribe-auto-pool', {
                schema: AUTO_POOL_SCHEMA,
                id: AUTO_POOL_CLIENT_ID
              });
            }
            if (type === 'controller-grade-table-set') {
              return tracked_send('controller-grade-table-get', {});
            }
            const channel = type.replace(/-set$/, '');
            return tracked_send(
              /** @type {MessageType} */ (`subscribe-${channel}`),
              { id: channel }
            );
          }
        })
      ),
      // 모니터 탭에서 연 헤더 ⚙의 일괄 모드는 보이는 저장소 행을 대상으로 쓴다
      // (UI-nu43 §4.1). 레포 카드 ⚙도 같은 창을 `scope: 'repo'`로 열므로 일괄
      // 적용 뒤 열린 패널을 다시 읽던 경로는 없다 (UI-e1ta §7).
      monitorRows: () => monitor_pipeline_store.getWorkspacesState(),
      connectedRoot: () =>
        workspace_bootstrap_done
          ? (store.getState().workspace.current?.path ?? null)
          : null,
      // 레포 `⚙`의 `저장소` 탭은 그 저장소의 파이프라인 항목과 저장소 작업 서랍을
      // 읽는다 (UI-f2sy §7). `monitor_view`는 아래에서 만들어지지만 서랍은 창이
      // 열린 뒤의 클릭에서만 열린다.
      monitorPipeline: () => monitor_pipeline_store.get(),
      onOpenRepoOps: (root_dir) => monitor_view.openRepoOps(root_dir),
      subscribeMonitorRows: (fn) => monitor_pipeline_store.subscribe(fn),
      onOpenChange: (open) => {
        const was_open = settings_dialog_open;
        settings_dialog_open = open;
        syncSubscriptionsToView();
        // 전역 kv 기본값·전역 프리셋 적용은 이 다이얼로그에서만 일어난다
        // (worker-card-exec-chips §2.1). Worker 탭의 실행 설정 칩은 그 kv를
        // 캐시하므로, 닫힘이 곧 "다시 읽어라" 신호다. `worker_view`는 아래에서
        // 만들어지지만 다이얼로그는 bootstrap 이후에만 닫힐 수 있다.
        // 닫기는 `close()`와 <dialog>의 `close` 이벤트에서 두 번 통지되므로
        // true→false 전환에서만 다시 읽는다 — 아니면 닫을 때마다 두 번 요청한다.
        if (was_open && open === false) {
          worker_view.refreshSessionDefaults();
        }
      },
      labelOptions: () => {
        /** @type {Set<string>} */
        const seen = new Set();
        if (preview) {
          const policy = display_policy_store.get();
          for (const label of [
            ...(policy?.visible_labels || []),
            ...(policy?.hidden_labels || [])
          ]) {
            seen.add(label);
          }
        }
        for (const [client_id] of WORKER_SUBS) {
          for (const issue of sub_issue_stores.snapshotFor(client_id) || []) {
            const labels = /** @type {any} */ (issue).labels;
            if (!Array.isArray(labels)) {
              continue;
            }
            for (const label of labels) {
              if (typeof label === 'string' && label.length > 0) {
                seen.add(label);
              }
            }
          }
        }
        return Array.from(seen).sort();
      }
    });
    client.on('controller-grade-table-snapshot', settings_dialog.receiveGrades);
    try {
      const btn_settings = /** @type {HTMLButtonElement|null} */ (
        document.getElementById('display-settings-btn')
      );
      if (btn_settings) {
        btn_settings.setAttribute('aria-label', '설정');
        btn_settings.setAttribute('title', '설정');
        // 모든 ⚙는 같은 창을 열고 처음 대상만 다르다 (UI-32oq §4.4): 모니터
        // 탭의 헤더 ⚙는 여러 저장소, 다른 탭은 연결 저장소다.
        btn_settings.addEventListener('click', () => {
          if (!preview && store.getState().view === 'monitor') {
            settings_dialog.open(undefined, { scope: 'monitor' });
          } else {
            settings_dialog.open();
          }
        });
      }
    } catch {
      // ignore missing header
    }

    // 도움말 범례 (§11). 카드의 `범례 보기` 링크는 이 다이얼로그를 소유하지
    // 않고 `[data-help-anchor]` 위임으로만 연다.
    const help_dialog = createHelpDialog(root_element, {
      anchorRoot: document
    });
    try {
      const btn_help = /** @type {HTMLButtonElement|null} */ (
        document.getElementById('help-btn')
      );
      if (btn_help) {
        btn_help.addEventListener('click', () => help_dialog.open());
      }
    } catch {
      // ignore missing header
    }

    // One md viewer for the whole shell: the detail panel's Artifacts rows and
    // every stepper spec/plan cell open the SAME overlay, so two documents can
    // never stack on top of each other (spec §4).
    const md_viewer_mount = document.createElement('div');
    md_viewer_mount.className = 'md-viewer-root';
    document.body.appendChild(md_viewer_mount);
    const md_viewer = createMdViewer(md_viewer_mount, {
      getWorkspacePath: () => store.getState().workspace.current?.path
    });

    /**
     * @param {import('./views/stepper.js').StepperDoc} doc
     * @param {string} [root_dir] - Workspace the document belongs to; the
     * monitor's cross-repo cards pass their own repo here.
     */
    function openDoc(doc, root_dir) {
      void md_viewer.open(doc.path, {
        missing_state: doc.missing_state,
        ...(root_dir ? { workspace: root_dir } : {})
      });
    }

    // Worker console (the repo tab): candidate lanes + Serial/Parallel queue.
    // NOTE: opening the shared detail overlay from Worker (ⓘ / candidate click)
    // sets the selection directly instead of routing, so the hash stays put; a
    // Worker `?issue=` deep link opens the same overlay (UI-p7s2 §7.1).
    const worker_view = createWorkerView(worker_root, {
      launches,
      preview: Boolean(preview),
      beadDetailStore: bead_detail_store,
      transport: (type, payload) =>
        transport(type, payload, worker_queue_store),
      subscribePlacementRefresh,
      issueStores: sub_issue_stores,
      queueStore: {
        ...worker_queue_store,
        get: () =>
          worker_queue_store.get() ??
          worker_queue_store.retained()?.queue ??
          null
      },
      sessionLogStore: session_log_store,
      // 판정 칩의 프리셋 바인딩은 서버 전역이라 Monitor·이슈 상세와 같은
      // 저장소 하나를 읽는다 (UI-wg68 §3.1).
      execPresetStore: exec_preset_store,
      modelVisibilityStore: model_visibility_store,
      timingSettingsStore: timing_settings_store,
      gotoIssue: (id) =>
        preview ? gotoIssue(id) : store.setState({ selected_id: id }),
      getWorkspacePath: () => store.getState().workspace.current?.path,
      // blocked 칩이 타 레포 blocker를 열 때 쓰는 전환 경로 (UI-u6zf §5.3) —
      // 모니터에 넘기는 것과 같은 함수다.
      switchWorkspace: (root_dir) => handleWorkspaceChange(root_dir),
      openDoc,
      // 툴바 버튼과 (UI-p7s2 §4)
      // `Cmd/Ctrl+N` 단축키가 한 다이얼로그를 연다.
      onNewIssue: () => new_issue_dialog.open(),
      doneRange: worker_done_range,
      onDoneRangeChange: (range) => {
        void setWorkerDoneRange(range);
      }
    });

    // Monitor tab (third tab): the worker pipeline of EVERY visible workspace as
    // five lanes (UI-qrfo). It is the Worker console's cross-repo superset, so
    // it takes the same `transport` — every mutation carries the `root_dir` of
    // the workspace its card belongs to. A card from another repo switches the
    // workspace through the picker's own path before opening the issue.
    const monitor_view = createMonitorView(monitor_root, {
      launches,
      preview: Boolean(preview),
      beadDetailStore: bead_detail_store,
      openRepoSettings: (root_dir) =>
        settings_dialog.open(undefined, { scope: 'repo', root_dir }),
      closeRepoSettings: () => settings_dialog.close(),
      repoSettingsRoot: () => settings_dialog.repoRoot(),
      transport: (type, payload) =>
        transport(type, payload, monitor_pipeline_store),
      subscribePlacementRefresh,
      pipelineStore: {
        ...monitor_pipeline_store,
        get: () =>
          monitor_pipeline_store.get() ??
          monitor_pipeline_store.retained()?.workspaces ??
          null,
        getWorkspacesState: () =>
          monitor_pipeline_store.retained()?.state ??
          monitor_pipeline_store.getWorkspacesState()
      },
      execPresetStore: exec_preset_store,
      modelVisibilityStore: model_visibility_store,
      timingSettingsStore: timing_settings_store,
      // 데크의 ⏰ 예약 버튼·칩(UI-c4ic3)이 읽는 서버 전역 예약.
      automationScheduleStore: automation_schedule_store,
      // 실행 타일의 `▤ 세션`은 Worker 탭과 같은 드로어·같은 라인 스토어를 쓴다
      // (UI-eey2 §7); `root_dir`만 더 실어 다른 레포의 세션도 연다.
      sessionLogStore: session_log_store,
      // 레포 배지·섹션 `Worker ↗` 클릭이 그 레포의 Worker 탭으로 넘어간다 (§11).
      router,
      gotoIssue,
      getWorkspacePath: () => store.getState().workspace.current?.path,
      switchWorkspace: (root_dir) => handleWorkspaceChange(root_dir),
      openDoc
    });

    onAccountChange = () => {
      launches.clear();
      preview?.work.reset();
      owner_generation += 1;
      logs.reset();
      settings_dialog.close();
      clearWorkerQueueChannel();
      clearMonitorPipelineChannel();
      worker_queue_store.clear(true);
      monitor_pipeline_store.clear(true);
      syncSubscriptionsToView();
    };

    /**
     * @param {string} id
     * @param {string} [root_dir]
     */
    function navigateIssue(id, root_dir) {
      const open = () => {
        if (!preview && store.getState().view === 'worker') {
          store.setState({ selected_id: id });
        } else {
          gotoIssue(id);
        }
      };
      const current = store.getState().workspace.current?.path;
      if (
        !root_dir ||
        root_dir === current ||
        (!preview && (typeof root_dir !== 'string' || !current))
      ) {
        open();
        return;
      }
      const origin = window.location.href;
      void handleWorkspaceChange(root_dir)
        .then((ok) => {
          if (
            !preview ||
            (ok &&
              window.location.href === origin &&
              store.getState().workspace.current?.path === root_dir)
          ) {
            open();
          }
        })
        .catch(() => {
          if (!preview) {
            showToast('레포 전환에 실패했습니다', 'error', 2400);
          }
        });
    }

    // 비교 탭 (네 번째 탭, preset-compare §3.1): 프리셋 저장소가 서버 전역이라
    // Monitor와 같은 global 마운트 쪽이고, 요청·응답 한 쌍만 쓰므로 구독이 없다.
    const compare_view = createCompareView(compare_root, {
      transport,
      gotoIssue: (id) => router.gotoIssue(id),
      openSession: preview
        ? (id, owner) => {
            if (owner) {
              navigateIssue(id, owner);
            } else {
              preview.requestWorkspace(id);
            }
          }
        : undefined
    });
    setCompareConnection = compare_view.setConnection;
    setCompareConnection(compare_connected);
    setCompareWorkspaceScope = compare_view.setWorkspaceScope;

    // 유지보수 탭(UI-z23a3)은 작업공간을 바꿔도 같은 보고를 표시한다.
    const maintenance_view = createMaintenanceView(maintenance_root, {
      working: preview?.work.working,
      gotoIssue,
      switchWorkspace: (root_dir) => handleWorkspaceChange(root_dir),
      getWorkspacePath: () => store.getState().workspace.current?.path
    });

    // ADR 탭 (다섯 번째 탭, UI-8uz7 §7): 저장소별 ADR 표와 신호를 그린다.
    // 문서 링크·bead 클릭은 Monitor 카드와 같은 경로를 그대로 쓴다.
    const adr_view = createAdrView(adr_root, {
      adrStore: adr_store,
      gotoIssue,
      getWorkspacePath: () => store.getState().workspace.current?.path,
      // ADR 스냅샷은 서버 전역이라 프로젝트 전환으로는 다시 오지 않는다 — 기본
      // 필터가 전환을 따라가려면 앱 상태 변경을 직접 들어야 한다(UI-a9ky).
      subscribeWorkspace: (fn) => store.subscribe(() => fn()),
      switchWorkspace: (root_dir) => handleWorkspaceChange(root_dir),
      openDoc
    });

    // Shared detail overlay.
    const detail_panel = createDetailPanel(detail_mount, {
      detailClientId,
      issueStores: sub_issue_stores,
      transport: (type, payload) => {
        const root = /** @type {any} */ (payload)?.root_dir;
        const queue =
          root && root !== store.getState().workspace.current?.path
            ? monitor_pipeline_store
            : worker_queue_store;
        return transport(
          type,
          payload,
          type.startsWith('worker-') || type.startsWith('external_wait_')
            ? queue
            : undefined
        );
      },
      beadDetailStore: bead_detail_store,
      queueStore: worker_queue_store,
      pipelineStore: monitor_pipeline_store,
      execPresetStore: exec_preset_store,
      modelVisibilityStore: model_visibility_store,
      sessionLogStore: session_log_store,
      getWorkspacePath: () => store.getState().workspace.current?.path,
      mdViewer: md_viewer,
      depCandidates: () => {
        const workspaces = monitor_pipeline_store.get();
        if (workspaces === null) {
          return null;
        }
        const workspaces_state = monitor_pipeline_store.getWorkspacesState();
        const s = store.getState();
        // 모니터는 가시 레포 전체, Worker는 현재 레포만 (UI-lx45 §3.2).
        if (s.view === 'monitor') {
          return depCandidateModel(workspaces, workspaces_state);
        }
        const root_dir = s.workspace.current?.path;
        if (!root_dir) {
          return null;
        }
        return depCandidateModel(workspaces, workspaces_state, { root_dir });
      },
      subscribeCandidates: (fn) => monitor_pipeline_store.subscribe(fn),
      onDepChanged: ({ type, a, b }) => {
        // 같은 직렬 레인 멤버 사이의 새 간선은 자동 교정을 다시 돌려야 한다
        // (UI-lx45 §6). 모니터 뷰가 그 메서드를 아직 내보내지 않으면 아무 일도
        // 하지 않는다 — 교정은 뷰의 것이고 여기서 흉내 내지 않는다.
        const view = /** @type {any} */ (monitor_view);
        if (
          type === 'dep-add' &&
          view &&
          typeof view.recorrectSharedLane === 'function'
        ) {
          view.recorrectSharedLane(type, a, b);
        }
      },
      onNavigate: navigateIssue,
      onClose: () => {
        if (preview?.closeIssue()) {
          return;
        }
        const s = store.getState();
        store.setState({
          selected_id: null,
          ...(preview ? { worker: { selected_parent_id: null } } : {})
        });
        try {
          router.gotoView(
            preview || s.view === 'monitor' || s.view === 'maintenance'
              ? s.view
              : 'worker'
          );
        } catch {
          // ignore
        }
      },
      onOpenExecPresets: () => {
        settings_dialog.open('execution');
      }
    });

    // Deep-link: open the overlay if a selection is already present.
    const initial_id = store.getState().selected_id;
    if (initial_id) {
      detail_mount.hidden = false;
      detail_panel.load(initial_id);
      scheduleDetailSubscription(initial_id);
    }

    // Open/close the overlay based on the selected id.
    store.subscribe((s) => {
      const id = s.selected_id;
      if (id) {
        detail_mount.hidden = false;
        detail_panel.load(id);
        if (!is_switching_workspace) {
          scheduleDetailSubscription(id);
        }
      } else {
        detail_panel.clear();
        detail_mount.hidden = true;
        resetDetailSubscription();
      }
    });

    /**
     * Manage route visibility and per-view subscriptions.
     *
     * @param {{ selected_id: string | null, view: 'worker'|'monitor'|'compare'|'adr'|'maintenance' }} s
     */
    const onRouteChange = (s) => {
      worker_root.hidden = s.view !== 'worker';
      monitor_root.hidden = s.view !== 'monitor';
      compare_root.hidden = s.view !== 'compare';
      maintenance_root.hidden = s.view !== 'maintenance';
      if (s.view === 'maintenance') {
        maintenance_view.load();
      } else {
        maintenance_view.pause();
      }
      adr_root.hidden = s.view !== 'adr';
      // 모니터는 여러 저장소를 한 번에 보는 탭이라 새 이슈를 만들 저장소가
      // 모호하다 — 헤더 버튼을 숨기고 단축키도 열지 않는다 (UI-f2sy §8).
      const new_issue_button = document.getElementById('new-issue-btn');
      if (new_issue_button) {
        new_issue_button.hidden = s.view === 'monitor';
      }
      if (repo_scope_mount) {
        // 비교도 Monitor와 같이 저장소 전체를 보는 탭이라 레포 캡슐이 물러난다.
        repo_scope_mount.classList.toggle(
          'is-quiet',
          s.view === 'monitor' ||
            s.view === 'compare' ||
            s.view === 'adr' ||
            s.view === 'maintenance'
        );
      }
      const pipeline_wanted = pipelineChannelWanted(s);
      // Keep shared usage cached while ownership moves between the two channels.
      if (pipeline_wanted) {
        ensureMonitorPipelineChannel(true);
      }
      // Restore updates must not start lists for the server's default workspace.
      if (workspace_bootstrap_done) {
        ensureWorkerSubscriptions(s.view === 'worker');
        ensureWorkerQueueChannel(
          s.view === 'worker' || settings_dialog_open || Boolean(s.selected_id)
        );
      }
      if (!pipeline_wanted) {
        ensureMonitorPipelineChannel(false);
      }
      ensureAdrChannel(s.view === 'adr');
      if (s.view === 'worker') {
        worker_view.load();
      } else {
        worker_view.pause();
      }
      if (s.view === 'monitor') {
        monitor_view.load();
      } else {
        monitor_view.pause();
      }
      if (s.view === 'compare') {
        compare_view.load();
      } else {
        compare_view.pause();
      }
      window.localStorage.setItem('beads-ui.view', s.view);
    };
    store.subscribe(onRouteChange);
    onRouteChange(store.getState());
    void workspace_bootstrap_ready.then(() => onRouteChange(store.getState()));

    // The display policy is a shared, tab-independent singleton: subscribe once
    // at startup (not from ensureWorkerSubscriptions) so it survives tab
    // switches.
    subscribeDisplayPolicy();
    subscribeExecPresets();
    subscribeModelVisibility();
    subscribeAutoPool();
    subscribeTimingSettings();
    subscribeLimitPolicySettings();
    subscribeExternalWaitSettings();
    subscribeCodexCredits();
    subscribeAutomationSchedule();

    // Load workspaces after startup subscriptions can safely resubscribe.
    void loadWorkspaces().finally(() => {
      workspace_bootstrap_done = true;
      resolve_workspace_bootstrap();
      preview?.ready(store.getState, router.gotoIssue, handleWorkspaceChange);
      preview?.work.connect({
        target() {
          const { workspace, view } = store.getState();
          const current = workspace.current;
          if (!current) {
            return null;
          }
          const queue =
            view === 'monitor'
              ? monitor_pipeline_store
                  .getWorkspacesState()
                  .find((row) => row.root_dir === current.path)
              : view === 'worker'
                ? worker_queue_store.get()
                : null;
          return {
            path: current.path,
            database: current.database,
            queue,
            ready:
              !restoring &&
              !is_switching_workspace &&
              !workspace.hidden.includes(current.path) &&
              ((view !== 'worker' && view !== 'monitor') || !!queue)
          };
        },
        dirty: () =>
          detail_panel.hasDraft() ||
          maintenance_view.hasDraft() ||
          settings_dialog.hasDraft() ||
          new_issue_dialog.hasDraft(),
        update(working) {
          worker_view.enableDrag(working);
          monitor_view.enableDrag(working);
          maintenance_view.refreshMode();
          if (settings_dialog_open) {
            settings_dialog.refreshTarget();
          }
          if (working) {
            mountUsageMeter();
          } else {
            usage_meter?.destroy();
            usage_meter = null;
          }
        }
      });
      if (settings_dialog_open) {
        settings_dialog.refreshTarget();
      }
    });

    if (preview) {
      window.addEventListener(
        'pagehide',
        () => {
          router.stop();
          logs.reset();
          maintenance_view.pause();
          usage_meter?.destroy();
          settings_dialog.destroy();
          detail_panel.destroy();
          md_viewer.destroy();
          compare_view.destroy();
          adr_view.destroy();
          worker_view.destroy();
          monitor_view.clear();
          client.close();
        },
        { once: true }
      );
    }

    // Keyboard shortcut: Ctrl/Cmd+N opens the new-issue dialog.
    window.addEventListener('keydown', (ev) => {
      const is_modifier = ev.ctrlKey || ev.metaKey;
      const key = String(ev.key || '').toLowerCase();
      const target = /** @type {HTMLElement} */ (ev.target);
      const tag =
        target && target.tagName ? String(target.tagName).toLowerCase() : '';
      const is_editable =
        tag === 'input' ||
        tag === 'textarea' ||
        tag === 'select' ||
        (target &&
          typeof target.isContentEditable === 'boolean' &&
          target.isContentEditable);
      if ((!preview || preview.work.working()) && is_modifier && key === 'n') {
        if (!is_editable && store.getState().view !== 'monitor') {
          ev.preventDefault();
          new_issue_dialog.open();
        }
      }
      // `?`는 도움말 범례를 연다 (§11). 다른 다이얼로그가 떠 있으면 그 위에
      // 쌓지 않는다.
      if (!is_modifier && ev.key === '?' && !is_editable) {
        if (!document.querySelector('dialog[open]')) {
          ev.preventDefault();
          help_dialog.open();
        }
      }
    });
  }
}

if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  window.addEventListener('DOMContentLoaded', () => {
    // Initialize theme from saved preference or OS preference.
    try {
      const saved = window.localStorage.getItem('beads-ui.theme');
      const prefersDark =
        window.matchMedia &&
        window.matchMedia('(prefers-color-scheme: dark)').matches;
      const initial =
        saved === 'dark' || saved === 'light'
          ? saved
          : prefersDark
            ? 'dark'
            : 'light';
      document.documentElement.setAttribute('data-theme', initial);
      const sw = /** @type {HTMLInputElement|null} */ (
        document.getElementById('theme-switch')
      );
      if (sw) {
        sw.checked = initial === 'dark';
      }
    } catch {
      // ignore theme init errors
    }

    // Wire up theme switch in header.
    const themeSwitch = /** @type {HTMLInputElement|null} */ (
      document.getElementById('theme-switch')
    );
    if (themeSwitch) {
      themeSwitch.addEventListener('change', () => {
        const mode = themeSwitch.checked ? 'dark' : 'light';
        document.documentElement.setAttribute('data-theme', mode);
        window.localStorage.setItem('beads-ui.theme', mode);
      });
    }

    /** @type {HTMLElement|null} */
    const app_root = document.getElementById('app');
    if (app_root) {
      bootstrap(app_root);
    }
  });
}
