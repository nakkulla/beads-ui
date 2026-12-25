/**
 * One on/off value of a repository's Worker queue, saved against the revision
 * on the screen. A conflict is not sent again: the person chose from an older
 * screen, so the latest value is shown instead. A lost reply is read back once.
 */
import { showToast } from '../../utils/toast.js';
import { hasRevision, lostReply } from './save-confirmation.js';

/**
 * @typedef {Object} QueueSwitchOptions
 * @property {string} type - The operation that saves the value.
 * @property {string} field - The queue field that tells what applies now.
 * @property {string} failed - What to say when the save itself failed.
 * @property {(type: any, payload: any) => Promise<any>} [transport]
 * @property {(root_dir: string, queue: any) => void} adopt
 * @property {() => void} render
 * @property {Set<string>} [pending] - Shared by the controls of one screen.
 * @property {(message: string) => void} [report]
 */

/**
 * @param {QueueSwitchOptions} options
 */
export function createQueueSwitch(options) {
  const { type, field } = options;
  /** @type {Set<string>} */
  const pending = options.pending || new Set();
  // A settings readback is partial. Never replace a subscription with it.
  /** @type {Map<string, Record<string, any>>} */
  const readbacks = new Map();
  const report =
    options.report ||
    ((/** @type {string} */ message) => showToast(message, 'error'));

  /**
   * @param {string} root_dir
   * @param {number} expected_revision
   * @param {boolean} enabled
   */
  async function save(root_dir, expected_revision, enabled) {
    if (!options.transport || pending.has(root_dir)) {
      return;
    }
    pending.add(root_dir);
    options.render();
    try {
      const response = await options
        .transport(type, { root_dir, expected_revision, enabled })
        .catch((error) => {
          if (!lostReply(error)) {
            throw error;
          }
          return null;
        });
      if (response?.queue) {
        options.adopt(root_dir, response.queue);
        if (!response.applied) {
          report('설정을 저장하지 못해 최신값을 불러왔습니다.');
        }
        return;
      }
      let settings = response?.queue_settings;
      if (!settings) {
        const result = await options.transport('get-session-defaults', {
          root_dir,
          with_queue: true,
          with_revision: true
        });
        if (result?.root_dir === root_dir) {
          settings = result.queue_settings;
        }
      }
      if (
        !hasRevision(settings) ||
        settings.revision < expected_revision ||
        typeof settings[field] !== 'boolean'
      ) {
        report('저장 결과 미확인 · 최신값을 확인하세요.');
        return;
      }
      readbacks.set(root_dir, settings);
      if (settings[field] !== enabled) {
        report('설정 변경이 확인되지 않아 최신값을 표시합니다.');
      }
    } catch {
      report(options.failed);
    } finally {
      pending.delete(root_dir);
      options.render();
    }
  }

  return {
    save,
    /** @param {string} root_dir */
    busy: (root_dir) => pending.has(root_dir),
    /**
     * The newer of the queue on the screen and what a lost reply left.
     *
     * @param {string} root_dir
     * @param {any} queue
     * @returns {any}
     */
    current(root_dir, queue) {
      const readback = readbacks.get(root_dir);
      return readback && readback.revision > queue.revision ? readback : queue;
    }
  };
}
