import { expect, test, vi } from 'vitest';
import { createLaunchRequests } from './launch-feedback.js';

const root = '/one';
const waiting = { root_dir: root, queue: [{ bead_id: 'B' }], attempts: {} };
/** @param {string} feedback_id
 * @param {string} stage */
function frame(feedback_id, stage) {
  return {
    ...waiting,
    launch_feedback: { B: { operation: 'start', feedback_id, stage } }
  };
}
/** @param {ReturnType<typeof createLaunchRequests>} requests
 * @param {Record<string,any>} queue */
function notice(requests, queue) {
  const model = /** @type {any} */ ({
    queue: [{ root_dir: root, id: 'B' }],
    running: []
  });
  requests.decorate(model, [queue]);
  return model.queue[0].launch;
}

test('feedback lifetime retires a hidden preparation when the row is removed and re-added', async () => {
  const requests = createLaunchRequests();
  const send = vi.fn().mockResolvedValue({ ok: true });
  await requests.run(root, 'B', 'start', send);

  requests.snapshot(root, frame(send.mock.calls[0][0], 'install'));
  requests.snapshot(root, { ...waiting, queue: [] });
  requests.snapshot(root, waiting);
  const current = notice(requests, waiting);
  requests.clear();

  expect(current).toBeUndefined();
});

test('feedback lifetime retains the duplicate guard when a wait precedes its acknowledgment', async () => {
  const requests = createLaunchRequests();
  /** @type {(value:unknown)=>void} */
  let finish = () => {};
  const reply = new Promise((resolve) => {
    finish = resolve;
  });
  const send = vi.fn().mockReturnValue(reply);
  const first = requests.run(root, 'B', 'start', send);

  const queue = frame(send.mock.calls[0][0], 'waiting');
  requests.snapshot(root, queue);
  const early = notice(requests, queue);
  const duplicate = requests.run(root, 'B', 'start', send);
  finish({ ok: true });
  await Promise.all([first, duplicate]);
  const late = notice(requests, queue);
  requests.clear();

  expect(send).toHaveBeenCalledTimes(1);
  expect(late).toEqual(early);
});

test.each([
  [
    'the scheduler turned a start away',
    'start',
    async () => ({ ok: false, reason: 'not_waiting' }),
    { label: '시작 거절', detail: '더 이상 대기열에 없습니다' }
  ],
  [
    'the request never reached the server',
    'start',
    async () => {
      throw Object.assign(new Error('forbidden'), { code: 'forbidden' });
    },
    { label: '시작 거절', detail: '연결과 실행 권한을 확인하세요' }
  ],
  [
    'a forced retry really failed',
    'retry',
    async () => ({
      retried: false,
      reason: 'bd_read_failed',
      force: {
        outcome: 'failed',
        line: '실패 · resume:attempt B-1 · bd_read_failed'
      }
    }),
    {
      label: '재시도 못 함',
      detail: '실패 · resume:attempt B-1 · bd_read_failed'
    }
  ]
])('names what happened when %s', async (_name, operation, send, shown) => {
  const requests = createLaunchRequests();

  await requests.run(root, 'B', /** @type {'start'} */ (operation), send);
  const current = notice(requests, waiting);
  requests.clear();

  expect(current).toMatchObject(shown);
});

test('shows how the forced start ended although the ordinary wait was drawn first', async () => {
  const requests = createLaunchRequests();
  /** @type {(value:unknown)=>void} */
  let finish = () => {};
  const send = vi.fn().mockReturnValue(
    new Promise((resolve) => {
      finish = resolve;
    })
  );
  const pressed = requests.run(root, 'B', 'start', send);
  const queue = frame(send.mock.calls[0][0], 'waiting');
  requests.snapshot(root, queue);

  finish({ ok: false, force: { line: '실패 · start:bead B · bead_closed' } });
  await pressed;
  requests.snapshot(root, queue);
  const shown = notice(requests, queue);
  requests.snapshot(root, { ...waiting, queue: [] });
  const gone = notice(requests, { ...waiting, queue: [] });
  requests.clear();

  expect(shown).toEqual({
    label: '시작 못 함',
    detail: '실패 · start:bead B · bead_closed',
    busy: false
  });
  expect(gone).toBeUndefined();
});

test('feedback lifetime replaces a local refusal with a new preparation from another tab', async () => {
  const requests = createLaunchRequests();
  await requests.run(root, 'B', 'start', async () => ({
    ok: false,
    reason: 'not_waiting'
  }));
  const queue = frame('other', 'install');

  requests.snapshot(root, queue);

  expect(notice(requests, queue).detail).toContain('설치 준비');
});

test.each([
  [undefined, '설치 준비 중'],
  [{ state: 'waiting' }, '설치 대기 중'],
  [{ state: 'waiting', reason: 'later' }, '설치 대기 중'],
  [
    { state: 'waiting', reason: 'repo_limit' },
    '설치 대기 · 저장소 검증 한도에 도달'
  ],
  [{ state: 'waiting', reason: 'capacity' }, '설치 대기 · 기기 검증 자리 부족'],
  [
    { state: 'waiting', reason: 'reserved' },
    '설치 대기 · Worker 전용 자리만 남음'
  ],
  [
    { state: 'waiting', reason: 'cpu_delay' },
    '설치 대기 · CPU 여유 부족 · 서버 응답 지연'
  ],
  [{ state: 'waiting', reason: 'critical_memory' }, '설치 대기 · 메모리 압박'],
  [
    { state: 'waiting', reason: 'sampling' },
    '설치 대기 · 기기 부하 회복 확인 중'
  ],
  [{ state: 'running' }, '의존성 설치 중']
])('tells an installation observed as %j apart', (install, detail) => {
  const requests = createLaunchRequests();
  const queue = frame('one', 'install');
  Object.assign(queue.launch_feedback.B, { install });

  const shown = notice(requests, queue);

  expect(shown).toEqual({ label: '시작 요청 접수', detail, busy: true });
});

test('says another owner is at work while a start waits for it', () => {
  const requests = createLaunchRequests();
  const queue = {
    ...waiting,
    launch_feedback: {
      B: {
        operation: 'start',
        feedback_id: 'first',
        stage: 'waiting',
        reason: 'not_ready:in_progress'
      }
    }
  };

  const shown = notice(requests, queue);

  expect(shown).toEqual({
    label: '시작 대기',
    detail: '다른 담당이 진행 중',
    busy: false
  });
});
