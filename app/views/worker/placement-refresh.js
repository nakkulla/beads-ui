/**
 * @import { PlacementRefreshCounts, PlacementRefreshProgress, PlacementRefreshReceipt } from '../../protocol.js'
 */
import { nextId } from '../../protocol.js';

/** @typedef {(onProgress: (result: PlacementRefreshProgress) => void, onDisconnect: () => void) => () => void} PlacementRefreshSubscribe */
/** @typedef {{root_dir: string, name: string}} RefreshRepo */
/** @typedef {{repo: RefreshRepo, counts: PlacementRefreshCounts|null, rejection: string|null}} RepoRefresh */

/**
 * @param {{
 *   transport: ((type: string, payload: unknown) => Promise<PlacementRefreshReceipt>)|undefined,
 *   subscribePlacementRefresh?: PlacementRefreshSubscribe,
 *   requestRender: () => void,
 *   showToast: (message: string, kind?: 'info'|'warning'|'success') => void
 * }} options
 */
export function createPlacementRefresh(options) {
  const { transport, subscribePlacementRefresh, requestRender, showToast } =
    options;
  /** @type {Map<string, RepoRefresh>|null} */
  let active = null;
  /** @type {(() => void)|undefined} */
  let unsubscribe;

  function reset() {
    active = null;
    unsubscribe?.();
    unsubscribe = undefined;
  }

  /** @param {Map<string, RepoRefresh>} requests */
  function update(requests) {
    const rows = [...requests.values()];
    if (
      rows.some(({ counts }) => counts === null || counts.done < counts.total)
    ) {
      requestRender();
      return;
    }
    reset();
    let succeeded = 0;
    let failed = 0;
    let changed = 0;
    /** @type {string[]} */
    const rejected = [];
    for (const { repo, counts, rejection } of rows) {
      if (rejection) {
        rejected.push(repo.name ? `${repo.name} (${rejection})` : rejection);
      } else if (counts) {
        succeeded += counts.done - counts.failed - counts.changed;
        failed += counts.failed;
        changed += counts.changed;
      }
    }
    const parts = [
      succeeded > 0 ? `판정 완료 ${succeeded}건` : '',
      failed > 0 ? `판정 실패 ${failed}건` : '',
      changed > 0 ? `대상 변경 ${changed}건` : '',
      rejected.length > 0 ? `요청 실패 ${rejected.join(', ')}` : ''
    ].filter(Boolean);
    showToast(
      parts.join(' · ') || '다시 판정할 항목 없음',
      failed || changed || rejected.length
        ? 'warning'
        : succeeded
          ? 'success'
          : 'info'
    );
    requestRender();
  }

  /** @param {RefreshRepo[]} targets
   * @param {'append'|'replan'} mode
   */
  function start(targets, mode) {
    if (!transport || active || targets.length === 0) {
      return;
    }
    /** @type {Map<string, RepoRefresh>} */
    const requests = new Map(
      targets.map((repo) => [nextId(), { repo, counts: null, rejection: null }])
    );
    active = requests;
    unsubscribe = subscribePlacementRefresh?.(
      (event) => {
        if (active !== requests) {
          return;
        }
        const row = requests.get(event.request_id);
        if (
          !row ||
          (row.repo.root_dir && row.repo.root_dir !== event.root_dir) ||
          row.rejection ||
          (row.counts && event.done <= row.counts.done)
        ) {
          return;
        }
        row.counts = event;
        update(requests);
      },
      () => {
        if (active === requests) {
          reset();
          showToast('판정 결과를 확인할 수 없습니다', 'warning');
          requestRender();
        }
      }
    );
    requestRender();

    for (const [request_id, row] of requests) {
      const { root_dir } = row.repo;
      void (async () => {
        try {
          const receipt = await transport('worker-placement-rejudge', {
            request_id,
            ...(root_dir ? { root_dir } : {}),
            ...(mode === 'replan' ? { mode } : {})
          });
          if (active !== requests) {
            return;
          }
          if (
            receipt?.request_id !== request_id ||
            (root_dir && receipt.root_dir !== root_dir) ||
            typeof receipt.total !== 'number'
          ) {
            throw new Error('판정 접수 결과를 확인할 수 없습니다');
          }
          if (receipt.reason === 'key_missing') {
            row.rejection = 'jev 키 없음';
          } else if (receipt.reason === 'no_input') {
            row.rejection = '판정 대상 정보를 확인할 수 없습니다';
          }
          if (row.rejection || !row.counts) {
            row.counts = {
              total: receipt.total,
              done: 0,
              failed: 0,
              changed: 0
            };
          }
        } catch (error) {
          if (active !== requests || row.counts) {
            return;
          }
          row.counts = { total: 0, done: 0, failed: 0, changed: 0 };
          row.rejection =
            error && typeof error === 'object' && 'message' in error
              ? String(error.message)
              : '판정 요청을 접수하지 못했습니다';
        }
        update(requests);
      })();
    }
  }

  function button() {
    if (active === null) {
      return { locked: false, label: '판정 새로고침' };
    }
    let done = 0;
    let total = 0;
    for (const { counts } of active.values()) {
      if (counts === null) {
        return { locked: true, label: '판정 요청 중…' };
      }
      done += counts.done;
      total += counts.total;
    }
    return { locked: true, label: `판정 중 ${done}/${total}` };
  }

  return { button, start, reset };
}
