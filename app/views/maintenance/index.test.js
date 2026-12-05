import { afterEach, expect, test, vi } from 'vitest';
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
/** @param {any} [data] */
async function setup(data = report) {
  const root = document.createElement('div');
  const fetcher = vi
    .fn()
    .mockImplementation(async () =>
      Response.json({ state: 'ok', report: data })
    );
  vi.stubGlobal('fetch', fetcher);
  const view = createMaintenanceView(root, navigation);
  view.load();
  cleanup.add(view);
  await vi.waitFor(() => expect(root.textContent).toContain('승인 대기'));
  /** @param {string} label */
  function control(label) {
    return Array.from(root.querySelectorAll('button')).find(
      (b) => b.textContent.trim() === label
    );
  }
  return { root, fetcher, control, view };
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
  [{ unknown: true }, '결과 확인 못 함', 2]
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
