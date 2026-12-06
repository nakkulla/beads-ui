import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { startWithSessionReview } from './session-review-start.js';

beforeEach(() => {
  Object.defineProperty(HTMLDialogElement.prototype, 'showModal', {
    configurable: true,
    value: function () {
      this.setAttribute('open', '');
    }
  });
});
afterEach(() => {
  document.body.replaceChildren();
  Reflect.deleteProperty(HTMLDialogElement.prototype, 'showModal');
});

const target = { runtime: 'codex' };
const payload = { bead_id: 'B', expected_revision: 1 };

/** @param {string} value */
async function closeDialog(value) {
  await vi.waitFor(() =>
    expect(document.querySelector('dialog[open]')).toBeTruthy()
  );
  const dialog = /** @type {HTMLDialogElement} */ (
    document.querySelector('dialog')
  );
  dialog.returnValue = value;
  dialog.dispatchEvent(new Event('close'));
}

test('cancels a partially configured session before sending confirmation', async () => {
  const send = vi.fn().mockResolvedValue({
    review_target: target,
    review_stages: { plan: '지원되지 않는 모델' }
  });

  const pending = startWithSessionReview(
    'worker-resolve-in-session',
    payload,
    send
  );
  await vi.waitFor(() =>
    expect(document.querySelector('select[name="plan_model"]')).toBeTruthy()
  );
  expect(document.querySelector('select[name="spec_model"]')).toBeNull();
  await closeDialog('cancel');

  expect(await pending).toBeNull();
  expect(send.mock.calls).toEqual([[{ ...payload, precheck: true }]]);
});

test('retries a failed lookup before confirming a fully configured session', async () => {
  const send = vi
    .fn()
    .mockResolvedValueOnce({ review_error: '읽기 실패' })
    .mockResolvedValueOnce({ review_target: target, review_stages: {} })
    .mockResolvedValueOnce({ launched: true });

  const pending = startWithSessionReview(
    'worker-spec-authoring-session',
    payload,
    send
  );
  await closeDialog('confirm');

  expect(await pending).toEqual({ launched: true });
  expect(send.mock.calls).toEqual([
    [{ ...payload, precheck: true }],
    [{ ...payload, precheck: true }],
    [{ ...payload, review_target: target, review_answers: {} }]
  ]);
});
