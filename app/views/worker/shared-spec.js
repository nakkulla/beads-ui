import { html, render } from 'lit-html';

/** @typedef {import('../../utils/plan-group.js').PlanGroup} Group */
/** @typedef {import('./plan-place.js').PlanPlaceContext} Context */

const REASONS = new Map([
  ['shared_spec_location', 'Mac의 원본 위치와 저장소 주소 확인 필요'],
  ['shared_spec_held', '보류 중이거나 열린 이슈가 아님'],
  ['shared_spec_occupied', '다른 요청으로 배치 또는 실행됨'],
  ['shared_spec_withdrawn', '사용자가 철회함'],
  ['shared_spec_invalid', '원래 이슈와 작업 정보가 맞는지 확인 필요'],
  ['shared_spec_unregistered', '원래 이슈의 작업 등록 확인 필요'],
  ['shared_spec_permission', '저장소 권한 확인 필요'],
  ['shared_spec_changed', '승인판·대상 또는 대기열 변경'],
  ['shared_spec_unavailable', '원본이나 이슈를 읽을 수 없음'],
  ['shared_spec_limit', '재시도 한도 소진'],
  ['shared_spec_review', '원본 검토 확인 필요'],
  ['shared_spec_edge', '선행 연결 확인 필요'],
  ['shared_spec_plan', '계획 승인판 확인 필요'],
  ['shared_spec_version', 'Worker 버전 확인 필요'],
  ['awaiting_user', '사용자 답변 대기'],
  ['external_wait', '외부 작업 대기']
]);
const STATES = new Map([
  ['placed', '배치 완료'],
  ['pending', '대기'],
  ['excluded', '제외'],
  ['unknown', '결과 불명']
]);

/** @param {string} reason */
export function reasonText(reason) {
  return REASONS.get(reason) || reason;
}

/** @param {Group} group */
export function repositoryLabel(group) {
  return group.shared_spec_version === 1 &&
    group.repositories &&
    group.repositories > 1
    ? '저장소 ' + group.repositories + '개'
    : '';
}

/** @param {Group} group
 * @param {string} file */
function documentLink(group, file) {
  if (
    !group.source_workspace ||
    !group.origin ||
    !group.owner ||
    !group.revision
  ) {
    return html`${file} · 등록된 원본에서만 열 수 있습니다`;
  }
  const query = new URLSearchParams({
    workspace: group.source_workspace,
    path: file,
    shared_owner: group.owner,
    shared_origin: group.origin,
    shared_revision: group.revision
  });
  return html`<a
    href=${'/api/doc?' + query}
    rel="noopener noreferrer"
    target="_blank"
    >${file}</a
  >`;
}

/** @param {Group} group
 * @param {string} id
 * @param {Context|null} context
 * @returns {import('../chip-popover.js').ChipPopoverContent} */
export function sharedPopover(group, id, context) {
  const completed = group.members.filter(
    (row) => row.status === 'closed' && !row.cancelled
  ).length;
  /** @type {import('../chip-popover.js').ChipPopoverLine[]} */
  const lines = [
    {
      body: html`${group.source} · ${documentLink(group, group.spec_id || '')} ·
      ${group.spec_sha || group.revision}`
    }
  ];
  if (group.plan_path) {
    lines.push({
      body: html`${documentLink(group, group.plan_path)} · ${group.revision}`
    });
  }
  for (const row of group.members) {
    const state = row.cancelled
      ? '취소'
      : row.status === 'unknown'
        ? '미확인'
        : row.status;
    lines.push({
      current: id === row.id,
      body: html`${row.workspace} ·
      ${row.root_dir && row.id
        ? html`<button
            type="button"
            class="op-btn op-btn--ghost worker-dep__open chip-popover__member-id"
            data-root-dir=${row.root_dir}
            data-dep-id=${row.id}
          >
            ${row.id}
          </button>`
        : row.id || row.anchor}
      ·
      ${state}${row.blocked_by.length
        ? ' · 선행 ' + row.blocked_by.join(', ')
        : ''}
      ${row.reason ? ' · ' + reasonText(row.reason) : ''}
      ${row.revision && row.revision !== group.revision
        ? ' · 검토판 ' + row.revision
        : ''}
      ${row.pr_url &&
      /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+\/?$/u.test(
        row.pr_url
      )
        ? html`<a href=${row.pr_url} target="_blank" rel="noopener noreferrer"
            >PR</a
          >`
        : ''}`
    });
  }
  const exit =
    context?.transport && context.root_dir
      ? html`<button
          type="button"
          class="op-btn"
          @click=${() => openSharedPlacement(group, id, context)}
        >
          배치 대상 확인
        </button>`
      : undefined;
  return {
    title:
      (group.plan_path ? 'plan' : '공유 스펙') +
      ' · 완료 ' +
      completed +
      '/' +
      group.total +
      (group.accepted
        ? ' · 전체 인수 확인'
        : completed === group.total
          ? ' · 전체 인수 미확인'
          : ''),
    lines,
    exit
  };
}

/** @param {Group} group
 * @param {string} id
 * @param {Context} context */
