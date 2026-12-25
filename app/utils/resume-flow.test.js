import { beforeEach, describe, expect, test, vi } from 'vitest';
import * as resume_flow from './resume-flow.js';
import { runResumeFlow } from './resume-flow.js';

const DECISION_TOKEN = { source_attempt_id: 'a1', digest: 'one' };
const MISMATCH = {
  prior_available: true,
  prior: { runner: 'codex', model: 'sol' },
  current: { runner: 'claude', model: 'opus' },
  decision_token: DECISION_TOKEN
};

beforeEach(() => {
  document.body.innerHTML = '';
});

/**
 * Answer the first dialog. The dialog is built synchronously by the flow's
 * first statement, so a click can follow the call without awaiting. A blank
 * answer takes the immediate branch, which is what the two-branch dialog offers
 * in place of an empty submit (false input is not submittable there).
 *
 * @param {string} instructions
 */
function submitInstructions(instructions) {
  const choices = /** @type {HTMLButtonElement[]} */ (
    Array.from(document.querySelectorAll('.resume-instructions-dialog button'))
  );
  if (instructions.trim() === '') {
    choices[0].click();
    return;
  }
  choices[1].click();
  const textarea = /** @type {HTMLTextAreaElement} */ (
    document.querySelector('.resume-instructions-dialog textarea')
  );
  textarea.value = instructions;
  textarea.dispatchEvent(new Event('input'));
  /** @type {HTMLButtonElement} */ (
    document.querySelector('.resume-instructions-dialog .op-btn--primary')
  ).click();
}

/** Cancel the first dialog. */
function cancelInstructions() {
  /** @type {HTMLButtonElement} */ (
    document.querySelectorAll('.resume-instructions-dialog button')[2]
  ).click();
}

/**
 * Answer the provider-boundary dialog with 현재 preset으로 새 session.
 */
function chooseFreshSession() {
  /** @type {HTMLButtonElement} */ (
    document.querySelectorAll('.continuation-dialog button')[1]
  ).click();
}

/** Let every queued microtask and the dialog promises settle. */
function flush() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

