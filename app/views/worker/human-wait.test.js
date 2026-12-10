import { afterEach, expect, test, vi } from 'vitest';
import { runHumanWaitAction } from './human-wait.js';

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

test('posts the wait kind chosen in the manual defer dialog', async () => {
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
  const form = /** @type {HTMLFormElement} */ (
    document.querySelector('dialog.op-dialog form')
  );
  /** @type {HTMLSelectElement} */ (
    form.elements.namedItem('wait_kind')
  ).value = 'fact';
  /** @type {HTMLInputElement} */ (form.elements.namedItem('reason')).value =
    ' 배포 보고서 생성 ';
  form.dispatchEvent(new Event('submit', { cancelable: true }));
  await done;

  const [, init] = /** @type {[string, RequestInit]} */ (
    /** @type {unknown} */ (fetch_stub.mock.calls[0])
  );
  expect(JSON.parse(String(init.body))).toMatchObject({
    bead_id: 'UI-1',
    kind: 'manual',
    wait_kind: 'fact',
    reason: '배포 보고서 생성'
  });
  expect(document.querySelector('dialog.op-dialog')).toBeNull();
});
