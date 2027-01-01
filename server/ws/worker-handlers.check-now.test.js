import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { removeTempDir } from '../../test/remove-temp-dir.js';
import {
  __registerWorkerAttachmentForTest,
  __resetWorkerAttachmentsForTest
} from '../worker/attach.js';
import { getWorkerRuntime } from '../worker/runtime.js';
import { setConnWorkspace } from './context.js';
import {
  __resetWorkerQueueForTest,
  handleWorkerExternalWait,
  handleWorkerExternalWaitTakeover
} from './worker-handlers.js';

vi.mock('../registry-watcher.js', async (importOriginal) => ({
  ...(await importOriginal()),
  getAvailableWorkspaces: () => [{ path: WS }]
}));
const WS = '/tmp/external-wait-workspace';
/** @type {string} */
let tmp_state;

beforeEach(() => {
  tmp_state = fs.mkdtempSync(path.join(os.tmpdir(), 'bdui-external-ops-'));
  vi.stubEnv('XDG_STATE_HOME', tmp_state);
  __resetWorkerQueueForTest();
});
afterEach(() => {
  __resetWorkerAttachmentsForTest();
  __resetWorkerQueueForTest();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  removeTempDir(tmp_state);
});

/**
 * @param {import('../../app/protocol.js').MessageType} type
 * @param {Record<string, any>} [patch]
 */
async function request(type, patch = {}) {
  const socket = /** @type {any} */ ({ send: vi.fn() });
  setConnWorkspace(socket, { root_dir: WS, db_path: '' });
  await handleWorkerExternalWait(socket, {
    id: 'action-1',
    type,
    payload: { root_dir: WS, wait_id: 'w-0123456789ab', ...patch }
  });
  return JSON.parse(socket.send.mock.calls.at(-1)[0]);
}

describe('external wait operations', () => {
  test('routes explicit owner checks separately from job observation', async () => {
    const runtime = getWorkerRuntime();
    vi.spyOn(runtime.externalWait, 'get').mockReturnValue(
      /** @type {any} */ ({ bead_id: 'A-1', stage: 'completing' })
    );
    const check = vi.spyOn(runtime.externalWait, 'check');
    const inspectExternalWaitOwner = vi.fn(async () => ({
      ok: true,
      reason: 'owner_dead'
    }));
    __registerWorkerAttachmentForTest(
      WS,
      /** @type {any} */ ({ scheduler: { inspectExternalWaitOwner } })
    );

    const reply = await request('external_wait_check', {
      bead_id: 'A-1',
      feedback_action: 'recheck',
      version: 7,
      tmux_target: '%999'
    });

    expect(reply.payload.reason).toBe('owner_dead');
    expect(check).not.toHaveBeenCalled();
    expect(inspectExternalWaitOwner).toHaveBeenCalledExactlyOnceWith(
      WS,
      'w-0123456789ab',
      { bead_id: 'A-1', action: 'recheck', version: 7 }
    );
  });

  test('rejects an owner action without a record version', async () => {
    const reply = await request('external_wait_check', {
      bead_id: 'A-1',
      feedback_action: 'focus'
    });

    expect(reply.error.code).toBe('bad_request');
  });
  test.each(
    /** @type {const} */ ([
      ['external_wait_check', 'check', undefined, '[지금 확인] 클릭'],
      ['external_wait_stop', 'stop', undefined, '[관찰 중단] 클릭'],
      [
        'external_wait_resume',
        'resume',
        'fork',
        '[Worker에 작업 재개 요청] 클릭'
      ],
      ['external_wait_resume', 'resume', 'fresh', '[새 세션으로] 클릭'],
      ['external_wait_resume', 'resume', 'session', '[이어하기] 클릭']
    ])
  )(
    'routes %s mode %s and records its consumer action',
    async (type, method, mode, summary) => {
      const runtime = getWorkerRuntime();
      vi.spyOn(runtime.externalWait, 'get').mockReturnValue(
        /** @type {any} */ ({ bead_id: 'A-1' })
      );
      const op = vi
        .spyOn(runtime.externalWait, method)
        .mockResolvedValue(/** @type {any} */ ({ ok: true }));
      const timeline = vi.spyOn(runtime.queueStore, 'recordTimelineEvent');

      const reply = await request(type, mode ? { mode } : {});

      expect(op).toHaveBeenCalledWith(
        WS,
        'w-0123456789ab',
        ...(mode ? [mode] : [])
      );
      expect(reply.ok).toBe(true);
      expect(reply.payload.queue.external_waits).toEqual([]);
      expect(timeline).toHaveBeenCalledWith(
        WS,
        expect.objectContaining({
          bead_id: 'A-1',
          kind: 'user_action',
          summary
        })
      );
    }
  );

  test('records a completing stop as the release click', async () => {
    const runtime = getWorkerRuntime();
    vi.spyOn(runtime.externalWait, 'get').mockReturnValue(
      /** @type {any} */ ({ bead_id: 'A-1', stage: 'completing' })
    );
    vi.spyOn(runtime.externalWait, 'stop').mockResolvedValue(
      /** @type {any} */ ({ ok: true })
    );
    const timeline = vi.spyOn(runtime.queueStore, 'recordTimelineEvent');

    await request('external_wait_stop');

    expect(timeline).toHaveBeenCalledWith(
      WS,
      expect.objectContaining({ summary: '[대기 해제] 클릭' })
    );
  });

  test('replies with the session resume outcome and the queue', async () => {
    const runtime = getWorkerRuntime();
    vi.spyOn(runtime.externalWait, 'get').mockReturnValue(
      /** @type {any} */ ({ bead_id: 'A-1', stage: 'completing' })
    );
    const outcome = {
      ok: /** @type {const} */ (true),
      mode: /** @type {const} */ ('session'),
      session: /** @type {const} */ ('not_launched'),
      reason: 'owner_alive',
      command: "claude --resume 'user-session'",
      owner_tmux: 'main:1.0',
      tmux_session: null,
      tmux_window: null,
      pane_id: null,
      bridge_active: false
    };
    vi.spyOn(runtime.externalWait, 'resume').mockResolvedValue(outcome);

    const reply = await request('external_wait_resume', { mode: 'session' });

    expect(reply.payload).toEqual({
      ...outcome,
      queue: expect.objectContaining({ external_waits: [] })
    });
  });

  test('returns the service failure as a protocol error', async () => {
    vi.spyOn(getWorkerRuntime().externalWait, 'check').mockResolvedValue({
      ok: false,
      status: 409,
      error: 'invalid_stage'
    });

    const reply = await request('external_wait_check');

    expect(reply).toMatchObject({
      ok: false,
      error: { code: 'invalid_stage' }
    });
  });

  test.each([
    { root_dir: '' },
    { root_dir: '/unregistered' },
    { wait_id: '' },
    { wait_id: 'bad' }
  ])('rejects invalid coordinates %j', async (patch) => {
    const check = vi.spyOn(getWorkerRuntime().externalWait, 'check');

    const reply = await request('external_wait_check', patch);

    expect(reply).toMatchObject({ ok: false, error: { code: 'bad_request' } });
    expect(check).not.toHaveBeenCalled();
  });

  test('rejects an unsupported resume mode', async () => {
    const resume = vi.spyOn(getWorkerRuntime().externalWait, 'resume');

    const reply = await request('external_wait_resume', { mode: 'auto' });

    expect(reply.error.code).toBe('bad_request');
    expect(resume).not.toHaveBeenCalled();
  });
});

