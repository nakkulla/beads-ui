import { html } from 'lit-html';
import { shelvedSectionTemplate } from './lanes.js';

/** @typedef {{ bead_id: string, added_at?: number, external?: boolean }} PrEntry */

/**
 * Only remember which rows left the last time the membership changed. Every
 * destination is determined again from this render's evidence, so a late
 * external scan or a range change can correct the notice.
 */
export function createPrShelf() {
  /** @type {Map<string, {visible: PrEntry[], missing: PrEntry[]}>} */
  const previous = new Map();

  /**
   * @param {import('lit-html').TemplateResult[]} rows
   * @param {boolean} open
   * @param {Array<Record<string, any>>|null} workspaces
   * @param {import('./lane-model.js').LaneModel} lanes
   * @param {number|undefined} since
   */
  return function renderShelf(rows, open, workspaces, lanes, since) {
    const shelf = shelvedSectionTemplate(rows, open);
    /** @type {import('lit-html').TemplateResult[]} */
    const notices = [];
    const roots = new Set((workspaces || []).map((queue) => queue.root_dir));
    for (const root of previous.keys()) {
      if (!roots.has(root)) {
        previous.delete(root);
      }
    }
    for (const queue of workspaces || []) {
      const root = queue.root_dir;
      const earlier = previous.get(root);
      /** @type {PrEntry[]} */
      const visible = Array.isArray(queue.pr_wait) ? queue.pr_wait : [];
      const ids = new Set(visible.map((item) => item.bead_id));
      const departed =
        earlier?.visible.filter((item) => !ids.has(item.bead_id)) || [];
      const missing = departed.length
        ? departed
        : (earlier?.missing || []).filter((item) => !ids.has(item.bead_id));
      previous.set(root, { visible, missing });

      /**
       * @param {string} id
       * @param {string} kind
       * @param {string} label
       */
      function note(id, kind, label) {
        notices.push(
          html`<div
            class=${kind === 'closed_unmerged' || kind === 'cleanup_failed'
              ? 'ui-notice ui-notice--warn'
              : 'ui-notice'}
            role="status"
            data-pr-location=${kind}
          >
            ${queue.name || root} ${id} · ${label}
          </div>`
        );
      }
      for (const { bead_id, external } of visible) {
        const observation = queue.pr_observations?.[bead_id];
        if (observation?.gate?.tier === 'closed_unmerged') {
          note(bead_id, 'closed_unmerged', 'PR만 닫힘 · 머지되지 않음');
        } else if (
          lanes.running.some(
            (item) =>
              item.root_dir === root &&
              item.id === bead_id &&
              item.conflict_resolution &&
              item.run_state === 'running'
          )
        ) {
          note(
            bead_id,
            'resolving',
            '충돌 해소 중 · 실행 중에도 같은 작업이 표시됩니다'
          );
        } else if (external && !observation?.pr) {
          note(bead_id, 'external_pending', '외부 PR 상태 확인 중');
        }
      }
      for (const item of missing) {
        const id = item.bead_id;
        const done = queue.done?.find(
          (/** @type {any} */ row) =>
            row.bead_id === id &&
            Number.isFinite(row.added_at) &&
            row.added_at >= (item.added_at || 0)
        );
        if (queue.cleanup_failed?.[id]) {
          note(id, 'cleanup_failed', '정리 실패 · 저장소 작업에서 확인');
        } else if (
          lanes.deferred.some((row) => row.root_dir === root && row.id === id)
        ) {
          note(id, 'deferred', '후보의 보류 목록으로 이동');
        } else if (done && since !== undefined && done.added_at < since) {
          note(
            id,
            'out_of_range',
            '선택한 완료 기간 밖 · 완료 기간을 전체로 변경하세요'
          );
        } else if (
          done &&
          lanes.done.some((row) => row.root_dir === root && row.id === id)
        ) {
          note(id, 'done', '완료 목록으로 이동');
        } else if (item.external) {
          note(id, 'external_pending', '외부 PR 위치 미확인');
        } else {
          note(id, 'pending', 'PR 위치 미확인');
        }
      }
    }
    return notices.length ? html`${shelf || ''}${notices}` : shelf;
  };
}
