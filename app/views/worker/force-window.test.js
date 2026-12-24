/**
 * The 강제 조작 창 (worker-force-api §4). The server decides what a target can
 * take; these tests hold the window to drawing that list and sending the
 * chosen line as it is.
 */
import { render } from 'lit-html';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { bindForceWindow, forceButton } from './force-window.js';

const DEPLOY = {
  operation_id: 'deploy-9',
  generation: 'run-2',
  kind: 'deploy',
  bead_ids: ['UI-9']
};
const SETTLE = {
  target: { kind: 'pr_wait', bead_id: 'UI-1' },
  action: 'settle',
  label: '완료로 내리기',
  description: '배포 없이 완료로 내립니다.',
  about: 'PR #7',
  live: [DEPLOY]
};
const MERGE = {
  target: { kind: 'pr_wait', bead_id: 'UI-1' },
  action: 'merge',
  label: '머지',
  description: '보류와 머지 전 검증을 건너뛰고 병합합니다.',
  about: 'PR #7',
  pin: { pr_number: 7, head_sha: 'a'.repeat(40) },
  live: []
};

/** @type {import('vitest').Mock<(type: string, payload: any, root_dir: string) => Promise<any>>} */
let send;
/** @type {HTMLElement} */
let mount;

beforeEach(() => {
  send = vi.fn();
  mount = document.createElement('section');
  document.body.replaceChildren(mount);
});

afterEach(() => {
  document.body.replaceChildren();
});

/**
 * @param {Parameters<typeof forceButton>[0]} subject
 * @param {{ root_dir: string, name: string }[]} [roots]
 */
async function open(subject, roots = [{ root_dir: '/one', name: 'one' }]) {
  render(forceButton(subject), mount);
  bindForceWindow(mount, {
    send,
    roots: () => roots,
    rootOf: () => '/one'
  });
  /** @type {HTMLElement} */ (
    mount.querySelector('.worker-force__open')
  ).click();
  await flush();
  return dialog();
}

/** @returns {HTMLElement} */
const dialog = () =>
  /** @type {HTMLElement} */ (document.querySelector('dialog.force-window'));

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

/** @param {string} label */
function choose(label) {
  const row = /** @type {HTMLElement} */ (
    Array.from(dialog().querySelectorAll('label')).find((item) =>
      item.textContent?.includes(label)
    )
  );
  row.querySelector('input')?.click();
}

/** @param {string} text */
function press(text) {
  const button = Array.from(dialog().querySelectorAll('button')).find(
    (item) => item.textContent?.trim() === text
  );
  /** @type {HTMLButtonElement} */ (button).click();
}

/**
 * Controls that carry no part of the design system. A checkbox and a radio
 * stand in their own size (docs/design-system.md).
 */
function bareControls() {
  return Array.from(
    dialog().querySelectorAll(
      'button:not(.op-btn), select:not(.ui-select), input:not(.ui-input, [type=radio], [type=checkbox])'
    )
  ).map((element) => element.outerHTML);
}

describe('operations of one row', () => {
  test('draws every control from the shared parts', async () => {
    send.mockResolvedValue({ revision: 4, options: [SETTLE], leftovers: [] });
    await open(null, [
      { root_dir: '/one', name: 'one' },
      { root_dir: '/two', name: 'two' }
    ]);
    const list_controls = bareControls();

    await open({ kind: 'bead', bead_id: 'UI-1' });
    document.querySelector('dialog')?.remove();
    choose('완료로 내리기');

    expect(list_controls).toEqual([]);
    expect(dialog().querySelectorAll('button, input').length).toBeGreaterThan(
      4
    );
    expect(bareControls()).toEqual([]);
  });

  test('lists exactly what the server answered for the row', async () => {
    send.mockResolvedValue({
      revision: 4,
      options: [SETTLE, MERGE],
      leftovers: []
    });

    const shown = await open({ kind: 'bead', bead_id: 'UI-1' });

    expect(send).toHaveBeenCalledExactlyOnceWith(
      'list-worker-force-targets',
      { subject: { kind: 'bead', bead_id: 'UI-1' } },
      '/one'
    );
    expect(
      Array.from(shown.querySelectorAll('[role=radiogroup] label')).map(
        (label) => label.textContent?.replace(/\s+/g, ' ').trim()
      )
    ).toEqual(['완료로 내리기 PR #7', '머지 PR #7']);
  });

  test('keeps 확인 off until an operation is chosen', async () => {
    send.mockResolvedValue({ revision: 4, options: [MERGE], leftovers: [] });
    const shown = await open({ kind: 'bead', bead_id: 'UI-1' });
    const confirm = /** @type {HTMLButtonElement} */ (
      shown.querySelector('.force-window__confirm')
    );
    const before = confirm.disabled;

    choose('머지');

    expect(before).toBe(true);
    expect(confirm.disabled).toBe(false);
    expect(
      shown.querySelector('.force-window__description')?.textContent?.trim()
    ).toBe(MERGE.description);
  });

  test('sends the chosen line with the reason and the revision it showed', async () => {
    send.mockResolvedValue({ revision: 4, options: [MERGE], leftovers: [] });
    const shown = await open({ kind: 'bead', bead_id: 'UI-1' });
    choose('머지');
    const reason = /** @type {HTMLInputElement} */ (
      shown.querySelector('.force-window__reason')
    );
    reason.value = ' 리뷰는 말로 받음 ';
    reason.dispatchEvent(new Event('input', { bubbles: true }));

    press('확인');

    expect(send).toHaveBeenLastCalledWith(
      'worker-force',
      {
        request_id: expect.stringMatching(/^[0-9a-f]{32}$/),
        target: MERGE.target,
        action: 'merge',
        actor: { kind: 'click' },
        reason: '리뷰는 말로 받음',
        pin: MERGE.pin,
        expected_revision: 4
      },
      '/one'
    );
    expect(document.querySelector('dialog')).toBeNull();
  });

  test('says why when the list cannot be read', async () => {
    send.mockRejectedValue({ code: 'offline', message: '연결이 끊겼습니다' });

    const shown = await open({ kind: 'bead', bead_id: 'UI-1' });

    expect(shown.querySelector('[role=alert]')?.textContent).toContain(
      '연결이 끊겼습니다'
    );
  });
});

