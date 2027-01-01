import { beforeEach, describe, expect, test, vi } from 'vitest';

vi.mock('../../utils/toast.js', () => ({ showToast: vi.fn() }));

const { showToast } = await import('../../utils/toast.js');
const { SESSION_FINISH_OP, runSessionFinishAction, sessionFinishToast } =
  await import('./session-finish-action.js');

/**
 * @returns {HTMLButtonElement}
 */
function makeButton() {
  const tile = document.createElement('div');
  tile.className = 'rtile';
  tile.dataset.currentProvider = 'codex';
  tile.dataset.currentSession = 'session-1';
  tile.dataset.beadId = 'UI-1';
  tile.dataset.rootDir = '/repo/a';
  const button = document.createElement('button');
  tile.append(button);
  return button;
}

beforeEach(() => {
  vi.mocked(showToast).mockClear();
});

describe('runSessionFinishAction (UI-lxxf §3.3)', () => {
  test('sends the finish request with the bead and repository after a confirm', async () => {
    const transport = vi.fn().mockResolvedValue({ sent: true });
    const confirm = vi.fn(() => true);

    const sent = await runSessionFinishAction(makeButton(), {
      transport,
      confirm
    });

    expect(sent).toBe(true);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(transport).toHaveBeenCalledWith(SESSION_FINISH_OP, {
      bead_id: 'UI-1',
      request_id: expect.any(String),
      session: { provider: 'codex', session_id: 'session-1' },
      root_dir: '/repo/a'
    });
  });

  test('sends nothing from a disabled button', async () => {
    const button = makeButton();
    button.disabled = true;
    const transport = vi.fn().mockResolvedValue({ sent: true });
    const confirm = vi.fn(() => true);

    const sent = await runSessionFinishAction(button, { transport, confirm });

    expect(sent).toBe(false);
    expect(confirm).not.toHaveBeenCalled();
    expect(transport).not.toHaveBeenCalled();
  });

  test('sends the tab repository when the tile carries no root_dir', async () => {
    const button = makeButton();
    delete (
      /** @type {HTMLElement} */ (button.closest('.rtile')).dataset.rootDir
    );
    const transport = vi.fn().mockResolvedValue({ sent: true });

    await runSessionFinishAction(button, {
      transport,
      confirm: () => true,
      root_dir: '/repo/tab'
    });

    expect(transport).toHaveBeenCalledWith(SESSION_FINISH_OP, {
      bead_id: 'UI-1',
      request_id: expect.any(String),
      session: { provider: 'codex', session_id: 'session-1' },
      root_dir: '/repo/tab'
    });
  });

  test('sends nothing when the confirm is cancelled', async () => {
    const transport = vi.fn();

    const sent = await runSessionFinishAction(makeButton(), {
      transport,
      confirm: () => false
    });

    expect(sent).toBe(false);
    expect(transport).not.toHaveBeenCalled();
    expect(showToast).not.toHaveBeenCalled();
  });

  test('names the bead and both finish outcomes in the confirm text', async () => {
    const confirm = vi.fn(() => false);

    await runSessionFinishAction(makeButton(), {
      transport: vi.fn(),
      confirm
    });

    expect(confirm).toHaveBeenCalledWith(
      expect.stringContaining('UI-1 마무리')
    );
    expect(confirm).toHaveBeenCalledWith(
      expect.stringContaining('PR로 전달하는 작업은 PR 전달까지')
    );
  });

  test('toasts a failure sentence when the transport rejects', async () => {
    const transport = vi.fn().mockRejectedValue(new Error('offline'));

    await runSessionFinishAction(makeButton(), {
      transport,
      confirm: () => true
    });

    expect(showToast).toHaveBeenCalledWith(
      '연결이 끊겨 결과를 확인하지 못했습니다 · 같은 버튼으로 이전 요청을 확인하세요',
      'error',
      4000
    );
  });

  test('sends nothing for a button without a bead id', async () => {
    const transport = vi.fn();

    const sent = await runSessionFinishAction(
      document.createElement('button'),
      { transport, confirm: () => true }
    );

    expect(sent).toBe(false);
    expect(transport).not.toHaveBeenCalled();
  });
});

