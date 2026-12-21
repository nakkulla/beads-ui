import { html } from 'lit-html';
import { repeat } from 'lit-html/directives/repeat.js';
import { hasRevision } from '../settings-dialog/save-confirmation.js';
import { createRepoOpsSettings } from '../worker/repo-ops-settings.js';
import { createAutomation } from './automation.js';

/**
 * @typedef {Record<string, any>} Queue
 * @typedef {ReturnType<typeof createRepoOpsSettings>} Controls
 * @typedef {ReturnType<Controls['summary']>[number]} Lane
 * @typedef {{root:string,name:string,queue:Queue,repo:any,writable:boolean}} Repository
 * @typedef {(type:string,payload:Record<string,unknown>,root:string)=>Promise<any>} Send
 */

/** @param {Lane} lane */
function activeCounts(lane) {
  return [
    lane.held && `보류 ${lane.held}건`,
    lane.running && `실행 중 ${lane.running}건`,
    lane.waiting && `대기 ${lane.waiting}건`
  ]
    .filter(Boolean)
    .join(' · ');
}

/** @param {Lane[]} lanes */
function compactStatus(lanes) {
  return lanes.map((lane) => {
    const counts = activeCounts(lane);
    return html`<span>
      ${lane.label}
      <span class=${lane.held ? 'mon2-ops__warning' : ''}>${counts}</span>
      <span class=${lane.latest === 'failed' ? 'mon2-ops__warning' : ''}>
        ${lane.result ? '최근 ' + lane.result : counts ? '' : '기록 없음'}
      </span>
    </span>`;
  });
}

/**
 * @param {{
 *   states:()=>Queue[], retained:()=>boolean, detail:(root:string)=>Queue|undefined,
 *   pending_resolution:Set<string>,
 *   adopted:(root:string)=>Queue|undefined, writable:()=>boolean, send:Send,
 *   adopt:(root:string,queue:Queue)=>void, render:()=>void, openTimeline:(root:string)=>void
 * }} options
 */
