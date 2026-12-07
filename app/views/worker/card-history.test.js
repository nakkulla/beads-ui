import { html, render } from 'lit-html';
import { expect, test, vi } from 'vitest';
import { createBeadDetailStore } from '../../data/bead-detail-store.js';
import { createCardHistory } from './card-history.js';

test('keeps the failure popover subscribed when the retry removes its button', async () => {
  const host = document.createElement('div');
  document.body.append(host);
  const item = { root_dir: '/repo', id: 'UI-1', attempt_id: 'attempt-1' };
  const attempt = { attempt_id: item.attempt_id, status: 'failed' };
  const send = vi.fn(
    async (
      /** @type {string} */ _type,
      /** @type {Record<string, unknown>} */ payload
    ) => ({
      ...payload,
      attempt
    })
  );
  send.mockRejectedValueOnce(new Error('request failed'));
  const history = createCardHistory(createBeadDetailStore(send), draw);
  let open = true;

  function draw() {
    render(
      open
        ? html`<div class="rtile__failure-pop">${history.template()}</div>`
        : '',
      host
    );
  }

  /** @param {MouseEvent} ev */
  function onDocumentClick(ev) {
    if (
      ev.target instanceof Element &&
      !ev.target.closest('.rtile__failure-pop')
    ) {
      open = false;
      history.sync(undefined);
      draw();
    }
  }

  document.addEventListener('click', onDocumentClick);
  try {
    history.sync(item);
    await vi.waitFor(() => expect(host.querySelector('button')).not.toBeNull());
    const button = /** @type {HTMLButtonElement} */ (
      host.querySelector('button')
    );

    button.click();
    await Promise.resolve();

    expect(history.get()).toEqual(attempt);
    expect(host.querySelector('.rtile__failure-pop')).not.toBeNull();
    expect(send.mock.calls.map(([type]) => type)).toEqual([
      'subscribe-bead-detail',
      'subscribe-bead-detail'
    ]);
  } finally {
    document.removeEventListener('click', onDocumentClick);
    history.close();
    host.remove();
  }
});
