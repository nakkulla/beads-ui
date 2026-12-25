import { afterEach, expect, test, vi } from 'vitest';
import { actingAs, createActionFeedback } from './action-feedback.js';

afterEach(() => {
  vi.useRealTimers();
  document.body.replaceChildren();
});

/** The operation a queued request stands behind. */
const RUNNING = { operation_id: 'op-1', generation: 'run-2', kind: 'deploy' };

/**
 * Click one existing button whose reply carries this forced result.
 *
 * @param {Record<string, any>} result
 * @param {Record<string, any>} [reply]
 */
function requestCleanup(result, reply = {}) {
  const feedback = createActionFeedback(
    () => '/one',
    () => true
  );
  /** @type {import('vitest').Mock<(type: string, body?: any) => Promise<any>>} */
  const send = vi.fn(async () => ({
    queue: { revision: 7 },
    force: {
      target: { kind: 'cleanup', bead_id: 'a' },
      action: 'run',
      pin: null,
      waiting_for: null,
      ...result
    },
    ...reply
  }));
  const submit = feedback.wrap(send);
  const host = document.createElement('section');
  host.id = 'worker-root';
  host.innerHTML =
    '<div class="worker-mini" data-bead-id="a"><div class="worker-mini__body"></div><button class="worker-mini__retry">정리 재시도</button></div>';
  document.body.append(host);
  const button = /** @type {HTMLButtonElement} */ (
    host.querySelector('button')
  );
  button.onclick = () => {
    void submit('worker-cleanup-retry', {
      bead_id: 'a',
      expected_revision: 1
    });
  };
  button.click();
  return { feedback, host, button, send };
}

/** @param {HTMLElement} host */
function lineOf(host) {
  return host.querySelector('[role=status]')?.textContent ?? '';
}

test.each([
  ['applied', '실행 중이던 시도 1개를 끝내고 완료로 내렸습니다'],
  ['started', '시작했습니다'],
  ['failed', '실패 · read:pr · gh_unavailable']
])(
  'shows the server line of a request that ended %s',
  async (outcome, line) => {
    const { host, button } = requestCleanup({ outcome, line });

    await Promise.resolve();

    expect(lineOf(host)).toBe(line);
    expect(button.hasAttribute('aria-busy')).toBe(false);
  }
);

test('keeps the failed step and reason until the next click', async () => {
  vi.useFakeTimers();
  const { host } = requestCleanup({
    outcome: 'failed',
    line: '실패 · read:pr · gh_unavailable'
  });
  await Promise.resolve();

  vi.advanceTimersByTime(60_000);

  expect(lineOf(host)).toBe('실패 · read:pr · gh_unavailable');
});

test('takes an applied line away once it was readable', async () => {
  vi.useFakeTimers();
  const { host } = requestCleanup({
    outcome: 'applied',
    line: '정리를 마쳤습니다'
  });
  await Promise.resolve();

  vi.advanceTimersByTime(5_000);

  expect(lineOf(host)).toBe('');
});

test('puts the line on the screen when the request took its own card away', async () => {
  const { host } = requestCleanup({
    outcome: 'applied',
    line: '완료로 내렸습니다'
  });
  await Promise.resolve();

  host.replaceChildren();
  await new Promise((resolve) => setTimeout(resolve, 0));

  expect(document.querySelector('.toast')?.textContent).toBe(
    '완료로 내렸습니다'
  );
});

test('ends the run a queued request stands behind and goes on', async () => {
  const { feedback, host, send } = requestCleanup({
    outcome: 'queued',
    line: '앞선 작업이 끝나면 실행',
    waiting_for: RUNNING
  });
  await Promise.resolve();
  feedback.snapshot('/one', { revision: 9 });
  const waiting = lineOf(host);
  send.mockResolvedValueOnce({
    outcome: 'started',
    line: '실행 중이던 배포를 끝내고 시작했습니다',
    queue: { revision: 11 }
  });

  /** @type {HTMLButtonElement} */ (
    host.querySelector('.action-feedback .op-btn')
  ).click();
  await Promise.resolve();
  await Promise.resolve();

  expect(waiting).toBe('앞선 작업이 끝나면 실행 끝내고 지금 진행');
  expect(send).toHaveBeenLastCalledWith('worker-force', {
    request_id: expect.stringMatching(/^[0-9a-f]{32}$/),
    target: { kind: 'cleanup', bead_id: 'a' },
    action: 'run',
    actor: { kind: 'click' },
    interrupt: true,
    pin: { operation_id: 'op-1', generation: 'run-2' },
    expected_revision: 9
  });
  expect(lineOf(host)).toBe('실행 중이던 배포를 끝내고 시작했습니다');
});

