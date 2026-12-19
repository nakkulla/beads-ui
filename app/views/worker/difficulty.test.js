import { render } from 'lit-html';
import { expect, test } from 'vitest';
import { reviewFixture } from '../../../test/review-selection-fixture.js';
import { bindControls } from '../../next/controls.js';
import { previewSend } from '../../next/transport.js';
import {
  assignmentChip,
  matchesDifficulty,
  openDifficulty,
  selectTargets
} from './difficulty.js';
import { attributeChipsTemplate } from './lanes.js';
import { reviewSelectionChip } from './review-selection.js';

const ITEM = {
  id: 'A-1',
  title: 'sample',
  draggable: false,
  lane: /** @type {const} */ ('runnable'),
  root_dir: 'one',
  difficulty: {
    status: 'rated',
    grade: 'complex',
    rating_source: 'design_ai',
    source: 'auto',
    name: '표준형',
    mismatch: true
  }
};

test('opens a single read-only explanation for multiple review selections', async () => {
  const host = document.createElement('div');
  const selections =
    /** @type {import('../../../types/review-selection.js').ReviewSelection[]} */ (
      ['spec', 'plan', 'implementation'].map((gate) => ({
        ...reviewFixture(gate).record,
        verdict: null,
        reviewer: null
      }))
    );

  render(reviewSelectionChip(selections), host);
  document.body.append(host);
  const buttons = host.querySelectorAll('button');
  const blocked = document.createElement('button');
  host.append(blocked);
  const working = bindControls(
    host,
    document.createElement('div'),
    document.createElement('div')
  );
  try {
    buttons[0].click();
    await Promise.resolve();

    expect(blocked.hasAttribute('data-preview-blocked')).toBe(true);
    expect(buttons[0].hasAttribute('data-preview-blocked')).toBe(false);

    expect(buttons).toHaveLength(1);
    const dialog = document.querySelector('dialog');
    expect(dialog?.textContent).toContain('구현 리뷰');
    expect(dialog?.textContent).toContain('작성 참여');
    expect(dialog?.textContent).toContain('복잡');
    expect(dialog?.textContent).not.toContain('완료');
    expect(document.activeElement).toBe(dialog?.querySelector('h2'));
    const close = dialog?.querySelector('button');
    expect(close?.type).toBe('button');
    expect(close?.hasAttribute('data-preview-blocked')).toBe(false);
    close?.click();
    expect(document.querySelector('dialog[open]')).toBeNull();
    expect(document.activeElement).toBe(buttons[0]);
  } finally {
    working(true);
    window.dispatchEvent(new Event('pagehide'));
    host.remove();
    document.querySelector('dialog')?.remove();
  }
});

test('renders independent identity and execution chips and omits missing historical assignments', () => {
  const host = document.createElement('div');

  render(
    attributeChipsTemplate({ ...ITEM, complex_reason: 'hard_diagnosis' }),
    host
  );
  expect(
    host.querySelector('[data-chip-key="complex"]')?.textContent?.trim()
  ).toBe('복잡');
  expect(host.querySelector('[data-difficulty]')?.textContent).toContain(
    '난이도 복잡 · 설계 AI'
  );
  render(assignmentChip(ITEM), host);
  expect(host.textContent).toContain('표준형 · 자동');
  render(assignmentChip({ ...ITEM, difficulty: { status: 'unrated' } }), host);

  expect(host.textContent).toBe('');
});

