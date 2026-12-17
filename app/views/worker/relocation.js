/**
 * @import {QueueView,Relocation,RelocationMember} from '../../utils/placement/relocation.js'
 * @import {MiniItem} from './lanes.js'
 * @import {PlacementRelation} from '../../../server/placement/wire.js'
 */
import { html, render } from 'lit-html';
import { isImplementationAttempt } from '../../utils/active-attempts.js';
import {
  readRelocationQueue,
  relocationSources,
  sendRelocation
} from '../../utils/placement/relocation.js';
import { placeLaneLabel, placementTitleOf } from './placement.js';
import { reasonText } from './shared-spec.js';

const REASONS = new Map([
  [
    'already_running_together',
    '이미 동시에 실행 중입니다. 대기 후속만 따로 선택할 수 있습니다.'
  ],
  ['lane_occupied', '직렬 레인에 다른 점유자나 시작 예약이 있습니다.'],
  ['dependency_conflict', '필수 선행 작업이 뒤에 놓입니다.'],
  ['revision_changed', '대기열이 변경되었습니다.'],
  ['source_changed', '출발 위치나 실행이 변경되었습니다.'],
  ['not_eligible', '새 후속의 배치 자격을 확인하세요.'],
  ['workspace_mismatch', '다른 저장소의 작업입니다.'],
  ['unsupported', '서버에서 레인 변경을 지원하지 않습니다.'],
  ['save_failed', '대기열을 저장하지 못했습니다.'],
  ['bd_snapshot_failed', '작업을 확인하지 못했습니다.'],
  ['git_error', '저장소나 작업을 확인하지 못했습니다.'],
  ['awaiting_user', '사용자 결정을 기다리는 작업입니다.'],
  ['lane_invalid', '현재 사용할 수 없는 레인입니다.'],
  ['index_invalid', '선택한 대기 순번이 범위를 벗어납니다.']
]);

/** @param {RelocationMember} member */
function seatLabel(member) {
  if (member.from === 'new') {
    return '새 후속';
  }
  return (
    placeLaneLabel(member.lane) +
    ' · ' +
    (member.from === 'running'
      ? '실행 중'
      : '대기 ' + (member.index + 1) + '번')
  );
}

/** @param {QueueView} snapshot
 * @param {string[]} lanes
 * @param {Relocation} [move] */
function laneSummary(snapshot, lanes, move) {
  const { orders } = relocationSources(snapshot);
  const selected = new Set(move?.members.map((m) => m.bead_id));
  return lanes.map((lane) => {
    const active = snapshot.running
      .filter(
        (r) =>
          !selected.has(r.bead_id) && (r.serial_lane_id ?? 'parallel') === lane
      )
      .map((r) => r.bead_id);
    const merging = snapshot.pr_wait
      .filter((r) => r.serial_lane_id === lane)
      .map((r) => r.bead_id);
    const waiting = (orders.get(lane) || []).filter((id) => !selected.has(id));
    if (move?.lane === lane) {
      active.push(
        ...move.members
          .filter((m) => m.from === 'running')
          .map((m) => m.bead_id)
      );
      waiting.splice(
        move.index ?? 0,
        0,
        ...move.members
          .filter((m) => m.from !== 'running')
          .map((m) => m.bead_id)
      );
    }
    return html`<p>
      <strong>${placeLaneLabel(lane)}</strong>
      ${active.length ? ' · 실행 ' + active.join(', ') : ''}
      ${merging.length ? ' · 병합 대기 ' + merging.join(', ') : ''}
      <br />첫 대기 ${waiting[0] || '없음'}
      ${waiting.length
        ? html`<br />${waiting.map((id, i) => i + 1 + '번 ' + id).join(' → ')}`
        : ''}
    </p>`;
  });
}

/** @param {PlacementRelation[]} relations
 * @param {Relocation} move
 * @param {string[]} remaining */
