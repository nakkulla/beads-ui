import { html } from 'lit-html';
import { live } from 'lit-html/directives/live.js';
import { repeat } from 'lit-html/directives/repeat.js';
import {
  hasRevision,
  lostReply
} from '../settings-dialog/save-confirmation.js';

/** @typedef {import('./operations.js').Repository} Repository */
/** @typedef {'verify'|'deploy'|'resolve'} Setting */
/** @type {Setting[]} */
const SETTINGS = ['verify', 'deploy', 'resolve'];
const LABELS = {
  verify: '자동 검증',
  deploy: '자동 배포',
  resolve: '자동 해소 세션'
};

/** @param {Repository} row
 * @param {Setting} key */
function supports({ repo }, key) {
  return (
    repo?.status === 'resolved' &&
    Boolean(key === 'resolve' ? repo.verify || repo.deploy : repo[key])
  );
}

/** @param {Record<string,any>} queue
 * @param {Setting} key */
function valueOf(queue, key) {
  const value =
    key === 'resolve'
      ? queue.repo_ops_auto_resolve
      : queue.repo_ops_opt_out?.[key];
  return typeof value === 'boolean'
    ? key === 'resolve'
      ? value
      : !value
    : undefined;
}

/**
 * @param {{
 *   current:(root:string)=>Repository|undefined, pending_resolution:Set<string>,
 *   send:import('./operations.js').Send,
 *   adopt:(root:string,queue:any)=>void, render:()=>void
 * }} options
 */
