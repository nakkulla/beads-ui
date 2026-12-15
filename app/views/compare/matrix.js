import { html, nothing } from 'lit-html';
import { formatCostMedian, formatDuration, formatRate } from './format.js';

/** @typedef {Record<string,any>} Row */
const METRICS = [
  'coverage',
  'first_review',
  'landing',
  'problem',
  'duration',
  'cost'
];
/** @type {Record<string,string>} */
const LABELS = {
  coverage: '스펙 충족',
  first_review: '첫 리뷰 통과',
  landing: '착지율',
  problem: '문제 작업',
  duration: '평균 시간',
  cost: '평균 비용'
};
/** @type {Record<string,string>} */
const EVIDENCE = {
  confirmed: '구현 확인',
  unconfirmed: '구현 모델 미확인',
  mixed: '복수 모델·역할',
  before_implementation: '구현 전 중단',
  verification_only: '검증·정리 전용',
  no_execution: '실행 기록 없음',
  source_missing: '원본 부재',
  read_failure: '수집 실패',
  link_missing: '연결 단절',
  insufficient_change: '수정 근거 부족',
  conflict: '근거 충돌',
  orchestrator_unknown: '조율 모델 미확인',
  multiple_models: '혼합',
  patch: '패치',
  edit: '편집',
  write: '쓰기',
  command: '변경 명령',
  receipt: '실행 확인',
  observation: '실행 관측',
  response: '응답',
  turn_context: '실행 차례',
  usage: '응답 사용량',
  orchestrator: '조율',
  implementation: '구현',
  reviewer: '구현 리뷰',
  direct: '직접 구현',
  commit: '커밋 대조'
};

/** @param {Row} role */
export function evidenceText(role) {
  return [
    EVIDENCE[role.status],
    EVIDENCE[role.reason],
    role.scope === 'task' ? '시도 연결' : null,
    ...(role.sources ?? []).map(
      (/** @type {string} */ source) => EVIDENCE[source]
    ),
    ...(role.roles ?? role.reviewers ?? []).map((/** @type {Row} */ part) =>
      [
        EVIDENCE[part.role ?? 'reviewer'],
        part.versions?.length
          ? part.versions.join(', ')
          : (part.model ?? '모델 미확인'),
        part.effort ?? '강도 미기록',
        EVIDENCE[part.source]
      ]
        .filter(Boolean)
        .join(' ')
    ),
    ...(!role.roles?.length ? (role.implementation_versions ?? []) : [])
  ]
    .filter(Boolean)
    .join(' · ');
}

/** @param {Row} pair */
function axis(pair) {
  return pair.direct ? '직접 구현' : pair.implementation;
}

/**
 * @param {()=>void} render
 * @param {(group:Row,metric:string)=>number|null|undefined} metricValue
 * @param {(task:Row,key:string)=>unknown} taskRow
 */
