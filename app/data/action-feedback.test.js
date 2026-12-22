import { afterEach, expect, test, vi } from 'vitest';
import { createActionFeedback } from './action-feedback.js';

afterEach(() => {
  vi.useRealTimers();
  document.body.replaceChildren();
});

test.each([
  ['condition_wait', false, ''],
  ['failed', false, ''],
  ['unknown', false, ''],
  ['refused', false, '요청 거절'],
  ['conflict', false, '다른 변경'],
  ['pending', true, ''],
  ['succeeded', true, '']
])(
  'releases cleanup retry for %s without repeating the request',
  async (outcome, retried, message) => {
    const feedback = createActionFeedback(
      () => '/one',
      () => true
    );
    const send = vi.fn(async () => ({
      outcome: outcome === 'conflict' ? undefined : outcome,
      conflict: outcome === 'conflict',
      retried,
      pending: outcome === 'pending',
      reason: retried ? null : 'deploy'
    }));
    const submit = feedback.wrap(send);
    const button = document.createElement('button');
    document.body.append(button);
    button.onclick = () => {
      void submit('worker-cleanup-retry', {
        bead_id: 'a',
        expected_revision: 1
      });
    };

    button.click();
    button.click();
    await Promise.resolve();

    expect(send).toHaveBeenCalledTimes(1);
    expect(button.hasAttribute('aria-busy')).toBe(false);
    if (message) {
      expect(document.body.textContent).toContain(message);
    } else {
      expect(document.body.textContent).toBe('');
    }
  }
);

/** @param {Record<string, unknown>} reply */
function requestPause(reply) {
  const refresh = vi.fn(() => true);
  const feedback = createActionFeedback(() => '/one', refresh);
  const send = vi.fn(() => Promise.resolve(reply));
  const submit = feedback.wrap(send);
  const button = document.createElement('button');
  document.body.append(button);
  button.onclick = () => {
    void submit('worker-attempt-pause', { attempt_id: 'a' });
  };
  button.click();
  return { feedback, button, send, refresh };
}

test.each([
  { phase: 'signaled', reason: 'hub_runner_stopping' },
  { phase: 'signaled', reason: 'hub_window_closing' },
  { phase: 'pausing', pending: true, reason: null }
])(
  'keeps a pending hub pause visible until the matching attempt stops ($phase, $reason)',
  async (progress) => {
    const { feedback, button, send } = requestPause({
      paused: false,
      ...progress
    });
    await Promise.resolve();

    feedback.snapshot('/two', { attempts: { a: { status: 'paused' } } });
    feedback.snapshot('/one', { attempts: { b: { status: 'paused' } } });
    feedback.snapshot('/one', { attempts: { a: { status: 'running' } } });
    const waiting = document.body.textContent;
    const busy = button.getAttribute('aria-busy');
    button.click();
    feedback.snapshot('/one', { attempts: { a: { status: 'paused' } } });

    expect(waiting).toBe('일시정지 중…');
    expect(busy).toBe('true');
    expect(document.body.textContent).toBe('');
    expect(button.hasAttribute('aria-busy')).toBe(false);
    expect(send).toHaveBeenCalledTimes(1);
  }
);

test.each([
  ['paused', { status: 'paused' }, ''],
  ['failed attempt', { status: 'failed' }, '일시정지 실패'],
  [
    'failed',
    { status: 'running', control: { kind: 'pause', phase: 'failed' } },
    '일시정지 실패'
  ]
])(
  'uses the %s update even when it precedes the pause reply',
  async (_phase, attempt, message) => {
    const { feedback, button } = requestPause({
      paused: false,
      phase: 'signaled',
      reason: 'hub_runner_stopping'
    });

    feedback.snapshot('/one', { attempts: { a: attempt } });
    await Promise.resolve();

    expect(document.body.textContent).toBe(message);
    expect(button.hasAttribute('aria-busy')).toBe(false);
  }
);

test.each([
  ['failed', 'signal_failed', '일시정지 실패'],
  ['signaled', 'hub_window_unconfirmed', '결과를 확인하지 못했습니다'],
  ['signaled', 'no_session_id', '요청 거절']
])(
  'reports the pause outcome for %s / %s without leaving the button busy',
  async (phase, reason, message) => {
    const { button } = requestPause({ paused: false, phase, reason });

    await Promise.resolve();

    expect(document.body.textContent).toContain(message);
    expect(button.hasAttribute('aria-busy')).toBe(false);
  }
);

test('checks a slow pause once and releases it as unconfirmed without resending', async () => {
  vi.useFakeTimers();
  const { button, refresh, send } = requestPause({
    paused: false,
    phase: 'signaled',
    reason: 'hub_window_closing'
  });
  await Promise.resolve();

  vi.advanceTimersByTime(30000);
  button.click();
  vi.advanceTimersByTime(30000);

  expect(send).toHaveBeenCalledTimes(1);
  expect(refresh).toHaveBeenCalledExactlyOnceWith('/one');
  expect(document.body.textContent).toContain('결과를 확인하지 못했습니다');
  expect(button.hasAttribute('aria-busy')).toBe(false);
});

