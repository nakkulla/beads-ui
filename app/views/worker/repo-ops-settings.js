/**
 * Worker-screen operational settings: the read-only repo-operation declaration
 * (verify / deploy) and the pinned automation policy it runs under.
 *
 * These are OPERATIONAL controls, not preferences, so the spec keeps them
 * inline on the Worker screen rather than moving them into the unified settings
 * dialog (spec 비-목표). They were extracted verbatim from the retired
 * exec-defaults dialog when its preference half moved to the settings dialog.
 *
 * @typedef {{ get: () => any, set: (q: any) => void, subscribe?: (fn: () => void) => () => void }} QueueStore
 */
import { html } from 'lit-html';
import { ifDefined } from 'lit-html/directives/if-defined.js';
import { live } from 'lit-html/directives/live.js';
import {
  FAILURE_SENTENCES,
  SEAT_WAIT_EXPIRED
} from '../../utils/failure-sentences.js';
import { deployHoldLabel } from '../../utils/quickfix-resume-kind.js';
import { formatTimestampLocal } from '../../utils/relative-time.js';
import { showToast } from '../../utils/toast.js';
import {
  hasRevision,
  lostReply
} from '../settings-dialog/save-confirmation.js';
import { providerClock } from './gate-labels.js';
import {
  mergeLiveProgressTemplate,
  setMergeLiveViewActive
} from './merge-live-progress.js';
import { pressureText } from './resource-usage.js';
import {
  conversationPayload,
  repoOperationResolveFields,
  resolveConnection
} from './tile-resolve.js';

/**
 * What each refusal of 배포 실행 means, in the vocabulary the server sends
 * (UI-s582 §3). An unknown reason travels through raw rather than being
 * translated into a sentence nobody can trace back to it.
 *
 * @type {Record<string, string>}
 */
const RUN_REFUSALS = {
  verify_not_declared: '검증 선언 없음',
  invalid_verify_request: '검증 요청 번호가 잘못됨',
  deploy_not_declared: '선언 없음',
  deploy_opted_out: '이 workspace에서 배포 실행이 꺼져 있음',
  deploy_in_flight: '배포 진행 중',
  deploy_request_save_failed: '배포 요청을 저장하지 못함',
  deploy_request_conflict: '이미 접수된 요청과 순서가 다름',
  invalid_deploy_request: '배포 요청 번호나 순서가 잘못됨',
  deployment_exit_missing: '이전 배포의 종료 기록 없음',
  deploy_launch_missing: '실행 시작 여부 미확인',
  supervisor_lost: '프로세스 종료 미확인',
  target_unresolved: '대상 tip을 확정하지 못함',
  remote_history_not_monotonic: '배포 워크트리와 원격 이력이 갈라짐'
};

/** @type {Record<string,string>} */
const WAIT_REASONS = {
  ready: '실행 차례',
  previous_verify: '앞선 검증 대기',
  previous_deploy: '앞선 배포 대기',
  verify_running: '앞선 검증 실행 중',
  deploy_running: '앞선 배포 실행 중',
  job_running: '머지 후 작업 실행 중',
  verify_retry: '검증 재시도 우선',
  deploy_retry: '배포 재시도 우선',
  job_retry: '머지 후 작업 재시도 우선',
  launch_pending: '실행 시작 여부 확인 중',
  execution_unconfirmed: '접수한 요청의 실행 기록 미확인',
  shelved: '연결된 PR 모두 보관 중',
  user_request: '사용자가 대기에서 제거함',
  newer_verify: '같은 PR 커밋이 새 기준에서 검증을 통과해 재시도를 종료함',
  cleanup_unconfirmed: '앞선 작업 종료 미확인',
  deployment_unconfirmed: '앞선 배포 결과 미확인',
  launch_identity_missing: '실행 기록 없음',
  launch_identity_mismatch: '실행 기록 불일치',
  marker_identity_mismatch: '종료 기록 불일치',
  group_exit_unconfirmed: '프로세스 종료 미확인'
};

/**
 * What each refusal of a running 취소 means, in the vocabulary the server
 * sends (UI-v474). An unknown reason travels through raw.
 *
 * @type {Record<string, string>}
 */
const CANCEL_REFUSALS = {
  repo_operation_cancel_unconfirmed: '취소 확인이 없음',
  repo_operation_missing: '작업 기록 없음',
  repo_operation_cancel_stale: '다른 실행으로 바뀜 · 최신 상태를 확인해 주세요',
  repo_operation_not_running: '아직 실행 전',
  repo_operation_finished: '이미 끝남',
  repo_operation_finishing: '이미 끝나는 중 · 결과대로 기록됩니다',
  repo_operation_held: '결과 확인 보류 중',
  repo_operation_cancel_unsupported:
    '이 실행은 취소를 지원하지 않음 (이전 버전에서 시작됨)',
  repo_operation_cancel_failed: '서버 오류',
  deployment_confirmation_stale: '배포 대상 또는 보류가 바뀌었습니다',
  cleanup_unconfirmed: '이전 실행 종료 미확인',
  deployment_unconfirmed: '실제 서비스 상태를 확인해야 합니다',
  launch_unconfirmed: '기동 여부 확인 불가',
  previous_exit_unconfirmed: '이전 실행 종료 미확인',
  marker_missing: '종료 기록 없음',
  deploy_lock_busy: '다른 배포가 진행 중입니다',
  deploy_lock_unavailable: '배포 잠금을 확인할 수 없습니다',
  deploy_lock_timeout: '배포 잠금 대기 시간 초과',
  read_only: '읽기 전용',
  forbidden: '쓰기 권한 없음',
  selection_changed: '목록이 바뀌었습니다. 최신 상태를 확인해 주세요',
  no_attachment: 'Worker가 연결되지 않음'
};

/** @typedef {{repo_id:string,request_id:string,placement?:'front'|'normal'}} ManualClick */
// The dialog and monitor have separate render lifetimes but share requests.
/** @type {Set<string>} */
const in_flight = new Set();
/** @type {Map<string,ManualClick>} */
const unacknowledged = new Map();
/** @type {Record<string,string>} */
const RUN_STATES = {
  queued: '접수 · 대기 중',
  running: '실행 중',
  failed: '실패',
  succeeded: '성공',
  retry_pending: '재시도 대기',
  cancelled: '취소'
};

/** @param {any} op */
function heldForSeat(op) {
  return op?.cancellation_reason === SEAT_WAIT_EXPIRED;
}

/**
 * The word for how one operation or request ended.
 *
 * @param {{op?:any,state:string}} row
 */
function endWord({ op, state }) {
  return heldForSeat(op)
    ? FAILURE_SENTENCES[SEAT_WAIT_EXPIRED]
    : RUN_STATES[state];
}

/**
 * @param {{transport?: (type:any,payload:any)=>Promise<any>, adopt:(root:string,queue:any)=>void, render:()=>void, pending?:Set<string>, canEdit?:(root:string)=>boolean}} options
 */