test('drops the waiting line once the server no longer holds the request', async () => {
  const { feedback, host } = requestCleanup({
    request_id: 'request-1',
    outcome: 'queued',
    line: '앞선 작업이 끝나면 실행',
    waiting_for: RUNNING
  });
  await Promise.resolve();

  // A snapshot older than the reply knows nothing of the request yet.
  feedback.snapshot('/one', { revision: 6 });
  feedback.snapshot('/one', { revision: 8, force_waiting: ['request-1'] });
  const waiting = lineOf(host);
  feedback.snapshot('/one', { revision: 9 });

  expect(waiting).toContain('앞선 작업이 끝나면 실행');
  expect(lineOf(host)).toBe('');
});

test.each([
  { line: '차례가 오면 실행', waits: { own: true } },
  { line: '앞선 작업의 종료가 확인되면 실행', waits: { unconfirmed: true } }
])(
  'offers nothing to end beside "$line", where no script is known to run',
  async ({ line, waits }) => {
    const { host } = requestCleanup({
      outcome: 'queued',
      line,
      waiting_for: { ...RUNNING, ...waits }
    });

    await Promise.resolve();

    expect(lineOf(host)).toBe(line);
    expect(host.querySelector('.action-feedback .op-btn')).toBeNull();
  }
);

test('asks for a new choice when the target changed under the click', async () => {
  const { host } = requestCleanup({}, { force: undefined, conflict: true });

  await Promise.resolve();

  expect(lineOf(host)).toContain('다른 변경');
});

test('writes a dialog result beside the control that opened the dialog', async () => {
  const feedback = createActionFeedback(
    () => '/one',
    () => true
  );
  const submit = feedback.wrap(async () => ({
    outcome: 'applied',
    line: 'Worker 기록을 모두 치웠습니다'
  }));
  const opener = document.createElement('button');
  document.body.append(opener);

  await actingAs(opener, () =>
    submit('worker-force', { target: { kind: 'bead', bead_id: 'a' } })
  );

  expect(opener.nextElementSibling?.textContent).toBe(
    'Worker 기록을 모두 치웠습니다'
  );
});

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
  ['signaled', 'no_session_id', '처리하지 못했습니다 · no_session_id']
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

test('feedback lifetime follows the same attempt across a replacement and keeps what did not happen visible', async () => {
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

  expect(host.firstElementChild?.textContent).not.toMatch(/요청 중|못했습니다/);
  expect(busy).toBe('true');
  expect(host.lastElementChild?.textContent).toContain('처리하지 못했습니다');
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
  expect(document.body.textContent).not.toContain('못했습니다');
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

/** @param {string} reason */
function requestMerge(reason) {
  const feedback = createActionFeedback(
    () => '/one',
    () => true
  );
  const submit = feedback.wrap(async () => ({
    applied: false,
    conflict: false,
    reason,
    queue: { revision: 7 },
    force: {
      outcome: 'failed',
      line: `실패 · check:pr · ${reason}`,
      failure: { step: 'check:pr', reason },
      waiting_for: null
    }
  }));
  const button = document.createElement('button');
  document.body.append(button);
  button.onclick = () => {
    void submit('worker-merge-direct', {
      bead_id: 'a',
      pr_number: 7,
      pr_url: 'https://github.com/o/r/pull/7'
    });
  };
  button.click();
  return document.body;
}

test('answers [머지] on a draft with the way back and the PR link', async () => {
  const host = requestMerge('pr_draft');

  await Promise.resolve();
  await Promise.resolve();

  const status = host.querySelector('[role=status]');
  expect([
    status?.firstChild?.textContent,
    status?.querySelector('a')?.getAttribute('href')
  ]).toEqual([
    '초안 PR이라 병합하지 않았습니다. GitHub에서 초안을 풀면 다시 병합 대상이 됩니다',
    'https://github.com/o/r/pull/7'
  ]);
});

test('says in words that the last merge command has no known outcome', async () => {
  const host = requestMerge('merge_call_unconfirmed');

  await Promise.resolve();
  await Promise.resolve();

  expect(host.querySelector('[role=status]')?.firstChild?.textContent).toBe(
    '이전 병합 명령의 결과가 아직 확인되지 않아 새 명령을 보내지 않았습니다.'
  );
});

test('says in words that [보관 해제] met another PR', async () => {
  const feedback = createActionFeedback(
    () => '/one',
    () => true
  );
  const submit = feedback.wrap(async () => ({
    applied: false,
    conflict: false,
    reason: 'target_changed'
  }));
  const button = document.createElement('button');
  document.body.append(button);
  button.onclick = () => {
    void submit('worker-merge-shelve', { bead_id: 'a', on: false });
  };

  button.click();
  await Promise.resolve();
  await Promise.resolve();

  expect(lineOf(document.body)).toBe(
    'PR이 바뀌어 보관을 풀지 않았습니다. 카드의 PR을 확인한 뒤 다시 누르세요.'
  );
});
