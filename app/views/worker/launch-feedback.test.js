import { expect, test, vi } from 'vitest';
import { createLaunchRequests } from './launch-feedback.js';

const root = '/one';
const waiting = { root_dir: root, queue: [{ bead_id: 'B' }], attempts: {} };
/** @param {string} feedback_id
 * @param {string} stage */
function frame(feedback_id, stage) {
  return {
    ...waiting,
    launch_feedback: { B: { operation: 'start', feedback_id, stage } }
  };
}
/** @param {ReturnType<typeof createLaunchRequests>} requests
 * @param {Record<string,any>} queue */
function notice(requests, queue) {
  const model = /** @type {any} */ ({
    queue: [{ root_dir: root, id: 'B' }],
    running: []
  });
  requests.decorate(model, [queue]);
  return model.queue[0].launch;
}

test('feedback lifetime retires a hidden preparation when the row is removed and re-added', async () => {
  const requests = createLaunchRequests();
  const send = vi.fn().mockResolvedValue({ ok: true });
  await requests.run(root, 'B', 'start', send);

  requests.snapshot(root, frame(send.mock.calls[0][0], 'install'));
  requests.snapshot(root, { ...waiting, queue: [] });
  requests.snapshot(root, waiting);
  const current = notice(requests, waiting);
  requests.clear();

  expect(current).toBeUndefined();
});

test('feedback lifetime retains the duplicate guard when a wait precedes its acknowledgment', async () => {
  const requests = createLaunchRequests();
  /** @type {(value:unknown)=>void} */
  let finish = () => {};
  const reply = new Promise((resolve) => {
    finish = resolve;
  });
  const send = vi.fn().mockReturnValue(reply);
  const first = requests.run(root, 'B', 'start', send);

  const queue = frame(send.mock.calls[0][0], 'waiting');
  requests.snapshot(root, queue);
  const early = notice(requests, queue);
  const duplicate = requests.run(root, 'B', 'start', send);
  finish({ ok: true });
  await Promise.all([first, duplicate]);
  const late = notice(requests, queue);
  requests.clear();

  expect(send).toHaveBeenCalledTimes(1);
  expect(late).toEqual(early);
});

test('feedback lifetime replaces a local refusal with a new preparation from another tab', async () => {
  const requests = createLaunchRequests();
  await requests.run(root, 'B', 'start', async () => ({
    ok: false,
    reason: 'not_waiting'
  }));
  const queue = frame('other', 'install');

  requests.snapshot(root, queue);

  expect(notice(requests, queue).detail).toContain('설치 준비');
});