describe('ending what runs', () => {
  test('offers it only for an operation that would stand behind a run', async () => {
    send.mockResolvedValue({
      revision: 4,
      options: [SETTLE, MERGE],
      leftovers: []
    });
    const shown = await open({ kind: 'bead', bead_id: 'UI-1' });

    choose('머지');
    const without = shown.querySelector('.force-window__interrupt');
    choose('완료로 내리기');
    const offered = shown.querySelector('.force-window__interrupt');

    expect(without).toBeNull();
    expect(offered?.textContent).toContain('실행 중인 작업을 끝내고 진행');
    expect(offered?.textContent).toContain('배포 · UI-9');
  });

  test('waits by default and names the run when it is chosen', async () => {
    send.mockResolvedValue({ revision: 4, options: [SETTLE], leftovers: [] });
    await open({ kind: 'bead', bead_id: 'UI-1' });
    choose('완료로 내리기');
    press('확인');
    const waited = send.mock.lastCall?.[1];

    await open({ kind: 'bead', bead_id: 'UI-1' });
    choose('완료로 내리기');
    choose('실행 중인 작업을 끝내고 진행');
    press('확인');

    expect(waited).not.toHaveProperty('interrupt');
    expect(waited).not.toHaveProperty('pin');
    expect(send.mock.lastCall?.[1]).toMatchObject({
      interrupt: true,
      pin: { operation_id: 'deploy-9', generation: 'run-2' }
    });
  });
});

describe('targets with no row', () => {
  const CLEAR = {
    target: { kind: 'bead', bead_id: 'UI-5' },
    action: 'clear',
    label: 'Worker 기록 모두 치우기',
    description: '모두 치웁니다.',
    about: '이 Bead 전체',
    live: []
  };
  const ROOTS = [
    { root_dir: '/one', name: 'one' },
    { root_dir: '/two', name: 'two' }
  ];

  test('lets a person pick a leftover of any shown repository', async () => {
    send.mockImplementation(async (_type, payload, root_dir) =>
      payload.subject
        ? { revision: 8, options: [CLEAR], leftovers: [] }
        : {
            revision: 8,
            options: [],
            leftovers:
              root_dir === '/two'
                ? [
                    {
                      subject: { kind: 'bead', bead_id: 'UI-5' },
                      title: 'UI-5',
                      detail: '시도 일시정지'
                    }
                  ]
                : []
          }
    );
    const shown = await open(null, ROOTS);
    const listed = shown.textContent;

    press('UI-5');
    await flush();
    choose('Worker 기록 모두 치우기');
    press('확인');

    expect(listed).toContain('기록만 남은 대상');
    expect(listed).toContain('시도 일시정지');
    expect(send).toHaveBeenLastCalledWith(
      'worker-force',
      expect.objectContaining({
        target: CLEAR.target,
        action: 'clear',
        expected_revision: 8
      }),
      '/two'
    );
  });

  test('finds a Bead by the ID a person types', async () => {
    send.mockResolvedValue({ revision: 8, options: [], leftovers: [] });
    const shown = await open(null, ROOTS);
    const input = /** @type {HTMLInputElement} */ (
      shown.querySelector('.ui-input')
    );
    input.value = ' UI-7 ';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    const select = /** @type {HTMLSelectElement} */ (
      shown.querySelector('.ui-select')
    );
    select.value = '/two';
    select.dispatchEvent(new Event('change', { bubbles: true }));

    press('찾기');
    await flush();

    expect(send).toHaveBeenLastCalledWith(
      'list-worker-force-targets',
      { subject: { kind: 'bead', bead_id: 'UI-7' } },
      '/two'
    );
    expect(shown.textContent).toContain('강제할 조작이 없습니다');
  });

  test('ignores an answer about a target the person already left', async () => {
    /** @type {(value: any) => void} */
    let late = () => {};
    const leftovers = ['UI-5', 'UI-6'].map((bead_id) => ({
      subject: { kind: 'bead', bead_id },
      title: bead_id,
      detail: '폐기'
    }));
    send.mockImplementation(async (_type, { subject }) =>
      subject?.bead_id === 'UI-5'
        ? new Promise((resolve) => {
            late = resolve;
          })
        : { revision: 8, options: subject ? [MERGE] : [], leftovers }
    );
    const shown = await open(null);
    press('UI-5');
    press('목록으로');
    await flush();
    press('UI-6');
    await flush();

    late({ revision: 8, options: [CLEAR], leftovers: [] });
    await flush();

    expect(shown.textContent).toContain('강제 조작 · UI-6');
    expect(shown.textContent).toContain(MERGE.label);
    expect(shown.textContent).not.toContain(CLEAR.label);
  });
});
