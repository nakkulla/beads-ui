import { render } from 'lit-html';
import { expect, test } from 'vitest';
import { previewSend } from '../../next/transport.js';
import { policyForm } from '../settings-dialog/difficulty.js';
import {
  assignmentChip,
  matchesDifficulty,
  openDifficulty,
  selectTargets
} from './difficulty.js';
import { attributeChipsTemplate } from './lanes.js';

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

test('limits every bulk mode to sendable unrated pairs while allowing individual manual replacement', () => {
  const rated = { ...ITEM, editable: true, fields: { summary: 'title' } };
  const manual = {
    ...rated,
    id: 'A-2',
    manual: { grade: 'complex' },
    difficulty: { ...ITEM.difficulty, rating_source: 'manual' }
  };
  const unrated = { ...rated, id: 'A-3', difficulty: { status: 'unrated' } };
  const rows = [
    rated,
    manual,
    unrated,
    unrated,
    { ...unrated, root_dir: 'two' },
    { ...unrated, id: 'A-4', fields: null },
    { ...unrated, id: 'A-5', editable: false },
    ...['pending', 'stale', 'read_error', 'unconfirmed', 'unsupported'].map(
      (status) => ({ ...rated, id: status, difficulty: { status } })
    )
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
  expect(selectTargets(rows, 'filtered', {}, selected)).toHaveLength(2);
  expect(
    selectTargets(rows, 'unrated', {}, new Set()).map((row) => row.root_dir)
  ).toEqual(['one', 'two']);
  expect(selectTargets(rows, 'selected', {}, selected)).toEqual([unrated]);
  expect(selectTargets([manual], 'individual', {}, selected)).toEqual([manual]);
  expect(matchesDifficulty(ITEM, filter)).toBe(true);
  expect(matchesDifficulty(manual, filter)).toBe(false);
});

test('shows mixed repository choices and sends only the changed fallback grade', () => {
  const host = document.createElement('div');
  const options = [
    { policy: { mode: 'effort', fallback: 'simple' } },
    { policy: { mode: 'fixed', fallback: 'expert' } }
  ];
  /** @type {Record<string,string>} */
  const patch = {};

  render(
    policyForm(options, patch, () => {}),
    host
  );
  const select = host.querySelector('select[name="fallback"]');
  if (!(select instanceof HTMLSelectElement)) {
    throw Error('fallback');
  }
  expect(select.selectedOptions[0].textContent).toContain('혼합');
  select.value = 'complex';
  select.dispatchEvent(new Event('change'));

  expect(patch).toEqual({ fallback: 'complex' });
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