test('includes pending pairs in every bulk mode while keeping filters distinct and manual replacement individual', () => {
  const rated = { ...ITEM, editable: true, fields: { summary: 'title' } };
  const manual = {
    ...rated,
    id: 'A-2',
    manual: { grade: 'complex' },
    difficulty: { ...ITEM.difficulty, rating_source: 'manual' }
  };
  const unrated = { ...rated, id: 'A-3', difficulty: { status: 'unrated' } };
  const pending = {
    ...rated,
    id: 'A-6',
    difficulty: { status: 'pending' },
    records: { current: { status: 'pending' } }
  };
  const rows = [
    rated,
    manual,
    unrated,
    unrated,
    { ...unrated, root_dir: 'two' },
    { ...unrated, id: 'A-4', fields: null },
    { ...unrated, id: 'A-5', editable: false },
    pending,
    ...['stale', 'read_error', 'unconfirmed', 'unsupported'].map((status) => ({
      ...rated,
      id: status,
      difficulty: { status }
    }))
  ];
  const filter = {
    grade: 'complex',
    rating_source: 'design_ai',
    source: 'auto',
    mismatch: true
  };

  const selected = new Set(rows.map((row) => 'one\u0000' + row.id));
  const filtered = selectTargets(
    rows,
    'filtered',
    { visible: selected, grade: 'unrated' },
    new Set()
  );

  expect(filtered).toEqual([unrated]);
  expect(selectTargets(rows, 'filtered', filter, selected)).toEqual([]);
  expect(selectTargets(rows, 'filtered', {}, selected)).toHaveLength(3);
  expect(
    selectTargets(rows, 'filtered', { grade: 'pending' }, selected)
  ).toEqual([pending]);
  expect(
    selectTargets(rows, 'unrated', {}, new Set()).map((row) => row.root_dir)
  ).toEqual(['one', 'two', 'one']);
  expect(selectTargets(rows, 'selected', {}, selected)).toEqual([
    unrated,
    pending
  ]);
  expect(selectTargets([manual], 'individual', {}, selected)).toEqual([manual]);
  expect(matchesDifficulty(ITEM, filter)).toBe(true);
  expect(matchesDifficulty(manual, filter)).toBe(false);
});

const NEW = {
  ...ITEM,
  editable: true,
  version: 'v1',
  revision: 'r1',
  fields: {
    summary: '탭 전환 수정',
    verification: '키보드 확인',
    risks: '선택 유실'
  },
  difficulty: { status: 'unrated' }
};
const PENDING = { ...NEW, id: 'A-2', difficulty: { status: 'pending' } };
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

/** @param {string} text */
function buttonFor(text) {
  const button = Array.from(
    document.querySelectorAll('.difficulty-dialog button')
  ).find((item) => item.textContent?.trim().includes(text));
  if (!(button instanceof HTMLButtonElement)) {
    throw Error('Missing button ' + text);
  }
  return button;
}

/** @param {import('vitest').TestContext} context
 * @param {any} scope */
function dialogFixture(context, scope) {
  const storage = 'bdui.difficulty.' + JSON.stringify(scope);
  context.onTestFinished(() => {
    document.querySelector('.difficulty-dialog')?.remove();
    localStorage.removeItem(storage);
  });
  return storage;
}

test('shows pending costs, exclusion reasons and final fields and removes excluded monitor repositories from the count', async (context) => {
  const scope = { all: true };
  dialogFixture(context, scope);
  const groups = [
    {
      root_dir: 'one',
      rows: [
        NEW,
        PENDING,
        { ...NEW, id: 'A-3', fields: null, exclusion: 'insufficient_evidence' }
      ]
    },
    { root_dir: 'two', rows: [{ ...PENDING, root_dir: 'two' }] },
    { root_dir: 'three', error: 'read_error' }
  ];

  openDifficulty(async () => ({ groups }), scope);
  await flush();
  const dialog = /** @type {HTMLDialogElement} */ (
    document.querySelector('.difficulty-dialog')
  );

  expect(buttonFor('미판정·판정 보류').getAttribute('aria-pressed')).toBe(
    'true'
  );
  expect(buttonFor('3건 판정').disabled).toBe(false);
  expect(dialog.textContent).toContain('보류 2건');
  expect(dialog.textContent).toContain('추가 비용');
  expect(dialog.textContent).toContain('판단 근거 부족');
  expect(dialog.textContent).toContain('조회 실패');
  for (const field of Object.values(NEW.fields)) {
    expect(dialog.textContent).toContain(field);
  }
  const roots = dialog.querySelectorAll('label > input[type=checkbox]');
  const second = Array.from(roots).find((el) =>
    el.parentElement?.textContent?.includes('two')
  );
  /** @type {HTMLInputElement} */ (second).click();
  expect(buttonFor('2건 판정').disabled).toBe(false);
  expect(dialog.textContent).toContain('보류 1건');
});