export function createAutoResolveControl(options) {
  /** @type {Set<string>} */
  const pending = options.pending || new Set();
  // A settings readback is partial. Never replace a subscription with it.
  /** @type {Map<string,{revision:number,repo_ops_auto_resolve:boolean}>} */
  const readbacks = new Map();

  /**
   * @param {string} root_dir
   * @param {number} expected_revision
   * @param {boolean} enabled
   */
  async function save(root_dir, expected_revision, enabled) {
    if (!options.transport || pending.has(root_dir)) {
      return;
    }
    pending.add(root_dir);
    options.render();
    try {
      const response = await options
        .transport('worker-queue-set-repo-ops-auto-resolve', {
          root_dir,
          expected_revision,
          enabled
        })
        .catch((error) => {
          if (!lostReply(error)) {
            throw error;
          }
          return null;
        });
      if (response?.queue) {
        options.adopt(root_dir, response.queue);
        if (!response.applied) {
          showToast('설정을 저장하지 못해 최신값을 불러왔습니다.', 'error');
        }
        return;
      }
      let settings = response?.queue_settings;
      if (!settings) {
        const result = await options.transport('get-session-defaults', {
          root_dir,
          with_queue: true,
          with_revision: true
        });
        if (result?.root_dir === root_dir) {
          settings = result.queue_settings;
        }
      }
      if (
        !hasRevision(settings) ||
        settings.revision < expected_revision ||
        typeof settings.repo_ops_auto_resolve !== 'boolean'
      ) {
        showToast('저장 결과 미확인 · 최신값을 확인하세요.', 'error');
        return;
      }
      readbacks.set(root_dir, {
        revision: settings.revision,
        repo_ops_auto_resolve: settings.repo_ops_auto_resolve
      });
      if (settings.repo_ops_auto_resolve !== enabled) {
        showToast('설정 변경이 확인되지 않아 최신값을 표시합니다.', 'error');
      }
    } catch {
      showToast('자동 해소 세션 설정을 확인하지 못했습니다.', 'error');
    } finally {
      pending.delete(root_dir);
      options.render();
    }
  }

  /**
   * @param {string} root_dir
   * @param {any} queue
   */
  return function autoResolveTemplate(root_dir, queue) {
    const readback = readbacks.get(root_dir);
    const current =
      readback && readback.revision > queue.revision ? readback : queue;
    const disabled =
      !root_dir ||
      !options.transport ||
      !hasRevision(queue) ||
      options.canEdit?.(root_dir) === false ||
      pending.has(root_dir);
    return html`<p class="ui-notice">
      <label class="worker-repo-drawer__hint">
        <input
          type="checkbox"
          data-seam="repo-ops-auto-resolve"
          .checked=${live(current.repo_ops_auto_resolve === true)}
          ?disabled=${disabled}
          @change=${(/** @type {Event} */ event) => {
            if (!disabled) {
              void save(
                root_dir,
                current.revision,
                /** @type {HTMLInputElement} */ (event.target).checked
              );
            }
          }}
        />
        자동 해소 세션
      </label>
      이 저장소의 수동·Worker 검증이나 배포가 실패하면 대화를 엽니다. 검증은
      검증끼리, 배포는 배포끼리 대화 하나를 공유하며 답은 현재 대상에만
      적용됩니다.
      ${queue.conversation_auto_launch === false
        ? html`<span class="ui-notice--warn"
            >전체 ‘대화 자동 기동’이 꺼져 있어 버튼으로만 열 수 있습니다.</span
          >`
        : '꺼 두면 버튼으로 열 수 있습니다.'}
    </p>`;
  };
}

/**
 * Build the Worker screen's repo-operation settings section.
 *
 * @param {{ queueStore: QueueStore, getWorkspacePath?: () => string, transport?: (type: any, payload?: unknown) => Promise<any>, onChanged?: () => void, onOpenScript?: (input: { lane: 'verify'|'deploy', base_sha: string, path: string, base_ref: string }, trigger_element: HTMLElement) => void }} options
 */