describe('sessionFinishToast (UI-lxxf §3.3)', () => {
  test.each([
    ['resumed', '닫힌 세션을 다시 열어 마감 지시를 보냈습니다'],
    ['typed', '열린 세션에 마감 지시를 보냈습니다'],
    ['queued', '세션이 작업 중입니다 · 지금 턴이 끝나면 마감 지시를 읽습니다']
  ])('words the %s delivery as a success', (delivery, text) => {
    const toast = sessionFinishToast({ sent: true, delivery });

    expect(toast).toEqual({ text, variant: 'success' });
  });

  test.each([
    ['trust_prompt', '폴더 신뢰 확인에서 멈췄습니다'],
    ['resume_unconfirmed', '▤ 세션에서 확인하세요'],
    ['modal_blocked', '질문·승인 창을 띄운 상태'],
    ['in_flight', '다른 조작이 이 세션을 쓰는 중입니다'],
    ['not_session_tile', '직접 세션 타일이 아닙니다'],
    ['session_mismatch', '이 저장소의 세션인지 확인하지 못해']
  ])('words the %s refusal as a warning', (reason, fragment) => {
    const toast = sessionFinishToast({ sent: false, reason });

    expect(toast.variant).toBe('warning');
    expect(toast.text).toContain(fragment);
  });

  test('falls back to the raw code for an unknown refusal', () => {
    const toast = sessionFinishToast({ sent: false, reason: 'hub_exploded' });

    expect(toast).toEqual({
      text: '결과를 확인해 주세요 · hub_exploded',
      variant: 'error'
    });
  });

  test('does not read an inherited property name as a refusal sentence', () => {
    const toast = sessionFinishToast({ sent: false, reason: 'toString' });

    expect(toast.variant).toBe('error');
  });
});

test('rechecks a lost continue request until the hub confirms it', async () => {
  const transport = vi
    .fn()
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce({ outcome: 'in_progress' })
    .mockResolvedValueOnce({ outcome: 'unknown' })
    .mockResolvedValue({
      outcome: 'completed',
      selected: true,
      window: 'restored'
    });
  const button = makeButton();
  button.dataset.resolveOp = 'worker-session-continue';

  for (let i = 0; i < 5; i++) {
    await runSessionFinishAction(button, { transport });
  }

  expect(transport).toHaveBeenCalledTimes(5);
  const first = transport.mock.calls[0][1];
  expect(first.request_id).toEqual(expect.any(String));
  for (const call of transport.mock.calls.slice(0, 4)) {
    expect(call).toEqual(['worker-session-continue', first]);
  }
  expect(transport.mock.calls[4][1].request_id).not.toBe(first.request_id);
  expect(showToast).toHaveBeenLastCalledWith(
    expect.stringContaining('복원'),
    'success',
    4000
  );
});

test('discards the uncertain finish request when the current session changes', async () => {
  const transport = vi
    .fn()
    .mockResolvedValueOnce({ outcome: 'unknown' })
    .mockResolvedValue({ outcome: 'refused', reason: 'user_typing' });
  const deps = { transport, confirm: () => true };
  const button = makeButton();

  await runSessionFinishAction(button, deps);
  /** @type {HTMLElement} */ (button.parentElement).dataset.currentSession =
    'session-2';
  await runSessionFinishAction(button, deps);
  await runSessionFinishAction(button, deps);

  expect(
    new Set(transport.mock.calls.map((call) => call[1].request_id)).size
  ).toBe(3);
  expect(showToast).toHaveBeenLastCalledWith(
    expect.stringContaining('이어하기'),
    'warning',
    4000
  );
});
test('warns about duplicate delivery before repeating a legacy finish', async () => {
  const button = makeButton();
  button.dataset.legacyFinish = '';
  const tile = /** @type {HTMLElement} */ (button.parentElement);
  tile.dataset.currentProvider = 'claude';
  tile.dataset.beadId = 'UI-legacy';
  const transport = vi.fn().mockResolvedValue({ outcome: 'unknown' });
  const confirm = vi.fn().mockReturnValueOnce(true).mockReturnValueOnce(false);

  await runSessionFinishAction(button, { transport, confirm });
  await runSessionFinishAction(button, { transport, confirm });

  expect(confirm).toHaveBeenLastCalledWith(expect.stringContaining('중복'));
  expect(transport).toHaveBeenCalledTimes(1);
});

test('reports an opened window with uncertain delivery', () => {
  const result = sessionFinishToast({
    window: 'restored',
    outcome: 'unknown',
    reason: 'not_confirmed'
  });

  expect(result.text).toMatch(/창을 열었.*다시 보내지 않았/);
});
