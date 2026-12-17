import {
  confirmedRevision,
  hasRevision,
  lostReply
} from '../views/settings-dialog/save-confirmation.js';
import { READ_ONLY, bindWriter } from './transport.js';

/**
 * @typedef {{
 *   target: () => {path:string, database:string, queue:any, ready:boolean}|null,
 *   dirty: () => boolean,
 *   update: (working:boolean) => void
 * }} Dashboard
 */

/**
 * Keep the decision in this document and invalidate even a pending decision
 * when the connection or its owner changes.
 *
 * @param {ReturnType<typeof import('../ws.js').createWsClient>} client
 * @param {HTMLButtonElement} button
 * @param {HTMLElement} badge
 * @param {HTMLElement} notice
 * @param {(value:boolean)=>void} controls
 * @param {()=>boolean} confirmed
 */
export function createWorkMode(
  client,
  button,
  badge,
  notice,
  controls,
  confirmed
) {
  /** @type {Dashboard|undefined} */
  let dashboard;
  /** @type {Set<string>} */
  const pending = new Set();
  let generation = 0;
  let checking = false;
  let owner = '';
  let leaving = false;
  let unknown = false;
  const working = () => owner !== '';

  function updateButton() {
    button.setAttribute('aria-busy', String(checking));
    button.hidden = working();
    button.disabled =
      !dashboard || checking || leaving || client.getState() !== 'open';
  }

  /** @param {string} message */
  function reset(message = READ_ONLY) {
    generation++;
    checking = false;
    bindWriter(null);
    if (working()) {
      owner = '';
      document.documentElement.removeAttribute('data-working');
      badge.textContent = '조회 전용';
      controls(false);
      dashboard?.update(false);
    }
    notice.textContent = message;
    updateButton();
  }

  /** @type {import('./transport.js').Writer} */
  async function write(key, transmit) {
    const target = dashboard?.target();
    if (
      !working() ||
      !confirmed() ||
      !target?.ready ||
      target.path !== owner ||
      client.getState() !== 'open' ||
      leaving
    ) {
      throw new Error(READ_ONLY);
    }
    if (pending.has(key)) {
      throw new Error('이미 처리 중인 요청입니다.');
    }
    pending.add(key);
    try {
      return await transmit();
    } catch (err) {
      if (lostReply(err) || key.startsWith('/api/')) {
        unknown = true;
        reset(
          '응답을 받지 못했습니다. 다시 보내지 말고 최신 상태를 확인하세요.'
        );
      }
      throw err;
    } finally {
      pending.delete(key);
    }
  }

  button.addEventListener('click', async () => {
    const start = dashboard?.target();
    if (checking || working() || !dashboard || client.getState() !== 'open') {
      return;
    }
    if (
      !confirmed() ||
      !start?.ready ||
      !start.path ||
      !start.database ||
      pending.size
    ) {
      notice.textContent = '현재 저장소와 처리 중인 요청을 먼저 확인하세요.';
      return;
    }
    const token = ++generation;
    const route = location.href;
    const { path, database } = start;
    checking = true;
    updateButton();
    notice.textContent = '연결된 저장소와 현재 설정을 확인하고 있습니다.';
    try {
      const [list, settings] = await Promise.all([
        client.send('list-workspaces', {}),
        client.send('get-session-defaults', {
          root_dir: path,
          with_revision: true,
          with_queue: true
        })
      ]);
      const current = dashboard.target();
      if (token !== generation) {
        return;
      }
      if (
        !confirmed() ||
        route !== location.href ||
        !current?.ready ||
        current.path !== path ||
        current.database !== database ||
        list?.current?.root_dir !== path ||
        list.current.db_path !== database ||
        !Array.isArray(list.workspaces) ||
        !list.workspaces.some((/** @type {any} */ row) => row.path === path) ||
        list.hidden?.includes(path) ||
        !confirmedRevision(settings, path) ||
        !settings.values ||
        !settings.worker_url ||
        !hasRevision(settings.queue_settings) ||
        (current.queue &&
          (current.queue.revision !== settings.queue_settings.revision ||
            (current.queue.session_defaults_revision &&
              current.queue.session_defaults_revision !== settings.revision)))
      ) {
        throw new Error();
      }
      checking = false;
      owner = path;
      unknown = false;
      bindWriter(write);
      controls(true);
      dashboard.update(true);
      document.documentElement.setAttribute('data-working', '');
      badge.textContent = '작업 중';
      notice.textContent = '이 탭에서 변경한 내용은 기존 화면에도 적용됩니다.';
      updateButton();
    } catch {
      if (token === generation) {
        reset(
          '저장소와 최신 설정을 확인하지 못했습니다. 새로고침 후 다시 확인하세요.'
        );
      }
    }
  });

  function needsConfirmation() {
    return unknown || dashboard?.dirty();
  }

  /** @param {boolean} [returning] */
  function canLeave(returning = false) {
    if (pending.size) {
      notice.textContent =
        '보낸 요청의 결과를 확인 중입니다. 확인 후 이동하세요.';
      return false;
    }
    if (
      needsConfirmation() &&
      !window.confirm(
        unknown
          ? '전송한 변경의 결과가 미확정입니다. 이동한 뒤 최신 상태를 확인할까요?'
          : '저장하지 않은 입력을 버리고 이동할까요?'
      )
    ) {
      return false;
    }
    leaving = returning;
    return true;
  }

  window.addEventListener('beforeunload', (event) => {
    if (!leaving && (pending.size || needsConfirmation())) {
      event.preventDefault();
      event.returnValue = true;
    }
  });
  client.onConnection((state) => {
    if (state !== 'open' && (checking || working())) {
      reset('연결이 바뀌었습니다. 저장소를 확인하고 작업을 다시 선택하세요.');
    }
    updateButton();
  });
  window.addEventListener(
    'pagehide',
    () => {
      leaving = true;
      reset();
    },
    { once: true }
  );
  return {
    working,
    reset,
    canLeave,
    /** @param {Dashboard} views */
    connect(views) {
      dashboard = views;
      updateButton();
    }
  };
}
