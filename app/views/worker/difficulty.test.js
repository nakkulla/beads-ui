import { render } from 'lit-html';
import { expect, test, vi } from 'vitest';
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

test('intersects explicit choices with the eligible pairs in each scope', () => {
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
    selected
  );

  expect(filtered).toEqual([unrated]);
  expect(selectTargets(rows, 'filtered', filter, selected)).toEqual([]);
  expect(selectTargets(rows, 'filtered', {}, selected)).toHaveLength(2);
  expect(
    selectTargets(rows, 'filtered', { grade: 'pending' }, selected)
  ).toEqual([pending]);
  expect(selectTargets(rows, 'unrated', {}, new Set())).toEqual([]);
  expect(selectTargets(rows, 'unrated', {}, selected)).toEqual([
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

/** @param {string} text */
function checkbox(text) {
  const input = Array.from(currentDialog().querySelectorAll('input')).find(
    (item) => item.parentElement?.textContent?.includes(text)
  );
  if (!input) {
    throw Error('Missing checkbox ' + text);
  }
  return input;
}

/** @param {import('vitest').TestContext} context
 * @param {any} scope */
function dialogFixture(context, scope) {
  const storage = 'bdui.difficulty.' + JSON.stringify(scope);
  context.onTestFinished(() => {
    document.querySelector('.difficulty-dialog')?.remove();
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const key = localStorage.key(i);
      if (key?.startsWith(storage)) {
        localStorage.removeItem(key);
      }
    }
  });
  return storage;
}

const STORAGE_API = Object.hasOwn(localStorage, 'getItem')
  ? localStorage
  : Storage.prototype;

/** @param {import('vitest').TestContext} context */
function monitorClock(context) {
  vi.useFakeTimers();
  context.onTestFinished(() => {
    vi.useRealTimers();
  });
  return dialogFixture(context, { all: true });
}

/** @param {string} root_dir
 * @param {any[]} [rows] */
function groupFor(root_dir, rows = [NEW]) {
  return {
    groups: [{ root_dir, rows: rows.map((row) => ({ ...row, root_dir })) }]
  };
}

function currentDialog() {
  return /** @type {HTMLDialogElement} */ (
    document.querySelector('.difficulty-dialog')
  );
}

test('shows the first monitor group in place while four reads proceed and confirms only the final filtered pairs', async (context) => {
  monitorClock(context);
  const roots = ['/slow', '/first', '/broken', '/skip', '/empty'];
  /** @type {any[]} */
  const actions = [];
  /** @type {any[]} */
  const reads = [];
  let active = 0;
  let peak = 0;
  openDifficulty(
    async (/** @type {string} */ type, /** @type {any} */ input) => {
      if (type === 'difficulty-action') {
        actions.push(input);
        return { status: 'pending' };
      }
      reads.push(input);
      if (input.stage !== 'group') {
        return { roots };
      }
      const root = input.root_dir;
      peak = Math.max(peak, ++active);
      await new Promise((resolve) =>
        setTimeout(
          resolve,
          root === '/first' ? 1000 : root === '/slow' ? 8000 : 2000
        )
      );
      active--;
      if (root === '/broken') {
        throw Error('closed');
      }
      return groupFor(
        root,
        root === '/empty'
          ? []
          : root === '/first'
            ? [NEW, NEW, PENDING]
            : [PENDING]
      );
    },
    { all: true },
    {
      visible: new Set(['/first\u0000A-1', '/slow\u0000A-2', '/skip\u0000A-2'])
    }
  );

  await vi.advanceTimersByTimeAsync(1000);
  const dialog = currentDialog();
  const first = checkbox(NEW.id);

  expect(reads).toEqual([
    { all: true, stage: 'roots' },
    ...roots.map((root_dir) => ({ all: true, stage: 'group', root_dir }))
  ]);
  expect(peak).toBe(4);
  expect(dialog.textContent).toContain('1/5');
  expect(first.disabled).toBe(true);
  expect(checkbox('전체 선택').disabled).toBe(true);
  expect(buttonFor('현재 필터').disabled).toBe(true);
  const early = buttonFor('0건 판정');
  expect(early.disabled).toBe(true);
  early.click();
  early.dispatchEvent(new Event('click'));
  await vi.advanceTimersByTimeAsync(6999);
  expect(actions).toEqual([]);
  expect(dialog.textContent).toContain('4/5');
  expect(dialog.textContent).toMatch(/empty\s*·\s*미리보기\s+0건/u);
  expect(buttonFor('0건 판정').disabled).toBe(true);
  await vi.advanceTimersByTimeAsync(1);
  expect(dialog.textContent).toContain('5/5');
  expect(buttonFor('0건 판정').disabled).toBe(true);
  expect(dialog.textContent).toMatch(/broken.*조회 실패.*제외/su);
  expect(first).toBe(checkbox(NEW.id));
  expect(first.closest('details:not([open])')).toBeNull();
  checkbox('전체 선택').click();
  expect(buttonFor('4건 판정').disabled).toBe(false);
  checkbox('skip').click();
  checkbox('skip').click();
  expect(buttonFor('3건 판정').disabled).toBe(false);
  buttonFor('현재 필터').click();
  buttonFor('미판정').click();
  const submit = buttonFor('2건 판정');
  submit.click();
  submit.click();
  await vi.advanceTimersByTimeAsync(0);
  expect(actions).toMatchObject([
    {
      action: 'submit',
      confirmed: true,
      bulk: 'monitor',
      root_dir: '/first',
      id: NEW.id
    },
    {
      action: 'submit',
      confirmed: true,
      bulk: 'monitor',
      root_dir: '/slow',
      id: PENDING.id
    }
  ]);
});

test('finishes disconnected and timed out read-only groups separately without repeating or adopting late success', async (context) => {
  monitorClock(context);
  const reads = vi.fn(
    async (/** @type {string} */ type, /** @type {any} */ payload) => {
      if (payload.stage === 'roots') {
        return { roots: ['/lost', '/late'] };
      }
      if (payload.root_dir === '/lost') {
        throw Error('closed');
      }
      await new Promise((resolve) => setTimeout(resolve, 31000));
      return groupFor('/late');
    }
  );

  openDifficulty(previewSend(reads), { all: true });
  await vi.advanceTimersByTimeAsync(29999);
  const dialog = currentDialog();

  expect(dialog.textContent).toContain('1/2');
  expect(dialog.textContent).toContain('조회 실패');
  await vi.advanceTimersByTimeAsync(1);
  expect(dialog.textContent).toContain('2/2');
  expect(dialog.textContent).toContain('결과 미확인');
  expect(dialog.textContent).not.toContain('미리보기 0건');
  await vi.advanceTimersByTimeAsync(31000);
  expect(dialog.textContent).not.toContain(NEW.id);
  expect(buttonFor('0건 판정').disabled).toBe(true);
  expect(reads).toHaveBeenCalledTimes(3);
});

test('expires a root read and ignores its later response until a new listing is requested', async (context) => {
  monitorClock(context);
  const reads = vi.fn(async () => {
    await new Promise((resolve) => setTimeout(resolve, 31000));
    return { roots: ['/late'] };
  });

  openDifficulty(reads, { all: true });
  await vi.advanceTimersByTimeAsync(30000);

  expect(currentDialog().textContent).toContain('결과 미확인');
  await vi.advanceTimersByTimeAsync(1000);
  expect(reads).toHaveBeenCalledTimes(1);
  expect(buttonFor('0건 판정').disabled).toBe(true);
});

test.for(['close', 'reload'])(
  'abandons queued groups and restores only the active listing after %s',
  async (operation, context) => {
    const storage = monitorClock(context);
    const target = {
      id: NEW.id,
      root_dir: '/new',
      version: NEW.version,
      request_id: 'previous',
      bulk: 'monitor'
    };
    localStorage.setItem(
      storage,
      JSON.stringify({ request_id: 'previous', targets: [target] })
    );
    /** @type {any[]} */
    const actions = [];
    /** @type {string[]} */
    const reads = [];
    let first = true;
    openDifficulty(
      async (/** @type {string} */ type, /** @type {any} */ input) => {
        if (type === 'difficulty-action') {
          actions.push(input);
          return [];
        }
        if (input.stage !== 'group') {
          return {
            roots: first ? ['/a', '/b', '/c', '/d', '/queued'] : ['/new']
          };
        }
        reads.push(input.root_dir);
        if (first) {
          await new Promise((resolve) => setTimeout(resolve, 1000));
        }
        return groupFor(input.root_dir);
      },
      { all: true }
    );
    await vi.advanceTimersByTimeAsync(0);
    first = false;

    if (operation === 'close') {
      currentDialog().dispatchEvent(new Event('close'));
    } else {
      buttonFor('목록 다시 조회').click();
    }
    await vi.advanceTimersByTimeAsync(1000);

    expect(reads).toEqual([
      '/a',
      '/b',
      '/c',
      '/d',
      ...(operation === 'reload' ? ['/new'] : [])
    ]);
    expect(actions).toEqual([]);
    if (operation === 'reload') {
      buttonFor('지난 결과 보기').click();
      await vi.advanceTimersByTimeAsync(0);
      expect(actions).toEqual([{ ...target, action: 'lookup' }]);
      expect(buttonFor('목록으로').disabled).toBe(false);
      expect(currentDialog().textContent).toContain('결과 미확인');
    }
  }
);

test('excludes duplicate group replies and foreign rows without adding them to another workspace', async (context) => {
  dialogFixture(context, { all: true });
  const valid = groupFor('/ok').groups[0];
  openDifficulty(
    async (/** @type {string} */ type, /** @type {any} */ input) => {
      if (input.stage === 'roots') {
        return { roots: ['/ok', '/foreign', '/duplicate', '/wrong'] };
      }
      if (input.root_dir === '/duplicate') {
        const group = groupFor('/duplicate').groups[0];
        return { groups: [group, group] };
      }
      if (input.root_dir === '/foreign') {
        return { groups: [{ root_dir: '/foreign', rows: [NEW] }] };
      }
      return { groups: [valid] };
    },
    { all: true }
  );

  await flush();

  expect(checkbox(NEW.id).disabled).toBe(false);
  for (const root of ['/foreign', '/duplicate', '/wrong']) {
    expect(currentDialog().textContent).toContain(root);
  }
  checkbox('전체 선택').click();
  expect(buttonFor('1건 판정').disabled).toBe(false);
});

test.for([
  [{ status: 'unsupported' }, '미지원'],
  [{ roots: ['relative'] }, '응답'],
  [[], '조회 실패']
])(
  'blocks confirmation on an unavailable monitor listing (%j)',
  async ([reply, message], context) => {
    dialogFixture(context, { all: true });

    openDifficulty(async () => reply, { all: true });
    await flush();

    expect(currentDialog().textContent).toContain(message);
    expect(buttonFor('0건 판정').disabled).toBe(true);
  }
);

test('keeps costs and exclusions outside a folded narrow-screen preview and refolds after a target change', async (context) => {
  const scope = { all: true };
  dialogFixture(context, scope);
  vi.stubGlobal('innerWidth', 320);
  context.onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  const fields = { ...NEW.fields, summary: '작업 '.repeat(400) };
  const groups = [
    {
      root_dir: 'one',
      rows: [
        { ...NEW, fields },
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

  checkbox('전체 선택').click();
  const preview = /** @type {HTMLDetailsElement} */ (
    dialog.querySelector('details')
  );
  expect(preview.querySelector('summary')?.textContent).toContain(
    '보낼 글 3건'
  );
  expect(preview.open).toBe(false);
  expect(preview.contains(buttonFor('3건 판정'))).toBe(false);
  expect(preview.textContent).not.toMatch(/비용|조회 실패/u);
  expect(buttonFor('3건 판정').disabled).toBe(false);
  expect(dialog.textContent).toContain('이전 등급 없음 2건');
  expect(dialog.textContent).toContain('추가 비용');
  expect(dialog.textContent).toContain('판단 근거 부족');
  expect(dialog.textContent).toContain('조회 실패');
  preview.open = true;
  for (const field of Object.values(fields)) {
    expect(preview.textContent).toContain(field);
  }
  const roots = dialog.querySelectorAll('label > input[type=checkbox]');
  const second = Array.from(roots).find((el) =>
    el.parentElement?.textContent?.includes('two')
  );
  /** @type {HTMLInputElement} */ (second).click();
  expect(buttonFor('2건 판정').disabled).toBe(false);
  expect(dialog.textContent).toContain('이전 등급 없음 1건');
  expect(dialog.querySelector('details')?.open).toBe(false);
  checkbox('전체 선택').click();
  expect(buttonFor('0건 판정').disabled).toBe(true);
});

test('opens old worker results only on request and preserves new checks on return', async (context) => {
  const scope = { root_dir: 'one' };
  const storage = dialogFixture(context, scope);
  const old = {
    ...scope,
    id: PENDING.id,
    version: PENDING.version,
    request_id: 'previous',
    bulk: 'worker'
  };
  localStorage.setItem(
    storage,
    JSON.stringify({ request_id: old.request_id, targets: [old] })
  );
  /** @type {any[]} */
  const calls = [];
  const read = vi.spyOn(STORAGE_API, 'getItem');
  context.onTestFinished(() => {
    read.mockRestore();
  });

  openDifficulty(
    async (/** @type {string} */ type, /** @type {any} */ input) => {
      if (type === 'difficulty-preview') {
        return groupFor('one', [NEW, PENDING]);
      }
      calls.push(input);
      return { status: 'pending' };
    },
    scope
  );
  await flush();
  buttonFor('목록 다시 조회').click();
  await flush();

  expect(read).not.toHaveBeenCalledWith(storage);
  expect(calls).toEqual([]);
  expect(buttonFor('0건 판정').disabled).toBe(true);
  checkbox(NEW.id).click();
  buttonFor('지난 결과 보기').click();
  await flush();
  expect(calls).toEqual([{ ...old, action: 'lookup' }]);
  expect(currentDialog().textContent).toContain('이전 등급 없음');
  buttonFor('목록으로').click();
  await flush();
  expect(checkbox(NEW.id).checked).toBe(true);
  const first = buttonFor('1건 판정');
  first.click();
  first.click();
  await flush();
  expect(calls).toHaveLength(2);
  expect(calls[1]).toMatchObject({
    action: 'submit',
    confirmed: true,
    bulk: 'worker',
    version: NEW.version,
    id: NEW.id
  });
  expect(calls[1].request_id).not.toBe(old.request_id);
  expect(currentDialog().textContent).toContain('등급 없는 응답');
  expect(buttonFor('선택한 판정 반영').disabled).toBe(true);
  expect(localStorage.getItem(storage)).toContain(old.request_id);
  for (let i = 0; i < localStorage.length; i++) {
    expect(localStorage.getItem(localStorage.key(i) || '')).not.toContain(
      NEW.fields.summary
    );
  }
});

test('rejects a saved request outside the selected workspace without looking it up', async (context) => {
  const scope = { root_dir: 'one' };
  const storage = dialogFixture(context, scope);
  const target = {
    request_id: 'old',
    id: NEW.id,
    root_dir: 'two',
    bulk: 'worker',
    version: NEW.version
  };
  localStorage.setItem(
    storage,
    JSON.stringify({ request_id: 'old', targets: [target] })
  );
  const transport = vi.fn(async () => groupFor('one'));

  openDifficulty(transport, scope);
  await flush();
  buttonFor('지난 결과 보기').click();
  await flush();

  expect(transport).toHaveBeenCalledTimes(1);
  expect(currentDialog().textContent).toMatch(/저장.*확인/u);
  expect(checkbox(NEW.id).disabled).toBe(false);
});

test('leaves all checked rows unsent when the request cannot be saved', async (context) => {
  const scope = { root_dir: 'one' };
  dialogFixture(context, scope);
  const transport = vi.fn(async () => groupFor('one', [NEW, PENDING]));
  const save = vi.spyOn(STORAGE_API, 'setItem').mockImplementation(() => {
    throw Error('quota');
  });
  context.onTestFinished(() => {
    save.mockRestore();
  });

  openDifficulty(transport, scope);
  await flush();
  checkbox('전체 선택').click();
  buttonFor('2건 판정').click();
  await flush();

  expect(transport).toHaveBeenCalledTimes(1);
  expect(currentDialog().textContent).toContain('전송하지 않았습니다');
  expect(buttonFor('2건 판정').disabled).toBe(false);
});

test.for([true, false])(
  'requires an individual choice and a separate apply for manual replacement (%s)',
  async (manual, context) => {
    const scope = { id: ITEM.id, root_dir: ITEM.root_dir };
    dialogFixture(context, scope);
    const row = {
      ...NEW,
      difficulty: { ...ITEM.difficulty, values: {} },
      manual: manual ? { grade: 'complex', source: 'manual' } : null
    };
    /** @type {any[]} */
    const calls = [];
    openDifficulty(
      async (/** @type {string} */ type, /** @type {any} */ input) => {
        if (type === 'difficulty-preview') {
          return groupFor('one', [row]);
        }
        calls.push(input);
        return input.action === 'apply'
          ? { status: 'applied' }
          : { status: 'rated', record: { grade: 'simple', source: 'jev' } };
      },
      scope
    );
    await flush();

    expect(buttonFor('0건 판정').disabled).toBe(true);
    checkbox(ITEM.id).click();
    expect(currentDialog().querySelector('details')?.open).toBe(true);
    buttonFor('1건 판정').click();
    await flush();

    expect(calls).toMatchObject([{ action: 'submit', replace_manual: manual }]);
    expect(buttonFor('선택한 판정 반영').disabled).toBe(manual);
    if (manual) {
      checkbox(ITEM.id).click();
    }
    buttonFor('선택한 판정 반영').click();
    await flush();
    expect(calls[1]).toMatchObject({
      action: 'apply',
      request_id: calls[0].request_id,
      replace_manual: manual
    });
    expect(calls).toHaveLength(2);
  }
);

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

  checkbox('전체 선택').click();
  buttonFor('2건 판정').click();
  await flush();

  expect(buttonFor('목록으로').disabled).toBe(false);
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

test.for(['stop', 'close', 'http_401'])(
  'recovers unsent rows after %s without repeating the first request',
  async (operation, context) => {
    const scope = { root_dir: 'one' };
    dialogFixture(context, scope);
    /** @type {(value:any)=>void} */
    let release = () => {};
    const first = new Promise((resolve) => {
      release = resolve;
    });
    /** @type {any[]} */
    const calls = [];
    const open = () =>
      openDifficulty(
        async (/** @type {string} */ type, /** @type {any} */ input) => {
          if (type === 'difficulty-preview') {
            return groupFor('one', [NEW, PENDING]);
          }
          calls.push(input);
          if (input.action === 'lookup') {
            return { status: input.id === NEW.id ? 'unknown' : 'missing' };
          }
          if (input.action === 'stop') {
            return { status: 'stopped' };
          }
          return input.id === NEW.id ? first : { status: 'failed' };
        },
        scope
      );
    open();
    await flush();
    checkbox('전체 선택').click();
    buttonFor('2건 판정').click();
    await flush();

    if (operation === 'close') {
      currentDialog().dispatchEvent(new Event('close'));
      open();
      await flush();
    } else if (operation === 'stop') {
      buttonFor('미전송 중단').click();
    }
    release(
      operation === 'http_401'
        ? { status: 'failed', reason: operation }
        : { status: 'unknown', reason: 'timeout' }
    );
    await flush();

    expect(calls.filter((input) => input.action === 'submit')).toHaveLength(1);
    if (operation === 'close') {
      expect(buttonFor('0건 판정').disabled).toBe(true);
      buttonFor('지난 결과 보기').click();
      await flush();
      expect(
        calls
          .filter((input) => input.action === 'lookup')
          .every((input) => input.request_id === calls[0].request_id)
      ).toBe(true);
    }
    expect(currentDialog().textContent).toContain('다시 선택 가능');
    if (operation !== 'http_401') {
      expect(currentDialog().textContent).toContain('결과 미확인');
    }
    buttonFor('목록으로').click();
    await flush();
    expect(buttonFor('0건 판정').disabled).toBe(true);
    checkbox(PENDING.id).click();
    buttonFor('1건 판정').click();
    await flush();
    const sent = calls.filter((input) => input.action === 'submit');
    expect(sent.map((input) => input.id)).toEqual([NEW.id, PENDING.id]);
    expect(sent[1].request_id).not.toBe(sent[0].request_id);
  }
);

test.for(['timeout', 'close'])(
  'shows the recovered grade after %s before allowing a new paid request',
  async (interruption, context) => {
    const scope = { root_dir: 'one' };
    dialogFixture(context, scope);
    /** @type {any[]} */
    const calls = [];
    /** @type {()=>void} */
    let release = () => {};
    const first = new Promise((resolve) => {
      release = () => resolve({ status: 'unknown', reason: 'timeout' });
    });
    const open = () =>
      openDifficulty(
        async (/** @type {string} */ type, /** @type {any} */ input) => {
          if (type === 'difficulty-preview') {
            return groupFor('one', [NEW, PENDING]);
          }
          calls.push(input);
          if (calls.length === 1) {
            return first;
          }
          return {
            status: 'rated',
            record: { grade: 'simple', source: 'jev' }
          };
        },
        scope
      );
    open();
    await flush();
    checkbox(NEW.id).click();
    buttonFor('1건 판정').click();
    await flush();
    if (interruption === 'close') {
      currentDialog().dispatchEvent(new Event('close'));
      open();
    }
    release();
    await flush();
    if (interruption === 'timeout') {
      buttonFor('목록으로').click();
      await flush();
    }

    checkbox('전체 선택').click();
    buttonFor('2건 판정').click();
    await flush();

    expect(calls).toMatchObject([
      { action: 'submit', id: NEW.id },
      { action: 'lookup', id: NEW.id, request_id: calls[0].request_id },
      { action: 'submit', id: PENDING.id }
    ]);
    expect(calls[2].request_id).not.toBe(calls[0].request_id);
    expect(checkbox(NEW.id).checked).toBe(false);
    expect(checkbox(NEW.id).parentElement?.textContent).toContain('단순');
    expect(
      checkbox(NEW.id).closest('.difficulty-entry')?.textContent
    ).toContain('복구');
    expect(checkbox(PENDING.id).checked).toBe(true);
    buttonFor('목록으로').click();
    await flush();
    checkbox(NEW.id).click();
    buttonFor('1건 판정').click();
    await flush();
    expect(calls).toHaveLength(4);
    expect(calls[3]).toMatchObject({ action: 'submit', id: NEW.id });
    expect(calls[3].request_id).not.toBe(calls[0].request_id);
  }
);

test('keeps every unseen grade recoverable after a failed save and applies only the chosen request', async (context) => {
  const scope = { root_dir: 'one' };
  const storage = dialogFixture(context, scope);
  for (const request_id of ['first', 'second']) {
    const target = {
      ...scope,
      id: NEW.id,
      version: NEW.version,
      bulk: 'worker',
      request_id
    };
    localStorage.setItem(
      storage + '.' + request_id,
      JSON.stringify({ request_id, targets: [target] })
    );
  }
  /** @type {any[]} */
  const calls = [];
  openDifficulty(
    async (/** @type {string} */ type, /** @type {any} */ input) => {
      if (type === 'difficulty-preview') {
        return groupFor('one', [NEW, PENDING]);
      }
      calls.push(input);
      if (input.action === 'lookup') {
        const grade = input.request_id === 'first' ? 'simple' : 'complex';
        return { status: 'rated', record: { grade, source: 'jev' } };
      }
      return { status: input.action === 'apply' ? 'applied' : 'failed' };
    },
    scope
  );
  await flush();
  checkbox('전체 선택').click();
  vi.spyOn(STORAGE_API, 'setItem').mockImplementationOnce(() => {
    throw Error('quota');
  });
  buttonFor('2건 판정').click();
  await flush();
  expect(calls.every((input) => input.action === 'lookup')).toBe(true);

  buttonFor('2건 판정').click();
  await flush();

  expect(calls.filter((input) => input.action === 'submit')).toMatchObject([
    { id: PENDING.id }
  ]);
  expect(buttonFor('선택한 판정 반영').disabled).toBe(true);
  expect(checkbox('단순').checked).toBe(false);
  checkbox('복잡').click();
  buttonFor('선택한 판정 반영').click();
  await flush();
  expect(calls.filter((input) => input.action === 'apply')).toMatchObject([
    { id: NEW.id, request_id: 'second' }
  ]);
});

test.for(['submit', 'apply'])(
  'checks only overlapping attempts across scopes after a lost %s response',
  async (lost, context) => {
    const worker = { root_dir: 'one' };
    const monitor = { all: true };
    dialogFixture(context, worker);
    dialogFixture(context, monitor);
    /** @type {any[]} */
    const calls = [];
    const transport = async (
      /** @type {string} */ type,
      /** @type {any} */ input
    ) => {
      if (type === 'difficulty-preview') {
        return groupFor('one', [NEW, PENDING]);
      }
      calls.push(input);
      if (input.action === 'lookup' || input.action === lost) {
        throw Error('closed');
      }
      return { status: 'rated', record: { grade: 'simple', source: 'jev' } };
    };
    openDifficulty(transport, worker);
    await flush();
    checkbox(NEW.id).click();
    buttonFor('1건 판정').click();
    await flush();
    if (lost === 'apply') {
      buttonFor('선택한 판정 반영').click();
      await flush();
    }
    expect(currentDialog().textContent).toContain('결과 미확인');
    currentDialog().dispatchEvent(new Event('close'));

    openDifficulty(transport, monitor);
    await flush();
    checkbox('전체 선택').click();
    buttonFor('2건 판정').click();
    await flush();

    expect(calls.slice(-2)).toMatchObject([
      {
        action: 'lookup',
        id: NEW.id,
        request_id: calls[0].request_id,
        bulk: 'worker'
      },
      { action: 'submit', id: PENDING.id, bulk: 'monitor' }
    ]);
    expect(calls.filter((input) => input.action === 'submit')).toHaveLength(2);
    expect(currentDialog().textContent).toContain('결과 미확인');
    currentDialog().dispatchEvent(new Event('close'));
    openDifficulty(transport, worker);
    await flush();
    buttonFor('지난 결과 보기').click();
    await flush();
    expect(calls.at(-1)).toMatchObject({
      action: 'lookup',
      request_id: calls[0].request_id
    });
    expect(calls.filter((input) => input.action === 'apply')).toHaveLength(
      lost === 'apply' ? 1 : 0
    );
  }
);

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
  const evidence = {
    model: {
      source: 'controller',
      basis: { source: 'grade', grade: 'simple', value: 'expert' }
    },
    effort: {
      source: 'controller',
      basis: { source: 'grade', grade: 'simple', value: 'high' }
    }
  };
  const model = { model: 'astra', effort: 'high' };
  expect(
    label('queue', {
      status: 'ready',
      selection: { ...model, assessment: evidence }
    })
  ).toContain('단순 → Astra · high 예정');
  expect(
    label('running', {
      status: 'ready',
      selection: {
        ...model,
        assessment: { ...evidence, model: { source: 'fixed' } }
      }
    })
  ).toContain('모델 고정 · 강도 자동');
  expect(
    label('queue', {
      status: 'ready',
      selection: { ...model, source: { model: 'fixed', effort: 'fixed' } }
    })
  ).toContain('고정 설정');
  expect(
    label('queue', {
      status: 'ready',
      selection: {
        ...model,
        assessment: {
          ...evidence,
          model: { source: 'policy', reason: ['protected_change'] }
        }
      }
    })
  ).toContain('보호 변경');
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
          model: {
            source: 'controller',
            reason: ['model_uncalibrated'],
            basis: { source: 'grade', grade: 'complex', value: 'expert' }
          }
        },
        controller_grade_table: { source: 'server', revision: 19 }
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
  expect(dialog?.textContent).toContain('복잡 → 최고난도');
  expect(dialog?.textContent).toContain('공용 표 · 판본 19');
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
  dialogFixture(context, scope);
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

  expect(submit().textContent).toContain('0건 판정');
  buttonFor('현재 필터').click();
  expect(submit().disabled).toBe(true);
  buttonFor('미판정').click();
  checkbox('A-1').click();
  checkbox('A-2').click();
  buttonFor('현재 필터').click();
  buttonFor('미판정').click();
  expect(checkbox('A-1').checked).toBe(false);
  expect(submit().textContent).toContain('1건 판정');
  expect(dialog.textContent?.replace(/\s+/gu, ' ')).toContain(
    '대상 1건 · 제외 2건'
  );
  expect(dialog.textContent).toContain('판본 미확정');
  expect(calls).toEqual([]);
  submit().click();
  await flush();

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
              ...NEW,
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
    '0건 판정'
  );
  expect(dialog?.textContent).toContain('조회 실패');
  await expect(
    transport('difficulty-action', { action: 'apply' })
  ).rejects.toThrow();
  expect(calls).toEqual(['difficulty-preview']);
});
