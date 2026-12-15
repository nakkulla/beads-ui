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
import { showToast } from '../../utils/toast.js';

/**
 * What each refusal of 배포 실행 means, in the vocabulary the server sends
 * (UI-s582 §3). An unknown reason travels through raw rather than being
 * translated into a sentence nobody can trace back to it.
 *
 * @type {Record<string, string>}
 */
const DEPLOY_RUN_REFUSALS = {
  deploy_not_declared: '선언 없음',
  deploy_opted_out: '이 workspace에서 배포 실행이 꺼져 있음',
  deploy_in_flight: '배포 진행 중',
  deploy_request_save_failed: '배포 요청을 저장하지 못함',
  deploy_request_conflict: '이미 접수된 요청과 순서가 다름',
  invalid_deploy_request: '배포 요청 번호나 순서가 잘못됨',
  deployment_exit_missing: '이전 배포의 종료 기록 없음',
  deploy_launch_missing: '실행 시작 여부 미확인',
  supervisor_lost: '배포 프로세스 종료 미확인',
  target_unresolved: '대상 tip을 확정하지 못함',
  remote_history_not_monotonic: '배포 워크트리와 원격 이력이 갈라짐'
};

/** @typedef {{repo_id:string,request_id:string,placement:'front'|'normal'}} DeployClick */
/** @type {Record<string,string>} */
const DEPLOY_STATES = {
  queued: '접수 · 대기 중',
  running: '실행 중',
  failed: '실패',
  succeeded: '성공',
  retry_pending: '재시도 대기',
  cancelled: '취소'
};

/**
 * Build the Worker screen's repo-operation settings section.
 *
 * @param {{ queueStore: QueueStore, transport?: (type: any, payload?: unknown) => Promise<any>, onChanged?: () => void, onOpenScript?: (input: { lane: 'verify'|'deploy', base_sha: string, path: string, base_ref: string }, trigger_element: HTMLElement) => void }} options
 */
