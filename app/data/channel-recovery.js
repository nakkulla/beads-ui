/**
 * Reads may wait for a connection. A write belongs only to the socket and
 * workspace whose state the user saw.
 *
 * @param {string} type
 */
export function isReadRequest(type) {
  return (
    /^(get-|list-|subscribe-|unsubscribe-|page-|search-)/.test(type) ||
    type.endsWith('-get') ||
    type.endsWith('-preview') ||
    type === 'worker-placement-batch-status' ||
    type === 'set-workspace'
  );
}

/** @param {string} type */
export function placementBatchDeadline(type) {
  return (
    type === 'worker-placement-batch' ||
    type === 'worker-placement-batch-status'
  );
}

/**
 * Keep the settings-specific response deadline in sync with the socket.
 *
 * @param {string} type
 * @param {unknown} payload
 */
export function settingsDeadline(type, payload) {
  return (
    /^(set-(session-defaults|workspace-accounts|worker-url-common)|worker-queue-set-|worker-provider-limit-policy-set|worker-repo-ops-opt-out-toggle|impl-preset-|apply-impl-preset-global)|-set$/.test(
      type
    ) || /** @type {any} */ (payload)?.with_revision === true
  );
}

/**
 * Bound one read without repeating the request that led to it.
 *
 * @template T
 * @param {Promise<T>} read
 * @returns {Promise<T>}
 */
export function timedRead(read) {
  return new Promise((resolve, reject) => {
    const timer = window.setTimeout(
      () =>
        reject(
          Object.assign(new Error('조회 응답이 늦어지고 있습니다'), {
            code: 'timeout'
          })
        ),
      30000
    );
    void read.then(
      (result) => {
        window.clearTimeout(timer);
        resolve(result);
      },
      (error) => {
        window.clearTimeout(timer);
        reject(error);
      }
    );
  });
}

/**
 * A subscription reply only registers the reader. A snapshot ends the wait.
 *
 * @param {HTMLElement} root
 * @param {string} subject
 * @param {()=>void} reload
 */
export function createReadNotice(root, subject, reload) {
  const notice = document.createElement('div');
  notice.className = 'ui-notice channel-feedback';
  notice.setAttribute('role', 'status');
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'op-btn';
  button.textContent = '다시 불러오기';
  button.addEventListener('click', reload);
  let timer = 0;
  let active = false;
  function end() {
    window.clearTimeout(timer);
    active = false;
    notice.remove();
    root.removeAttribute('data-first-read');
    root
      .querySelector('.worker-lanes-host,.mon,.adr-body')
      ?.removeAttribute('aria-busy');
  }
  function fail() {
    if (active) {
      window.clearTimeout(timer);
      root
        .querySelector('.worker-lanes-host,.mon,.adr-body')
        ?.removeAttribute('aria-busy');
      notice.replaceChildren(subject + ' 조회를 확인하지 못했습니다 ', button);
      root.prepend(notice);
    }
  }
  return {
    end,
    fail,
    /** @param {boolean} retained
     * @param {boolean} [own_loading] */
    begin(retained, own_loading = false) {
      end();
      active = true;
      root.toggleAttribute('data-first-read', !retained);
      root
        .querySelector('.worker-lanes-host,.mon,.adr-body')
        ?.setAttribute('aria-busy', 'true');
      if (!own_loading || retained) {
        notice.textContent =
          subject + (retained ? ' 갱신 중…' : ' 불러오는 중…');
        root.prepend(notice);
      }
      timer = window.setTimeout(fail, 30000);
    }
  };
}

/**
 * The transcript overlay remains readable and closable during a refresh.
 * The sender separately rejects writes from dialogs and pending handlers.
 *
 * @param {HTMLElement} root
 * @param {string} controls
 * @param {{ retained: () => {at: number}|null, subscribe: (fn: () => void) => unknown }} source
 */
export function bindRecoveryStatus(root, controls, source) {
  const notice = document.createElement('div');
  notice.setAttribute('role', 'status');
  const time = document.createElement('time');
  notice.append(
    '갱신 중 · 마지막 확인 ',
    time,
    ' · 확인 후 조작할 수 있습니다'
  );
  source.subscribe(() => {
    const retained = source.retained();
    if (!retained && !notice.parentElement) {
      return;
    }
    for (const node of Array.from(root.querySelectorAll(controls))) {
      node.toggleAttribute('inert', !!retained);
    }
    if (!retained) {
      notice.remove();
      return;
    }
    const date = new Date(retained.at);
    time.dateTime = date.toISOString();
    time.textContent = date.toLocaleString();
    root.prepend(notice);
  });
}