test('feedback lifetime confirms a disconnected pause with the first matching reconnect snapshot', async () => {
  const feedback = createActionFeedback(
    () => '/one',
    () => false
  );
  const send = vi.fn(async () => {
    throw new Error('ws disconnected');
  });
  const submit = feedback.wrap(send);
  const button = document.createElement('button');
  document.body.append(button);
  button.addEventListener('click', () => {
    void submit('worker-attempt-pause', { attempt_id: 'a' }).catch(() => {});
  });

  button.click();
  await Promise.resolve();
  feedback.snapshot('/two', { attempts: { a: { status: 'paused' } } });
  const checking = document.body.textContent;
  feedback.snapshot('/one', { attempts: { a: { status: 'paused' } } });

  expect(checking).toContain('확인 중');
  expect(document.body.textContent).toContain('반영 확인');
  expect(send).toHaveBeenCalledTimes(1);
});

test('feedback lifetime follows the same attempt across a replacement and keeps explicit refusal visible', async () => {
  const feedback = createActionFeedback(
    () => '/one',
    () => false
  );
  /** @type {(response:any)=>void} */
  let finish = () => {};
  const submit = feedback.wrap(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      })
  );
  const host = document.createElement('section');
  host.id = 'worker-root';
  document.body.append(host);
  const card =
    '<div class="rtile" data-root-dir="/one" data-bead-id="B" data-attempt-id="a"><button class="rtile__pause">일시정지</button><div class="rtile__title"></div></div>';
  host.innerHTML = card;
  const button = /** @type {HTMLButtonElement} */ (
    host.querySelector('button')
  );
  button.onclick = () => {
    void submit('worker-attempt-pause', { attempt_id: 'a' });
  };

  button.click();
  host.firstElementChild?.setAttribute('data-root-dir', '/two');
  host.insertAdjacentHTML('beforeend', card);
  await Promise.resolve();
  const busy = host.lastElementChild
    ?.querySelector('button')
    ?.getAttribute('aria-busy');
  finish({ paused: false, reason: null });
  await Promise.resolve();

  expect(host.firstElementChild?.textContent).not.toMatch(/요청 중|거절/);
  expect(busy).toBe('true');
  expect(host.lastElementChild?.textContent).toContain('거절');
});

test('coalesces the same edit while allowing another value and an independent repository', async () => {
  const feedback = createActionFeedback(
    () => '/one',
    () => false
  );
  /** @type {((result:any)=>void)[]} */
  const finish = [];
  const send = vi.fn(
    () =>
      new Promise((resolve) => {
        finish.push(resolve);
      })
  );
  const submit = feedback.wrap(send);
  const input = document.createElement('input');
  document.body.append(input);
  let root = '/one';
  input.addEventListener('change', () => {
    void submit('edit-text', { root_dir: root, id: 'A', value: input.value });
  });

  input.dispatchEvent(new Event('change', { bubbles: true }));
  input.dispatchEvent(new Event('change', { bubbles: true }));
  input.value = 'next';
  input.dispatchEvent(new Event('change', { bubbles: true }));
  root = '/two';
  input.dispatchEvent(new Event('change', { bubbles: true }));
  finish.at(-1)?.({ ok: true });
  await Promise.resolve();
  finish[0]({ ok: false });
  finish[1]({ ok: false });
  await Promise.resolve();

  expect(send).toHaveBeenCalledTimes(3);
  expect(input.getAttribute('aria-busy')).not.toBe('true');
  expect(document.body.textContent).toContain('저장됨');
  expect(document.body.textContent).not.toContain('거절');
});

test('reads once after a missing acknowledgment and accepts a late reply without replaying the write', async () => {
  vi.useFakeTimers();
  const refresh = vi.fn(() => true);
  const feedback = createActionFeedback(() => '/one', refresh);
  /** @type {(result:any)=>void} */
  let finish = () => {};
  const send = vi.fn(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      })
  );
  const submit = feedback.wrap(send);
  const button = document.createElement('button');
  document.body.append(button);
  button.addEventListener('click', () => {
    void submit('worker-attempt-pause', { attempt_id: 'a' });
  });

  button.click();
  const pending = button.getAttribute('aria-busy');
  vi.advanceTimersByTime(30000);
  const checking = document.body.textContent;
  feedback.snapshot('/one', { attempts: {} });
  const unknown = document.body.textContent;
  vi.advanceTimersByTime(60000);
  finish({ paused: true });
  await Promise.resolve();

  expect(pending).toBe('true');
  expect(checking).toContain('결과 확인 중');
  expect(unknown).toContain('결과를 확인하지 못했습니다');
  expect(document.body.textContent).toBe('');
  expect(refresh).toHaveBeenCalledTimes(1);
  expect(send).toHaveBeenCalledTimes(1);
});