test('restores a pending worker request by lookup and only sends again after a new comparison and explicit confirmation', async (context) => {
  const scope = { root_dir: 'one' };
  const storage = dialogFixture(context, scope);
  /** @type {any[]} */
  const calls = [];
  let reads = 0;
  const open = () =>
    openDifficulty(
      async (/** @type {string} */ type, /** @type {any} */ input) => {
        if (type === 'difficulty-preview') {
          reads++;
          return { groups: [{ root_dir: 'one', rows: [NEW] }] };
        }
        calls.push(input);
        return { status: 'pending' };
      },
      scope
    );

  open();
  await flush();
  const first = buttonFor('1건 판정');
  first.click();
  first.click();
  await flush();
  document
    .querySelector('.difficulty-dialog')
    ?.dispatchEvent(new Event('close'));
  open();
  await flush();

  expect(calls.map((input) => input.action)).toEqual(['submit', 'lookup']);
  expect(calls[1].request_id).toBe(calls[0].request_id);
  expect(document.querySelector('.difficulty-dialog')?.textContent).toContain(
    '판정 보류'
  );
  expect(localStorage.getItem(storage)).not.toContain(NEW.fields.summary);
  buttonFor('새 비교').click();
  await flush();
  expect(reads).toBe(3);
  expect(calls).toHaveLength(2);
  expect(document.querySelector('.difficulty-dialog')?.textContent).toContain(
    '보류 1건'
  );
  buttonFor('1건 판정').click();
  await flush();
  expect(calls[2]).toMatchObject({
    action: 'submit',
    confirmed: true,
    bulk: 'worker',
    version: NEW.version
  });
  expect(calls[2].request_id).not.toBe(calls[0].request_id);
  expect(calls).toHaveLength(3);
});

test('permits lookup alone after a lost reply and only applies the selected successful proposal', async (context) => {
  const scope = { root_dir: 'one' };
  dialogFixture(context, scope);
  /** @type {any[]} */
  const calls = [];
  openDifficulty(
    async (/** @type {string} */ type, /** @type {any} */ input) => {
      if (type === 'difficulty-preview') {
        return { groups: [{ root_dir: 'one', rows: [NEW, PENDING] }] };
      }
      calls.push(input);
      if (input.id === NEW.id) {
        return {
          status: input.action === 'apply' ? 'applied' : 'rated',
          record: { grade: 'simple' }
        };
      }
      return { status: input.action === 'lookup' ? 'pending' : 'unknown' };
    },
    scope
  );
  await flush();

  buttonFor('2건 판정').click();
  await flush();

  expect(buttonFor('새 비교').disabled).toBe(true);
  buttonFor('결과 다시 조회').click();
  await flush();
  buttonFor('선택한 판정 반영').click();
  await flush();
  expect(calls.map((c) => [c.action, c.id])).toEqual([
    ['submit', NEW.id],
    ['submit', PENDING.id],
    ['lookup', NEW.id],
    ['lookup', PENDING.id],
    ['apply', NEW.id]
  ]);
});

test('separates unresolved, planned and launched controllers', () => {
  const host = document.createElement('div');
  const label = (/** @type {string} */ lane, /** @type {any} */ controller) => {
    render(
      assignmentChip({
        ...ITEM,
        lane,
        difficulty: { ...ITEM.difficulty, controller }
      }),
      host
    );
    return host.textContent?.trim();
  };
  const ready = {
    status: 'ready',
    selection: { model: 'astra', effort: 'high' }
  };

  expect(label('queue', { status: 'pending' })).toBe('총괄 배정 중');
  expect(label('runnable', ready)).toBe('총괄 Astra · high 예정');
  expect(label('running', ready)).toBe('총괄 Astra · high 요청');
  expect(label('done', ready)).toBe('총괄 Astra · high 요청');
});

