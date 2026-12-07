import { expect, test, vi } from 'vitest';
import { createBeadDetailStore } from './bead-detail-store.js';

const TARGET = { root_dir: '/repo', bead_id: 'UI-1' };

/** @param {Record<string, any>} request */
function response(request) {
  return {
    ...request,
    events: { items: [{ event_id: 'e1' }], cursor: { id: 'e1', at: 1 } },
    attempts: { items: [], cursor: null }
  };
}

test('loads only the selected stream with its own cursor', async () => {
  const send = vi.fn(
    async (
      /** @type {string} */ _type,
      /** @type {Record<string, any>} */ request
    ) => response(request)
  );
  const store = createBeadDetailStore(send);
  expect(send).not.toHaveBeenCalled();

  const handle = store.subscribe(TARGET, () => {});
  await vi.waitFor(() => expect(handle.get().loading).toBe(false));
  handle.more('events');

  expect(send).toHaveBeenLastCalledWith(
    'page-bead-detail',
    expect.objectContaining({
      stream: 'events',
      cursor: { id: 'e1', at: 1 }
    })
  );
});

test('drops a closed bead reply and reads only the open bead on reconnect', async () => {
  /** @type {(value: any) => void} */
  let resolve = () => {};
  /** @type {Promise<any>} */
  const slow = new Promise((release) => {
    resolve = release;
  });
  const send = vi.fn(
    async (
      /** @type {string} */ _type,
      /** @type {Record<string, any>} */ request
    ) => response(request)
  );
  send.mockReturnValueOnce(slow);
  const changed = vi.fn();
  const store = createBeadDetailStore(send);
  const closed = store.subscribe(TARGET, changed);
  closed.close();
  const opened = { ...TARGET, root_dir: '/other' };
  store.subscribe(opened, () => {});

  resolve(response(send.mock.calls[0][1]));
  store.reconnect();
  await slow;

  expect(changed).not.toHaveBeenCalled();
  expect(
    send.mock.calls
      .filter(([type]) => type === 'subscribe-bead-detail')
      .map(([, p]) => p.root_dir)
  ).toEqual(['/repo', '/other', '/other']);
  expect(send.mock.calls[1][0]).toBe('unsubscribe-bead-detail');
});

test('refreshes just the open bead named by the server', async () => {
  const send = vi.fn(
    async (
      /** @type {string} */ _type,
      /** @type {Record<string, any>} */ request
    ) => response(request)
  );
  const store = createBeadDetailStore(send);
  const handle = store.subscribe(TARGET, () => {});
  store.subscribe({ ...TARGET, bead_id: 'UI-2' }, () => {});
  await vi.waitFor(() => expect(handle.get().loading).toBe(false));
  const target = send.mock.calls[0][1];

  store.invalidate({
    id: target.id,
    root_dir: '/other',
    bead_id: TARGET.bead_id
  });
  store.invalidate({ id: target.id, ...TARGET });
  await vi.waitFor(() => expect(handle.get().loading).toBe(false));

  expect(
    send.mock.calls.filter(([type]) => type === 'page-bead-detail')
  ).toEqual([['page-bead-detail', target]]);
});