function warnings(relations, move, remaining) {
  const selected = move.members.map((m) => m.bead_id);
  const order = [...remaining];
  order.splice(move.index ?? 0, 0, ...selected);
  return relations.map(({ a, b, overlap, prefer, relation, basis }) => {
    if (!selected.includes(a) && !selected.includes(b)) {
      return '';
    }
    const first =
      prefer ||
      (relation === 'a_first' ? 'a' : relation === 'b_first' ? 'b' : null);
    const reversed =
      first &&
      order.includes(a) &&
      order.includes(b) &&
      (first === 'a'
        ? order.indexOf(a) > order.indexOf(b)
        : order.indexOf(b) > order.indexOf(a));
    return html`${overlap?.length
      ? html`<p class="ui-notice ui-notice--warn">
          ${a} · ${b} 겹침 — ${overlap.join(', ')}
        </p>`
      : ''}
    ${reversed
      ? html`<p class="ui-notice ui-notice--warn">
          ${basis === 'blocks' ? '필수 선행' : '권장 순서'} —
          ${first === 'a' ? a : b} 다음 ${first === 'a' ? b : a}
        </p>`
      : ''}`;
  });
}

/** @param {Awaited<ReturnType<typeof sendRelocation>>} outcome
 * @param {Relocation} request */
function resultTemplate(outcome, request) {
  const { reason, related, observed, latest, applied, unchanged } = outcome;
  const message = reason
    ? '적용하지 못했습니다. ' +
      (REASONS.get(reason) || reasonText(reason)) +
      ' ' +
      related.join(', ')
    : !observed
      ? '결과 미확인'
      : applied
        ? '레인 변경 완료'
        : unchanged
          ? '이미 같은 자리입니다.'
          : '응답 유실 · 현재 자리 확인';
  const sources = latest ? relocationSources(latest).sources : null;
  return html`<section class="relocate-result" role="status">
    <strong>${message}</strong>
    ${!latest
      ? '최신 대기열을 읽지 못했습니다.'
      : html`<h3>최신 자리</h3>
          ${[
            ...new Set([...request.members.map((m) => m.bead_id), ...related])
          ].map((id) => {
            const seat = sources?.get(id);
            const pr = latest.pr_wait.find((row) => row.bead_id === id);
            return html`<p>
              ${id} ·
              ${seat
                ? seatLabel(seat)
                : pr
                  ? placeLaneLabel(pr.serial_lane_id ?? 'parallel') +
                    ' · 병합 대기'
                  : '대기·실행 자리 없음'}
            </p>`;
          })}`}
  </section>`;
}

/** @param {HTMLElement} trigger
 * @param {string} root_dir
 * @param {MiniItem[]} candidates
 * @param {Record<string,any>} queue */
