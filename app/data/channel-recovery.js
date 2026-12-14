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
    type === 'set-workspace'
  );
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