export function createRepoOpsSettings(options) {
  const queueStore = options.queueStore;
  const transport = options.transport;
  const doRender = options.onChanged || (() => {});
  const onOpenScript = options.onOpenScript;
  const autoResolve = createAutoResolveControl({
    transport,
    render: doRender,
    adopt: (root, queue) => {
      if (
        root === options.getWorkspacePath?.() &&
        queue.revision >= currentRevision()
      ) {
        queueStore.set(queue);
      }
    }
  });

  function autoResolveTemplate() {
    return autoResolve(options.getWorkspacePath?.() || '', currentQueue());
  }

  /** @returns {any} */
  function currentQueue() {
    return (queueStore && queueStore.get()) || {};
  }

  /** @returns {number} */
  function currentRevision() {
    const q = currentQueue();
    return typeof q.revision === 'number' ? q.revision : 0;
  }

  /** @param {any} res */
  function adopt(res) {
    if (queueStore && res && res.queue && typeof res.queue === 'object') {
      queueStore.set(res.queue);
    }
  }

  /**
   * @returns {any} The snapshot's `workspace_info` decoration (or an empty
   * shape: a pre-snapshot or legacy queue simply has nothing to show).
   */
  function currentWorkspaceInfo() {
    const info = currentQueue().workspace_info;
    return info && typeof info === 'object' ? info : {};
  }

  /**
   * @param {string} modifier
   * @param {string} label
   * @returns {import('lit-html').TemplateResult}
   */
  function badge(modifier, label) {
    return html`<span
      class="worker-repo-ops__vd-badge worker-repo-ops__vd-badge--${modifier}"
      >${label}</span
    >`;
  }

  /**
   * Format a timeout for display. `10분` reads; `600000` does not.
   *
   * @param {{timeout_ms: number, timeout_mode?: string}} declaration
   * @returns {string}
   */
  function formatLaneTimeout({ timeout_ms, timeout_mode }) {
    if (typeof timeout_ms !== 'number' || !Number.isFinite(timeout_ms)) {
      return '';
    }
    const minutes = timeout_ms / 60000;
    const label = timeout_mode === 'progress' ? '진행 없음' : 'timeout';
    return Number.isInteger(minutes)
      ? `${label} ${minutes}분`
      : `${label} ${timeout_ms / 1000}초`;
  }

  /**
   * The timeout badge for one declared lane, or nothing when the declaration
   * carries no readable timeout — an empty badge is a shape with no fact in it.
   *
   * @param {{timeout_ms: number, timeout_mode?: string}} declaration
   * @returns {import('lit-html').TemplateResult|string}
   */
  function laneTimeoutBadge(declaration) {
    const text = formatLaneTimeout(declaration);
    return text ? badge('config', text) : '';
  }

  /**
   * @param {'verify'|'deploy'} lane
   * @param {any} repo_ops
   * @param {{ script: string, timeout_ms: number }} declaration
   * @returns {import('lit-html').TemplateResult}
   */
  function laneScriptButton(lane, repo_ops, declaration) {
    // A host with no script viewer (the monitor's repo settings window, UI-f2sy
    // §7) shows the path as text: a link that opens nothing is a dead control.
    if (!onOpenScript) {
      return html`<code
        class="worker-repo-ops__vd-cmd"
        .textContent=${declaration.script}
      ></code>`;
    }
    return html`<button
      type="button"
      class="op-btn worker-repo-ops__vd-cmd worker-repo-ops__vd-cmd--link"
      .textContent=${declaration.script}
      @click=${(/** @type {MouseEvent} */ event) => {
        onOpenScript(
          {
            lane,
            base_sha: repo_ops.base_sha,
            path: declaration.script,
            base_ref: repo_ops.base_ref
          },
          /** @type {HTMLElement} */ (event.currentTarget)
        );
      }}
    ></button>`;
  }

  /**
   * The canonical repository this workspace's declaration was resolved against,
   * as the SERVER names it (`workspace_info.repo_ops.repo_id`). Every 배포 실행
   * click carries it so the server can refuse a click that came from a screen
   * pointed at another repository; a snapshot that does not carry it leaves the
   * button unclickable rather than sending a request that cannot be checked.
   *
   * @returns {string|null}
   */
  function currentRepoId() {
    const repo_ops = currentWorkspaceInfo().repo_ops;
    const repo_id =
      repo_ops && typeof repo_ops === 'object' ? repo_ops.repo_id : null;
    return typeof repo_id === 'string' && repo_id ? repo_id : null;
  }

  /** @type {{repo_id:string,placement:'front'|'normal'}|null} */
  let confirmation = null;
  /** @type {Partial<Record<'verify'|'deploy',ManualClick>>} */
  const sending = {};
  /** @type {{repo_id:string,operation_id:string}|null} */
  let accepted = null;

  /** @param {string} repo_id */
  function receipts(repo_id) {
    const rows = currentQueue().manual_deploy_requests;
    return /** @type {any[]} */ (Array.isArray(rows) ? rows : []).filter(
      (row) => row.repo_id === repo_id
    );
  }

  /** @param {string} repo_id
   * @param {'verify'|'deploy'} kind */
  function unconfirmed(repo_id, kind) {
    let pending = unacknowledged.get(kind + '-click:' + repo_id);
    if (!pending) {
      try {
        pending = JSON.parse(
          sessionStorage.getItem(kind + '-click:' + repo_id) || 'null'
        );
      } catch {
        return null;
      }
    }
    if (
      !pending ||
      pending.repo_id !== repo_id ||
      !pending.request_id ||
      (kind === 'deploy' &&
        (!pending.placement ||
          !['normal', 'front'].includes(pending.placement) ||
          receipts(repo_id).some(
            (row) => row.request_id === pending?.request_id
          )))
    ) {
      return null;
    }
    return pending;
  }

  /** @param {MouseEvent} event
   * @param {string} seam */
  function renderAndFocus(event, seam) {
    const lane = /** @type {HTMLElement} */ (event.currentTarget).closest(
      '[data-lane="deploy"]'
    );
    doRender();
    const focus = /** @type {HTMLElement|null} */ (
      lane?.querySelector('[data-seam="repo-ops-deploy-' + seam + '"]')
    );
    focus?.focus();
  }

  /** @param {string} [workspace] */
  function verifyRunButton(workspace = '') {
    const repo_id = currentRepoId();
    const pending = repo_id && unconfirmed(repo_id, 'verify');
    const busy = sending.verify?.repo_id === repo_id;
    return html`<button
      type="button"
      class="op-btn op-btn--primary"
      data-seam="repo-ops-verify-run"
      aria-label=${ifDefined(
        workspace
          ? workspace +
              (pending
                ? ' 검증 접수 미확인 · 같은 요청 다시 보내기'
                : ' 검증 실행')
          : undefined
      )}
      ?disabled=${!repo_id || busy}
      title="원격 기준 브랜치의 최신 커밋을 한 번 검증합니다. PR 머지 판정에는 쓰지 않습니다."
      @click=${() => {
        if (repo_id) {
          void runManual(
            'verify',
            pending || {
              repo_id,
              request_id: crypto.getRandomValues(new Uint32Array(4)).join('-')
            }
          );
        }
      }}
    >
      ${busy
        ? '검증 접수 중'
        : pending
          ? '검증 접수 미확인 · 같은 요청 다시 보내기'
          : '검증 실행'}
    </button>`;
  }

  /** @param {string} [workspace] */
  function deployRunButton(workspace = '') {
    const repo_id = currentRepoId();
    const prefix = workspace ? workspace + ' ' : '';
    const draft = confirmation;
    if (draft && draft.repo_id === repo_id) {
      return html` <select
          class="ui-select"
          aria-label=${prefix + '배포 순서'}
          data-seam="repo-ops-deploy-placement"
          @change=${(/** @type {Event} */ event) => {
            draft.placement =
              /** @type {HTMLSelectElement} */ (event.target).value === 'normal'
                ? 'normal'
                : 'front';
          }}
        >
          <option value="front" ?selected=${draft.placement === 'front'}>
            맨 앞 삽입
          </option>
          <option value="normal" ?selected=${draft.placement === 'normal'}>
            일반 대기
          </option>
        </select>
        <button
          type="button"
          class="op-btn op-btn--primary"
          data-seam="repo-ops-deploy-confirm"
          aria-label=${ifDefined(
            workspace ? prefix + '배포 실행 확인' : undefined
          )}
          @click=${() => {
            if (draft !== confirmation) {
              return;
            }
            confirmation = null;
            void runManual('deploy', {
              ...draft,
              request_id: crypto.getRandomValues(new Uint32Array(4)).join('-')
            });
          }}
        >
          실행
        </button>
        <button
          type="button"
          class="op-btn"
          data-seam="repo-ops-deploy-cancel"
          aria-label=${ifDefined(workspace ? prefix + '배포 취소' : undefined)}
          @click=${(/** @type {MouseEvent} */ event) => {
            confirmation = null;
            renderAndFocus(event, 'run');
          }}
        >
          취소
        </button>
        <span
          >맨 앞 삽입은 즉시 맨 앞에 접수해 진행 중인 작업이 끝나는 대로
          실행합니다. 일반 대기는 기존 순서를 지킵니다. 두 경우 모두 실행할 때
          원격 기준 브랜치의 최신 버전을 사용합니다.</span
        >`;
    }
    return html`<button
      type="button"
      class="op-btn worker-repo-ops__deploy-run"
      data-seam="repo-ops-deploy-run"
      aria-label=${ifDefined(workspace ? prefix + '배포 실행' : undefined)}
      ?disabled=${!repo_id || sending.deploy?.repo_id === repo_id}
      title=${repo_id
        ? '배포 대기 순서를 선택합니다'
        : '저장소를 확인할 수 없음'}
      @click=${(/** @type {MouseEvent} */ event) => {
        if (
          repo_id &&
          currentRepoId() === repo_id &&
          sending.deploy?.repo_id !== repo_id
        ) {
          confirmation = { repo_id, placement: 'front' };
          renderAndFocus(event, 'placement');
        }
      }}
    >
      배포 실행
    </button>`;
  }

  /** @type {Set<string>} */
  const resolving = new Set();

  /** @param {any} operation */
  async function resolveFailure(operation) {
    const { operation_id, repo_id } = operation;
    if (
      !transport ||
      repo_id !== currentRepoId() ||
      resolving.has(operation_id)
    ) {
      return;
    }
    resolving.add(operation_id);
    doRender();
    try {
      const res = await transport(
        'worker-resolve-in-session',
        conversationPayload(currentQueue(), 'repo-op:' + operation_id, {
          operation_id,
          expected_revision: currentRevision()
        })
      );
      if (repo_id !== currentRepoId()) {
        return;
      }
      if (res?.queue && res.queue.revision >= currentRevision()) {
        adopt(res);
      }
      if (res?.launched || res?.session === 'already_running') {
        showToast(
          res.launched
            ? '해결 세션을 열었습니다'
            : '열려 있는 세션으로 이동했습니다',
          'success'
        );
      } else {
        showToast(
          res?.conflict
            ? '작업 상태가 바뀌었습니다. 확인 후 다시 눌러 주세요.'
            : '세션을 열지 못했습니다 · ' + (res?.reason || '응답 없음'),
          'error'
        );
      }
    } catch {
      showToast('세션 요청 결과를 확인하지 못했습니다', 'error');
    } finally {
      resolving.delete(operation_id);
      doRender();
    }
  }

  /** @param {any} operation */
  function resolveButton(operation) {
    if (!operation) {
      return '';
    }
    const fields = repoOperationResolveFields(
      operation,
      resolving.has(operation.operation_id)
    );
    if (fields.resolve_action) {
      return html`<button
        type="button"
        class="op-btn"
        data-seam="repo-ops-resolve"
        ?disabled=${!fields.resolve_enabled}
        title=${fields.resolve_title || ''}
        @click=${() => void resolveFailure(operation)}
      >
        ${fields.conversation ? '열린 세션으로 이동' : '세션에서 해결'}
      </button>`;
    }
    const link = fields.conversation && resolveConnection(fields.conversation);
    return link?.ready
      ? html`<a
          class="op-btn"
          href=${link.url}
          target="_blank"
          rel="noopener noreferrer"
          >Discord에서 이어가기</a
        >`
      : '';
  }

  /**
   * A deployment receipt may still be waiting for its execution ID.
   *
   * @param {any} row
   * @param {any} op
   */
  function operationProgress(row, op) {
    const state = row.state;
    if (!op && state !== 'queued') {
      return '';
    }
    return mergeLiveProgressTemplate(
      {
        manual_repo: row.repo_id,
        last_line:
          state === 'failed'
            ? op?.output_tail?.trim().split('\n').at(-1)
            : null,
        elapsed_ms: ['failed', 'succeeded'].includes(state)
          ? op?.elapsed_ms
          : null,
        operation: {
          id: op?.operation_id ?? null,
          state,
          requested_at:
            state === 'retry_pending'
              ? (op?.retry?.first_failed_at ?? row.requested_at)
              : state === 'condition_wait'
                ? (op?.finished_at ?? row.requested_at)
                : row.requested_at,
          started_at: op?.started_at ?? null,
          path: op?.log_path ?? null,
          retried: op?.retry?.status === 'consumed'
        }
      },
      options.getWorkspacePath?.()
    );
  }

  /** @param {any} row */
  function operationTimes(row) {
    if (!row.terminal) {
      return '';
    }
    const start = formatTimestampLocal(row.op?.started_at);
    const end = formatTimestampLocal(
      row.op?.finished_at ?? row.request?.finished_at
    );
    const requested = formatTimestampLocal(row.requested_at);
    const text = [
      start ? '시작 ' + start : requested && '요청 ' + requested,
      end && '완료 ' + end
    ]
      .filter(Boolean)
      .join(' · ');
    return text
      ? html`<div class="worker-repo-ops__reason" data-operation-times>
          ${text}
        </div>`
      : '';
  }

  /** @param {any} op
   * @param {string[]} [affected] */
  function operationSubjects(op, affected = []) {
    /** @type {Map<string,string>} */
    const subjects = new Map(affected.map((id) => [id, id]));
    for (const { bead_id } of op?.subjects || []) {
      if (bead_id !== 'manual') {
        subjects.set(bead_id, bead_id);
      }
    }
    for (const { bead_id, pr_number } of op?.prs || []) {
      subjects.set(
        bead_id,
        `${subjects.get(bead_id) || bead_id} · PR #${pr_number}`
      );
    }
    return [...subjects.values()].join(', ');
  }

  /**
   * Use the receipt ID until the execution takes over the same row.
   *
   * @param {string} repo_id
   * @param {'verify'|'deploy'} kind
   */
  function laneRows(repo_id, kind) {
    const cards = currentQueue().repo_operations;
    const operations = /** @type {any[]} */ (
      Array.isArray(cards) ? cards : []
    ).filter((op) => op.repo_id === repo_id && op.kind === kind);
    const requests = kind === 'deploy' ? receipts(repo_id) : [];
    const linked = new Map(
      requests
        .filter((row) => row.execution_id)
        .map((row) => [row.execution_id, row])
    );
    const rows = operations.map((op) => {
      const request =
        op.source === 'manual' ? linked.get(op.operation_id) : null;
      if (request) {
        linked.delete(op.operation_id);
      }
      return { op, request };
    });
    for (const request of requests) {
      if (!request.execution_id || linked.has(request.execution_id)) {
        rows.push({ op: null, request });
      }
    }
    return rows
      .filter(
        ({ op, request }) => !op?.superseded_by && !request?.superseded_by
      )
      .map(({ op, request }) => {
        const state = op?.execution_hold
          ? 'unknown'
          : op?.condition_wait
            ? 'condition_wait'
            : (op?.state ?? request?.state ?? 'unknown');
        const wait = op?.wait ?? request?.wait;
        const position = wait?.position ?? null;
        const reason = wait?.reason || op?.hold_reason || request?.reason;
        const terminal = ['failed', 'succeeded', 'cancelled'].includes(state);
        const running = state === 'running';
        // The row of its PR shows any other verify that never got a seat. Only
        // this list can show one a person asked for, until they ask again.
        const no_seat =
          heldForSeat(op) &&
          op.source === 'manual' &&
          !operations.some(
            (other) =>
              other.source === 'manual' && other.requested_at > op.requested_at
          );
        const cancel_ids = op ? op.cancel_bead_ids : request?.cancel_bead_ids;
        return {
          kind,
          op,
          request,
          state,
          position,
          reason,
          terminal,
          running,
          held: no_seat || (!terminal && !running && position === null),
          removable:
            ['queued', 'retry_pending'].includes(state) &&
            Array.isArray(cancel_ids),
          affected: cancel_ids ?? op?.affected_bead_ids,
          requested_at: request?.requested_at ?? op?.requested_at ?? null,
          operation_id: op ? op.operation_id : request.operation_id,
          repo_id
        };
      });
  }

  /** @typedef {ReturnType<typeof laneRows>[number]} WaitRow */
  /** @typedef {'cancel'|'stop_condition'|'cancel_running'|'confirm_deploy'|'recheck'|'cancel_wait'} RemovalAction */
  /** @typedef {{rows:WaitRow[],excluded:WaitRow[],root:string,revision:number,action:RemovalAction,bulk:boolean,checked:boolean,verified_ids?:string[]}} Removal */
  /** @type {Removal|null} */
  let draft = null;
  /** @type {Set<string>} */
  const busy_rows = new Set();
  /** @type {Map<string,string>} */
  const notices = new Map();

  /** @param {WaitRow} row */
  function rowKey(row) {
    return JSON.stringify([
      row.repo_id,
      row.operation_id,
      row.op?.attempt_id,
      row.op?.target_sha,
      row.state,
      row.op?.execution_hold,
      row.op?.hold_reason,
      row.op?.run_started_at,
      row.op?.run_pid,
      row.op?.cancel_requested_at,
      row.removable,
      row.position,
      row.affected
    ]);
  }

  /** @param {WaitRow} row
   * @returns {RemovalAction} */
  function removalAction(row) {
    const { op } = row;
    if (row.removable) {
      return 'cancel';
    }
    if (!op?.attempt_id) {
      return 'recheck';
    }
    if (
      op.execution_hold === 'deployment_unconfirmed' &&
      op.target_sha &&
      op.hold_reason
    ) {
      return 'confirm_deploy';
    }
    if (row.state === 'condition_wait') {
      return 'stop_condition';
    }
    if (
      row.running &&
      Number.isFinite(op.run_started_at) &&
      Number.isInteger(op.run_pid)
    ) {
      return 'cancel_running';
    }
    return 'recheck';
  }

  /** @param {WaitRow} row */
  function bulkEligible(row) {
    if (!row.held || !row.removable) {
      return false;
    }
    if (row.kind === 'verify') {
      return row.op?.wait?.position === null;
    }
    return (
      row.state === 'queued' &&
      !row.op?.retry?.first_failure &&
      row.op?.retry?.first_failed_at == null &&
      !['consumed', 'absorbed'].includes(row.op?.retry?.status)
    );
  }

  /** @param {WaitRow} row */
  function removalSubject(row) {
    const sha = row.op?.target_sha ?? row.request?.target_sha;
    const name = row.request?.order
      ? '요청 #' + row.request.order
      : row.operation_id.slice(0, 8);
    const affected =
      operationSubjects(row.op, row.affected) ||
      (Array.isArray(row.affected) ? '연결 이슈 없음' : '영향 미확인');
    return [
      row.request || row.op?.source === 'manual' ? '수동' : '자동',
      row.kind === 'verify' ? '검증' : '배포',
      name,
      affected,
      sha?.slice(0, 8)
    ]
      .filter(Boolean)
      .join(' · ');
  }

  /** @param {Removal} selection */
  function sameRepository(selection) {
    return (
      !!selection.root &&
      selection.root === options.getWorkspacePath?.() &&
      selection.rows[0].repo_id === currentRepoId()
    );
  }

  function readOnlyReason() {
    if (
      location.pathname === '/next' ||
      location.pathname.startsWith('/next/') ||
      currentQueue().read_only === true ||
      !transport
    ) {
      return '읽기 전용';
    }
    if (currentQueue().can_write === false) {
      return '쓰기 권한 없음';
    }
    return !options.getWorkspacePath?.() || !hasRevision(currentQueue())
      ? '저장소 또는 판본 미확인'
      : '';
  }

  /** @param {Removal} selection */
  function isCurrent(selection) {
    if (
      !sameRepository(selection) ||
      readOnlyReason() ||
      currentRevision() !== selection.revision
    ) {
      return false;
    }
    const first = selection.rows[0];
    const current = new Set(laneRows(first.repo_id, first.kind).map(rowKey));
    return selection.rows.every((row) => current.has(rowKey(row)));
  }

  /** @param {Removal} selection
   * @param {any} reply */
  function adoptRemoval(selection, reply) {
    const queue = reply?.queue;
    if (
      !sameRepository(selection) ||
      !hasRevision(queue) ||
      queue.revision < currentRevision() ||
      (queue.root_dir && queue.root_dir !== selection.root) ||
      (queue.workspace_info?.repo_ops?.repo_id &&
        queue.workspace_info.repo_ops.repo_id !== selection.rows[0].repo_id)
    ) {
      return false;
    }
    adopt(reply);
    return true;
  }

  /** @param {Removal} selection */
  async function refreshRemoval(selection) {
    if (!transport || !sameRepository(selection)) {
      return;
    }
    try {
      const response = await transport('worker-repo-operation-dismiss', {
        root_dir: selection.root,
        removal: { action: 'snapshot' }
      });
      adoptRemoval(selection, response);
    } catch {
      showToast(
        '목록을 확인하지 못했습니다. 연결 후 다시 확인해 주세요.',
        'warning'
      );
    }
  }

  /** @param {Removal} selection */
  async function removeWaiting(selection) {
    const { rows, root, bulk } = selection;
    let revision = selection.revision;
    let removed = 0;
    let attempted = 0;
    let unknown = 0;
    let reason = '';
    try {
      for (const row of rows) {
        if (!sameRepository(selection) || readOnlyReason()) {
          reason = '저장소 또는 권한 변경';
          break;
        }
        if (currentRevision() > revision) {
          reason = '목록 변경';
          break;
        }
        attempted++;
        const response = await fetch('/api/worker/repo-operations/cancel', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal: AbortSignal.timeout(10000),
          body: JSON.stringify({
            root_dir: root,
            operation_id: row.operation_id,
            expected_revision: revision
          })
        });
        const result = await response.json();
        if (
          !response.ok ||
          result.ok !== true ||
          result.applied !== true ||
          !Number.isSafeInteger(result.revision) ||
          result.revision <= revision
        ) {
          if (result.conflict) {
            reason = '목록 변경';
          } else if (result.applied === false || response.status === 403) {
            reason =
              CANCEL_REFUSALS[result.reason || result.error] || '제거 거절';
          } else {
            reason = '응답 확인 불가';
            unknown = 1;
          }
          break;
        }
        revision = result.revision;
        removed++;
      }
    } catch {
      reason = '응답 확인 불가';
      unknown = 1;
    }
    const label = rows[0].kind === 'verify' ? '검증' : '배포';
    showToast(
      reason || bulk
        ? `${label} 제거 ${removed}건 · 결과 미확인 ${unknown}건 · 미시도 ${rows.length - attempted}건${reason ? ' · ' + reason : ''}`
        : label + ' 1건을 대기에서 제거했습니다',
      reason ? 'warning' : 'success',
      5000
    );
    await refreshRemoval(selection);
  }

  /** @param {Removal} selection */
  async function removeOne(selection) {
    if (!transport) {
      return;
    }
    const { root, revision, action } = selection;
    const row = selection.rows[0];
    const { op, operation_id, repo_id } = row;
    const target = {
      repo_id,
      operation_id,
      expected_revision: revision,
      attempt_id: op?.attempt_id ?? null,
      target_sha: op?.target_sha ?? null
    };
    const observed = {
      ...target,
      state: op?.state ?? row.state,
      execution_hold: op?.execution_hold ?? null,
      hold_reason: op?.hold_reason ?? null
    };
    const running = action === 'cancel_running';
    let reply;
    try {
      reply = running
        ? await transport('worker-repo-operation-cancel-running', {
            ...target,
            root_dir: root,
            started_at: op.run_started_at,
            pid: op.run_pid,
            confirmed: true
          })
        : action === 'confirm_deploy'
          ? await transport('worker-repo-operation-confirm-deployment', {
              ...observed,
              root_dir: root,
              confirmed: true,
              service_checked: selection.checked
            })
          : await transport('worker-repo-operation-dismiss', {
              root_dir: root,
              removal: {
                ...observed,
                action,
                ...(action === 'recheck' ? {} : { confirmed: true }),
                ...(action === 'cancel_wait'
                  ? { bead_ids: selection.verified_ids }
                  : {})
              }
            });
    } catch (error) {
      if (!lostReply(error) && /** @type {any} */ (error)?.code) {
        reply = { ok: false, reason: /** @type {any} */ (error).code };
      }
    }
    if (!sameRepository(selection)) {
      return;
    }
    const adopted = adoptRemoval(selection, reply);
    if (
      reply?.ok === true &&
      action === 'recheck' &&
      Array.isArray(reply.bead_ids) &&
      isCurrent(selection)
    ) {
      draft = {
        ...selection,
        action: 'cancel_wait',
        verified_ids: reply.bead_ids
      };
      return;
    }
    if (reply?.ok === false) {
      const code = reply.reason;
      const reason =
        CANCEL_REFUSALS[code] ||
        WAIT_REASONS[code] ||
        RUN_REFUSALS[code] ||
        code ||
        '응답 없음';
      notices.set(rowKey(row), reason);
      showToast(
        (running ? '취소하지 못했습니다 — ' : '제거하지 못했습니다 · ') +
          reason,
        'error'
      );
    } else if (
      reply?.ok !== true ||
      (!running && action !== 'recheck' && reply.applied !== true)
    ) {
      showToast(
        (running ? '취소 요청' : '제거') +
          ' 결과를 확인하지 못했습니다 · 작업 상태를 확인해 주세요',
        'error'
      );
    } else if (running) {
      showToast(
        reply.already_requested
          ? '이미 취소를 요청했습니다 · 종료 확인을 기다립니다'
          : '취소를 요청했습니다 · 종료가 확인되면 취소로 기록합니다',
        'success'
      );
    } else {
      showToast(
        action === 'recheck'
          ? '실행 기록을 다시 확인했습니다. 최신 상태를 확인해 주세요.'
          : action === 'stop_condition'
            ? '자동 재확인을 중단했습니다. 실패 이력은 유지됩니다.'
            : action === 'confirm_deploy'
              ? '배포 기록을 반영했습니다.'
              : '대기에서 제거했습니다.',
        action === 'recheck' ? 'info' : 'success'
      );
    }
    if (!adopted) {
      await refreshRemoval(selection);
    }
  }

  /** @param {Removal} selection */
  async function submitRemoval(selection) {
    if (
      !isCurrent(selection) ||
      selection.rows.some((row) => busy_rows.has(row.operation_id)) ||
      (selection.action === 'confirm_deploy' && !selection.checked)
    ) {
      return;
    }
    if (selection === draft) {
      draft = null;
    }
    for (const row of selection.rows) {
      busy_rows.add(row.operation_id);
      notices.delete(rowKey(row));
    }
    doRender();
    try {
      if (selection.action === 'cancel') {
        await removeWaiting(selection);
      } else {
        await removeOne(selection);
      }
    } finally {
      for (const row of selection.rows) {
        busy_rows.delete(row.operation_id);
      }
      doRender();
    }
  }

  /** @param {WaitRow} row */
  function exclusion(row) {
    if (row.state === 'queued' && row.position !== null) {
      return '순번 있음';
    }
    if (row.state === 'condition_wait') {
      return '조건 대기 · 자동 재확인 중단';
    }
    if (row.op?.execution_hold === 'deployment_unconfirmed') {
      return '서비스 확인 필요';
    }
    if (row.running) {
      return '실행 중 · 중단 요청 필요';
    }
    return row.state === 'retry_pending'
      ? '재시도 대기 · 이전 실행 확인 필요'
      : '기동 여부 재확인 필요';
  }

  /** @param {Removal} selection */
  function confirmationPanel(selection) {
    const { action, rows, root, excluded } = selection;
    const first = rows[0];
    const running = action === 'cancel_running';
    const service = action === 'confirm_deploy';
    const prefix = running ? 'repo-ops-cancel-running' : 'repo-ops-remove';
    const effect = running
      ? '실행을 멈춥니다. 종료가 확인된 뒤 취소로 기록하고 자동 재시도하지 않습니다.' +
        (first.kind === 'deploy'
          ? ' 이미 반영된 변경은 남을 수 있어 종료 후 배포 결과 확인이 필요합니다.'
          : '')
      : service
        ? (first.op.hold_reason.startsWith('cancelled:') ? '취소' : '실패') +
          '로 기록합니다. 실제 성공이 확인되면 그 결과를 따릅니다. 다음 배포가 시작될 수 있습니다.'
        : action === 'stop_condition'
          ? '실패 이력과 시도 횟수를 남기고 자동 재확인을 중단합니다.'
          : '대기와 자동 재시도를 중단합니다. 연결된 작업이 멈출 수 있습니다. PR과 이슈, 취소 이력은 유지됩니다.';
    const label = running
      ? '실행 중단 요청'
      : service
        ? '배포 결과 확인'
        : action === 'stop_condition'
          ? '자동 재확인 중단'
          : '대기 제거';
    return html`<div
      role="group"
      aria-label=${label + ' 확인'}
      data-seam=${prefix + '-confirmation'}
      class="ui-notice ui-notice--warn"
    >
      <strong>${label} · ${rows.length}건</strong>
      <div>
        <code class="worker-repo-ops__vd-cmd"
          >${root}${first.repo_id !== root ? ' · ' + first.repo_id : ''}</code
        >
      </div>
      ${rows.map(
        (row) =>
          html`<div>
            ${removalSubject(
              selection.verified_ids
                ? { ...row, affected: selection.verified_ids }
                : row
            )}${rows.length === 1 ? ' ' + effect : ''}
          </div>`
      )}
      ${rows.length > 1 ? effect : ''}
      ${excluded.length
        ? html`<details>
            <summary>
              제외 ${excluded.length}건 · 각 행의 제거로 개별 확인
            </summary>
            ${excluded.map(
              (row) =>
                html`<div>${removalSubject(row)} · ${exclusion(row)}</div>`
            )}
          </details>`
        : ''}
      ${service
        ? html`<label
            ><input
              type="checkbox"
              data-seam="repo-ops-service-checked"
              .checked=${live(selection.checked)}
              @change=${(/** @type {Event} */ event) => {
                selection.checked = /** @type {HTMLInputElement} */ (
                  event.target
                ).checked;
                doRender();
              }}
            />실제 서비스를 확인했습니다</label
          >`
        : ''}
      <div class="worker-repo-ops__vd-line">
        <button
          type="button"
          class="op-btn op-btn--danger"
          data-seam=${prefix + '-confirm'}
          ?disabled=${service && !selection.checked}
          @click=${() => {
            if (draft === selection) {
              void submitRemoval(selection);
            }
          }}
        >
          ${label}
        </button>
        <button
          type="button"
          class="op-btn"
          data-seam=${prefix + '-withdraw'}
          @click=${() => {
            draft = null;
            doRender();
          }}
        >
          되돌리기
        </button>
      </div>
    </div>`;
  }

  /** @param {WaitRow[]} rows
   * @param {WaitRow[]} [excluded] */
  function removalControl(rows, excluded) {
    if (!rows.length || rows[0].terminal) {
      return { button: '', confirm: '' };
    }
    const first = rows[0];
    const bulk = excluded !== undefined;
    const action = removalAction(first);
    const reason = readOnlyReason();
    const busy = rows.some((row) => busy_rows.has(row.operation_id));
    const pending =
      !bulk && first.running && Number.isFinite(first.op?.cancel_requested_at);
    const label = bulk
      ? first.kind === 'deploy'
        ? `시작 전 보류 제거 (${rows.length}건)`
        : `보류 항목 모두 제거 (${rows.length})`
      : '제거';
    const selection =
      draft &&
      draft.bulk === bulk &&
      draft.rows[0].operation_id === first.operation_id
        ? draft
        : null;
    const progress = busy
      ? action === 'cancel_running'
        ? '취소 요청 중'
        : action === 'recheck'
          ? '재확인 중'
          : '제거 처리 중'
      : label;
    const root = options.getWorkspacePath?.() || '';
    const revision = currentRevision();
    return {
      button: html`
        <button
          type="button"
          class="op-btn op-btn--danger"
          data-seam=${bulk ? 'repo-ops-remove-held' : 'repo-ops-remove'}
          ?disabled=${busy || pending || !!reason || !!selection}
          aria-label=${bulk ? label : removalSubject(first) + ' 제거'}
          title=${reason ||
          (action === 'recheck' ? '실행 여부를 한 번 다시 확인합니다' : label)}
          @click=${() => {
            const next = {
              rows,
              root,
              revision,
              bulk,
              action,
              excluded: excluded || [],
              checked: false
            };
            if (!isCurrent(next) || busy || pending) {
              return;
            }
            if (action === 'recheck') {
              void submitRemoval(next);
            } else {
              draft = next;
              doRender();
            }
          }}
        >
          ${progress}
        </button>
        ${pending
          ? html`<span data-seam="repo-ops-cancel-running-progress"
              >취소 중 · 종료 확인 대기</span
            >`
          : reason}
      `,
      confirm: selection ? confirmationPanel(selection) : ''
    };
  }

  /** @param {ReturnType<typeof laneRows>[number]} row */
  function operationRow(row) {
    const { op, request, state, position, held } = row;
    const reason =
      op?.cancellation_reason === 'newer_verify' ? 'newer_verify' : row.reason;
    const pressure =
      reason === 'resource_wait' && ['queued', 'retry_pending'].includes(state)
        ? (op?.wait ?? request?.wait)
        : null;
    const manual = !!request || op?.source === 'manual';
    const target = op?.target_sha ?? request?.target_sha;
    const subject = manual
      ? request?.order
        ? '#' + request.order
        : '#' + row.operation_id.slice(0, 8)
      : operationSubjects(op);
    const status =
      state === 'condition_wait'
        ? '조건 대기 ' + providerClock(op.next_retry_at)
        : endWord(row) || '결과 미확인';
    const detail =
      op?.execution_hold === 'deployment_unconfirmed'
        ? op.hold_reason?.startsWith('cancelled:')
          ? '취소로 멈춤 · 배포 결과 확인 필요'
          : deployHoldLabel(op)
        : pressure
          ? pressureText(pressure)
          : reason
            ? WAIT_REASONS[reason] || RUN_REFUSALS[reason] || reason
            : '';
    const removal = removalControl([row]);
    const notice = notices.get(rowKey(row));
    return html`<div
      data-operation-id=${row.operation_id}
      class=${held || state === 'failed' ? 'ui-notice--warn' : ''}
    >
      <div class="worker-repo-ops__vd-line">
        <strong
          >${held
            ? heldForSeat(op)
              ? '보류 · '
              : '보류 · 순번 미정 · '
            : position
              ? position + '번 · '
              : ''}${status}</strong
        >
        <span
          >${op?.auto_proceed ? '자동 진행' : manual ? '수동' : '자동'}
          ${subject}</span
        >
        ${request?.placement
          ? html`<span
              >${request.placement === 'front'
                ? '맨 앞 삽입'
                : '일반 대기'}</span
            >`
          : ''}
        <code
          >${target
            ? target.slice(0, 8)
            : state === 'queued'
              ? '대상 확정 전'
              : '대상 미확정'}</code
        >
        ${manual ? resolveButton(op) : ''} ${removal.button}
      </div>
      ${operationTimes(row)} ${removal.confirm}
      ${notice
        ? html`<div class="ui-notice--warn">
            ${notice}
            ${op?.log_path
              ? html`<code class="worker-repo-ops__vd-cmd"
                  >${op.log_path}</code
                >`
              : ''}
          </div>`
        : ''}
      ${detail
        ? html`<div class="worker-repo-ops__reason">${detail}</div>`
        : ''}
      ${pressure ? '' : operationProgress(row, op)}
    </div>`;
  }

  /** @param {string} repo_id
   * @param {'verify'|'deploy'} kind
   * @param {boolean} monitor */
  function laneActivity(repo_id, kind, monitor) {
    const rows = laneRows(repo_id, kind);
    const running = rows.filter((row) => row.running);
    const waiting = rows
      .filter((row) => !row.running && !row.held && !row.terminal)
      .sort((a, b) => a.position - b.position);
    const held = rows.filter((row) => row.held);
    const endTime = (/** @type {WaitRow} */ row) =>
      row.op?.finished_at ??
      (monitor ? row.request?.finished_at : null) ??
      row.requested_at;
    const history = rows
      .filter((row) => row.terminal && !row.held)
      .sort((a, b) => endTime(b) - endTime(a));
    const label = kind === 'verify' ? '검증' : '배포';
    return { rows, running, waiting, held, history, label };
  }

  function summary() {
    const repo_id = currentRepoId();
    if (!repo_id) {
      return [];
    }
    const kinds = /** @type {const} */ (['verify', 'deploy']);
    return kinds.flatMap((kind) => {
      const { rows, running, waiting, held, history, label } = laneActivity(
        repo_id,
        kind,
        true
      );
      if (!rows.length && !currentWorkspaceInfo().repo_ops[kind]) {
        return [];
      }
      const latest = history[0]?.state;
      const result = history.length ? endWord(history[0]) : '';
      return [
        {
          label,
          held: held.length,
          running: running.length,
          waiting: waiting.length,
          latest,
          result
        }
      ];
    });
  }

  /** @param {'verify'|'deploy'} kind
   * @param {string} [workspace]
   * @param {boolean} [writable] */
  function laneStatus(kind, workspace = '', writable = true) {
    const repo_id = currentRepoId();
    if (!repo_id) {
      return '';
    }
    const { rows, running, waiting, held, history, label } = laneActivity(
      repo_id,
      kind,
      Boolean(workspace)
    );
    if (workspace) {
      const last = history[0];
      const target = last?.op?.target_sha ?? last?.request?.target_sha;
      const end = last?.op?.finished_at ?? last?.request?.finished_at;
      const declared = currentWorkspaceInfo().repo_ops[kind];
      if (!declared && !rows.length) {
        return '';
      }
      return html`<div
        role="group"
        aria-label=${workspace + ' ' + label}
        data-lane=${kind}
      >
        <strong>${label}</strong>
        ${!declared
          ? '선언 없음'
          : !writable
            ? '읽기 전용'
            : typeof currentQueue().repo_ops_opt_out?.[kind] !== 'boolean'
              ? '설정 미확인'
              : kind === 'verify'
                ? verifyRunButton(workspace)
                : deployRunButton(workspace)}
        <span
          >최근 ${last ? endWord(last) : '기록 없음'} ${target?.slice(0, 8)}
          ${Number.isFinite(end)
            ? new Date(end).toLocaleString('ko-KR')
            : ''}</span
        >
        ${kind === 'deploy' && declared && writable
          ? deployNotice(repo_id)
          : ''}
      </div>`;
    }
    const counts = `실행 중 ${running.length}건 · 대기 ${waiting.length}건 · 보류 ${held.length}건`;
    const bulk = removalControl(
      held.filter(bulkEligible),
      rows.filter((row) => !row.terminal && !bulkEligible(row))
    );
    return html`<section
      class="worker-repo-ops__queue"
      role="status"
      ?data-verify-status=${kind === 'verify'}
      ?data-deploy-status=${kind === 'deploy'}
    >
      <div class="worker-repo-ops__vd-line">
        <strong>${label}</strong> ${counts} ${bulk.button}
      </div>
      ${bulk.confirm} ${kind === 'deploy' ? deployNotice(repo_id) : ''}
      ${rows.length === history.length
        ? html`<div class="worker-repo-ops__reason">
            진행 중이거나 대기 중인 작업이 없습니다.
          </div>`
        : ''}
      ${running.map(operationRow)} ${waiting.map(operationRow)}
      ${held.map(operationRow)}
      ${history.length
        ? html`<details>
            <summary>완료 이력 ${history.length}건</summary>
            ${history.map(operationRow)}
          </details>`
        : ''}
    </section>`;
  }

  /** @param {string} repo_id */
  function deployNotice(repo_id) {
    const pending = unconfirmed(repo_id, 'deploy');
    const rows = receipts(repo_id);
    const ack = accepted?.repo_id === repo_id ? accepted.operation_id : null;
    const busy = sending.deploy?.repo_id === repo_id;
    return html`
      ${busy
        ? '배포 접수 중'
        : pending
          ? html`<span class="ui-notice--warn">배포 접수 미확인</span>
              <button
                class="op-btn"
                type="button"
                data-seam="repo-ops-deploy-retry"
                @click=${() => void runManual('deploy', pending)}
              >
                같은 요청 다시 보내기
              </button>`
          : ''}
      ${ack && !rows.some((row) => row.operation_id === ack)
        ? '배포 요청을 접수했습니다'
        : ''}
    `;
  }

  /**
   * @returns {{ verify: boolean, deploy: boolean }} This workspace's per-kind
   * opt-out from the declared operations. A snapshot without the key is a
   * workspace that runs both.
   */
  function currentOptOut() {
    const stored = currentQueue().repo_ops_opt_out;
    return {
      verify: stored?.verify === true,
      deploy: stored?.deploy === true
    };
  }

  /**
   * The per-lane 「이 workspace에서 자동 실행」 checkbox (UI-lsti §4). Drawn only on a
   * DECLARED lane: there is nothing to skip where nothing is declared.
   *
   * @param {'verify'|'deploy'} lane
   * @param {boolean} opted_out
   * @returns {import('lit-html').TemplateResult}
   */
  function laneRunToggle(lane, opted_out) {
    return html`<label class="worker-repo-ops__lane-run">
      <input
        type="checkbox"
        .checked=${live(!opted_out)}
        @change=${(/** @type {Event} */ ev) =>
          void saveRepoOpsOptOut(
            lane,
            !(/** @type {HTMLInputElement} */ (ev.target).checked)
          )}
      />
      이 workspace에서 자동 실행
    </label>`;
  }

  /**
   * The 저장소 작업 선언 card (UI-q0uy §4.5): `repo-ops/config.toml` read from
   * the pinned base SHA consumed by the Worker.
   *
   * @param {any} repo_ops
   * @returns {import('lit-html').TemplateResult}
   */
  function repoOpsDeclarationSection(repo_ops) {
    const sha = typeof repo_ops.base_sha === 'string' ? repo_ops.base_sha : '';
    const source = `${repo_ops.source_path || 'repo-ops/config.toml'} @ ${
      repo_ops.base_ref || '?'
    }${sha ? `@${sha.slice(0, 7)}` : ''}`;
    const opt_out = currentOptOut();
    // 선언이 없으면 opt-out 값은 무해한 잔여물이다 — 건너뛸 대상이 없으므로
    // 흐림·배지·체크박스 어느 것도 그리지 않는다.
    const verify_skipped = Boolean(repo_ops.verify) && opt_out.verify;
    const deploy_skipped = Boolean(repo_ops.deploy) && opt_out.deploy;
    return html`<section class="worker-repo-ops__vd" data-seam="repo-ops">
      <p class="worker-repo-ops__vd-title">
        저장소 작업 선언
        <span class="worker-repo-ops__vd-src">${source}</span>
      </p>
      <div
        class="worker-repo-ops__lane${verify_skipped
          ? ' worker-repo-ops__lane--skipped'
          : ''}"
        data-lane="verify"
      >
        <span class="worker-repo-ops__lane-k">머지 전 검증</span>
        <span class="worker-repo-ops__lane-v"
          >${repo_ops.verify
            ? html`${laneScriptButton('verify', repo_ops, repo_ops.verify)}
              ${laneTimeoutBadge(repo_ops.verify)}
              ${verify_skipped
                ? badge('skipped', '이 workspace에서 건너뜀')
                : ''}
              ${verifyRunButton()}`
            : html`선언 없음${badge('absent', 'verify 없이 판정')}`}</span
        >
        <span class="worker-repo-ops__lane-d"
          >${verify_skipped
            ? '이 workspace에서는 검증 없이 판정합니다.'
            : repo_ops.verify
              ? '머지 전에 이 스크립트가 통과해야 자격을 얻습니다.'
              : '머지 자격은 PR/base/head 신선도·mergeability·리뷰 영수증으로만 판정합니다.'}</span
        >
        ${repo_ops.verify ? laneRunToggle('verify', opt_out.verify) : ''}
      </div>
      <div
        class="worker-repo-ops__lane${deploy_skipped
          ? ' worker-repo-ops__lane--skipped'
          : ''}"
        data-lane="deploy"
      >
        <span class="worker-repo-ops__lane-k">머지 후 배포</span>
        <span class="worker-repo-ops__lane-v"
          >${repo_ops.deploy
            ? html`${laneScriptButton('deploy', repo_ops, repo_ops.deploy)}
              ${laneTimeoutBadge(repo_ops.deploy)}
              ${deploy_skipped
                ? badge('skipped', '이 workspace에서 건너뜀')
                : ''}
              ${deployRunButton()}`
            : html`선언 없음${badge('absent', '배포 없음')}`}</span
        >
        <span class="worker-repo-ops__lane-d"
          >${deploy_skipped
            ? '이 workspace에서는 배포 없이 곧바로 정리로 넘어갑니다.'
            : repo_ops.deploy
              ? html`Worker가 <code>.worktrees/.repo-ops-deploy</code>에서 대상
                  SHA로 정렬한 뒤 1회 실행합니다.`
              : '머지 후 배포 단계 없이 곧바로 정리로 넘어갑니다.'}</span
        >
        ${repo_ops.deploy ? laneRunToggle('deploy', opt_out.deploy) : ''}
      </div>
      ${repo_ops.verify || repo_ops.deploy ? autoResolveTemplate() : ''}
    </section>`;
  }

  /**
   * The repository declaration surface and its explicit resolution state
   * (UI-wv97: the legacy verify fallback row is retired).
   *
   * @param {any} info
   * @returns {import('lit-html').TemplateResult}
   */
  function verifyDeploySection(info) {
    const repo_ops =
      info.repo_ops && typeof info.repo_ops === 'object' ? info.repo_ops : null;
    if (
      repo_ops &&
      (repo_ops.status === 'resolved' || repo_ops.status === 'absent')
    ) {
      return repoOpsDeclarationSection(repo_ops);
    }
    if (
      repo_ops &&
      (repo_ops.status === 'pending' || repo_ops.status === 'error')
    ) {
      return html`<section class="worker-repo-ops__vd" data-seam="repo-ops">
        <p class="worker-repo-ops__vd-title">
          저장소 작업 선언
          <span class="worker-repo-ops__vd-ro"
            >읽기 전용 — config에서 정의</span
          >
        </p>
        <div
          class="worker-repo-ops__vd-line worker-repo-ops__vd-absent"
          data-seam="repo-ops-status"
        >
          ${repo_ops.status === 'pending'
            ? '선언 확인 중'
            : html`선언 읽기
              실패${repo_ops.error_code
                ? html` — <code>${repo_ops.error_code}</code>`
                : ''}`}
        </div>
      </section>`;
    }
    // 선언 상태를 아직 모르는 스냅샷: repo-ops 확인 중으로만 말한다 — legacy
    // verify fallback은 UI-wv97에서 폐기됐다.
    return html`<section class="worker-repo-ops__vd" data-seam="repo-ops">
      <p class="worker-repo-ops__vd-title">저장소 작업 선언</p>
      <div class="worker-repo-ops__vd-line worker-repo-ops__vd-absent">
        선언 확인 중
      </div>
    </section>`;
  }

  /**
   * Send the per-kind workspace opt-out (UI-lsti §4). CAS-and-retry: the click
   * that lost a race is re-applied once against the revision the server just
   * returned, rather than silently dropping the user's decision.
   *
   * @param {'verify'|'deploy'} kind
   * @param {boolean} opted_out
   */
  async function saveRepoOpsOptOut(kind, opted_out) {
    if (!transport) {
      return;
    }
    const repo = currentRepoId();
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        const res = await transport('worker-repo-ops-opt-out-toggle', {
          kind,
          opted_out,
          expected_revision: currentRevision()
        });
        if (repo !== currentRepoId()) {
          return;
        }
        adopt(res);
        if (!res?.conflict || res.guarded || repo !== currentRepoId()) {
          if (!res?.queue || res.ok === false) {
            showToast(res?.reason || '자동 실행 설정 저장 미확인', 'error');
          }
          return;
        }
      }
      showToast('자동 실행 설정이 다시 변경되었습니다', 'error');
    } catch {
      showToast('자동 실행 설정 저장 미확인', 'error');
    } finally {
      doRender();
    }
  }

  /** @param {'verify'|'deploy'} kind
   * @param {ManualClick} click */
  async function runManual(kind, click) {
    const { repo_id, request_id } = click;
    const key = kind + '-click:' + repo_id;
    const label = kind === 'deploy' ? '배포' : '검증';
    if (!transport || currentRepoId() !== repo_id || in_flight.has(key)) {
      return;
    }
    in_flight.add(key);
    sending[kind] = click;
    try {
      sessionStorage.setItem(key, JSON.stringify(click));
    } catch {
      // Retry remains possible in this view without browser storage.
    }
    doRender();
    /** @type {any} */
    let res;
    try {
      res =
        kind === 'verify'
          ? await transport('worker-repo-operation-verify-run', {
              repo_id,
              request_id
            })
          : await transport('worker-repo-operation-deploy-run', {
              repo_id,
              request_id,
              placement: click.placement
            });
    } catch {
      res = null;
    }
    in_flight.delete(key);
    if (sending[kind] === click) {
      delete sending[kind];
    }
    const confirmed =
      res?.ok === true &&
      typeof res.operation_id === 'string' &&
      res.operation_id;
    const lost = !confirmed && res?.ok !== false;
    if (lost) {
      unacknowledged.set(key, click);
    } else {
      unacknowledged.delete(key);
    }
    try {
      if (
        !lost &&
        JSON.parse(sessionStorage.getItem(key) || 'null')?.request_id ===
          request_id
      ) {
        sessionStorage.removeItem(key);
      }
    } catch {
      // The in-memory key is enough to retry when session storage is disabled.
    }
    if (currentRepoId() !== repo_id) {
      return;
    }
    if (confirmed) {
      if (kind === 'deploy') {
        accepted = { repo_id, operation_id: res.operation_id };
      }
      showToast(label + ' 요청을 접수했습니다', 'success');
    } else if (!lost) {
      const reason = typeof res.reason === 'string' ? res.reason : '';
      const sentence = Object.hasOwn(RUN_REFUSALS, reason)
        ? RUN_REFUSALS[reason]
        : reason || label + ' 요청을 접수하지 못했습니다';
      showToast(`${label} 실행 거부 — ${sentence}`, 'error');
    }
    if (res?.queue && res.queue.revision >= currentRevision()) {
      adopt(res);
    }
    doRender();
  }

  /**
   * The two §10 lists. Their MEMBERSHIP comes entirely from the pinned policy
   * the server projects — this map only says each contract token in Korean and
   * falls back to the token itself, so a contract that gains an entry shows up
   * here without anyone editing a sentence into the client.
   *
   * @type {Record<string, string>}
   */
  const POLICY_TOKEN_LABELS = {
    owned_deploy_worktree_fetch_detached_alignment_recreate:
      '전용 배포 워크트리 정렬·복구',
    recovered_pre_execution_fetch_timeout_retry_once: 'fetch 타임아웃 1회 복구',
    repo_serial_lock_wait: '저장소 순차 실행 대기',
    restart_operation_adoption: '재시작 후 작업 인계',
    exact_input_exit_zero_evidence_adoption: '동일 입력 성공 증거 인계',
    descendant_success_covers_ancestor_rows: '최신 SHA 성공이 이전 행 커버',
    owned_verify_candidate_cleanup: '검증 임시 체크아웃 정리',
    bounded_single_script_retry_exceeded: '단일 스크립트 재시도 한도 초과',
    baseline_failure_ignore: '기존 실패 무시',
    config_or_script_deletion_to_bypass_gate:
      '설정·스크립트 삭제로 게이트 우회',
    credential_entry: '자격증명 입력·출력',
    destructive_action: '파괴적 작업',
    history_rewrite: '히스토리 재작성',
    agent_self_report_as_success: '세션 자기보고를 성공 처리'
  };

  /**
   * @param {string} title
   * @param {string[]} tokens
   * @param {string} seam
   * @returns {import('lit-html').TemplateResult}
   */
  function policyList(title, tokens, seam) {
    return html`<div class="worker-repo-ops__policy-group" data-policy=${seam}>
      <div class="worker-repo-ops__policy-label">${title}</div>
      <ul class="worker-repo-ops__policy-list">
        ${tokens.map(
          (token) =>
            html`<li data-token=${token}>
              ${POLICY_TOKEN_LABELS[token] || token}
            </li>`
        )}
      </ul>
    </div>`;
  }

  /**
   * The pinned automation policy (schema 3): what the Worker does by itself and
   * what it never does. There is no ladder surface any more — the one automatic
   * step left (`script_retry`) is always on and shows its outcome on the failure
   * card, so the reference the reader still needs here is the two §10 lists.
   *
   * @returns {import('lit-html').TemplateResult|string}
   */
  function policySection() {
    const q = currentQueue();
    const policy =
      q.repo_operation_policy && typeof q.repo_operation_policy === 'object'
        ? q.repo_operation_policy
        : null;
    if (!policy) {
      return '';
    }
    return html`<section
      class="worker-repo-ops__repair"
      data-seam="repo-ops-policy"
    >
      <details class="worker-repo-ops__policy" data-seam="policy-lists">
        <summary>
          Worker 자동 처리 기준
          <span class="worker-repo-ops__policy-count"
            >자동 ${(policy.worker_automatic || []).length} · 금지
            ${(policy.never_automatic || []).length}</span
          >
        </summary>
        ${policy.supported === false
          ? html`<div
              class="worker-repo-ops__policy-group"
              data-policy="policy-schema"
            >
              ${`계약 스키마 불일치 — 자동 재시도가 정지되었습니다 (v${policy.schema_version})`}
            </div>`
          : ''}
        ${policyList(
          'Worker가 자동 처리',
          policy.worker_automatic || [],
          'worker-automatic'
        )}
        ${policyList(
          '자동으로 하지 않음',
          policy.never_automatic || [],
          'never-automatic'
        )}
      </details>
    </section>`;
  }

  return {
    autoResolveTemplate,
    summary,
    /** @param {string} name
     * @param {boolean} [writable] */
    overview(name, writable = true) {
      if (
        !currentWorkspaceInfo().repo_ops?.deploy ||
        confirmation?.repo_id !== currentRepoId()
      ) {
        confirmation = null;
      }
      return html`${laneStatus('verify', name, writable)}${laneStatus(
        'deploy',
        name,
        writable
      )}`;
    },
    /** @returns {import('lit-html').TemplateResult} */
    template() {
      if (draft && !isCurrent(draft)) {
        draft = null;
      }
      if (
        confirmation &&
        (confirmation.repo_id !== currentRepoId() ||
          !currentWorkspaceInfo().repo_ops?.deploy)
      ) {
        confirmation = null;
      }
      // Operational reference, not a daily control — collapsed until needed.
      return html`<details
        class="worker-repo-ops-settings"
        data-merge-live-paused
        @toggle=${(/** @type {Event} */ event) => {
          const panel = /** @type {HTMLDetailsElement} */ (event.currentTarget);
          setMergeLiveViewActive(panel, panel.open);
        }}
      >
        <summary class="worker-repo-ops-settings__summary">
          저장소 작업 · 검증/배포 선언
        </summary>
        ${verifyDeploySection(currentWorkspaceInfo())}
        ${currentWorkspaceInfo().repo_ops?.verify ||
        currentWorkspaceInfo().repo_ops?.deploy
          ? html`<p class="ui-notice">
              수동 실행은 자동 설정을 바꾸지 않습니다. 실패 시 사용할 도구와
              모델은 설정 → 세션 → ‘Worker가 막혔을 때 여는 대화’에서
              선택합니다.
            </p>`
          : ''}
        ${laneStatus('verify')} ${laneStatus('deploy')} ${policySection()}
      </details>`;
    }
  };
}
