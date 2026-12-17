import {
  afterEach,
  assert,
  describe,
  expect,
  onTestFinished,
  test,
  vi
} from 'vitest';
import { createMaintenanceView } from './index.js';

const row = {
  item: 'dotfiles-example#2',
  kind: '권한 변경',
  plain: '계획',
  revision: '012345abcdef',
  days: 0
};
const report = {
  schema_version: 1,
  decision_version: 1,
  pending_approvals: [row],
  single_occurrence_signals: 0
};
const navigation = {
  gotoIssue: vi.fn(),
  switchWorkspace: vi.fn().mockResolvedValue(true),
  getWorkspacePath: () => undefined
};
const cleanup = new Set();
const schedule = { scheduled: 'on', auto: 'off', interval_days: 7 };
/**
 * @param {any} [data]
 * @param {typeof schedule | null} [settings]
 */
async function setup(data = report, settings = null) {
  const root = document.createElement('div');
  // Checkbox activation dispatches change only for a connected input.
  document.body.append(root);
  onTestFinished(() => root.remove());
  const fetcher = vi
    .fn()
    .mockImplementation(async () =>
      data ? Response.json({ state: 'ok', report: data }) : Response.error()
    );
  const readSchedule = vi
    .fn()
    .mockImplementation(async () =>
      settings
        ? Response.json(settings)
        : Response.json({ ok: false, unsupported: true }, { status: 501 })
    );
  vi.stubGlobal(
    'fetch',
    (/** @type {string} */ url, /** @type {RequestInit} */ init) =>
      url === '/api/maintenance/schedule-settings' && init?.method !== 'POST'
        ? readSchedule()
        : fetcher(url, init)
  );
  const view = createMaintenanceView(root, navigation);
  view.load();
  cleanup.add(view);
  await vi.waitFor(() =>
    expect(root.textContent).not.toContain('첫 보고 조회 중')
  );
  /** @param {string} label */
  function control(label) {
    return Array.from(root.querySelectorAll('button')).find(
      (b) => b.textContent.trim() === label
    );
  }
  return { root, fetcher, readSchedule, control, view };
}
afterEach(() => {
  for (const view of cleanup) {
    view.pause();
  }
  cleanup.clear();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
test.each([
  [{ ...report, decision_version: undefined }, '결정 기능 미지원'],
  [
    {
      ...report,
      pending_approvals: [{ ...row, lock_reason: '주간 검토 진행 중' }]
    },
    '주간 검토 진행 중'
  ],
  [
    {
      ...report,
      pending_approvals: [
        { ...row, plain: null, lock_reason: '원문 확인 실패' }
      ]
    },
    '원문 확인 실패'
  ],
  [{ ...report, pending_approvals: [{ ...row, kind: null }] }, '원문 확인 실패']
])('locks unavailable decisions', async (data, reason) => {
  const { root, control } = await setup(data);

  expect(root.textContent).toContain(reason);
  expect(control('거절')).toBeUndefined();
});
test('blocks only approval when evidence is missing', async () => {
  const { control } = await setup({
    ...report,
    pending_approvals: [{ ...row, approve_block_reason: '재료 부족' }]
  });

  expect(control('승인')?.disabled).toBe(true);
  expect(control('거절')?.disabled).toBe(false);
});
describe('amend_controls', () => {
  const { item, revision } = row;
  const missing = {
    ...row,
    amendment_eligible: true,
    body: '대상: a.js\n검증: 미정',
    missing_fields: ['검증'],
    approve_block_reason: '재료 부족'
  };
  const supported = {
    ...report,
    amendment_version: 1,
    pending_approvals: [missing]
  };
  const opened = {
    ok: true,
    status: 'opened',
    item,
    revision,
    session_ref: 'tab-5'
  };
  const updated = {
    ...row,
    previous_revision: revision,
    previous_body: missing.body,
    revision: 'abcdef123456',
    body: '대상: a.js\n검증: npm test'
  };
  const next = {
    state: 'ok',
    report: { ...supported, pending_approvals: [updated] }
  };
  const evidence = {
    item,
    revision,
    target: [['a.js', 'lines']],
    repo: 'example',
    base: 'abcdef0'.padEnd(40, '1'),
    result: 'within_budget',
    digest: 'a'.repeat(64)
  };
  const stale = {
    ...supported,
    pending_approvals: [{ ...missing, stale_evidence: evidence }]
  };

  test('shows the missing fields and original while allowing decline', async () => {
    const { root, control } = await setup(supported);

    expect(root.textContent).toContain('승인 재료 부족: 검증');
    expect(root.querySelector('details')?.textContent).toContain(missing.body);
    expect(control('보완 세션 열기')?.disabled).toBe(false);
    expect(control('승인')?.disabled).toBe(true);
    expect(control('거절')?.disabled).toBe(false);
  });

  test.each([
    { ...stale, amendment_version: undefined },
    { ...stale, amendment_version: 2 },
    ...[
      { lock_reason: '원문 확인 실패' },
      { revision: undefined },
      { amendment_eligible: false }
    ].map((change) => ({
      ...stale,
      pending_approvals: [{ ...missing, ...change }]
    }))
  ])('hides unavailable amendment controls %#', async (data) => {
    const { control } = await setup(data);

    expect(control('보완 세션 열기')).toBeUndefined();
    expect(control('대상 사라짐 정리')).toBeUndefined();
  });

  test.each([
    [opened, '세션 열림 · tab-5 · 판본 ' + revision],
    [
      { ...opened, status: 'existing' },
      '기존 세션 연결 · tab-5 · 판본 ' + revision
    ],
    [
      { conflict: true, reason: '다른 항목 보완 중' },
      '충돌: 다른 항목 보완 중'
    ],
    [{ unknown: true }, '결과 확인 못 함 · 다시 시도']
  ])('opens only the selected item and reports %j', async (result, label) => {
    const { root, control, fetcher } = await setup(supported);
    fetcher.mockResolvedValueOnce(Response.json(result));

    control('보완 세션 열기')?.click();

    await vi.waitFor(() => expect(root.textContent).toContain(label));
    expect(fetcher.mock.calls[1][0]).toBe('/api/maintenance/open');
    expect(JSON.parse(fetcher.mock.calls[1][1].body)).toEqual({
      kind: 'amendment',
      item,
      revision
    });
  });

  test('holds schedule writes but accepts decline while opening an amendment', async () => {
    const { root, control, fetcher } = await setup(supported, schedule);
    const opening = delayedResponse();
    fetcher
      .mockReturnValueOnce(opening.promise)
      .mockResolvedValueOnce(
        Response.json({ ok: true, status: 'declined', item, revision })
      );
    enterInterval(root, '10');
    expect(control('설정 저장')?.disabled).toBe(false);

    control('보완 세션 열기')?.click();
    expect(control('설정 저장')?.disabled).toBe(true);
    control('거절')?.click();
    control('확정')?.click();
    opening.resolve(Response.json(opened));

    await vi.waitFor(() => expect(root.textContent).toContain('거절됨'));
    expect(control('보완 세션 열기')).toBeUndefined();
    expect(root.textContent).not.toContain('tab-5');
    expect(control('설정 저장')?.disabled).toBe(false);
  });

  test('drops session results and confirmations when the revision changes', async () => {
    const { root, control, fetcher, view } = await setup(supported);
    fetcher
      .mockResolvedValueOnce(Response.json(opened))
      .mockResolvedValueOnce(Response.json(next));
    control('보완 세션 열기')?.click();
    await vi.waitFor(() => expect(root.textContent).toContain('tab-5'));
    control('거절')?.click();

    control('새로고침')?.click();

    await vi.waitFor(() =>
      expect(root.textContent).toContain(updated.revision)
    );
    expect(root.textContent).not.toContain('tab-5');
    expect(view.hasDraft()).toBe(false);
    expect(control('확정')).toBeUndefined();
  });

  test('marks only changed lines with both revisions', async () => {
    const { root } = await setup(next.report);

    expect(root.textContent).toContain(
      '보완됨 · 판본 ' + revision + ' → ' + updated.revision
    );
    expect(root.querySelector('ins')?.textContent).toBe('검증: npm test');
    expect(root.querySelector('del')?.textContent).toBe('검증: 미정');
  });

  test('confirms the displayed target and digest separately', async () => {
    const { root, control, fetcher, view } = await setup(stale);
    fetcher.mockResolvedValueOnce(
      Response.json({ ok: true, item, revision, status: 'stale' })
    );
    for (const detail of [
      '예산 초과 해소',
      'a.js',
      'lines',
      'example',
      'abcdef0'
    ]) {
      expect(root.textContent).toContain(detail);
    }

    control('대상 사라짐 정리')?.click();
    expect(view.hasDraft()).toBe(true);
    expect(root.textContent).toContain('대상 사라짐으로 정리 (고침 생성 없음)');
    expect(fetcher).toHaveBeenCalledTimes(1);
    control('확정')?.click();

    await vi.waitFor(() =>
      expect(root.textContent).toContain('대상 사라짐 정리됨')
    );
    expect(fetcher.mock.calls[1][0]).toBe('/api/maintenance/decide');
    expect(JSON.parse(fetcher.mock.calls[1][1].body)).toEqual({
      item,
      revision,
      decision: 'stale',
      evidence: evidence.digest
    });
    expect(control('대상 사라짐 정리')).toBeUndefined();
  });

  test('discards stale confirmation when evidence changes at the same revision', async () => {
    const { control, fetcher, view, root } = await setup(stale);
    const changed = {
      ...evidence,
      digest: 'b'.repeat(64),
      result: 'target_absent'
    };
    fetcher.mockResolvedValueOnce(
      Response.json({
        state: 'ok',
        report: {
          ...supported,
          pending_approvals: [{ ...missing, stale_evidence: changed }]
        }
      })
    );
    control('대상 사라짐 정리')?.click();
    expect(view.hasDraft()).toBe(true);

    control('새로고침')?.click();

    await vi.waitFor(() => expect(root.textContent).toContain('대상 없음'));
    expect(view.hasDraft()).toBe(false);
    expect(control('확정')).toBeUndefined();
    expect(control('대상 사라짐 정리')).toBeTruthy();
  });

  test('allows approval after a delayed decline of the previous revision', async () => {
    const { root, control, fetcher } = await setup(supported);
    const delayed = delayedResponse();
    fetcher
      .mockReturnValueOnce(delayed.promise)
      .mockImplementation(async () => Response.json(next));
    control('거절')?.click();
    control('확정')?.click();
    control('새로고침')?.click();
    await vi.waitFor(() => expect(root.textContent).not.toContain('갱신 중'));

    delayed.resolve(
      Response.json({ ok: true, status: 'declined', item, revision })
    );
    await vi.waitFor(() => expect(control('승인')?.disabled).toBe(false));
    control('승인')?.click();
    control('확정')?.click();

    expect(root.textContent).not.toContain('거절됨');
    expect(
      fetcher.mock.calls
        .filter(([url]) => url.endsWith('/decide'))
        .map(([, init]) => JSON.parse(init.body).revision)
    ).toEqual([revision, updated.revision]);
  });
});

test('explains both budget cleanup outcomes before confirmation', async () => {
  const { root, control } = await setup({
    ...report,
    pending_approvals: [{ ...row, kind: '예산 정리' }]
  });

  control('승인')?.click();

  expect(root.textContent).toContain(
    '고침 생성 (상향은 배치, 설계 필요는 설계가 필요한 Bead 등록)'
  );
});
test('cancels without sending a decision', async () => {
  const { root, control, fetcher } = await setup();

  control('승인')?.click();
  expect(root.textContent).toContain('고침 생성·배치');
  control('취소')?.click();

  expect(fetcher).toHaveBeenCalledTimes(1);
});

test('feedback lifetime accepts a late session result without posting twice', async () => {
  const { root, control, fetcher } = await setup();
  const request = delayedResponse();
  fetcher.mockReturnValueOnce(request.promise);
  vi.useFakeTimers();

  control('보정 세션 열기')?.click();
  await vi.advanceTimersByTimeAsync(30000);
  const unknown = root.textContent;
  request.resolve(
    Response.json({
      ok: true,
      bead_id: 'dotfiles-late',
      bead_roots: { 'dotfiles-late': '/owner' }
    })
  );
  await vi.advanceTimersByTimeAsync(0);

  expect(unknown).toContain('확인하지 못');
  expect(root.textContent).toContain('dotfiles-late');
  expect(
    fetcher.mock.calls.filter(([url]) => url.endsWith('/open'))
  ).toHaveLength(1);
});

test('feedback lifetime conceals a raw session transport error', async () => {
  const { root, control, fetcher } = await setup();
  fetcher.mockRejectedValueOnce(new Error('private@example.com'));

  control('보정 세션 열기')?.click();
  await vi.waitFor(() =>
    expect(control('보정 세션 열기 다시 시도')).toBeTruthy()
  );

  expect(root.textContent).not.toContain('private@example.com');
  expect(root.textContent).toContain('확인하지 못');
});

test('feedback lifetime reconciles a disconnected decision from its exact report revision once', async () => {
  const { root, control, fetcher } = await setup();
  fetcher.mockRejectedValueOnce(new Error('network')).mockResolvedValueOnce(
    Response.json({
      state: 'ok',
      report,
      decisions: {
        [row.item]: { revision: row.revision, status: 'approved' }
      }
    })
  );

  control('승인')?.click();
  control('확정')?.click();
  await new Promise((resolve) => setTimeout(resolve, 0));

  expect(root.textContent).toContain('승인됨');
  expect(
    fetcher.mock.calls.filter(([url]) => url.endsWith('/decide'))
  ).toHaveLength(1);
  expect(
    fetcher.mock.calls.filter(([url]) => url.includes('/report'))
  ).toHaveLength(2);
});
test('keeps a confirmed item locked through an older report', async () => {
  const { root, control, fetcher } = await setup();
  fetcher.mockResolvedValueOnce(
    Response.json({ ok: true, status: 'approved', bead_id: 'dotfiles-x' })
  );
  control('승인')?.click();
  const confirm = control('확정');
  confirm?.click();
  confirm?.click();

  await vi.waitFor(() => expect(root.textContent).toContain('승인됨'));
  expect(control('승인')).toBeUndefined();
  expect(
    fetcher.mock.calls.filter(([url]) => url.endsWith('/decide'))
  ).toHaveLength(1);
});
test.each([
  [{ conflict: true, reason: '판본 변경' }, '충돌: 판본 변경', 3],
  [{ unknown: true }, '결과 확인 못 함', 3]
])('shows the unresolved result', async (result, message, count) => {
  const { root, control, fetcher } = await setup();
  fetcher.mockResolvedValueOnce(Response.json(result));

  control('거절')?.click();
  control('확정')?.click();

  await vi.waitFor(() => expect(root.textContent).toContain(message));
  expect(fetcher).toHaveBeenCalledTimes(Number(count));
});
test.each([
  ['보정 세션 열기', 'calibration'],
  ['예산 정리 세션 열기', 'budget-cleanup']
])('opens %s in its owner workspace after retry', async (label, kind) => {
  const { root, control, fetcher } = await setup();
  fetcher.mockResolvedValueOnce(Response.json({ error: '오류' }));
  control(label)?.click();
  await vi.waitFor(() => expect(root.textContent).toContain('오류'));
  fetcher.mockResolvedValueOnce(
    Response.json({
      ok: true,
      bead_id: 'dotfiles-x',
      bead_roots: { 'dotfiles-x': '/owner' }
    })
  );

  control(label + ' 다시 시도')?.click();
  expect(control(label)?.disabled).toBe(true);
  await vi.waitFor(() => expect(root.querySelector('a')).toBeTruthy());
  root.querySelector('a')?.click();

  await vi.waitFor(() =>
    expect(navigation.gotoIssue).toHaveBeenCalledWith('dotfiles-x')
  );
  expect(navigation.switchWorkspace).toHaveBeenCalledWith('/owner');
  expect(fetcher.mock.lastCall?.[1].body).toBe(JSON.stringify({ kind }));
});
test('distinguishes a zero count from missing measurements', async () => {
  const { root } = await setup();

  expect(root.textContent).toContain('단발 신호 0');
  expect(root.textContent).toContain('예산 초과 —건');
});
test('suspends periodic reads while hidden', async () => {
  vi.useFakeTimers();
  const { fetcher } = await setup();
  const visibility = vi
    .spyOn(document, 'visibilityState', 'get')
    .mockReturnValue('hidden');
  document.dispatchEvent(new Event('visibilitychange'));
  await vi.advanceTimersByTimeAsync(300000);
  expect(fetcher).toHaveBeenCalledTimes(1);
  visibility.mockReturnValue('visible');
  document.dispatchEvent(new Event('visibilitychange'));
  expect(fetcher).toHaveBeenCalledTimes(2);
});

test('shows first loading until the report arrives', async () => {
  const root = document.createElement('div');
  vi.stubGlobal(
    'fetch',
    vi.fn(() => new Promise(() => {}))
  );
  const view = createMaintenanceView(root, navigation);
  cleanup.add(view);

  view.load();

  expect(root.textContent).toContain('첫 보고 조회 중');
  expect(root.textContent).not.toContain('승인 대기');
});
test('retains the successful period while a refresh fails', async () => {
  const { root, control, fetcher } = await setup({
    ...report,
    since: '2026-11-05'
  });
  fetcher.mockRejectedValueOnce(new Error('timeout'));

  control('새로고침')?.click();

  await vi.waitFor(() => expect(root.textContent).toContain('timeout'));
  expect(root.textContent).toContain('2026-11-05');
  expect(control('재시도')).toBeTruthy();
});

test.each([
  ['timeout', '5분 실행 제한 초과'],
  ['command_failed', '명령 실패'],
  ['parse_failed', '보고 해석 실패'],
  ['unsupported_version', '지원하지 않는 보고 버전']
])('explains the %s report failure', async (reason, label) => {
  const { root, fetcher, control } = await setup();
  fetcher.mockResolvedValueOnce(
    Response.json({ state: 'error', error: { reason, message: '상세 오류' } })
  );

  control('새로고침')?.click();

  await vi.waitFor(() =>
    expect(root.textContent).toContain(label + ' · 상세 오류')
  );
});

test('displays the successful read in local time', async () => {
  const { root, fetcher, control } = await setup();
  const fetched_at = new Date(2026, 11, 5, 16, 7).toISOString();
  fetcher.mockResolvedValueOnce(
    Response.json({ state: 'ok', report, fetched_at })
  );

  control('새로고침')?.click();

  await vi.waitFor(() =>
    expect(root.textContent).toContain('2026-12-05 16:07')
  );
});

test('displays the report period bounds in local time', async () => {
  const since = new Date(2026, 10, 5, 3, 58).toISOString();
  const through = new Date(2026, 11, 5, 3, 58).toISOString();

  const { root } = await setup({ ...report, since, through });

  expect(root.textContent).toContain('2026-11-05 03:58 ~ 2026-12-05 03:58');
});

const correction_report = {
  ...report,
  learnings: { lines: 18, target: 15, rule_candidates: 0, last_tidy: null },
  candidates: { pending: 1, held: 0 },
  cleanup: { auto: 'off', interval_days: 7, next_due: null },
  memos: { example: { lines: 0, target: 10 } }
};

test('displays correction counts and the amount over target with cleanup off', async () => {
  const { root } = await setup(correction_report);

  expect(root.textContent).toContain('교정 기록');
  expect(root.textContent).toMatch(/공통 학습 18 \/\s+15줄/);
  expect(root.textContent).toContain('보류 0');
  expect(root.textContent).toContain('규칙 후보 0');
  expect(root.textContent).toContain(
    '목표보다 3줄 많습니다. 자동 정리가 꺼져 있습니다'
  );
  expect(root.textContent.match(/example · 0 \/ 10줄/g)).toHaveLength(1);
});

test('locks new writes for a legacy v1 report', async () => {
  const { root, control } = await setup({
    ...report,
    turn_checks: { '2026-12-08': { checked: 1, passed: 1, written: 1 } }
  });

  expect(control('지금 정리')?.disabled).toBe(true);
  expect(control('설정 저장')?.disabled).toBe(true);
  expect(root.textContent).not.toContain('공통 학습');
  expect(root.querySelector('details')).toBeNull();
  expect(root.textContent).toMatch(/2026-12-08 · 채점 1 · 통과 1 · 기록\s+1/);
});

test('renders measured zero and an empty memo list without inventing missing values', async () => {
  const { root, control } = await setup({
    ...report,
    learnings: { lines: 0, target: 15 },
    candidates: { held: 0 },
    memos: {}
  });

  expect(root.textContent).toMatch(/공통 학습 0 \/\s+15줄/);
  expect(root.textContent).toMatch(/스킬별 메모\s*없음/);
  expect(root.textContent).toContain('보류 0');
  expect(root.textContent).not.toContain('미처리');
  expect(root.textContent).not.toContain('마지막 정리 시각');
  expect(control('지금 정리')?.disabled).toBe(true);
});

test.each([
  [14, 'off'],
  [15, 'off'],
  [18, 'on']
])(
  'allows tidy at %s lines with automatic cleanup %s and omits the warning',
  async (lines, auto) => {
    const { root, control } = await setup({
      ...correction_report,
      learnings: { ...correction_report.learnings, lines },
      cleanup: {
        ...correction_report.cleanup,
        auto,
        next_due: '2026-12-09T12:00:00Z'
      }
    });

    expect(control('지금 정리')?.disabled).toBe(false);
    expect(root.textContent).not.toContain('목표보다');
    expect(root.textContent).toContain(
      auto === 'on' ? '저장된 상태 켜짐' : '저장된 상태 꺼짐'
    );
    expect(root.textContent).toContain('다음 정리 가능 시각 2026-12-09');
  }
);

test('shows all eight independent outcome counts alongside calibration', async () => {
  const { root, control } = await setup({
    ...correction_report,
    turn_checks: {
      '2026-12-08': {
        checked: 1,
        passed: 1,
        written: 1,
        global: 1,
        memo: 0,
        hold: 0,
        none: 0,
        session_captured: 1,
        rejected: 0,
        expired: 0,
        failed: 0
      }
    },
    judge_questions: [{ question: '교정인가?', samples: 2, accuracy: 1 }]
  });
  const details = root.querySelector('details');
  assert(details);
  details.querySelector('summary')?.click();

  expect(details.hasAttribute('open')).toBe(true);
  expect(
    Array.from(details.querySelectorAll('li'), (li) => li.textContent.trim())
  ).toEqual([
    '공통 학습 1',
    '스킬 메모 0',
    '보류 0',
    '해당 없음 0',
    '세션에서 직접 기록 1',
    '거절 0',
    '만료 0',
    '실패 0'
  ]);
  expect(root.textContent).toMatch(/표본 2 · 적중\s*1/);
  expect(control('보정 세션 열기')).toBeTruthy();
});

/**
 * @param {HTMLElement} root
 * @param {string} value
 */
function enterInterval(root, value) {
  const input = root.querySelector('input[type=number]');
  assert(input instanceof HTMLInputElement);
  input.value = value;
  input.dispatchEvent(new Event('input'));
}

/** Create a delayed fetch response. */
function delayedResponse() {
  /** @type {(value:Response)=>void} */
  let resolve = () => {};
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { resolve, promise };
}

/**
 * @param {HTMLElement} root
 * @param {string} name
 */
function getSwitch(root, name) {
  const input = root.querySelector(`input[role=switch][aria-label="${name}"]`);
  assert(input instanceof HTMLInputElement);
  return input;
}

test.each([
  ['on', 'on'],
  ['on', 'off'],
  ['off', 'on'],
  ['off', 'off']
])(
  'displays the independent saved switches %s/%s and uses them for correction warnings',
  async (scheduled, auto) => {
    const { root } = await setup(
      {
        ...correction_report,
        cleanup: {
          auto: 'off',
          interval_days: 15,
          next_due: '2026-12-21T09:00:00Z'
        }
      },
      { ...schedule, scheduled, auto }
    );

    expect(root.querySelectorAll('[role=switch]')).toHaveLength(2);
    expect(getSwitch(root, '정기 작업').checked).toBe(scheduled === 'on');
    expect(getSwitch(root, '자동 정리').checked).toBe(auto === 'on');
    expect(root.textContent.includes('목표보다')).toBe(auto === 'off');
    expect(root.textContent).not.toContain('다음 정리 가능 시각');
    expect(root.querySelector('input[type=number]')?.getAttribute('max')).toBe(
      '90'
    );
  }
);

test('preserves keyboard focus and saved values when cancelling a switch change', async () => {
  const { root, control, fetcher } = await setup(correction_report, schedule);
  const toggle = getSwitch(root, '정기 작업');
  toggle.focus();
  expect(toggle.type).toBe('checkbox');
  expect(toggle.tabIndex).toBe(0);

  toggle.click();
  expect(document.activeElement).toBe(toggle);
  expect(root.textContent).toContain('저장된 상태 켜짐');
  control('설정 저장')?.click();
  expect(document.activeElement).toBe(control('설정 저장 확정'));
  expect(root.textContent).toContain('정기 작업 켜짐 → 꺼짐');
  expect(root.textContent).not.toMatch(/자동 정리 꺼짐 →|주기 7일 →/);
  control('취소')?.click();

  expect(getSwitch(root, '정기 작업').checked).toBe(true);
  expect(document.activeElement).toBe(getSwitch(root, '정기 작업'));
  expect(
    fetcher.mock.calls.filter(([, init]) => init?.method === 'POST')
  ).toHaveLength(0);
});

test.each([
  ['정기 작업', { ...schedule, scheduled: 'off' }],
  ['자동 정리', { ...schedule, auto: 'on' }]
])(
  'saves only %s despite report failure, then displays the independently read values',
  async (name, settings) => {
    const { root, control, fetcher, readSchedule } = await setup(
      null,
      schedule
    );
    fetcher.mockResolvedValueOnce(
      Response.json({ ok: true, result: settings })
    );
    readSchedule.mockResolvedValueOnce(
      Response.json({ ...settings, interval_days: 23 })
    );
    getSwitch(root, name).click();
    control('설정 저장')?.click();
    const confirm = control('설정 저장 확정');

    confirm?.click();
    confirm?.click();
    await vi.waitFor(() =>
      expect(root.querySelector('input[type=number]')).toHaveProperty(
        'value',
        '23'
      )
    );

    const writes = fetcher.mock.calls.filter(
      ([, init]) => init?.method === 'POST'
    );
    expect(writes.map(([url, init]) => [url, JSON.parse(init.body)])).toEqual([
      ['/api/maintenance/schedule-settings', { original: schedule, settings }]
    ]);
  }
);

test('allows a schedule write during report loading and hides the old due time until a matching refresh', async () => {
  const initial = {
    ...correction_report,
    cleanup: { auto: 'on', interval_days: 7, next_due: '2026-12-19T09:00:00Z' }
  };
  const original = { ...schedule, auto: 'on' };
  const { root, control, fetcher, readSchedule } = await setup(
    initial,
    original
  );
  const slow = delayedResponse();
  const updated = delayedResponse();
  const settings = { ...original, interval_days: 14 };
  fetcher
    .mockReturnValueOnce(slow.promise)
    .mockResolvedValueOnce(Response.json({ ok: true, result: settings }))
    .mockReturnValueOnce(updated.promise);
  readSchedule
    .mockResolvedValueOnce(Response.json(original))
    .mockResolvedValueOnce(Response.json(settings));
  expect(root.textContent).toContain('다음 정리 가능 시각 2026-12-19');
  control('새로고침')?.click();
  await vi.waitFor(() => expect(readSchedule).toHaveBeenCalledTimes(2));
  enterInterval(root, '14');
  control('설정 저장')?.click();
  expect(root.textContent).toContain('주기 7일 → 14일');
  expect(root.textContent).not.toMatch(/자동 정리 켜짐 →|정기 작업 켜짐 →/);

  control('설정 저장 확정')?.click();
  await vi.waitFor(() => expect(readSchedule).toHaveBeenCalledTimes(3));
  slow.resolve(Response.json({ state: 'ok', report: initial }));
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(root.textContent).not.toContain('다음 정리 가능 시각');
  updated.resolve(
    Response.json({
      state: 'ok',
      report: {
        ...initial,
        cleanup: {
          auto: 'on',
          interval_days: 14,
          next_due: '2026-12-26T09:00:00Z'
        }
      }
    })
  );

  await vi.waitFor(() =>
    expect(root.textContent).toContain('다음 정리 가능 시각 2026-12-26')
  );
});

test.each(['stale', 'unknown', 'lost'])(
  'reconciles %s schedule writes without retry or fallback to a stale report',
  async (reason) => {
    const { root, control, fetcher, readSchedule } = await setup(
      correction_report,
      schedule
    );
    if (reason === 'lost') {
      fetcher.mockRejectedValueOnce(new Error('lost response'));
    } else {
      fetcher.mockResolvedValueOnce(
        Response.json(
          { ok: false, [reason]: true },
          { status: reason === 'stale' ? 409 : 502 }
        )
      );
    }
    readSchedule
      .mockResolvedValueOnce(Response.json({ ok: false }, { status: 502 }))
      .mockResolvedValueOnce(Response.json({ ...schedule, auto: 'on' }));
    getSwitch(root, '정기 작업').click();
    control('설정 저장')?.click();
    const confirm = control('설정 저장 확정');

    confirm?.click();
    await vi.waitFor(() => expect(readSchedule).toHaveBeenCalledTimes(2));
    expect(root.querySelector('[role=switch]')).toBeNull();
    expect(root.querySelector('input[type=number]')).toBeNull();
    expect(root.textContent).toContain(
      reason === 'stale' ? '충돌' : '저장 결과를 확인하지 못했습니다'
    );
    confirm?.click();
    control('설정 다시 읽기')?.click();

    await vi.waitFor(() =>
      expect(getSwitch(root, '자동 정리').checked).toBe(true)
    );
    expect(root.textContent).not.toContain('목표보다');
    expect(control('설정 저장 확정')).toBeUndefined();
    expect(
      fetcher.mock.calls.filter(([, init]) => init?.method === 'POST')
    ).toHaveLength(1);
  }
);

test('ignores delayed schedule reads and discards unconfirmed choices across tab re-entry', async () => {
  const { root, control, view, readSchedule } = await setup(
    correction_report,
    schedule
  );
  const previous = delayedResponse();
  readSchedule
    .mockReturnValueOnce(previous.promise)
    .mockResolvedValueOnce(Response.json({ ...schedule, auto: 'on' }));
  getSwitch(root, '정기 작업').click();
  control('설정 저장')?.click();
  document.dispatchEvent(new Event('visibilitychange'));

  view.pause();
  view.load();
  await vi.waitFor(() =>
    expect(getSwitch(root, '자동 정리').checked).toBe(true)
  );
  previous.resolve(Response.json(schedule));
  await new Promise((resolve) => setTimeout(resolve, 0));

  expect(getSwitch(root, '정기 작업').checked).toBe(true);
  expect(getSwitch(root, '자동 정리').checked).toBe(true);
  expect(control('설정 저장 확정')).toBeUndefined();
  expect(control('설정 저장')?.disabled).toBe(true);
});

test('retains only legacy cleanup controls when the installed provider lacks schedule support', async () => {
  const { root, control } = await setup(correction_report);

  expect(root.textContent).toContain('정기 작업');
  expect(control('설정 다시 읽기')).toBeTruthy();
  expect(root.querySelectorAll('[role=switch]')).toHaveLength(1);
  expect(getSwitch(root, '자동 정리').checked).toBe(false);
  expect(control('지금 정리')?.disabled).toBe(false);
});

test.each(['0', '91', '1.5', '', '7'])(
  'disables saving for an invalid or unchanged interval %s',
  async (value) => {
    const { root, control, fetcher } = await setup(correction_report);

    enterInterval(root, value);
    control('설정 저장')?.click();

    expect(control('설정 저장')?.disabled).toBe(true);
    expect(fetcher).toHaveBeenCalledTimes(1);
  }
);

test('cancels tidy and settings confirmation without posting', async () => {
  const { root, control, fetcher } = await setup(correction_report);

  control('지금 정리')?.click();
  expect(root.textContent).toMatch(/learnings\.md · 최근 조회\s*— · 현재 18줄/);
  control('취소')?.click();
  enterInterval(root, '21');
  control('설정 저장')?.click();
  control('취소')?.click();

  expect(control('정리 실행')).toBeUndefined();
  expect(control('설정 저장 확정')).toBeUndefined();
  expect(fetcher).toHaveBeenCalledTimes(1);
});

test('discards both the draft and confirmation on tab exit', async () => {
  const { root, control, fetcher, view } = await setup(correction_report);
  enterInterval(root, '21');
  control('설정 저장')?.click();

  view.pause();
  view.load();
  await vi.waitFor(() => expect(control('지금 정리')?.disabled).toBe(false));

  expect(control('설정 저장 확정')).toBeUndefined();
  const input = root.querySelector('input[type=number]');
  assert(input instanceof HTMLInputElement);
  expect(input.value).toBe('7');
  expect(fetcher.mock.calls.map(([url]) => url)).toEqual([
    '/api/maintenance/report',
    '/api/maintenance/report'
  ]);
});

test('polls without submitting a displayed confirmation', async () => {
  vi.useFakeTimers();
  const { control, fetcher } = await setup(correction_report);
  control('지금 정리')?.click();

  await vi.advanceTimersByTimeAsync(300_000);

  expect(control('정리 실행')).toBeTruthy();
  expect(fetcher.mock.calls.map(([url]) => url)).toEqual([
    '/api/maintenance/report',
    '/api/maintenance/report'
  ]);
});

test('confirms the displayed settings change and sends one write', async () => {
  const { root, control, fetcher } = await setup(correction_report);
  fetcher.mockResolvedValueOnce(
    Response.json({ ok: true, result: { auto: 'on', interval_days: 21 } })
  );
  const toggle = root.querySelector('input[type=checkbox]');
  assert(toggle instanceof HTMLInputElement);
  toggle.checked = true;
  toggle.dispatchEvent(new Event('change'));
  enterInterval(root, '21');
  control('설정 저장')?.click();
  expect(root.textContent).toContain('자동 정리 꺼짐 → 켜짐 · 주기 7일 → 21일');
  expect(fetcher).toHaveBeenCalledTimes(1);

  const confirm = control('설정 저장 확정');
  confirm?.click();
  confirm?.click();
  await vi.waitFor(() =>
    expect(root.textContent).toContain('설정 저장됨 · 켜짐 · 21일')
  );

  const posts = fetcher.mock.calls.filter(
    ([, init]) => init?.method === 'POST'
  );
  expect(posts.map(([url, init]) => [url, JSON.parse(init.body)])).toEqual([
    [
      '/api/maintenance/cleanup-settings',
      {
        auto: 'on',
        interval_days: 21,
        original: { auto: 'off', interval_days: 7 }
      }
    ]
  ]);
});

test.each([
  [
    3,
    1,
    1,
    1,
    '/Users/x/.local/state/agent-learning/archive/learnings-20261209T120000000000-abcd.md'
  ],
  [5, 0, 0, 0, null]
])(
  'keeps a confirmed tidy result and copy status across reports',
  async (after, merged, moved, rule_candidates, archive) => {
    const { root, control, fetcher } = await setup({
      ...correction_report,
      learnings: { ...correction_report.learnings, lines: 5 }
    });
    fetcher.mockResolvedValueOnce(
      Response.json({
        ok: true,
        result: { before: 5, after, merged, moved, rule_candidates, archive }
      })
    );
    control('지금 정리')?.click();

    control('정리 실행')?.click();
    await vi.waitFor(() => expect(control('지금 정리')?.disabled).toBe(false));
    control('새로고침')?.click();
    await vi.waitFor(() => expect(control('지금 정리')?.disabled).toBe(false));

    const status = Array.from(root.querySelectorAll('[role=status]')).find(
      (item) => item.textContent.includes('합침')
    );
    assert(status);
    expect(status.textContent.replace(/\s+/g, ' ')).toContain(
      `5줄 → ${after}줄 · 합침 ${merged} · 메모로 이동 ${moved} · 규칙 후보 ${rule_candidates}`
    );
    if (archive) {
      expect(status.querySelector('code')?.textContent).toBe(archive);
      expect(status.textContent).toContain(
        '정리 뒤 추가한 기록은 먼저 보존하세요.'
      );
    } else {
      expect(status.textContent).toContain('이번 실행에서 만든 복사본 없음');
    }
    const posts = fetcher.mock.calls.filter(
      ([, init]) => init?.method === 'POST'
    );
    expect(posts.map(([url, init]) => [url, JSON.parse(init.body)])).toEqual([
      ['/api/maintenance/tidy-learnings', { lines: 5, last_tidy: null }]
    ]);
  }
);

test.each(['lost', 'unknown', 'stale'])(
  'requires reconfirmation after a %s write result',
  async (reason) => {
    const { root, control, fetcher } = await setup(correction_report);
    const pending_report = delayedResponse();
    if (reason === 'lost') {
      fetcher.mockRejectedValueOnce(new Error('connection lost'));
    } else {
      fetcher.mockResolvedValueOnce(
        Response.json({ ok: false, [reason]: true })
      );
    }
    fetcher.mockReturnValueOnce(pending_report.promise);
    control('지금 정리')?.click();
    const confirm = control('정리 실행');

    confirm?.click();
    await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(3));
    expect(control('지금 정리')?.disabled).toBe(true);
    pending_report.resolve(
      Response.json({ state: 'ok', report: correction_report })
    );
    await vi.waitFor(() => expect(control('지금 정리')?.disabled).toBe(false));
    confirm?.click();
    control('지금 정리')?.click();

    expect(root.textContent).not.toContain('합침');
    expect(control('정리 실행')).toBeTruthy();
    expect(
      fetcher.mock.calls.filter(([, init]) => init?.method === 'POST')
    ).toHaveLength(1);
  }
);

test('ignores a delayed browser read after the post-write refresh', async () => {
  const { root, control, fetcher } = await setup(correction_report);
  const command = delayedResponse();
  const past_report = delayedResponse();
  const updated = {
    ...correction_report,
    learnings: {
      ...correction_report.learnings,
      lines: 16,
      last_tidy: '2026-12-09T12:00:00Z'
    }
  };
  fetcher
    .mockReturnValueOnce(command.promise)
    .mockReturnValueOnce(past_report.promise)
    .mockResolvedValueOnce(Response.json({ state: 'ok', report: updated }));
  control('지금 정리')?.click();
  control('정리 실행')?.click();
  control('새로고침')?.click();

  command.resolve(Response.json({ ok: false, unknown: true }));
  await vi.waitFor(() =>
    expect(root.textContent).toMatch(/공통 학습 16 \/\s+15줄/)
  );
  past_report.resolve(
    Response.json({ state: 'ok', report: correction_report })
  );
  await new Promise((resolve) => setTimeout(resolve, 0));

  expect(root.textContent).toMatch(/공통 학습 16 \/\s+15줄/);
});