export function createMatrix(render, metricValue, taskRow) {
  let selected = '';
  let metric = 'coverage';
  let ranking = false;
  const expanded = new Set();
  /** @param {string} key */
  function toggle(key) {
    if (expanded.has(key)) {
      expanded.delete(key);
    } else {
      expanded.add(key);
    }
    render();
  }
  /**
   * @param {Row} pair
   * @param {string} [measure]
   */
  function select(pair, measure = metric) {
    selected = pair.key;
    metric = measure;
    ranking = false;
    render();
  }
  /**
   * @param {Row} unit
   * @param {string} [measure]
   */
  function measureValue(unit, measure = metric) {
    const value = metricValue(unit, measure);
    const stat =
      measure === 'cost'
        ? unit.cost_usd
        : measure === 'duration'
          ? unit.duration_ms
          : unit[measure];
    const sample =
      measure === 'landing'
        ? unit.judged
        : measure === 'problem'
          ? unit.n
          : (stat?.sample ?? 0);
    const amount =
      value == null
        ? '—'
        : measure === 'cost'
          ? formatCostMedian(value)
          : measure === 'duration'
            ? formatDuration(value)
            : formatRate(value);
    const note = [
      value == null
        ? '자료 없음 · 작업 ' + unit.n + '건'
        : (sample === unit.n ? sample : sample + '/' + unit.n) + '건',
      sample > 0 && sample < 5 ? '소표본' : null,
      measure === 'first_review' && stat?.inferred ? '추정 포함' : null,
      measure === 'cost' && (stat?.partial_count || sample < unit.n)
        ? '일부 비용'
        : null,
      stat?.reviewers?.length > 1 ? '리뷰어 다름' : null
    ]
      .filter(Boolean)
      .join(' · ');
    return html`<strong>${amount}</strong><small>${note}</small>`;
  }
  /** @param {Row[]} rows */
  function sorted(rows) {
    const direction = METRICS.indexOf(metric) < 3 ? -1 : 1;
    return [...rows].sort((a, b) => {
      const x = metricValue(a, metric);
      const y = metricValue(b, metric);
      return (
        (x == null
          ? y == null
            ? 0
            : 1
          : y == null
            ? -1
            : direction * (x - y)) || b.n - a.n
      );
    });
  }
  /**
   * @param {Row[]} rows
   * @param {string} heading
   * @param {boolean} [interactive]
   */
  function table(rows, heading, interactive = false) {
    return html`<div
      class="cmp-matrix-scroll"
      tabindex="0"
      role="region"
      aria-label="${heading}"
    >
      <table>
        <thead>
          <tr>
            <th scope="col">${heading}</th>
            ${METRICS.map((key) => html`<th scope="col">${LABELS[key]}</th>`)}
          </tr>
        </thead>
        <tbody>
          ${sorted(rows).map(
            (item) =>
              html`<tr>
                <th scope="row">
                  ${interactive
                    ? html`<button
                        class="op-btn op-btn--ghost"
                        @click=${() => select(item)}
                      >
                        ${item.name}
                      </button>`
                    : item.name}
                  · ${item.n}건
                </th>
                ${METRICS.map(
                  (key) =>
                    html`<td class=${metric === key ? 'is-measure' : ''}>
                      ${measureValue(item, key)}
                    </td>`
                )}
              </tr>`
          )}
        </tbody>
      </table>
    </div>`;
  }
  /**
   * @param {Row[]} pairs
   * @param {Row} pair
   */
  function matrix(pairs, pair) {
    const rows = [...new Set(pairs.map((item) => item.orchestrator))];
    const columns = [...new Set(pairs.map(axis))].sort(
      (a, b) => Number(a === '직접 구현') - Number(b === '직접 구현')
    );
    const scores = sorted(
      pairs.filter(
        (item) =>
          metricValue(item, metric) != null &&
          !item.small_sample &&
          (metric !== 'cost' ||
            (!item.cost_usd.partial_count &&
              item.cost_usd.sample === item.n)) &&
          (metric !== 'first_review' ||
            (!item.first_review.inferred && item.first_review.sample >= 5)) &&
          (metric !== 'coverage' || item.coverage.sample >= 5) &&
          (metric !== 'landing' || item.judged >= 3)
      )
    );
    /** @param {Row} item */
    function tone(item) {
      const index = scores.findIndex(
        (score) => metricValue(score, metric) === metricValue(item, metric)
      );
      if (
        item.small_sample ||
        !scores.includes(item) ||
        index < 0 ||
        scores.length < 2 ||
        metricValue(scores[0], metric) ===
          metricValue(scores[scores.length - 1], metric)
      ) {
        return '';
      }
      return item.best?.includes(metric)
        ? 'is-high'
        : index >= (scores.length * 2) / 3
          ? 'is-low'
          : '';
    }
    /**
     * @param {string} title
     * @param {Row[]} options
     * @param {(item:Row)=>string} label
     */
    function alternatives(title, options, label) {
      const max = Math.max(
        ...options.map((item) => metricValue(item, metric) ?? 0),
        0.001
      );
      return html`<section>
        <h4>${title}</h4>
        ${sorted(options).map(
          (item) =>
            html`<button
              class="op-btn op-btn--ghost cmp-alternative"
              aria-pressed=${item === pair}
              @click=${() => select(item)}
            >
              <span>${label(item)}</span
              ><meter
                aria-hidden="true"
                min="0"
                max=${max}
                value=${metricValue(item, metric) ?? 0}
              ></meter
              ><span>${measureValue(item)}</span>
            </button>`
        )}
      </section>`;
    }
    return html`<div class="cmp-matrix-split">
      <section class="cmp-matrix-panel">
        <h3>구현 모델 →</h3>
        <div
          class="cmp-matrix-scroll"
          tabindex="0"
          role="region"
          aria-label="조율과 구현 모델"
        >
          <table class="cmp-matrix">
            <thead>
              <tr>
                <th scope="col">조율 ↓</th>
                ${columns.map(
                  (column) =>
                    html`<th
                      scope="col"
                      class=${column === axis(pair) ? 'is-measure' : ''}
                    >
                      ${column}
                    </th>`
                )}
              </tr>
            </thead>
            <tbody>
              ${rows.map(
                (row) =>
                  html`<tr>
                    <th
                      scope="row"
                      class=${row === pair.orchestrator ? 'is-measure' : ''}
                    >
                      ${row}
                    </th>
                    ${columns.map((column) => {
                      const item = pairs.find(
                        (candidate) =>
                          candidate.orchestrator === row &&
                          axis(candidate) === column
                      );
                      return html`<td>
                        ${item
                          ? html`<button
                              class="op-btn cmp-matrix-cell ${tone(item)}"
                              aria-pressed=${item === pair}
                              @click=${() => select(item)}
                            >
                              <span
                                >${item === pair ? '✓ ' : nothing}${LABELS[
                                  metric
                                ]}</span
                              >${measureValue(item)}
                            </button>`
                          : html`<span aria-label="작업 없음">·</span>`}
                      </td>`;
                    })}
                  </tr>`
              )}
            </tbody>
          </table>
        </div>
        <p>· 작업 없음 — 지표 없음 표본 수 / 작업 수 소표본은 5건 미만</p>
      </section>
      <aside class="cmp-matrix-panel cmp-alternatives">
        <h3>${pair.name}</h3>
        ${alternatives(
          '조율 고정 · ' + pair.orchestrator,
          pairs.filter((item) => item.orchestrator === pair.orchestrator),
          axis
        )}
        ${alternatives(
          pair.direct
            ? '직접 구현끼리 비교'
            : '구현 고정 · ' + pair.implementation,
          pairs.filter((item) => axis(item) === axis(pair)),
          (item) => item.orchestrator
        )}
      </aside>
    </div>`;
  }
  /**
   * @param {string} key
   * @param {string} label
   * @param {()=>unknown} contents
   */
  function disclosure(key, label, contents) {
    return html`<div class="cmp-disclosure">
      <button
        class="op-btn op-btn--ghost"
        aria-expanded=${expanded.has(key)}
        @click=${() => toggle(key)}
      >
        ${label} ${expanded.has(key) ? '▴' : '▾'}</button
      >${expanded.has(key) ? contents() : nothing}
    </div>`;
  }
  /**
   * @param {Row[]} tasks
   * @param {string} key
   */
  function taskList(tasks, key) {
    return html`<div class="cmp-tasks">
      ${tasks.map(
        (task) =>
          html`<div class="cmp-task-evidence">
              ${task.attribution ? evidenceText(task.attribution) : nothing}
            </div>
            ${taskRow(task, key)}`
      )}
    </div>`;
  }
  /**
   * @param {Row} pair
   * @param {Row[]} tasks
   */
  function detail(pair, tasks) {
    const efforts = pair.effort_groups ?? [];
    const versions = pair.version_groups ?? [];
    const keys = new Set(pair.task_keys);
    return html`<section
      class="cmp-matrix-panel cmp-pair-detail"
      aria-live="polite"
    >
      <h3>${pair.name} · ${pair.n}건</h3>
      <div class="cmp-measures">
        ${METRICS.map(
          (key) =>
            html`<div class=${key === metric ? 'is-measure' : ''}>
              ${LABELS[key]}${measureValue(pair, key)}
            </div>`
        )}
      </div>
      ${efforts.length > 1
        ? html`<h4>추론 강도별 비교</h4>
            ${table(efforts, '조율 → 구현')}`
        : html`<p>추론 강도 ${efforts[0]?.name ?? '미기록'}</p>`}
      ${versions.length > 1
        ? disclosure(
            'versions',
            '실행 버전별 비교 ' + versions.length + '개',
            () => table(versions, '실행 버전')
          )
        : html`<p>실행 버전 ${versions[0]?.name ?? '미확인'}</p>`}
      ${disclosure('tasks', '작업 ' + pair.n + '건', () =>
        taskList(
          tasks.filter((task) => keys.has(task.key)),
          pair.key
        )
      )}
    </section>`;
  }
  return {
    /** @param {string} view */
    switchView(view) {
      ranking = view === 'ranking';
      render();
    },
    view() {
      return ranking ? 'ranking' : 'matrix';
    },
    /**
     * @param {Row[]} pairs
     * @param {Row[]} tasks
     * @param {{tasks:Row[],loading:boolean,failed:boolean}|null} combined
     * @param {()=>void} changeScope
     */
    template(pairs, tasks, combined, changeScope) {
      const pair =
        pairs.find((item) => item.key === selected) ??
        [...pairs].sort((a, b) => b.n - a.n)[0];
      if (pair) {
        selected = pair.key;
      }
      const unknown = (combined?.tasks ?? tasks).filter(
        (task) => task.attribution?.status === 'unconfirmed'
      );
      const other = tasks.filter(
        (task) =>
          !task.attribution?.comparable &&
          task.attribution?.status !== 'unconfirmed'
      );
      return html`<div class="cmp-analysis">
        <div class="cmp-scope">
          ${disclosure(
            'unknown',
            (combined ? '두 작업 종류 · ' : '') +
              '구현 모델 미확인 ' +
              (combined?.loading || combined?.failed
                ? ''
                : unknown.length + '건'),
            () =>
              html`<button
                  class="op-btn"
                  aria-pressed=${!!combined}
                  @click=${changeScope}
                >
                  ${combined?.failed
                    ? '다시 읽기'
                    : combined
                      ? '선택한 작업 종류만 보기'
                      : '두 작업 종류 함께 보기'}
                </button>
                ${combined?.failed
                  ? html`<p class="ui-notice" role="alert">
                      두 작업 종류를 함께 읽지 못했습니다.
                    </p>`
                  : combined?.loading
                    ? html`<p class="ui-notice" role="status">읽는 중…</p>`
                    : html`<p>
                          미확인 중
                          ${unknown.filter(
                            (task) => task.outcome?.kind === 'landed'
                          ).length}건
                          착지
                        </p>
                        ${taskList(unknown, 'unknown')}`}`
          )}
          ${other.length
            ? disclosure(
                'other',
                '혼합·기록 없음·구현 외 작업 ' + other.length + '건',
                () => taskList(other, 'other')
              )
            : nothing}
        </div>
        ${!pair
          ? html`<p class="cmp-empty">비교할 단일 조합이 없습니다.</p>`
          : html` <div class="cmp-winners">
                ${['coverage', 'first_review', 'duration', 'cost'].map(
                  (key) => {
                    const winner = pairs.find((item) =>
                      item.best?.includes(key)
                    );
                    const title =
                      LABELS[key] +
                      (key === 'duration'
                        ? ' 최단'
                        : key === 'cost'
                          ? ' 최저'
                          : ' 최고');
                    return winner
                      ? html`<button
                          class="op-btn cmp-winner"
                          @click=${() => select(winner, key)}
                        >
                          ${title}${measureValue(winner, key)}<span
                            >${winner.name}</span
                          >
                        </button>`
                      : html`<div>${title}<small>비교 보류</small></div>`;
                  }
                )}
              </div>
              <div
                class="cmp-measure-picker"
                role="group"
                aria-label="비교 지표"
              >
                ${METRICS.map(
                  (key) =>
                    html`<button
                      class="op-btn"
                      aria-pressed=${metric === key}
                      @click=${() => {
                        metric = key;
                        render();
                      }}
                    >
                      ${LABELS[key]}
                    </button>`
                )}
              </div>
              ${ranking
                ? html`<section class="cmp-matrix-panel cmp-ranking">
                    <h3>조합별 순위 · ${LABELS[metric]}</h3>
                    ${table(pairs, '조율 → 구현', true)}
                  </section>`
                : html`${matrix(pairs, pair)}${detail(pair, tasks)}`}`}
      </div>`;
    }
  };
}
