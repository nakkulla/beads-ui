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

test('combines filters and counts each repository and issue pair once with explicit manual opt-in', () => {
  const manual = {
    ...ITEM,
    id: 'A-2',
    difficulty: { ...ITEM.difficulty, rating_source: 'manual' }
  };
  const rows = [
    ITEM,
    ITEM,
    { ...ITEM, root_dir: 'two' },
    manual,
    { ...ITEM, id: 'A-3', difficulty: { status: 'unrated' } }
  ];
  const filter = {
    grade: 'complex',
    rating_source: 'design_ai',
    source: 'auto',
    mismatch: true
  };

  const filtered = selectTargets(rows, 'filtered', filter, new Set());

  expect(filtered.map((row) => row.root_dir)).toEqual(['one', 'two']);
  expect(
    selectTargets(rows, 'unrated', {}, new Set()).map((row) => row.id)
  ).toEqual(['A-3']);
  expect(
    selectTargets(rows, 'selected', {}, new Set(['one\u0000A-2']))
  ).toEqual([manual]);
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