export function createRepoOpsSettings(options) {
  const queueStore = options.queueStore;
  const transport = options.transport;
  const doRender = options.onChanged || (() => {});
  const onOpenScript = options.onOpenScript;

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
  /** @type {DeployClick|null} */
  let sending = null;
  /** @type {DeployClick|null} */
  let unknown = null;
  /** @type {{repo_id:string,operation_id:string}|null} */
  let accepted = null;

  /** @param {string} repo_id */
  function receipts(repo_id) {
    const rows = currentQueue().manual_deploy_requests;
    return /** @type {any[]} */ (Array.isArray(rows) ? rows : []).filter(
      (row) => row.repo_id === repo_id
    );
  }

  /** @param {string} repo_id */
  function unconfirmed(repo_id) {
    let pending = unknown?.repo_id === repo_id ? unknown : null;
    if (!pending) {
      try {
        pending = JSON.parse(
          sessionStorage.getItem('deploy-click:' + repo_id) || 'null'
        );
      } catch {
        return null;
      }
    }
    if (
      !pending ||
      pending.repo_id !== repo_id ||
      !pending.request_id ||
      !['normal', 'front'].includes(pending.placement) ||
      receipts(repo_id).some((row) => row.request_id === pending?.request_id)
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

  function deployRunButton() {
    const repo_id = currentRepoId();
    const draft = confirmation;
    if (draft && draft.repo_id === repo_id) {
      return html` <select
          class="ui-select"
          aria-label="배포 순서"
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
          @click=${() => {
            if (draft !== confirmation) {
              return;
            }
            confirmation = null;
            void runDeploy({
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
      ?disabled=${!repo_id || sending?.repo_id === repo_id}
      title=${repo_id
        ? '배포 대기 순서를 선택합니다'
        : '저장소를 확인할 수 없음'}
      @click=${(/** @type {MouseEvent} */ event) => {
        if (
          repo_id &&
          currentRepoId() === repo_id &&
          sending?.repo_id !== repo_id
        ) {
          confirmation = { repo_id, placement: 'front' };
          renderAndFocus(event, 'placement');
        }
      }}
    >
      배포 실행
    </button>`;
  }

  function deployStatus() {
    const repo_id = currentRepoId();
    if (!repo_id) {
      return '';
    }
    const pending = unconfirmed(repo_id);
    const rows = receipts(repo_id).sort((a, b) => b.order - a.order);
    const ack = accepted?.repo_id === repo_id ? accepted.operation_id : null;
    const busy = sending?.repo_id === repo_id;
    if (!busy && !pending && !rows.length && !ack) {
      return '';
    }
    /** @param {any} row */
    function receipt(row) {
      const reason = row.reason
        ? DEPLOY_RUN_REFUSALS[row.reason] || row.reason
        : '';
      return html`<div
        class=${row.state === 'failed' || !DEPLOY_STATES[row.state]
          ? 'ui-notice--warn'
          : ''}
        data-operation-id=${row.operation_id}
      >
        수동 배포 #${row.order} ·
        ${row.placement === 'front' ? '맨 앞 삽입' : '일반 대기'} ·
        ${row.target_sha
          ? row.target_sha.slice(0, 8)
          : row.state === 'queued'
            ? '대상 확정 전'
            : '대상 미확정'}
        · ${DEPLOY_STATES[row.state] || '결과 미확인'} ${reason}
      </div>`;
    }
    return html`<div class="ui-notice" role="status" data-deploy-status>
      ${busy
        ? '배포 접수 중'
        : pending
          ? html`<span class="ui-notice--warn">배포 접수 미확인</span>
              <button
                class="op-btn"
                type="button"
                data-seam="repo-ops-deploy-retry"
                @click=${() => void runDeploy(pending)}
              >
                같은 요청 다시 보내기
              </button>`
          : ''}
      ${ack && !rows.some((row) => row.operation_id === ack)
        ? '배포 요청을 접수했습니다'
        : ''}
      ${rows.slice(0, 3).map(receipt)}
      ${rows.length > 3
        ? html`<details>
            <summary>이전 요청 ${rows.length - 3}건</summary>
            ${rows.slice(3).map(receipt)}
          </details>`
        : ''}
    </div>`;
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
   * The per-lane 「이 workspace에서 실행」 checkbox (UI-lsti §4). Drawn only on a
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
        .checked=${!opted_out}
        @change=${(/** @type {Event} */ ev) =>
          void saveRepoOpsOptOut(
            lane,
            !(/** @type {HTMLInputElement} */ (ev.target).checked)
          )}
      />
      이 workspace에서 실행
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
                : ''}`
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
                : deployRunButton()}`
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
    const res = await transport(
      /** @type {any} */ ('worker-repo-ops-opt-out-toggle'),
      { kind, opted_out, expected_revision: currentRevision() }
    );
    adopt(res);
    if (res && res.conflict) {
      const retried = await transport(
        /** @type {any} */ ('worker-repo-ops-opt-out-toggle'),
        { kind, opted_out, expected_revision: currentRevision() }
      );
      adopt(retried);
    }
    doRender();
  }

  /** @param {DeployClick} click */
  async function runDeploy(click) {
    const { repo_id, request_id, placement } = click;
    if (
      !transport ||
      currentRepoId() !== repo_id ||
      sending?.repo_id === repo_id
    ) {
      return;
    }
    sending = click;
    try {
      sessionStorage.setItem('deploy-click:' + repo_id, JSON.stringify(click));
    } catch {
      // Retry remains possible in this view without browser storage.
    }
    doRender();
    /** @type {any} */
    let res;
    try {
      res = await transport('worker-repo-operation-deploy-run', {
        repo_id,
        request_id,
        placement
      });
    } catch {
      res = null;
    }
    if (sending === click) {
      sending = null;
    }
    const confirmed =
      res?.ok === true &&
      typeof res.operation_id === 'string' &&
      res.operation_id;
    const lost = !confirmed && res?.ok !== false;
    unknown = lost ? click : null;
    try {
      if (
        !lost &&
        JSON.parse(sessionStorage.getItem('deploy-click:' + repo_id) || 'null')
          ?.request_id === request_id
      ) {
        sessionStorage.removeItem('deploy-click:' + repo_id);
      }
    } catch {
      // The in-memory key is enough to retry when session storage is disabled.
    }
    if (currentRepoId() !== repo_id) {
      return;
    }
    if (confirmed) {
      accepted = { repo_id, operation_id: res.operation_id };
      showToast('배포 요청을 접수했습니다', 'success');
    } else if (!lost) {
      const reason = typeof res.reason === 'string' ? res.reason : '';
      const sentence = Object.hasOwn(DEPLOY_RUN_REFUSALS, reason)
        ? DEPLOY_RUN_REFUSALS[reason]
        : reason || '배포를 접수하지 못했습니다';
      showToast(`배포 실행 거부 — ${sentence}`, 'error');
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
    /** @returns {import('lit-html').TemplateResult} */
    template() {
      if (
        confirmation &&
        (confirmation.repo_id !== currentRepoId() ||
          currentOptOut().deploy ||
          !currentWorkspaceInfo().repo_ops?.deploy)
      ) {
        confirmation = null;
      }
      // Operational reference, not a daily control — collapsed until needed.
      return html`<details class="worker-repo-ops-settings">
        <summary class="worker-repo-ops-settings__summary">
          저장소 작업 · 검증/배포 선언
        </summary>
        ${verifyDeploySection(currentWorkspaceInfo())} ${deployStatus()}
        ${policySection()}
      </details>`;
    }
  };
}