async function openRelocation(trigger, root_dir, candidates, queue) {
  const dialog = document.createElement('dialog');
  dialog.className = 'op-dialog queue-relocation';
  dialog.setAttribute('aria-label', '레인 변경');
  document.body.append(dialog);
  let sending = false;
  function close() {
    if (sending) {
      return;
    }
    dialog.remove();
    trigger.focus();
  }
  dialog.addEventListener('cancel', (event) => {
    event.preventDefault();
    close();
  });
  /** @param {unknown} body
   * @param {unknown} [actions]
   * @param {boolean} [done] */
  function draw(body, actions = '', done = false) {
    render(
      html`<h2>레인 변경</h2>
        <div class="ui-notice">${root_dir}</div>
        ${body}
        <div class="op-dialog__actions">
          <button
            type="button"
            class="op-btn relocate-close"
            ?disabled=${sending}
            @click=${close}
          >
            ${done ? '닫기' : '취소'}
          </button>
          ${actions}
        </div>`,
      dialog
    );
  }
  draw(html`<p role="status">대기열을 읽고 있습니다.</p>`);
  if (typeof dialog.showModal === 'function') {
    dialog.showModal();
  } else {
    dialog.open = true;
  }
  const snapshot = await readRelocationQueue(root_dir).catch(() => null);
  if (!dialog.isConnected) {
    return;
  }
  if (!snapshot) {
    draw(html`<p role="alert">대기열을 읽지 못했습니다.</p>`, '', true);
    return;
  }
  const before = snapshot;
  const titleOf = placementTitleOf(candidates, queue);
  const { orders, sources } = relocationSources(before);
  const occupied = new Set(
    [...before.pr_wait, ...before.running].map((r) => r.bead_id)
  );
  for (const candidate of candidates) {
    if (
      candidate.queue_placeable &&
      !sources.has(candidate.id) &&
      !occupied.has(candidate.id)
    ) {
      sources.set(candidate.id, { bead_id: candidate.id, from: 'new' });
    }
  }
  /** @type {RelocationMember[]} */
  const members = [];
  let lane = 'parallel';
  let index = 0;
  let submitted = false;
  /** @param {Relocation} request */
  async function apply(request) {
    if (submitted) {
      return;
    }
    submitted = true;
    sending = true;
    draw(html`<p role="status">적용 후 최신 자리를 확인하고 있습니다.</p>`);
    const outcome = await sendRelocation(request);
    sending = false;
    draw(resultTemplate(outcome, request), '', true);
    dialog.querySelector('button')?.focus();
  }
  /** @param {number} i
   * @param {number} delta */
  function reorder(i, delta) {
    const next = i + delta;
    members.splice(next, 0, ...members.splice(i, 1));
    edit();
    const buttons = dialog.querySelectorAll('button.relocate-up');
    const focus = buttons[next]?.parentElement?.querySelector('button:enabled');
    if (focus instanceof HTMLButtonElement) {
      focus.focus();
    }
  }
  function edit() {
    const live = members.filter((m) => m.from === 'running');
    const has_waiting = live.length < members.length;
    const remaining = (orders.get(lane) || []).filter(
      (id) => !members.some((m) => m.bead_id === id)
    );
    index = Math.min(index, remaining.length);
    const problem = !members.some((m) => m.from !== 'new')
      ? '대기 또는 실행 작업을 한 건 이상 선택하세요.'
      : lane !== 'parallel' && live.length > 1
        ? live.map((m) => m.bead_id).join(', ') +
          ' · ' +
          REASONS.get('already_running_together')
        : lane !== 'parallel' && live.length && members[0] !== live[0]
          ? '실행 중인 작업을 첫 번째로 옮기세요.'
          : '';
    function preview() {
      const groups = members.map(
        (m) =>
          queue.bead_plan_groups?.[m.bead_id] ||
          candidates.find((c) => c.id === m.bead_id)?.plan_group
      );
      const shared = groups.find((g) => g?.shared_spec_version);
      /** @type {Relocation} */
      const request = {
        root_dir,
        expected_revision: before.revision,
        lane,
        members: [...members],
        ...(has_waiting ? { index } : {}),
        ...(shared
          ? {
              shared_spec_version: shared.shared_spec_version,
              shared_spec_revision: shared.revision
            }
          : {})
      };
      const lanes = [
        ...new Set([
          ...members.flatMap((m) => (m.from === 'new' ? [] : [m.lane])),
          lane
        ])
      ];
      draw(
        html`<h3>변경 전</h3>
          ${laneSummary(before, lanes)}
          <section class="relocate-after">
            <h3>변경 후</h3>
            ${laneSummary(before, lanes, request)}
          </section>
          ${warnings(
            Object.values(queue.placement_relations || {}),
            request,
            remaining
          )}
          <p class="ui-notice">
            병렬에서는 동시에 실행할 수 있습니다. 실제 시작은 선행 작업과 빈
            슬롯에 따라 달라집니다.
          </p>`,
        html`<button type="button" class="op-btn" @click=${edit}>
            다시 선택
          </button>
          <button
            type="button"
            class="op-btn op-btn--primary relocate-apply"
            @click=${() => apply(request)}
          >
            적용
          </button>`
      );
      dialog.scrollTop = 0;
      dialog.querySelector('button')?.focus();
    }
    draw(
      html`<h3>작업 선택</h3>
        ${[...sources.values()].map(
          (member) =>
            html`<label class="relocate-choice">
              <input
                type="checkbox"
                data-relocate-id=${member.bead_id}
                .checked=${members.includes(member)}
                @change=${() => {
                  const i = members.indexOf(member);
                  if (i < 0) {
                    members.push(member);
                  } else {
                    members.splice(i, 1);
                  }
                  edit();
                }}
              />
              ${member.bead_id} · ${seatLabel(member)}
              ${titleOf(member.bead_id)
                ? html`<br /><span class="ui-notice"
                      >${titleOf(member.bead_id)}</span
                    >`
                : ''}
            </label>`
        )}
        <h3>목적지와 순서</h3>
        <label class="ui-field"
          >레인
          <select
            class="ui-select relocate-lane"
            @change=${(/** @type {Event} */ event) => {
              lane = /** @type {HTMLSelectElement} */ (event.target).value;
              index = 0;
              edit();
            }}
          >
            ${[...orders.keys()].map(
              (id) =>
                html`<option value=${id} ?selected=${id === lane}>
                  ${placeLaneLabel(id)}
                </option>`
            )}
          </select>
        </label>
        ${has_waiting
          ? html`<label class="ui-field"
              >첫 대기 순번
              <select
                class="ui-select"
                @change=${(/** @type {Event} */ event) => {
                  index = Number(
                    /** @type {HTMLSelectElement} */ (event.target).value
                  );
                  edit();
                }}
              >
                ${Array.from(
                  { length: remaining.length + 1 },
                  (_, i) =>
                    html`<option value=${i} ?selected=${i === index}>
                      ${i + 1}번
                    </option>`
                )}
              </select>
            </label>`
          : ''}
        ${members.map(
          (member, i) =>
            html`<div class="op-dialog__actions">
              ${i + 1}. ${member.bead_id}
              <button
                type="button"
                class="op-btn relocate-up"
                aria-label=${member.bead_id + ' 위로'}
                ?disabled=${!i}
                @click=${() => reorder(i, -1)}
              >
                위로
              </button>
              <button
                type="button"
                class="op-btn"
                aria-label=${member.bead_id + ' 아래로'}
                ?disabled=${i === members.length - 1}
                @click=${() => reorder(i, 1)}
              >
                아래로
              </button>
            </div>`
        )}
        <p class="ui-notice" role="status">${problem}</p>`,
      html`<button
        type="button"
        class="op-btn op-btn--primary relocate-preview"
        ?disabled=${!!problem}
        @click=${preview}
      >
        변경 전후 확인
      </button>`
    );
  }
  edit();
  dialog.querySelector('input')?.focus();
}

