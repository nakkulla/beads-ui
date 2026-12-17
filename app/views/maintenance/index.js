import { html, nothing, render } from 'lit-html';
import { timedRead } from '../../data/channel-recovery.js';
import {
  formatTimestampLocal,
  formatTimestampTitle
} from '../../utils/relative-time.js';
import {
  amendmentDetails,
  amendmentResult,
  evidenceDetails,
  staleEvidence
} from './amendment.js';
import { createCorrections, turnCheck } from './corrections.js';
import { createSchedule } from './schedule.js';

/** @type {Record<string,string>} */
const FAILURE_LABELS = {
  timeout: '5분 실행 제한 초과',
  command_failed: '명령 실패',
  parse_failed: '보고 해석 실패',
  unsupported_version: '지원하지 않는 보고 버전'
};

/**
 * Show a report period bound in local time; a date-only or unparsable value
 * stays as the provider gave it, and a missing one reads as `—`.
 *
 * @param {unknown} value
 * @returns {string}
 */
function periodBound(value) {
  if (typeof value !== 'string' || value.length === 0) {
    return '—';
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return value;
  }
  return formatTimestampLocal(value) || value;
}

/**
 * Render an action using the shared control style.
 *
 * @param {string} label
 * @param {()=>unknown} action
 * @param {boolean} disabled
 */
function button(label, action, disabled = false) {
  return html`<button
    type="button"
    class="op-btn"
    ?disabled=${disabled}
    @click=${action}
  >
    ${label}
  </button>`;
}
/**
 * Manage the shared report while the maintenance tab is visible.
 *
 * @param {HTMLElement} root
 * @param {{gotoIssue:(id:string)=>void,switchWorkspace:(owner:string)=>Promise<boolean>,getWorkspacePath:()=>string|undefined, working?:()=>boolean}} navigation */