export function createOperationsBoard(options) {
  /** @type {Map<string,Controls>} */
  const views = new Map();
  let filter = 'attention';
  let query = '';

  // Only a response from this workspace may advance past the aggregate revision.
  /** @param {Queue} state
   * @returns {Queue} */
  function snapshot(state) {
    const root = state.root_dir;
    if (!root || options.retained() || !hasRevision(state)) {
      return {};
    }
    const adopted = options.adopted(root);
    if (adopted && hasRevision(adopted) && adopted.revision > state.revision) {
      return adopted;
    }
    const detail = options.detail(root);
    if (detail) {
      return detail.revision === state.revision ? detail : {};
    }
    const idle = state.idle_repo_ops;
    return idle
      ? {
          ...idle,
          revision: state.revision,
          workspace_info: { repo_ops: idle.repo_ops }
        }
      : {};
  }

  /** @param {Queue} state
   * @returns {Repository} */
  function repository(state) {
    const root = state.root_dir;
    const queue = snapshot(state);
    const info = queue.workspace_info?.repo_ops;
    const repo =
      (!queue.root_dir || queue.root_dir === root) &&
      typeof info?.repo_id === 'string' &&
      info.repo_id &&
      ['resolved', 'absent'].includes(info.status)
        ? info
        : null;
    const writable =
      hasRevision(queue) &&
      options.writable() &&
      state.can_write !== false &&
      state.read_only !== true &&
      queue.can_write !== false &&
      queue.read_only !== true;
    return { root, name: state.name || root, queue, repo, writable };
  }

  /** @param {string} root */
  function current(root) {
    const state = options.states().find((row) => row.root_dir === root);
    return state && repository(state);
  }

  const automation = createAutomation({ current, ...options });

  /** @param {Repository} row */
  function controlsFor({ root, repo }) {
    if (!repo) {
      views.delete(root);
      return;
    }
    let controls = views.get(root);
    if (!controls) {
      controls = createRepoOpsSettings({
        queueStore: {
          get: () => current(root)?.queue || {},
          set: (queue) => {
            const latest = current(root);
            if (
              latest &&
              (!queue.root_dir || queue.root_dir === root) &&
              queue.revision >= latest.queue.revision
            ) {
              options.adopt(root, queue);
            }
          }
        },
        getWorkspacePath: () => root,
        transport: async (type, payload) => {
          if (!current(root)?.writable) {
            return { ok: false, reason: 'read_only' };
          }
          return options.send(type, /** @type {Queue} */ (payload), root);
        },
        onChanged: options.render
      });
      views.set(root, controls);
    }
    return controls;
  }

  function template() {
    const repos = options.states().map(repository);
    const roots = new Set(repos.map((row) => row.root));
    for (const root of views.keys()) {
      if (!roots.has(root)) {
        views.delete(root);
      }
    }
    if (!repos.length) {
      return options.retained() ? html`<span>검증·배포 미확인</span>` : '';
    }

    const rows = repos.map((row) => {
      const controls = controlsFor(row);
      const lanes = controls?.summary() || [];
      const attention = lanes.some(
        (lane) => lane.held || lane.latest === 'failed'
      );
      const cancelled = lanes.some((lane) => lane.latest === 'cancelled');
      return { ...row, controls, lanes, attention, cancelled };
    });
    const all = rows.flatMap((row) => row.lanes);
    const held = all.reduce((sum, lane) => sum + lane.held, 0);
    const failures = all.filter((lane) => lane.latest === 'failed').length;
    const running = all.reduce((sum, lane) => sum + lane.running, 0);
    const waiting = all.reduce((sum, lane) => sum + lane.waiting, 0);
    const unknown = rows.filter((row) => !row.repo).length;
    const absent = rows.filter((row) => row.repo && !row.lanes.length).length;
    const term = query.trim().toLowerCase();
    const shown = rows
      .filter((row) =>
        term
          ? row.name.toLowerCase().includes(term) ||
            row.root.toLowerCase().includes(term)
          : filter === 'all' ||
            (filter === 'attention' ? row.attention : row.cancelled)
      )
      .sort((a, b) => Number(b.attention) - Number(a.attention));
    const filters = [
      ['attention', '보류·실패'],
      ['cancelled', '취소'],
      ['all', '전체']
    ];
    return html`${automation.template(repos)}
      <section class="mon2-ops" aria-label="검증·배포">
        <div class="mon2-ops__bar">
          <strong>검증·배포</strong>
          <span class="mon2-ops__totals"
            >${[
              held && `보류 ${held}건`,
              failures && `최근 실패 ${failures}건`,
              running && `실행 중 ${running}건`,
              waiting && `대기 ${waiting}건`,
              unknown && `미확인 ${unknown}곳`,
              absent && `선언 없음 ${absent}곳`
            ]
              .filter(Boolean)
              .join(' · ') || '보류·최근 실패 없음'}</span
          >
          <div class="mon2-deck__filters">
            ${filters.map(
              ([key, label]) =>
                html`<button
                  type="button"
                  class="op-btn"
                  data-ops-filter=${key}
                  aria-pressed=${String(!term && key === filter)}
                  @click=${() => {
                    filter = key;
                    query = '';
                    options.render();
                  }}
                >
                  ${label}
                </button>`
            )}
            <input
              type="search"
              class="ui-input mon2-deck__search"
              aria-label="검증·배포 저장소 검색"
              placeholder="전체 저장소 검색"
              .value=${query}
              @input=${(/** @type {Event} */ event) => {
                query = /** @type {HTMLInputElement} */ (event.target).value;
                options.render();
              }}
            />
          </div>
        </div>
        ${repeat(
          shown,
          (row) => row.root,
          (row) =>
            html` <details class="mon2-ops__row" data-root-dir=${row.root}>
              <summary class="op-btn">
                <strong title=${row.root}>${row.name}</strong>
                ${!row.repo
                  ? '미확인'
                  : row.lanes.length
                    ? compactStatus(row.lanes)
                    : '선언 없음'}
              </summary>
              <div class="mon2-ops__detail">
                <span>${row.root}</span>
                ${row.controls?.overview(row.name, row.writable)}
                ${row.lanes.length && options.detail(row.root)
                  ? html`<button
                      type="button"
                      class="op-btn mon2-deck__repo-ops"
                      @click=${() => options.openTimeline(row.root)}
                    >
                      작업 기록
                    </button>`
                  : ''}
              </div>
            </details>`
        )}
        ${!shown.length && (term || filter === 'cancelled')
          ? '해당하는 저장소가 없습니다.'
          : ''}
      </section>`;
  }

  function reset() {
    views.clear();
    automation.reset();
  }

  return {
    template,
    reset,
    /** @param {string} root */
    canEditResolve(root) {
      const row = current(root);
      return (
        !!row?.writable && typeof row.queue.repo_ops_auto_resolve === 'boolean'
      );
    },
    refresh() {
      if (!options.states().length) {
        reset();
      }
    }
  };
}