async function openSharedPlacement(group, id, context) {
  const transport = context.transport;
  if (!transport) {
    return;
  }
  const dialog = document.createElement('dialog');
  dialog.className = 'op-dialog shared-placement';
  dialog.setAttribute('aria-label', '공유 스펙 일괄 배치');
  document.body.append(dialog);
  dialog.addEventListener('close', () => dialog.remove(), { once: true });
  const common = {
    root_dir: context.root_dir,
    bead_id: id,
    shared_spec_version: 1,
    shared_spec_revision: group.revision
  };
  const storage_key = 'worker.shared.' + JSON.stringify(common);
  /** @type {any} */
  let previous = null;
  try {
    previous = JSON.parse(localStorage.getItem(storage_key) || 'null');
  } catch {
    /* Storage can be disabled. */
  }
  /** @param {any} payload */
  const send = async (payload) =>
    transport('worker-queue-place-plan', { ...common, ...payload });
  const close = html`<button
    type="button"
    class="op-btn"
    @click=${() => dialog.close()}
  >
    닫기
  </button>`;
  /** @param {any} record
   * @param {string} [error] */
  function draw(record, error = '') {
    const done =
      record?.choices &&
      record.workspaces.every((/** @type {any} */ row) =>
        ['placed', 'excluded'].includes(row.state)
      );
    const retry = !!record?.choices;
    render(
      html`<h2>공유 스펙 일괄 배치</h2>
        <p>${group.origin} · ${group.revision}</p>
        ${error ? html`<p class="ui-notice" role="alert">${error}</p>` : ''}
        ${record?.workspaces.map(
          (/** @type {any} */ batch, /** @type {number} */ index) =>
            html`<section>
              <label
                >${batch.workspace}
                <select
                  class="ui-select"
                  aria-label=${batch.workspace + ' 배치 위치'}
                  ?disabled=${retry}
                >
                  ${batch.lanes.map(
                    (/** @type {string} */ lane) =>
                      html`<option
                        value=${lane}
                        ?selected=${lane === record.choices?.[index]?.lane}
                      >
                        직렬 ${lane.slice(1)}
                      </option>`
                  )}
                </select></label
              >
              ${retry ? STATES.get(batch.state) : ''}
              ${batch.reason ? reasonText(batch.reason) : ''}
              <ul>
                ${batch.targets
                  .filter(
                    (/** @type {any} */ item) =>
                      !record.excluded.some(
                        (/** @type {any} */ row) => row.name === item.name
                      )
                  )
                  .map(
                    (/** @type {any} */ target) =>
                      html`<li>
                        ${target.id} · ${target.name}
                        ${target.needs.length
                          ? ' · 선행 ' + target.needs.join(', ')
                          : ''}
                      </li>`
                  )}
              </ul>
            </section>`
        )}
        ${record?.excluded.map(
          (/** @type {any} */ row) =>
            html`<p>
              ${row.workspace} · ${row.id || row.name} 제외 ·
              ${reasonText(row.reason)}
            </p>`
        )}
        <div class="op-dialog__actions">
          ${close}
          ${record?.workspaces.length && !done
            ? html`<button
                type="button"
                class="op-btn op-btn--primary"
                @click=${() => submit(record)}
              >
                ${retry ? '남은 대상 재개' : '선택한 위치에 배치'}
              </button>`
            : ''}
          ${retry || error
            ? html`<button type="button" class="op-btn" @click=${preview}>
                목록 다시 확인
              </button>`
            : ''}
        </div>`,
      dialog
    );
  }
  function busy() {
    render(
      html`<p class="ui-notice" role="status">
          저장소별 대상을 확인하고 있습니다.
        </p>
        ${close}`,
      dialog
    );
  }
  async function preview() {
    busy();
    try {
      const reply = await send({ shared_action: 'preview' });
      draw(reply.shared_placement, reasonText(reply.reason || ''));
    } catch {
      draw(null, '배치 목록을 읽지 못했습니다.');
    }
  }
  /** @param {any} record */
  async function submit(record) {
    const selects = dialog.querySelectorAll('select');
    const choices =
      record.choices ||
      record.workspaces.map(
        (/** @type {any} */ row, /** @type {number} */ index) => ({
          root_dir: row.root_dir,
          queue_revision: row.queue_revision,
          targets: row.targets.map((/** @type {any} */ target) => target.id),
          lane: selects[index].value
        })
      );
    const action = record.choices ? 'resume' : 'apply';
    record.choices = choices;
    busy();
    /** @param {any} value */
    function remember(value) {
      try {
        if (value) {
          localStorage.setItem(storage_key, JSON.stringify(value));
        } else {
          localStorage.removeItem(storage_key);
        }
      } catch {
        /* A disabled browser store cannot change the server's placement decision. */
      }
    }
    remember(record);
    try {
      const reply = await send({
        shared_action: action,
        request_id: record.request_id,
        choices
      });
      const result = reply.shared_placement;
      if (
        result?.workspaces.every((/** @type {any} */ row) =>
          ['placed', 'excluded'].includes(row.state)
        )
      ) {
        remember(null);
      } else if (result) {
        remember(result);
      }
      draw(result || record, reasonText(reply.reason || ''));
    } catch {
      draw(
        record,
        '결과를 확인하지 못했습니다. 재개하면 대기열과 실제 시도를 먼저 확인합니다.'
      );
    }
  }
  dialog.showModal();
  if (previous?.choices) {
    draw(previous);
  } else {
    await preview();
  }
}