export function createMaintenanceView(root, navigation) {
  /** @type {any} */
  let snapshot = {};
  /** @type {Map<string,{status:string,revision:string,bead_id?:string,bead_roots:Record<string,string>,row?:any}>} */
  const decisions = new Map();
  /** @type {Map<string,Confirmation>} */
  const pending = new Map();
  /** @type {Map<string,Confirmation>} */
  const latest = new Map();
  /** @type {Map<string,string>} */
  const messages = new Map();
  /** @type {Map<string,{busy?:boolean,revision?:string,error?:string,bead_id?:string,bead_roots?:Record<string,string>}>} */
  const sessions = new Map();
  /** @typedef {{item:string,revision:string,decision:string,evidence?:string}} Confirmation */
  /** @type {Confirmation|null} */
  let confirmation = null;
  let active = false;
  let loading = false;
  let generation = 0;
  let error = '';
  let timer = 0;
  let report_ready = false;
  const corrections = createCorrections({
    button,
    list,
    periodBound,
    post,
    canWrite: () => active && report_ready && !loading && !schedule.busy,
    draw,
    refresh: refreshCorrections
  });
  const schedule = createSchedule({
    root,
    working: navigation.working,
    button,
    post,
    draw,
    cleanup: () => (report_ready ? snapshot.report.cleanup : null),
    canWrite: () =>
      active &&
      !corrections.busy &&
      !pending.size &&
      ![...sessions.values()].some((s) => s.busy),
    refresh: () => refreshCorrections(true)
  });

  /**
   * Retire any browser read still in flight after the write.
   *
   * @param {boolean} settings
   */
  function refreshCorrections(settings = false) {
    generation++;
    loading = false;
    report_ready = false;
    if (active && document.visibilityState !== 'hidden') {
      void read(true);
      if (settings) {
        void schedule.read();
      }
    } else {
      draw();
    }
  }
  /** @param {boolean} force */
  function refreshAll(force = false) {
    void read(force);
    void schedule.read();
  }
  /**
   * Link a reported issue through its owning workspace.
   *
   * @param {string} id
   * @param {Record<string,string>} roots
   */
  function bead(id, roots) {
    const owner = roots?.[id];
    if (!owner) {
      return id ?? '—';
    }
    return html`<a
      href="#/maintenance?issue=${encodeURIComponent(id)}"
      @click=${async (/** @type {MouseEvent} */ ev) => {
        ev.preventDefault();
        if (
          navigation.getWorkspacePath() === owner ||
          (await navigation.switchWorkspace(owner))
        ) {
          navigation.gotoIssue(id);
        }
      }}
      >${id}</a
    >`;
  }
  /** @param {string} item */
  function currentRow(item) {
    return snapshot.report?.pending_approvals?.find(
      (/** @type {any} */ row) => row.item === item
    );
  }
  /** @param {any} row */
  function decisionResult(row) {
    const done = decisions.get(row.item);
    return !row.revision || done?.revision === row.revision ? done : undefined;
  }
  /** @param {any} row */
  function decisionLock(row) {
    return (
      row.lock_reason ||
      (!row.plain || !row.kind ? '원문 확인 실패' : '') ||
      (snapshot.report.decision_version !== 1 ? '결정 기능 미지원' : '') ||
      (!row.revision ? '판본 확인 실패' : '')
    );
  }
  /** Clear choices and temporary results tied to a superseded revision. */
  function reconcileApprovals() {
    for (const [item, record] of decisions) {
      const row = currentRow(item);
      if (row?.revision && row.revision !== record.revision) {
        decisions.delete(item);
      }
    }
    for (const [item, session] of sessions) {
      if (
        session.revision &&
        !session.busy &&
        currentRow(item)?.revision !== session.revision
      ) {
        sessions.delete(item);
      }
    }
    if (confirmation) {
      const row = currentRow(confirmation.item);
      if (
        !row ||
        row.revision !== confirmation.revision ||
        decisionLock(row) ||
        decisionResult(row) ||
        (confirmation.decision === 'approve' && row.approve_block_reason) ||
        (confirmation.decision === 'stale' &&
          (snapshot.report.amendment_version !== 1 ||
            staleEvidence(row)?.digest !== confirmation.evidence))
      ) {
        confirmation = null;
      }
    }
  }
  /**
   * Display the latest requested report while preserving the last successful read.
   *
   * @param {boolean} force */
  async function read(force = false) {
    const current = ++generation;
    report_ready = false;
    loading = true;
    draw();
    try {
      const response = await timedRead(
        fetch('/api/maintenance/report' + (force ? '?refresh=1' : ''))
      );
      if (!response.ok) {
        throw new Error(String(response.status));
      }
      const data = await response.json();
      if (current !== generation) {
        return;
      }
      if (data.report) {
        for (const item of messages.keys()) {
          const next = data.report.pending_approvals?.find(
            (/** @type {any} */ row) => row.item === item
          );
          if (!next || next.revision !== currentRow(item)?.revision) {
            messages.delete(item);
          }
        }
        snapshot = data;
      }
      for (const [item, record] of Object.entries(data.decisions ?? {})) {
        const done = /** @type {any} */ (record);
        const previous = decisions.get(item);
        const revision = currentRow(item)?.revision;
        if (revision && revision !== done.revision) {
          continue;
        }
        decisions.set(
          item,
          previous?.revision === done.revision ? { ...previous, ...done } : done
        );
      }
      reconcileApprovals();
      error = '';
      report_ready = data.state === 'ok' && Boolean(data.report);
      if (data.state === 'busy') {
        error = '다른 정리 요청을 처리 중입니다.';
      }
      if (data.error) {
        const { reason, message } = data.error;
        error = FAILURE_LABELS[reason] ?? '보고 조회 실패';
        if (message && message !== reason && message !== error) {
          error += ' · ' + message;
        }
      }
    } catch (err) {
      if (current === generation) {
        error = String(err);
      }
    } finally {
      if (current === generation) {
        loading = false;
        draw();
      }
    }
  }
  /**
   * Delay changes the notice, not the outcome. Continue listening for this
   * exact response, including its JSON body.
   *
   * @param {string} endpoint
   * @param {object} payload
   * @param {()=>void} delayed
   */
  async function post(endpoint, payload, delayed) {
    const deadline = window.setTimeout(delayed, 30000);
    try {
      const response = await fetch('/api/maintenance/' + endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      const data = await response.json();
      return !response.ok && data?.ok ? { ok: false } : data;
    } finally {
      window.clearTimeout(deadline);
    }
  }
  /**
   * Open one session per manual kind or amendment item.
   *
   * @param {string} kind
   * @param {{item:string,revision:string}} [row]
   */
  async function open(kind, row) {
    const key = row?.item ?? kind;
    if (schedule.busy || sessions.get(key)?.busy) {
      return;
    }
    const entry = { busy: true, revision: row?.revision, error: '' };
    const unknown = () => {
      if (sessions.get(key) === entry) {
        entry.busy = false;
        entry.error =
          '세션 열기 결과를 확인하지 못했습니다 · 세션 목록을 확인하세요';
        draw();
      }
    };
    sessions.set(key, entry);
    draw();
    try {
      const result = await post(
        'open',
        row ? { kind, item: row.item, revision: row.revision } : { kind },
        unknown
      );
      if (sessions.get(key) !== entry) {
        return;
      }
      if (!row && !result?.bead_id) {
        if (result?.unknown) {
          unknown();
        } else {
          sessions.set(key, {
            error: '세션 열기 오류 · 실행 조건을 확인하세요'
          });
        }
      } else {
        sessions.set(key, row ? { ...result, revision: row.revision } : result);
      }
    } catch {
      if (sessions.get(key) !== entry) {
        return;
      }
      unknown();
    }
    if (row && currentRow(key)?.revision !== row.revision) {
      sessions.delete(key);
    }
    draw();
  }
  /**
   * Submit the confirmed revision and keep its result across refreshes.
   *
   * @param {any} row
   * @param {Confirmation} choice
   */
  async function decide(row, choice) {
    const { item, revision } = choice;
    if (
      choice !== confirmation ||
      schedule.busy ||
      pending.has(item) ||
      decisionResult(row)
    ) {
      return;
    }
    confirmation = null;
    pending.set(item, choice);
    latest.set(item, choice);
    messages.delete(item);
    draw();
    let checked = false;
    let checking = false;
    const check = () => {
      if (checked || pending.get(item) !== choice) {
        return;
      }
      checked = true;
      if (!active) {
        pending.delete(item);
        messages.set(item, '결과 확인 못 함 · 최신 보고를 확인하세요');
        return;
      }
      messages.set(item, '결과 확인 중');
      checking = true;
      void read(true).then(() => {
        checking = false;
        if (pending.get(item) !== choice) {
          return;
        }
        if (decisions.get(item)?.revision === revision) {
          messages.delete(item);
        } else if (currentRow(item)?.revision === revision) {
          messages.set(item, '결과 확인 못 함 · 최신 보고를 확인하세요');
        }
        pending.delete(item);
        draw();
      });
    };
    try {
      const data = await post('decide', choice, check);
      if (latest.get(item) !== choice || decisionResult(row)) {
        return;
      }
      const current = currentRow(item);
      if (current?.revision && current.revision !== revision) {
        return;
      }
      if (data.ok) {
        messages.delete(item);
        decisions.set(item, { ...data, revision, row });
        if (!checked) {
          void read();
        }
      } else if (data.conflict) {
        checking = false;
        messages.set(item, '충돌: ' + data.reason);
        if (!checked) {
          void read();
        }
      } else if (data.unknown) {
        check();
      } else {
        checking = false;
        messages.set(item, data.error ?? '결과 확인 못 함 · 다시 시도');
      }
    } catch {
      check();
    } finally {
      if (
        pending.get(item) === choice &&
        (!checking || !active || decisionResult(row))
      ) {
        pending.delete(item);
      }
      if (latest.get(item) === choice) {
        latest.delete(item);
      }
      draw();
    }
  }
  /**
   * Render the allowed actions and current result for a pending item.
   *
   * @param {any} row */
  function approval(row) {
    const { item, revision, kind, plain } = row;
    const done = decisionResult(row);
    const lock = decisionLock(row);
    const supported = snapshot.report.amendment_version === 1 && !lock && !done;
    const proof = supported ? staleEvidence(row) : null;
    const session = sessions.get(item);
    const selected =
      confirmation?.item === item && confirmation?.revision === revision
        ? confirmation
        : null;
    /**
     * Keep the displayed revision until the user confirms.
     *
     * @param {string} choice */
    function select(choice) {
      confirmation = { item, revision, decision: choice };
      if (choice === 'stale') {
        confirmation.evidence = proof.digest;
      }
      draw();
    }
    function actions() {
      if (done) {
        const label =
          done.status === 'stale'
            ? '대상 사라짐 정리됨'
            : done.status === 'approved'
              ? '승인됨'
              : '거절됨';
        return html`${label}
        ${done.bead_id ? bead(done.bead_id, done.bead_roots) : nothing}`;
      }
      if (lock || pending.has(item)) {
        return lock || (messages.has(item) ? '' : '처리 중');
      }
      if (selected) {
        const prompt =
          selected.decision === 'stale'
            ? '대상 사라짐으로 정리 (고침 생성 없음)'
            : selected.decision === 'decline'
              ? '대기 종료'
              : kind === '예산 정리'
                ? '고침 생성 (상향은 배치, 설계 필요는 설계가 필요한 Bead 등록)'
                : '고침 생성·배치';
        return html`${prompt}
        ${button('확정', () => decide(row, selected), schedule.busy)}
        ${button('취소', () => {
          confirmation = null;
          draw();
        })}`;
      }
      return html`
        ${supported &&
        Array.isArray(row.missing_fields) &&
        row.missing_fields.length
          ? nothing
          : row.approve_block_reason}
        ${button(
          '승인',
          () => select('approve'),
          Boolean(row.approve_block_reason)
        )}
        ${button('거절', () => select('decline'))}
        ${supported && row.amendment_eligible === true
          ? button(
              '보완 세션 열기',
              () => open('amendment', row),
              schedule.busy || session?.busy
            )
          : nothing}
        ${proof ? button('대상 사라짐 정리', () => select('stale')) : nothing}
      `;
    }
    return html`<li class="maintenance-report__approval">
      <strong>${kind ?? '원문 확인 실패'}</strong> · ${item} ·
      ${row.days ?? '—'}일
      <div>${plain ?? '원문 확인 실패'}</div>
      ${supported ? amendmentDetails(row) : nothing}
      ${proof ? evidenceDetails(proof) : nothing}
      ${supported && session?.revision === revision
        ? amendmentResult(session)
        : nothing}
      ${messages.has(item)
        ? html`<span class="ui-notice" role="status"
            >${messages.get(item)}</span
          >`
        : nothing}
      <div class="maintenance-report__actions">${actions()}</div>
    </li>`;
  }
  /**
   * Display the session control with its result or retry action.
   *
   * @param {string} kind
   * @param {string} label
   */
  function session(kind, label) {
    const result = sessions.get(kind);
    return html`<div class="maintenance-report__session">
      ${button(
        result?.error ? label + ' 다시 시도' : label,
        () => open(kind),
        schedule.busy || result?.busy
      )}
      ${result?.busy || result?.error
        ? html`<span class="ui-notice" role="status"
            >${result.busy ? '세션 열기 요청 중' : result.error}</span
          >`
        : nothing}
      ${result?.bead_id
        ? bead(result.bead_id, result.bead_roots ?? {})
        : nothing}
    </div>`;
  }
  /**
   * Distinguish absent report data from an empty list.
   *
   * @param {any[]|undefined} rows
   * @param {(row:any)=>unknown} format
   */
  function list(rows, format) {
    return rows
      ? rows.length
        ? html`<ul>
            ${rows.map(format)}
          </ul>`
        : '없음'
      : '—';
  }
  /** Render the current snapshot and outstanding user actions. */
  function draw() {
    const r = snapshot.report;
    const approvals = r?.pending_approvals;
    const stale =
      r?.amendment_version === 1 && Array.isArray(r.stale_decisions)
        ? r.stale_decisions
        : null;
    const extra = [...decisions]
      .filter(
        ([item, record]) =>
          record.row &&
          !(
            record.status === 'stale' &&
            stale?.some(
              (/** @type {any} */ row) =>
                row.item === item && row.revision === record.revision
            )
          ) &&
          !approvals?.some((/** @type {any} */ row) => row.item === item)
      )
      .map(([item, record]) => record.row ?? { item });
    render(
      html`<article class="maintenance-report">
        <header class="maintenance-report__header" aria-busy=${String(loading)}>
          <h2>유지보수</h2>
          <div class="maintenance-report__meta">
            조회 기간 ${periodBound(r?.since)} ~ ${periodBound(r?.through)}
            (${r?.days ?? '—'}일)
          </div>
          <div class="maintenance-report__meta">
            <span
              >마지막 성공
              <time title=${formatTimestampTitle(snapshot.fetched_at)}
                >${formatTimestampLocal(snapshot.fetched_at) || '—'}</time
              ></span
            >
            ${button('새로고침', () => refreshAll(true), loading)}
          </div>
        </header>
        <div class="maintenance-report__status" role="status">
          ${loading ? (r ? '갱신 중' : '첫 보고 조회 중') : nothing}
          ${error
            ? html`${error} ${button('재시도', () => read(true), loading)}`
            : nothing}
        </div>
        ${schedule.section()}
        ${r
          ? html`<section class="maintenance-report__section">
                <h3>승인 대기</h3>
                ${list(
                  extra.length ? [...(approvals ?? []), ...extra] : approvals,
                  approval
                )}
                ${stale
                  ? html`
                      <h3>대상 사라짐 정리 ${stale.length}건</h3>
                      ${list(
                        stale,
                        (row) =>
                          html`<li>
                            ${row.item} · 판본 ${row.revision}
                            ${decisionResult(row)?.status === 'stale'
                              ? ' · 대상 사라짐 정리됨'
                              : nothing}
                          </li>`
                      )}
                    `
                  : nothing}
              </section>
              <section class="maintenance-report__section">
                <h3>고침 효과</h3>
                ${['재발', '조용함', '표본 부족'].map(
                  (key) =>
                    html`<div>${key} ${r.effect?.counts?.[key] ?? '—'}</div>`
                )}
                ${list(
                  r.effect?.fixes,
                  (row) =>
                    html`<li>
                      ${bead(row.bead_id, snapshot.bead_roots)} ·
                      ${row.status ?? '—'}${row.skill ? ' · ' + row.skill : ''}
                    </li>`
                )}
                <h3>열린 원인 조사</h3>
                ${list(
                  r.open_investigations,
                  (row) =>
                    html`<li>${bead(row.bead_id, snapshot.bead_roots)}</li>`
                )}
                <p>단발 신호 ${r.single_occurrence_signals ?? '—'}</p>
              </section>
              ${corrections.section(
                r,
                snapshot.fetched_at,
                schedule.cleanupStatus()
              )}
              <section class="maintenance-report__section">
                <h3>턴 끝 확인</h3>
                ${list(
                  r.turn_checks && Object.entries(r.turn_checks),
                  ([day, t]) => turnCheck(day, t)
                )}
              </section>
              <section class="maintenance-report__section">
                <h3>판정 질문</h3>
                ${session('calibration', '보정 세션 열기')}${list(
                  r.judge_questions,
                  (q) =>
                    html`<li>
                      ${q.question ?? '—'} · 표본 ${q.samples ?? '—'} · 적중
                      ${q.accuracy ?? '—'}
                    </li>`
                )}
              </section>
              <section class="maintenance-report__section">
                <h3>예산 초과 ${r.over_budget_items ?? '—'}건</h3>
                ${session('budget-cleanup', '예산 정리 세션 열기')}
              </section>`
          : nothing}
      </article>`,
      root
    );
  }
  /** Poll only while this tab and the document are visible. */
  function visibility() {
    window.clearInterval(timer);
    if (active && document.visibilityState !== 'hidden') {
      refreshAll();
      timer = window.setInterval(() => refreshAll(), 300_000);
    }
  }
  return {
    hasDraft: () =>
      schedule.hasDraft() || !!confirmation || corrections.hasDraft(),
    refreshMode() {
      if (active) {
        draw();
      }
    },
    /** Start observation on route entry. */
    load() {
      if (!active) {
        active = true;
        document.addEventListener('visibilitychange', visibility);
        visibility();
      }
    },
    /** Release visibility listeners and discard unconfirmed choices. */
    pause() {
      if (active) {
        active = false;
        confirmation = null;
        corrections.discard();
        schedule.pause();
        generation++;
        loading = false;
        report_ready = false;
        window.clearInterval(timer);
        document.removeEventListener('visibilitychange', visibility);
        draw();
      }
    }
  };
}
