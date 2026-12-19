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

/**
 * @param {string} name
 * @param {string} value
 */
async function choose(name, value) {
  const query = 'dialog[open] select[name="' + name + '"]';
  await vi.waitFor(() => expect(document.querySelector(query)).toBeTruthy());
  const control = /** @type {HTMLSelectElement} */ (
    document.querySelector(query)
  );
  control.value = value;
  control.dispatchEvent(new Event('change', { bubbles: true }));
}

test('forwards automatic model and effort when offered at session start', async () => {
  const send = vi
    .fn()
    .mockResolvedValueOnce({
      review_target: target,
      review_stages: { spec: '' },
      review_auto: { model: true, effort: true }
    })
    .mockResolvedValueOnce({ launched: true });

  const pending = startWithSessionReview(
    'worker-resolve-in-session',
    payload,
    send
  );
  await choose('spec_model', 'auto');
  await choose('spec_effort', 'auto');
  await closeDialog('confirm');
  await pending;

  expect(send).toHaveBeenLastCalledWith(
    expect.objectContaining({
      review_answers: { spec: { model: 'auto', effort: 'auto' } }
    })
  );
});

test('submits both answers with only the options their models support', async () => {
  const send = vi
    .fn()
    .mockResolvedValueOnce({
      review_target: target,
      review_stages: { spec: '', plan: '' },
      review_fast_models: ['codex']
    })
    .mockResolvedValueOnce({ launched: true });

  const pending = startWithSessionReview(
    'worker-resolve-in-session',
    payload,
    send
  );
  await choose('spec_model', 'codex');
  await choose('spec_effort', 'high');
  await choose('spec_speed', 'fast');
  await choose('plan_model', 'codex');
  await choose('plan_speed', 'fast');
  await choose('plan_model', 'self');
  await closeDialog('confirm');

  expect(await pending).toEqual({ launched: true });
  expect(send).toHaveBeenLastCalledWith({
    ...payload,
    review_target: target,
    review_answers: {
      spec: { model: 'codex', effort: 'high', speed: 'fast' },
      plan: { model: 'self' }
    }
  });
});

test.each(['claude', 'codex', 'agy'])(
  'submits Opus as the plan reviewer when starting a %s session',
  async (runtime) => {
    const review_target = { runtime };
    const send = vi
      .fn()
      .mockResolvedValueOnce({ review_target, review_stages: { plan: '' } })
      .mockResolvedValueOnce({ launched: true });

    const pending = startWithSessionReview(
      'worker-resolve-in-session',
      payload,
      send
    );
    await choose('plan_model', 'opus');
    await choose('plan_effort', 'high');
    await closeDialog('confirm');
    await pending;

    expect(send).toHaveBeenLastCalledWith({
      ...payload,
      review_target,
      review_answers: { plan: { model: 'opus', effort: 'high' } }
    });
  }
);

test('asks again for the remaining stage when confirmation discovers a different runtime', async () => {
  const changed = { runtime: 'agy' };
  const send = vi
    .fn()
    .mockResolvedValueOnce({
      review_target: target,
      review_stages: { spec: '' }
    })
    .mockResolvedValueOnce({
      review_target: changed,
      review_stages: { plan: '' }
    })
    .mockResolvedValueOnce({ launched: true });

  const pending = startWithSessionReview(
    'worker-spec-authoring-session',
    payload,
    send
  );
  await choose('spec_model', 'skip');
  await closeDialog('confirm');
  await choose('plan_model', 'fable');
  expect(document.querySelector('dialog')?.textContent).toContain('다시 확인');
  await closeDialog('confirm');

  expect(await pending).toEqual({ launched: true });
  expect(send).toHaveBeenLastCalledWith({
    ...payload,
    review_target: changed,
    review_answers: { plan: { model: 'fable' } }
  });
});
