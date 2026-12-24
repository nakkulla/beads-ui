/** @import {LaneQueueGroup} from './lane-model.js' */
import { html } from 'lit-html';
import { showToast } from '../../utils/toast.js';

/** @param {LaneQueueGroup} group */
function clearTarget(group) {
  const { parallel, serial } = group.sublanes;
  const rows = [...parallel, ...serial.flatMap((lane) => lane.items)];
  const bead_ids = [
    ...new Set(rows.filter((item) => item.draggable).map((item) => item.id))
  ];
  const total =
    group.raw_queue_length +
    serial.reduce((sum, lane) => sum + lane.raw_length, 0);
  return {
    name: group.name,
    root_dir: group.root_dir,
    revision: group.revision,
    bead_ids,
    remaining: total - bead_ids.length
  };
}

/**
 * @param {LaneQueueGroup[]} groups
 * @param {(type:string,payload:Record<string,unknown>,root_dir:string,revision:number)=>Promise<any>} send
 * @param {(message:string)=>boolean} [ask]
 * @param {boolean} [all]
 */
export function queueClearButton(
  groups,
  send,
  ask = (message) => globalThis.confirm(message),
  all = false
) {
  const targets = groups
    .map(clearTarget)
    .filter((target) => target.bead_ids.length);
  const count = targets.reduce(
    (sum, target) => sum + target.bead_ids.length,
    0
  );
  if (!count) {
    return '';
  }

  async function clear() {
    const summary = targets.map(
      (t) => `${t.name} · ${t.bead_ids.length}건 빼기 · ${t.remaining}건 남음`
    );
    if (!ask(['출발 전 대기 항목을 후보로 돌릴까요?', ...summary].join('\n'))) {
      return;
    }
    /** @type {string[]} */
    const results = [];
    let failed = false;
    for (const { name, root_dir, revision, bead_ids } of targets) {
      try {
        const res = await send(
          'worker-queue-remove',
          { bead_ids },
          root_dir,
          revision
        );
        if (Array.isArray(res?.removed) && typeof res.remaining === 'number') {
          results.push(
            `${name} · ${res.removed.length}건 뺌 · ${res.remaining}건 남음`
          );
          continue;
        }
        results.push(
          `${name} · 실패 (${res?.conflict ? '대기열 변경' : res ? '처리하지 못함' : '연결 실패'})`
        );
      } catch {
        results.push(`${name} · 연결 실패 (결과 미확인)`);
      }
      failed = true;
    }
    showToast(results.join(' / '), failed ? 'warning' : 'success', 5000);
  }
  return html`<button
    type="button"
    class="op-btn ${all ? 'queue-clear-all' : 'queue-clear'}"
    @click=${clear}
  >
    ${all ? '전체' : '대기'} 비우기 ${count}
  </button>`;
}
