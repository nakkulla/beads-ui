import { afterEach, expect, test, vi } from 'vitest';
import { runHumanWaitAction } from './human-wait.js';

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

test('ignores stale manual defer buttons', async () => {
  const fetch_stub = vi.fn(async () => Response.json({ stage: 'accepted' }));
  vi.stubGlobal('fetch', fetch_stub);
  const button = document.createElement('button');
  Object.assign(button.dataset, {
    humanWaitOp: 'defer',
    rootDir: '/repo',
    beadId: 'UI-1',
    owner: JSON.stringify({ attempt_id: 'a1', origin_status: 'in_progress' })
  });
  document.body.append(button);

  const done = runHumanWaitAction(button);

  expect(document.querySelector('dialog.op-dialog')).toBeNull();
  await done;
  expect(fetch_stub).not.toHaveBeenCalled();
});