export function createAutomation(options) {
  /** @type {Set<Setting>} */
  const selected = new Set(['verify', 'deploy']);
  let busy = false;
  let generation = 0;
  /** @type {{text:string,problem:boolean}[]} */
  let results = [];
  // A settings-only response can confirm the value, never the next write.
  /** @type {Map<string,{repo_id:string,settings:Record<string,any>}>} */
  const readbacks = new Map();

  function reset() {
    generation++;
    results = [];
    readbacks.clear();
  }

  /** @param {Repository} row */
  function observed(row) {
    const read = readbacks.get(row.root);
    if (!read) {
      return row;
    }
    if (
      !row.repo ||
      row.repo.repo_id !== read.repo_id ||
      row.queue.revision >= read.settings.revision
    ) {
      readbacks.delete(row.root);
      return row;
    }
    return { ...row, writable: false, queue: read.settings };
  }

  /** @param {Repository} row
   * @param {Setting} key
   * @param {boolean} enabled */
  function needsChange(row, key, enabled) {
    return (
      row.writable &&
      supports(row, key) &&
      (key !== 'resolve' || !options.pending_resolution.has(row.root)) &&
      valueOf(row.queue, key) === !enabled
    );
  }

  /** @param {Repository} row
   * @param {Setting} key
   * @param {boolean} enabled */
  async function save(row, key, enabled) {
    const expected_revision = row.queue.revision;
    try {
      return await (key === 'resolve'
        ? options.send(
            'worker-queue-set-repo-ops-auto-resolve',
            { expected_revision, enabled },
            row.root
          )
        : options.send(
            'worker-repo-ops-opt-out-toggle',
            { expected_revision, kind: key, opted_out: !enabled },
            row.root
          ));
    } catch (error) {
      return lostReply(error) ? null : { applied: false };
    }
  }

  /** @param {Repository} row
   * @param {Setting} key
   * @param {boolean} enabled
   * @param {number} token */
  async function change(row, key, enabled, token) {
    const { root, repo } = row;
    const before = row.queue.revision;
    const response = await save(row, key, enabled);
    const queue = response?.queue;
    if (
      generation !== token ||
      options.current(root)?.repo?.repo_id !== repo.repo_id
    ) {
      return { text: '대상 변경 · 미확인', problem: true };
    }
    const full =
      hasRevision(queue) &&
      queue.revision >= before &&
      (!queue.root_dir || queue.root_dir === root) &&
      queue.workspace_info?.repo_ops?.repo_id === repo.repo_id;
    if (full) {
      options.adopt(root, queue);
    } else if (
      !response ||
      Array.isArray(response) ||
      response.conflict ||
      response.applied !== false
    ) {
      const read = await options
        .send(
          'get-session-defaults',
          {
            with_queue: true,
            with_revision: true
          },
          root
        )
        .catch(() => null);
      const settings = read?.queue_settings;
      if (
        generation === token &&
        read?.root_dir === root &&
        hasRevision(settings) &&
        settings.revision > before
      ) {
        readbacks.set(root, { repo_id: repo.repo_id, settings });
      }
    }
    const latest = options.current(root);
    if (!latest || latest.repo?.repo_id !== repo.repo_id) {
      return { text: '대상 변경 · 미확인', problem: true };
    }
    const actual = observed(latest).queue;
    const value = valueOf(actual, key);
    if (
      value === undefined ||
      (actual.revision <= before &&
        !response?.conflict &&
        response?.applied !== false)
    ) {
      return { text: '저장 결과 미확인', problem: true };
    }
    const status = response?.conflict
      ? '판본 충돌 · '
      : value !== enabled || response?.applied === false
        ? '저장 실패 · '
        : '';
    return {
      text: status + (value ? '켜짐' : '꺼짐'),
      problem: !!status,
      revision: full ? queue.revision : undefined
    };
  }

  /** @param {Repository[]} rows
   * @param {Setting[]} keys
   * @param {boolean} enabled */
  async function apply(rows, keys, enabled) {
    if (busy) {
      return;
    }
    const token = generation;
    const targets = rows.map((row) => ({
      row,
      revision: row.queue.revision,
      changes: keys.filter((key) => needsChange(row, key, enabled))
    }));
    busy = true;
    results = [];
    options.render();
    try {
      for (const target of targets) {
        const { row, changes } = target;
        for (const key of changes) {
          if (generation !== token) {
            return;
          }
          const label = row.name + ' · ' + LABELS[key] + ' · ';
          const current = options.current(row.root);
          if (
            !current ||
            current.repo?.repo_id !== row.repo.repo_id ||
            current.queue.revision !== target.revision ||
            !needsChange(current, key, enabled)
          ) {
            results.push({
              text: label + '상태 변경으로 건너뜀',
              problem: true
            });
            continue;
          }
          if (key === 'resolve') {
            options.pending_resolution.add(row.root);
            options.render();
          }
          const result = await change(current, key, enabled, token).finally(
            () => {
              if (key === 'resolve') {
                options.pending_resolution.delete(row.root);
              }
            }
          );
          if (generation !== token) {
            return;
          }
          results.push({ text: label + result.text, problem: result.problem });
          target.revision = result.revision;
        }
      }
    } finally {
      busy = false;
      options.render();
    }
  }

  /** @param {Repository} row
   * @param {Setting} key */
  function individual(row, key) {
    const value = valueOf(row.queue, key);
    if (!supports(row, key) || value === undefined) {
      return html`<span
        >${LABELS[key]} ${supports(row, key) ? '미확인' : '선언 없음'}</span
      >`;
    }
    const label =
      key === 'resolve'
        ? LABELS[key]
        : key === 'verify'
          ? '검증 자동 실행'
          : '배포 자동 실행';
    return html`<label class="ui-field">
      <input
        type="checkbox"
        .checked=${live(value)}
        aria-label=${row.name + ' ' + label}
        ?disabled=${busy || !needsChange(row, key, !value)}
        @change=${() => void apply([row], [key], !value)}
      />
      ${LABELS[key]} ${value ? '켜짐' : '꺼짐'}
    </label>`;
  }

  /** @param {Repository[]} repos */
  function template(repos) {
    const rows = repos.map(observed);
    const disabled = repos.some(
      (row) =>
        supports(row, 'resolve') && row.queue.conversation_auto_launch === false
    );
    const unknown_global = repos.some(
      (row) =>
        supports(row, 'resolve') &&
        typeof row.queue.conversation_auto_launch !== 'boolean'
    );
    const issues = results.filter((item) => item.problem);
    const keys = SETTINGS.filter((key) => selected.has(key));
    const targets = rows.filter((row) =>
      keys.some((key) => needsChange(row, key, true))
    );
    return html`<details class="mon2-automation">
      <summary class="op-btn">
        자동화 설정 · 활성 저장소
        ${rows.length}곳${busy
          ? ' · 저장 중'
          : issues.length
            ? ` · 확인 필요 ${issues.length}건`
            : ''}
      </summary>
      <p>
        켜진 수 / 선언된 저장소 수입니다. 검색과 관계없이 바꿀 수 있는 곳에만
        적용합니다. 워커 자동 진행·자동 머지와 예약은 별도입니다.
      </p>
      ${disabled
        ? html`<p class="ui-notice ui-notice--warn">
            전체 ‘대화 자동 기동’이 꺼져 있어 실패해도 해소 세션이 자동으로
            열리지 않습니다.
          </p>`
        : unknown_global
          ? html`<p class="ui-notice">전체 ‘대화 자동 기동’ 상태 미확인</p>`
          : ''}
      <div class="mon2-automation__grid" aria-busy=${String(busy)}>
        ${SETTINGS.map((key) => {
          const eligible = rows.filter((row) => supports(row, key));
          const total = eligible.length;
          const on = eligible.filter((row) => valueOf(row.queue, key)).length;
          const unknown = eligible.filter(
            (row) => valueOf(row.queue, key) === undefined
          ).length;
          const status = !total
            ? '대상 없음'
            : unknown
              ? `미확인 ${unknown}곳`
              : !on
                ? '꺼짐'
                : on === total
                  ? '전체 켜짐'
                  : '부분 켜짐';
          return html`<div data-setting=${key}>
            <label class="ui-field">
              <input
                type="checkbox"
                aria-label=${LABELS[key] + ' 함께 켜기 선택'}
                .checked=${live(selected.has(key))}
                ?disabled=${busy || !total}
                @change=${() => {
                  if (selected.has(key)) {
                    selected.delete(key);
                  } else {
                    selected.add(key);
                  }
                  options.render();
                }}
              />
              <strong>${LABELS[key]}</strong>
            </label>
            <span>${on}/${total} · ${status}</span>
            <div class="mon2-automation__actions">
              ${[true, false].map((enabled) => {
                const count = eligible.filter((row) =>
                  needsChange(row, key, enabled)
                ).length;
                const text = enabled ? '전체 켜기' : '전체 끄기';
                return html`<button
                  type="button"
                  class="op-btn"
                  aria-label=${LABELS[key] + ' ' + text + ' ' + count + '곳'}
                  ?disabled=${busy || !count}
                  @click=${() => void apply(eligible, [key], enabled)}
                >
                  ${text} ${count}곳
                </button>`;
              })}
            </div>
          </div>`;
        })}
      </div>
      <button
        type="button"
        class="op-btn op-btn--primary"
        data-apply-selected
        ?disabled=${busy || !targets.length}
        @click=${() => void apply(targets, keys, true)}
      >
        선택 항목 함께 켜기 · ${targets.length}곳
      </button>
      <div class="ui-notice" role="status">
        ${busy
          ? '저장 중…'
          : results.length
            ? html`
                ${issues.length
                  ? html`<p class="ui-notice--warn">
                      최신값을 확인한 뒤 변경하세요.
                    </p>`
                  : ''}
                ${[...issues, ...results.filter((item) => !item.problem)].map(
                  (line) =>
                    html`<div class=${line.problem ? 'ui-notice--warn' : ''}>
                      ${line.text}
                    </div>`
                )}
              `
            : ''}
      </div>
      ${repeat(
        rows,
        (row) => row.root,
        (row) =>
          html` <div class="mon2-automation__row" data-root-dir=${row.root}>
            <strong title=${row.root}
              >${row.name}${readbacks.has(row.root)
                ? ' · 갱신 대기'
                : row.repo && !row.writable && supports(row, 'resolve')
                  ? ' · 읽기 전용'
                  : ''}</strong
            >
            ${!row.repo
              ? '미확인'
              : !supports(row, 'resolve')
                ? '선언 없음'
                : SETTINGS.map((key) => individual(row, key))}
          </div>`
      )}
    </details>`;
  }
  return { template, reset };
}
