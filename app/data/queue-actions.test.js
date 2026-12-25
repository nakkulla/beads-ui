import { expect, test, vi } from 'vitest';
import { queueActionTransport } from './queue-actions.js';

const ROOT = '/repos/main';
const TYPE = 'worker-queue-set-spec-authoring-auto-open';

/** @param {any} reply */
function transport(reply) {
  const send = vi.fn(async () => reply);
  const report = vi.fn();
  const guarded = queueActionTransport(
    send,
    () => ({ revision: 7, queue_actions: 1 }),
    report
  );
  return { send, report, guarded };
}

test('binds the spec window switch to the revision on the screen', async () => {
  const { send, guarded } = transport({ applied: true });

  await guarded?.(TYPE, { root_dir: ROOT, enabled: false });

  expect(send).toHaveBeenCalledExactlyOnceWith(TYPE, {
    root_dir: ROOT,
    enabled: false,
    expected_revision: 7,
    queue_actions: 1
  });
});

test('reports a spec window switch that changed since', async () => {
  const { report, guarded } = transport({ conflict: true });

  const reply = await guarded?.(TYPE, { root_dir: ROOT, enabled: false });

  expect(reply).toEqual({ conflict: true, guarded: true });
  expect(report).toHaveBeenCalledOnce();
});
