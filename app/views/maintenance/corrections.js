import { html, nothing } from 'lit-html';
import { switchLabel } from './schedule.js';

const OUTCOMES = {
  global: '공통 학습',
  memo: '스킬 메모',
  hold: '보류',
  none: '해당 없음',
  session_captured: '세션에서 직접 기록',
  rejected: '거절',
  expired: '만료',
  failed: '실패'
};

const ARCHIVE_GUIDANCE =
  '정리 전 공통 학습 파일입니다. 복구하려면 현재 파일과 비교한 뒤 이 복사본으로 learnings.md를 복원하세요. 정리 뒤 추가한 기록은 먼저 보존하세요. 이미 옮긴 스킬 메모와 마지막 정리 시각은 별도로 남습니다.';

/** @param {unknown} value */
function isCount(value) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

/**
 * @param {string} label
 * @param {unknown} count
 */
function countRow(label, count) {
  return isCount(count) ? html`<div>${label} ${count}</div>` : nothing;
}

/**
 * @param {string} day
 * @param {any} counts
 */
export function turnCheck(day, counts) {
  const outcomes = Object.entries(OUTCOMES).filter(([key]) =>
    isCount(counts[key])
  );
  return html`<li>
    ${day} · 채점 ${counts.checked ?? '—'} · 통과 ${counts.passed ?? '—'} · 기록
    ${counts.written ?? '—'}
    ${outcomes.length
      ? html`<details>
          <summary class="op-btn">결과별 건수</summary>
          <ul>
            ${outcomes.map(
              ([key, label]) => html`<li>${label} ${counts[key]}</li>`
            )}
          </ul>
        </details>`
      : nothing}
  </li>`;
}

/** @param {any} result */
function tidyOutcome(result) {
  return html`<div>
      ${result.before}줄 → ${result.after}줄 · 합침 ${result.merged} · 메모로
      이동 ${result.moved} · 규칙 후보 ${result.rule_candidates}
    </div>
    ${result.archive === null
      ? html`<p>이번 실행에서 만든 복사본 없음</p>`
      : html`<code class="maintenance-report__archive">${result.archive}</code>
          <p>${ARCHIVE_GUIDANCE}</p>`}`;
}

/**
 * @param {object} actions
 * @param {(label:string, action:()=>unknown, disabled?:boolean)=>unknown} actions.button
 * @param {(rows:any[]|undefined, format:(row:any)=>unknown)=>unknown} actions.list
 * @param {(value:unknown)=>string} actions.periodBound
 * @param {(endpoint:string, payload:object,delayed:()=>void)=>Promise<any>} actions.post
 * @param {()=>boolean} actions.canWrite
 * @param {()=>void} actions.draw
 * @param {()=>void} actions.refresh
 */
