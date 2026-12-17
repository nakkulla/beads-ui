import { html } from 'lit-html';
import { workerTimelineTemplate } from '../detail-panel/worker-timeline.js';

/**
 * @param {ReturnType<typeof import('../../data/bead-detail-store.js').createBeadDetailStore>|undefined} store
 * @param {() => void} changed
 */
export function createCardHistory(store, changed) {
  /** @type {ReturnType<NonNullable<typeof store>['subscribe']>|null} */
  let subscription = null;
  let active_key = '';

  function close() {
    subscription?.close();
    subscription = null;
    active_key = '';
  }

  return {
    close,
    /** @param {{ root_dir: string, id: string, attempt_id?: string|null }|undefined} item */
    sync(item) {
      const key = item?.attempt_id
        ? JSON.stringify([item.root_dir, item.id, item.attempt_id])
        : '';
      if (key === active_key) {
        return;
      }
      close();
      if (store && item?.attempt_id && item.root_dir) {
        active_key = key;
        subscription = store.subscribe(
          {
            root_dir: item.root_dir,
            bead_id: item.id,
            attempt_id: item.attempt_id
          },
          changed
        );
      }
    },
    get() {
      return subscription?.get().attempt ?? null;
    },
    template() {
      const detail = subscription?.get();
      if (!detail) {
        return '';
      }
      return html`
        ${detail.loading
          ? html`<div class="ui-notice" role="status">
              ${detail.events.items.length
                ? '이력 갱신 중…'
                : '이력 불러오는 중…'}
            </div>`
          : ''}
        ${workerTimelineTemplate({
          events: detail.events.items,
          shown: detail.events.items.length
        })}
        ${detail.events.cursor
          ? html`<button
              type="button"
              class="op-btn"
              ?disabled=${detail.loading}
              @click=${(/** @type {MouseEvent} */ ev) => {
                ev.stopPropagation();
                subscription?.more('events');
              }}
            >
              더 보기
            </button>`
          : ''}
        ${detail.failed
          ? html`<button
              type="button"
              class="op-btn"
              @click=${(/** @type {MouseEvent} */ ev) => {
                ev.stopPropagation();
                subscription?.retry();
              }}
            >
              이력 조회 재시도
            </button>`
          : ''}
      `;
    }
  };
}