describe('external wait takeover (UI-qbgj §3.4)', () => {
  /**
   * @param {Record<string, any>} [patch]
   */
  async function takeover(patch = {}) {
    const socket = /** @type {any} */ ({ send: vi.fn() });
    setConnWorkspace(socket, { root_dir: WS, db_path: '' });
    await handleWorkerExternalWaitTakeover(socket, {
      id: 'action-2',
      type: 'external_wait_takeover',
      payload: {
        root_dir: WS,
        wait_id: 'w-0123456789ab',
        cpus: 16,
        mem_gb: 64,
        ...patch
      }
    });
    return JSON.parse(socket.send.mock.calls.at(-1)[0]);
  }

  test('routes the resources to the service and records the click', async () => {
    const runtime = getWorkerRuntime();
    const op = vi.spyOn(runtime.externalWait, 'takeover').mockResolvedValue(
      /** @type {any} */ ({
        bead_id: 'A-1',
        jobs: [
          {
            adapter: 'sjob_local',
            ssh_host: 'wallace',
            local_id: 'L003',
            cpus: 16,
            mem_gb: 64,
            takeover_from: { job_id: '249043' }
          }
        ]
      })
    );
    const timeline = vi.spyOn(runtime.queueStore, 'recordTimelineEvent');

    const reply = await takeover();

    expect(op).toHaveBeenCalledExactlyOnceWith(WS, 'w-0123456789ab', {
      cpus: 16,
      mem_gb: 64
    });
    expect(reply.ok).toBe(true);
    expect(timeline).toHaveBeenCalledExactlyOnceWith(
      WS,
      expect.objectContaining({
        bead_id: 'A-1',
        kind: 'user_action',
        summary:
          '[▶ 바로 실행] 클릭 · Slurm 249043 → wallace:L003 (16 CPU · 64G)'
      })
    );
  });

  test('replies with the refusal sentence and records nothing', async () => {
    const runtime = getWorkerRuntime();
    vi.spyOn(runtime.externalWait, 'takeover').mockResolvedValue({
      ok: false,
      status: 409,
      error: 'not_owner',
      message: '다른 사용자의 Slurm 작업이라 바로 실행할 수 없습니다'
    });
    const timeline = vi.spyOn(runtime.queueStore, 'recordTimelineEvent');

    const reply = await takeover();

    expect(reply).toMatchObject({
      ok: false,
      error: {
        code: 'not_owner',
        message: '다른 사용자의 Slurm 작업이라 바로 실행할 수 없습니다'
      }
    });
    expect(timeline).not.toHaveBeenCalled();
  });

  test.each([
    { cpus: 0 },
    { cpus: 2.5 },
    { mem_gb: '64' },
    { mem_gb: undefined },
    { wait_id: 'bad' }
  ])('rejects the payload patch %j', async (patch) => {
    const op = vi.spyOn(getWorkerRuntime().externalWait, 'takeover');

    const reply = await takeover(patch);

    expect(reply).toMatchObject({ ok: false, error: { code: 'bad_request' } });
    expect(op).not.toHaveBeenCalled();
  });
});