describe('runResumeFlow', () => {
  test.each([
    [
      { prior_lane: 'quick_fix', current_route: 'spec_backed' },
      ' quick_fix에서 spec_backed로'
    ],
    [undefined, '']
  ])(
    'explains a route refusal with details %j',
    async (route_change, change) => {
      const transport = vi.fn().mockResolvedValue({
        resumed: false,
        reason: 'route_changed',
        route_change
      });

      const flow = runResumeFlow({ context: { kind: 'session' }, transport });
      submitInstructions('');
      await flow;

      expect(document.querySelector('.toast')?.textContent).toBe(
        `승인된 작업 방식이${change} 바뀌어 이전 세션을 이어갈 수 없습니다. [폐기] 뒤 후보에서 대기열에 다시 배치하면 현재 방식으로 새로 시작됩니다.`
      );
    }
  );

  test('leaves transport uncalled when the first dialog is cancelled', async () => {
    const transport = vi.fn();

    const flow = runResumeFlow({
      context: { bead_id: 'A-1', kind: 'session' },
      transport
    });
    cancelInstructions();

    await expect(flow).resolves.toBeNull();
    expect(transport).not.toHaveBeenCalled();
  });

  test('carries the same instructions on all four sends', async () => {
    const transport = vi
      .fn()
      .mockResolvedValueOnce({ conflict: true })
      .mockResolvedValueOnce({ continuation_mismatch: MISMATCH })
      .mockResolvedValueOnce({ conflict: true })
      .mockResolvedValueOnce({ resumed: true });

    const flow = runResumeFlow({
      context: { bead_id: 'A-1', kind: 'session' },
      transport
    });
    submitInstructions('  로그부터 확인  ');
    await flush();
    chooseFreshSession();
    await flow;

    expect(
      transport.mock.calls.map(([payload]) => payload.instructions)
    ).toEqual([
      '로그부터 확인',
      '로그부터 확인',
      '로그부터 확인',
      '로그부터 확인'
    ]);
  });

  test('omits the instructions key on all four sends when none were given', async () => {
    const transport = vi
      .fn()
      .mockResolvedValueOnce({ conflict: true })
      .mockResolvedValueOnce({ continuation_mismatch: MISMATCH })
      .mockResolvedValueOnce({ conflict: true })
      .mockResolvedValueOnce({ resumed: true });

    const flow = runResumeFlow({
      context: { bead_id: 'A-1', kind: 'session' },
      transport
    });
    submitInstructions('   ');
    await flush();
    chooseFreshSession();
    await flow;

    expect(transport).toHaveBeenCalledTimes(4);
    expect(
      transport.mock.calls.every(([payload]) => !('instructions' in payload))
    ).toBe(true);
  });

  test('sends exactly once more after a conflict and stops on a second one', async () => {
    const transport = vi.fn().mockResolvedValue({ conflict: true });

    const flow = runResumeFlow({
      context: { bead_id: 'A-1', kind: 'session' },
      transport
    });
    submitInstructions('');
    await flow;

    expect(transport).toHaveBeenCalledTimes(2);
  });

  test('sends continuation, decision_token and instructions together after the second dialog', async () => {
    const transport = vi
      .fn()
      .mockResolvedValueOnce({ continuation_mismatch: MISMATCH })
      .mockResolvedValueOnce({ resumed: true });

    const flow = runResumeFlow({
      context: { bead_id: 'A-1', kind: 'session' },
      transport
    });
    submitInstructions('테스트부터');
    await flush();
    chooseFreshSession();
    await flow;

    expect(transport.mock.calls[1][0]).toEqual({
      instructions: '테스트부터',
      continuation: 'fresh_current',
      decision_token: DECISION_TOKEN
    });
  });

  test('adopts every reply before the next send', async () => {
    const adopt = vi.fn();
    const transport = vi
      .fn()
      .mockResolvedValueOnce({ conflict: true })
      .mockResolvedValueOnce({ resumed: true });

    const flow = runResumeFlow({
      context: { bead_id: 'A-1', kind: 'session' },
      transport,
      adopt
    });
    submitInstructions('');
    await flow;

    expect(adopt.mock.calls.map(([res]) => res.resumed)).toEqual([
      undefined,
      true,
      true
    ]);
  });

  test('raises the 작업 재개 refusal toast for a session resume', async () => {
    const transport = vi
      .fn()
      .mockResolvedValue({ resumed: false, reason: 'no_session_id' });

    const flow = runResumeFlow({
      context: { bead_id: 'A-1', kind: 'session' },
      transport
    });
    submitInstructions('');
    await flow;

    expect(document.querySelector('.toast')?.textContent).toBe(
      '작업 재개 거부: no_session_id — 다시 시도하거나 세션에서 이어가 주세요'
    );
  });

  test('raises the 정리 재시도 refusal toast for a settlement resume', async () => {
    const transport = vi
      .fn()
      .mockResolvedValue({ resumed: false, reason: 'no_session_id' });

    const flow = runResumeFlow({
      context: { bead_id: 'A-1', kind: 'settlement' },
      transport
    });
    submitInstructions('');
    await flow;

    expect(document.querySelector('.toast')?.textContent).toBe(
      '정리 재시도 거부: no_session_id — 다시 시도하거나 세션에서 이어가 주세요'
    );
  });

  test('stays quiet when a conflict is the last word', async () => {
    const transport = vi
      .fn()
      .mockResolvedValue({ resumed: false, conflict: true, reason: 'stale' });

    const flow = runResumeFlow({
      context: { bead_id: 'A-1', kind: 'session' },
      transport
    });
    submitInstructions('');
    await flow;

    expect(document.querySelector('.toast')).toBeNull();
  });
});