/** @param {Record<string,any>} queue */
function hasRelocationSource(queue) {
  const merging = new Set(
    (queue.pr_wait || []).map(
      (/** @type {{bead_id:string}} */ row) => row.bead_id
    )
  );
  const running = Object.values(queue.attempts || {}).filter(
    (attempt) => attempt?.status === 'running'
  );
  if (
    running.some(
      (attempt) =>
        isImplementationAttempt(attempt) &&
        !attempt.external_conflict &&
        !attempt.verify_repair &&
        !merging.has(attempt.bead_id)
    )
  ) {
    return true;
  }
  const occupied = new Set([...merging, ...running.map((a) => a.bead_id)]);
  /** @param {{bead_id:string}} row */
  const isWaiting = (row) => !occupied.has(row.bead_id);
  return (
    queue.queue?.some(isWaiting) ||
    queue.serial_lanes?.some(
      (/** @type {{entries:{bead_id:string}[]}} */ lane) =>
        lane.entries.some(isWaiting)
    )
  );
}

/** @param {string} root_dir
 * @param {MiniItem[]} candidates
 * @param {Record<string,any>} queue */
export function relocationButton(root_dir, candidates, queue) {
  if (!root_dir || !hasRelocationSource(queue)) {
    return '';
  }
  return html`<button
    type="button"
    class="op-btn queue-relocate"
    @click=${(/** @type {MouseEvent} */ event) =>
      openRelocation(
        /** @type {HTMLElement} */ (event.currentTarget),
        root_dir,
        candidates,
        queue
      )}
  >
    레인 변경
  </button>`;
}