export function createCorrections({
  button,
  list,
  periodBound,
  post,
  canWrite,
  draw,
  refresh
}) {
  /** @type {{payload:object,description:unknown}|null} */
  let confirmation = null;
  /** @type {unknown} */
  let outcome = nothing;
  let busy = false;
  let generation = 0;

  /** Discard choices that have not been confirmed. */
  function discard() {
    confirmation = null;
  }

  /** Submit exactly the values captured in the confirmation. */
  async function submit() {
    if (!confirmation || busy || !canWrite()) {
      return;
    }
    const { payload } = confirmation;
    discard();
    busy = true;
    outcome = '처리 중';
    const operation = ++generation;
    let checked = false;
    draw();
    try {
      const data = await post('tidy-learnings', payload, () => {
        if (generation === operation) {
          busy = false;
          checked = true;
          outcome = '실행 결과를 확인하지 못했습니다. 최신 보고를 확인하세요.';
          refresh();
        }
      });
      if (operation !== generation) {
        return;
      }
      if (data.ok === true && data.result) {
        outcome = tidyOutcome(data.result);
      } else if (data.stale) {
        outcome = '보고를 갱신합니다. 현재 값을 다시 확인하세요.';
      } else if (data.busy) {
        outcome = '다른 정리 요청을 처리 중입니다. 보고를 다시 조회하세요.';
      } else {
        outcome =
          '실행 결과를 확인하지 못했습니다. 다시 실행하려면 현재 값을 확인하세요.';
      }
    } catch {
      if (operation === generation) {
        outcome =
          '실행 결과를 확인하지 못했습니다. 다시 실행하려면 현재 값을 확인하세요.';
      }
    } finally {
      if (operation === generation) {
        busy = false;
        if (!checked) {
          refresh();
        } else {
          draw();
        }
      }
    }
  }

  /**
   * @param {any} report
   * @param {unknown} fetched_at
   * @param {{auto:string,interval_days:number,next_due?:unknown}|null} cleanup
   */
  function section(report, fetched_at, cleanup) {
    const { learnings, candidates, memos } = report;
    const lines = learnings?.lines;
    const target = learnings?.target;
    const last_tidy = learnings?.last_tidy;
    const has_lines = isCount(lines);
    const has_target = isCount(target);
    const has_last_tidy =
      last_tidy === null ||
      (typeof last_tidy === 'string' && Number.isFinite(Date.parse(last_tidy)));
    const locked = busy || !canWrite();

    /** @param {unknown} value */
    function reportedTime(value) {
      return value === null ? '없음' : periodBound(value);
    }

    return html`<section class="maintenance-report__section">
      <h3>교정 기록</h3>
      ${has_lines || has_target
        ? html`<div>
            공통 학습 ${has_lines ? lines : '—'} /
            ${has_target ? target : '—'}줄
          </div>`
        : nothing}
      ${countRow('미처리', candidates?.pending)}
      ${countRow('보류', candidates?.held)}
      ${countRow('규칙 후보', learnings?.rule_candidates)}
      ${has_last_tidy
        ? html`<div>마지막 정리 시각 ${reportedTime(last_tidy)}</div>`
        : nothing}
      ${cleanup?.auto === 'off' && has_lines && has_target && lines > target
        ? html`<p>
            목표보다 ${lines - target}줄 많습니다. 자동 정리가 꺼져 있습니다
          </p>`
        : nothing}
      <h4>스킬별 메모</h4>
      ${list(
        memos && Object.entries(memos),
        ([skill, m]) =>
          html`<li>${skill} · ${m.lines ?? '—'} / ${m.target ?? '—'}줄</li>`
      )}
      <div class="maintenance-report__actions">
        ${button(
          '지금 정리',
          () => {
            confirmation = {
              payload: { lines, last_tidy },
              description: html`공통 학습 <code>learnings.md</code> · 최근 조회
                ${periodBound(fetched_at)} · 현재 ${lines}줄. 기록을 합치거나
                스킬 메모로 옮깁니다.`
            };
            draw();
          },
          locked || Boolean(confirmation) || !has_lines || !has_last_tidy
        )}
      </div>
      ${confirmation
        ? confirm('정리 실행', locked || !has_lines || !has_last_tidy)
        : nothing}
      ${cleanup
        ? html`<h4>자동 정리</h4>
            <div class="maintenance-report__meta">
              <span>저장된 상태 ${switchLabel(cleanup.auto)}</span>
              <span>저장된 주기 ${cleanup.interval_days}일</span>
              ${cleanup.next_due !== undefined
                ? html`<span
                    >다음 정리 가능 시각 ${reportedTime(cleanup.next_due)}</span
                  >`
                : nothing}
            </div>`
        : nothing}
      <div
        class=${!busy && typeof outcome === 'string'
          ? 'ui-notice ui-notice--warn'
          : 'ui-notice'}
        role="status"
      >
        ${outcome}
      </div>
    </section>`;
  }

  /**
   * @param {string} label
   * @param {boolean} locked
   */
  function confirm(label, locked) {
    return html`<div class="maintenance-report__actions">
      <span>${confirmation?.description}</span>
      ${button(label, submit, locked)}
      ${button('취소', () => {
        confirmation = null;
        draw();
      })}
    </div>`;
  }

  return {
    discard,
    section,
    hasDraft: () => !!confirmation,
    get busy() {
      return busy;
    }
  };
}