describe('runResumeFlow on a stop a person may continue (UI-npf7)', () => {
  const PERMISSION = '`git push`를 해도 됩니다\n이번 한 번만';

  /**
   * Answer every send of the longest flow: a conflict, the continuation
   * choice, and a conflict on that choice.
   *
   * @param {{ stop_id: string, grant: boolean }|null} human_resume
   * @param {string} text
   */
  async function sendAll(human_resume, text) {
    const transport = vi
      .fn()
      .mockResolvedValueOnce({ conflict: true })
      .mockResolvedValueOnce({ continuation_mismatch: MISMATCH })
      .mockResolvedValueOnce({ conflict: true })
      .mockResolvedValueOnce({ resumed: true });
    const context = { bead_id: 'A-1', human_resume };
    const flow = runResumeFlow({ context, transport });
    submitInstructions(text);
    // The next stop reaches the screen while this click is still going.
    context.human_resume = { stop_id: 'stop-2', grant: false };
    await flush();
    chooseFreshSession();
    await flow;
    return transport.mock.calls.map(([payload]) => {
      const { stop_id, grant, instructions } = payload;
      return { stop_id, grant, instructions };
    });
  }

  test('pins the stop the dialog was opened on in every send without text', async () => {
    const sent = await sendAll({ stop_id: 'stop-1', grant: true }, '');

    expect(sent).toEqual(Array(4).fill({ stop_id: 'stop-1' }));
  });

  test('sends the text of an authority stop as written, as its permission, in every send', async () => {
    const written = `  ${PERMISSION}\n`;

    const sent = await sendAll({ stop_id: 'stop-1', grant: true }, written);

    expect(sent).toEqual(Array(4).fill({ stop_id: 'stop-1', grant: written }));
  });

  test('sends the text of any other stop as an instruction', async () => {
    const sent = await sendAll({ stop_id: 'stop-1', grant: false }, '검사부터');

    expect(sent).toEqual(
      Array(4).fill({ stop_id: 'stop-1', instructions: '검사부터' })
    );
  });

  /**
   * @param {Record<string, any>} reply
   * @param {string} [text]
   */
  async function toastOf(reply, text = '') {
    const flow = runResumeFlow({
      context: { human_resume: { stop_id: 'stop-1', grant: true } },
      transport: vi.fn().mockResolvedValue(reply)
    });
    submitInstructions(text);
    await flow;
    return document.querySelector('.toast')?.textContent ?? null;
  }

  test.each([
    ['slot_wait', '재개를 예약했습니다 — 자리가 나면 이어집니다'],
    ['delivery', '재개를 예약했습니다 — 확인되면 이어집니다']
  ])('tells a resume reserved for %s', async (pending, message) => {
    const toast = await toastOf({ resumed: true, pending });

    expect(toast).toBe(message);
  });

  test('tells that new text did not join an earlier reservation', async () => {
    const toast = await toastOf(
      { resumed: true, pending: 'delivery', reason: 'resume_reserved' },
      PERMISSION
    );

    expect(toast).toBe(
      '앞서 예약한 재개를 그대로 둡니다 — 이번에 적은 글은 전달하지 않습니다'
    );
  });

  test('stays quiet when the resume starts at once', async () => {
    const toast = await toastOf({ resumed: true });

    expect(toast).toBeNull();
  });

  test('keeps the permission out of the refusal and the browser storage', async () => {
    window.localStorage.clear();

    const toast = await toastOf(
      { resumed: false, reason: 'stop_changed' },
      PERMISSION
    );

    expect(toast).not.toContain('stop_changed');
    expect(document.body.textContent).not.toContain('git push');
    expect(window.localStorage).toHaveLength(0);
    expect(window.sessionStorage).toHaveLength(0);
  });
});

describe('resume-flow 모듈 표면', () => {
  test('no longer exports the instructions-restart flow', () => {
    expect(resume_flow).not.toHaveProperty('runRestartWithInstructionsFlow');
  });
});