test('opens the recorded reasons independently of current settings and restores focus', async (context) => {
  const button = document.createElement('button');
  document.body.append(button);
  button.focus();
  const recorded = {
    ...ITEM.difficulty,
    values: {},
    controller: {
      axes: { runtime: 'codex', model: 'auto', effort: 'auto' },
      status: 'ready',
      selection: {
        runtime: 'codex',
        model: 'astra',
        tier: 'expert',
        table_version: 1,
        effort_range: { min: 'low', max: 'xhigh' },
        effort: 'high',
        assessment: {
          effort: {
            source: 'supported_range',
            proposed: 'xhigh',
            reason: ['nearest_supported_effort']
          },
          model: { source: 'controller', reason: ['model_uncalibrated'] }
        }
      }
    }
  };
  context.onTestFinished(() => {
    button.remove();
    document.querySelector('.difficulty-dialog')?.remove();
  });

  openDifficulty(
    async () => ({
      groups: [
        {
          rows: [
            {
              ...ITEM,
              difficulty: {
                ...ITEM.difficulty,
                values: { orchestration_model: 'opus' }
              }
            }
          ]
        }
      ]
    }),
    { id: ITEM.id, root_dir: ITEM.root_dir },
    {},
    recorded
  );
  await Promise.resolve();
  const dialog = document.querySelector('.difficulty-dialog');

  expect(dialog?.textContent).toContain('검증 전 · 기존 기준 적용');
  expect(dialog?.textContent).toContain('지원 범위 보정');
  expect(dialog?.textContent).not.toContain('opus');
  dialog?.dispatchEvent(new Event('close'));
  expect(document.activeElement).toBe(button);
});

test('submits only the visible unrated selection with its monitor scope after confirmation', async (context) => {
  const scope = { all: true };
  const row = {
    ...ITEM,
    editable: true,
    version: 'v1',
    fields: { summary: 'title', verification: 'tests', risks: 'low' },
    difficulty: { status: 'unrated' }
  };
  const rows = [
    row,
    { ...row, id: 'A-2' },
    {
      ...row,
      id: 'A-3',
      revision: null,
      fields: null,
      editable: false,
      difficulty: { status: 'unconfirmed' }
    }
  ];
  /** @type {any[]} */
  const calls = [];
  context.onTestFinished(() => {
    document.querySelector('.difficulty-dialog')?.remove();
    localStorage.removeItem('bdui.difficulty.' + JSON.stringify(scope));
  });
  openDifficulty(
    async (/** @type {string} */ type, /** @type {any} */ input) => {
      if (type === 'difficulty-preview') {
        return { groups: [{ root_dir: 'one', rows }] };
      }
      calls.push(input);
      return { status: 'failed' };
    },
    scope,
    { visible: new Set(['one\u0000A-2']) }
  );
  await new Promise((resolve) => setTimeout(resolve, 0));
  const dialog = /** @type {HTMLDialogElement} */ (
    document.querySelector('.difficulty-dialog')
  );
  const submit = () =>
    /** @type {HTMLButtonElement} */ (dialog.querySelector('.op-btn--primary'));

  expect(submit().textContent).toContain('2건 판정');
  dialog
    .querySelectorAll('button[aria-pressed]')[2]
    .dispatchEvent(new Event('click'));
  expect(submit().textContent).toContain('1건 판정');
  expect(dialog.textContent?.replace(/\s+/gu, ' ')).toContain(
    '대상 1건 · 제외 2건'
  );
  expect(dialog.textContent).toContain('판본 미확정');
  expect(calls).toEqual([]);
  submit().click();

  expect(calls).toMatchObject([
    { action: 'submit', bulk: 'monitor', id: 'A-2', confirmed: true }
  ]);
});

test('opens the empty waiting lane selection without sending and keeps a read-only client from applying', async (context) => {
  /** @type {string[]} */
  const calls = [];
  const transport = previewSend(async (type) => {
    calls.push(type);
    return {
      groups: [
        {
          root_dir: 'one',
          rows: [
            {
              ...ITEM,
              editable: true,
              difficulty: { status: 'unrated' },
              fields: { summary: 'title', verification: 'tests', risks: 'low' }
            }
          ]
        },
        { root_dir: 'two', error: 'read_error' }
      ]
    };
  });
  context.onTestFinished(() =>
    document.querySelector('.difficulty-dialog')?.remove()
  );

  openDifficulty(transport, { all: true });
  await new Promise((resolve) => setTimeout(resolve, 0));
  const dialog = document.querySelector('.difficulty-dialog');

  expect(dialog?.querySelector('.op-btn--primary')?.textContent).toContain(
    '1건 판정'
  );
  expect(dialog?.textContent).toContain('조회 실패');
  await expect(
    transport('difficulty-action', { action: 'apply' })
  ).rejects.toThrow();
  expect(calls).toEqual(['difficulty-preview']);
});
