/**
 * The parked tile's `worker-resolve-in-session` exit and retired queue operations.
 *
 * The scheduler side is mocked — this file owns the ws contract: the payload
 * guard, the reply shape, the readback the reply carries, and the fanout that
 * gives every other subscriber the same one.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { removeTempDir } from '../../test/remove-temp-dir.js';
import { createKeyedFrameNormalizer } from './keyed-frames-fixture.js';

vi.mock('../registry-watcher.js', async (importOriginal) => {
  const actual = /** @type {any} */ (await importOriginal());
  return {
    ...actual,
    getAvailableWorkspaces: () => [{ path: WS }]
  };
});

vi.mock('../worker/attach.js', () => ({
  // Keep unrelated wait rows out of the parked-tile contract.
  workerWaitState: () => ({ wait_reasons: [], external_waits: [] }),
  workerLaunchFeedback: () => undefined,
  retryWorkerBeadNow: async () => ({ ok: false, reason: 'other_operation' }),
  // Nobody acts on a halt from an issue thread here.
  besideHaltActions: (
    /** @type {string} */ _workspace,
    /** @type {string} */ _bead_id,
    /** @type {() => Promise<any>} */ work
  ) => work(),
  checkWorkerQueueAdmission: () => Promise.resolve({ ok: true }),
  discardWorkerBead: () => Promise.resolve({ ok: true }),
  dismissWorkerRepoOperation: () => Promise.resolve({ ok: true }),
  enqueueWorkerManualMerge: () =>
    Promise.resolve({ ok: false, conflict: false, reason: 'no_attachment' }),
  enrollWorkerMergeCandidates: () => ({ applied: false, conflict: false }),
  kickWorkerMergeQueue: () => Promise.resolve(),
  observeWorkerPrs: () => Promise.resolve(),
  pauseWorkerAttempt: () => Promise.resolve({ ok: true }),
  readBeadTimeline: () => [],
  reconcileWorkerRepoOperations: () => Promise.resolve(),
  refreshWorkerExternalPrs: () => Promise.resolve(false),
  resumeWorkerAttempt: vi.fn(() => Promise.resolve({ ok: true })),
  forceWorker: vi.fn(() =>
    Promise.resolve({
      ok: true,
      outcome: 'applied',
      line: '답하지 않은 질문으로 돌아갔습니다',
      steps: [{ step: 'returned_to_question', result: 'ok' }],
      failure: null,
      waiting_for: null
    })
  ),
  reviseApproveWorkerBead: () => Promise.resolve({ ok: true }),
  reviseFixWorkerBead: () => Promise.resolve({ ok: true }),
  startWorkerRepoOperationRun: () => Promise.resolve({ ok: true }),
  workerRepoId: () => null,
  // No session owns these beads (UI-68r5 §3.4).
  workerSessionOwnerRefusal: () => Promise.resolve(null),
  stopWorkerReviewSessionProcess: () => Promise.resolve(true),
  tickWorkerQueue: () => Promise.resolve(),
  workerMergeEffectInFlight: () => false,
  workerMergeQueueState: () => ({ active: null, failures: {} }),
  workerSlots: () => null,
  workerWorktreeExists: () => false
}));

const { setConnWorkspace } = await import('./context.js');
const { getWorkerRuntime } = await import('../worker/runtime.js');
const { forceWorker, resumeWorkerAttempt } =
  await import('../worker/attach.js');
const handlers = await import('./worker-handlers.js');
const { summarizeQueue } = await import('./queue-summary.js');

const WS = '/tmp/example/queue-hold-ws';

/** @type {string} */
let tmp_state;
/** @type {any} */
let original_direction_inquiry;
/** @type {any[]} */
let inquiry_calls;

/**
 * @returns {any}
 */
function fakeSocket() {
  const normalize = createKeyedFrameNormalizer();
  /** @type {any} */
  const sock = {
    sent: /** @type {string[]} */ ([]),
    readyState: 1,
    OPEN: 1,
    /** @param {string} msg */
    send(msg) {
      sock.sent.push(normalize(String(msg)));
    }
  };
  return sock;
}

/**
 * @param {(ws: any, req: any) => unknown} run
 * @param {string} type
 * @param {Record<string, unknown>} payload
 */
async function dispatch(run, type, payload) {
  const sock = fakeSocket();
  setConnWorkspace(sock, { root_dir: WS, db_path: '' });
  await run(sock, { id: 'r1', type, payload });
  await new Promise((resolve) => setTimeout(resolve, 0));
  return {
    sock,
    reply: JSON.parse(/** @type {string[]} */ (sock.sent).at(-1) || 'null')
  };
}

test('removes the retired queue operation handlers and routes', () => {
  const connection = fs.readFileSync(
    new URL('./connection.js', import.meta.url),
    'utf8'
  );

  expect(handlers).not.toHaveProperty('handleWorkerQueueHoldResume');
  expect(handlers).not.toHaveProperty('handleWorkerQueueHoldRetryNow');
  expect(connection).not.toMatch(/worker-queue-hold-(?:resume|retry-now)/);
});

beforeEach(() => {
  tmp_state = fs.mkdtempSync(path.join(os.tmpdir(), 'bdui-queue-hold-'));
  process.env.XDG_STATE_HOME = tmp_state;
  handlers.__resetWorkerQueueForTest();
  vi.mocked(resumeWorkerAttempt).mockClear();
  inquiry_calls = [];
  original_direction_inquiry = getWorkerRuntime().directionInquiry;
  getWorkerRuntime().directionInquiry = {
    ...original_direction_inquiry,
    /** @param {any} input */
    launchForClick: async (input) => {
      inquiry_calls.push(input);
      return {
        launched: false,
        session: 'already_running',
        reason: null,
        mode: 'fork',
        fallback_reason: null,
        session_id: 'sid',
        command: "claude --resume 'sid' --fork-session",
        bridge_active: true,
        tmux_session: 'bdui-inquiry',
        tmux_window: 'UI-1'
      };
    }
  };
  getWorkerRuntime().queueStore.place(WS, {
    expected_revision: getWorkerRuntime().queueStore.snapshot(WS).revision,
    bead_id: 'UI-1'
  });
});

afterEach(() => {
  delete process.env.XDG_STATE_HOME;
  getWorkerRuntime().directionInquiry = original_direction_inquiry;
  handlers.__resetWorkerQueueForTest();
  try {
    removeTempDir(tmp_state);
  } catch {
    /* ignore */
  }
});

test('late delivery never forces a resume after a refused check', async () => {
  const store = getWorkerRuntime().queueStore;
  const attempt_id = 'check';
  store.appendAttempt(WS, {
    expected_revision: store.snapshot(WS).revision,
    attempt: {
      attempt_id,
      bead_id: 'UI-1',
      status: 'retry_wait',
      retry: {
        cause: 'network',
        next_at: null,
        origin_attempt_id: attempt_id,
        attempts: 1,
        max: 3
      },
      late_delivery: {
        kind: 'push',
        target: null,
        state: 'check',
        origin_attempt_id: attempt_id,
        attempts: 1,
        at: 5,
        reason: 'remote_unknown',
        notified: true
      }
    }
  });
  vi.mocked(forceWorker).mockClear();

  const { reply } = await dispatch(
    handlers.handleWorkerAttemptRetryNow,
    'worker-attempt-retry-now',
    { bead_id: 'UI-1' }
  );

  expect(forceWorker).not.toHaveBeenCalled();
  expect(reply.payload).toMatchObject({
    retried: false,
    reason: 'other_operation'
  });
});

test.each([1, 2])(
  'late delivery projects only the live schedule of rung %i',
  (attempts) => {
    const retry = {
      attempts: 1,
      origin_attempt_id: 'a',
      max: 3,
      next_at: 1,
      cause: 'network'
    };
    const attempt = {
      attempt_id: 'a',
      bead_id: 'B',
      status: 'retry_wait',
      retry
    };
    const lineages = [
      {
        ...retry,
        bead_id: 'B',
        attempts,
        next_at: 5000,
        deferred_reason: 'provider_gate'
      }
    ];

    const result = summarizeQueue(
      /** @type {any} */ ({ attempts: { a: attempt }, lineages })
    );

    expect(result.attempts.a.retry.next_at).toBe(attempts === 1 ? 5000 : null);
    expect(result.attempts.a.retry.deferred_reason).toBe(
      attempts === 1 ? 'provider_gate' : undefined
    );
    expect(retry.next_at).toBe(1);
  }
);

describe('parked tile resolution (UI-gjp2 §3.3)', () => {
  test('routes a stalled recovery click to its inquiry pane', async () => {
    const store = getWorkerRuntime().queueStore;
    store.appendAttempt(WS, {
      expected_revision: store.snapshot(WS).revision,
      attempt: {
        attempt_id: 'recovery',
        bead_id: 'UI-1',
        status: 'waiting',
        repo: '/repo',
        cause_detail: {
          recovery: {
            reason: 'authority',
            classification: 'session_recovery_wait'
          }
        }
      }
    });

    const { reply } = await dispatch(
      handlers.handleWorkerResolveInSession,
      'worker-resolve-in-session',
      { bead_id: 'UI-1', expected_revision: store.snapshot(WS).revision }
    );

    expect(inquiry_calls).toEqual([
      expect.objectContaining({
        awaiting_user: null,
        recovery: {
          reason: 'authority',
          classification: 'session_recovery_wait'
        }
      })
    ]);
    expect(reply.payload.session).toBe('already_running');
  });

  test('routes provider recovery resume requests to the existing attempt flow', async () => {
    const store = getWorkerRuntime().queueStore;
    store.appendAttempt(WS, {
      expected_revision: store.snapshot(WS).revision,
      attempt: {
        attempt_id: 'recovery',
        bead_id: 'UI-1',
        status: 'waiting',
        repo: '/repo',
        cause_detail: { recovery: { reason: 'provider' } }
      }
    });

    const { reply } = await dispatch(
      handlers.handleWorkerAttemptResume,
      'worker-attempt-resume',
      {
        attempt_id: 'recovery',
        expected_revision: store.snapshot(WS).revision,
        continuation: 'prior_attempt',
        instructions: '  이어서 진행  '
      }
    );

    expect(resumeWorkerAttempt).toHaveBeenCalledExactlyOnceWith(
      WS,
      'recovery',
      {
        continuation: 'prior_attempt',
        decision_token: undefined,
        instructions: '이어서 진행',
        exec_override: undefined
      }
    );
    expect(reply.payload).toMatchObject({ resumed: true, reason: null });
    expect(inquiry_calls).toEqual([]);
  });

  /**
   * @param {string} reason
   * @param {Record<string, any>} [payload]
   * @param {Record<string, any>} [patch]
   */
  async function resumeWait(reason, payload = {}, patch = {}) {
    const store = getWorkerRuntime().queueStore;
    store.appendAttempt(WS, {
      expected_revision: store.snapshot(WS).revision,
      attempt: /** @type {any} */ ({
        attempt_id: 'recovery',
        bead_id: 'UI-1',
        status: 'waiting',
        repo: '/repo',
        cause_detail: { recovery: { reason } },
        ...patch
      })
    });
    const { reply } = await dispatch(
      handlers.handleWorkerAttemptResume,
      'worker-attempt-resume',
      {
        attempt_id: 'recovery',
        expected_revision: store.snapshot(WS).revision,
        ...payload
      }
    );
    return reply;
  }

  test.each([
    'authority',
    'credential',
    'no_progress',
    'verification',
    'reconcile',
    'unclassified'
  ])('resumes the Worker on a person click for %s recovery', async (reason) => {
    const reply = await resumeWait(reason);

    expect(resumeWorkerAttempt).toHaveBeenCalledOnce();
    expect(reply.payload).toMatchObject({ resumed: true, reason: null });
  });

  test.each([
    ['prerequisite', {}, 'recovery_requires_inquiry'],
    ['unknown', {}, 'recovery_requires_inquiry'],
    [
      'prerequisite',
      {
        cause_detail: {
          recovery: { reason: 'prerequisite' },
          blockers: [{ id: 'UI-2' }]
        }
      },
      'prerequisite_unmet'
    ],
    [
      'authority',
      { worker_decision: { outcome: { action: 'ask' } } },
      'recovery_requires_inquiry'
    ],
    [
      'authority',
      {
        cause_detail: {
          recovery: { reason: 'authority' },
          conversation: { ended_by: 'hold' }
        }
      },
      'recovery_requires_inquiry'
    ]
  ])(
    'refuses a resume made on a seen stop of %s recovery with %o',
    async (reason, patch, refusal) => {
      const forced = vi.mocked(forceWorker).mock.calls.length;

      const reply = await resumeWait(reason, { stop_id: 'recovery' }, patch);

      expect(reply.payload).toMatchObject({ resumed: false, reason: refusal });
      expect(vi.mocked(forceWorker).mock.calls).toHaveLength(forced);
      expect(resumeWorkerAttempt).not.toHaveBeenCalled();
    }
  );

  test.each([
    ['prerequisite', {}],
    ['unknown', {}],
    ['authority', { worker_decision: { outcome: { action: 'ask' } } }]
  ])(
    'takes a plain resume of a %s recovery with %o back to its question',
    async (reason, patch) => {
      const reply = await resumeWait(reason, {}, patch);

      expect(vi.mocked(forceWorker).mock.calls.at(-1)?.[1]).toMatchObject({
        target: { kind: 'attempt', attempt_id: 'recovery' },
        action: 'resume'
      });
      expect(reply.payload).toMatchObject({
        resumed: true,
        reason: null,
        force: { line: '답하지 않은 질문으로 돌아갔습니다' }
      });
      expect(resumeWorkerAttempt).not.toHaveBeenCalled();
    }
  );

  test('passes the stop and the permission as written apart from instructions', async () => {
    await resumeWait('authority', {
      stop_id: 'recovery',
      grant: '  push 해도 된다\n한 번만  ',
      instructions: '검사부터'
    });

    expect(resumeWorkerAttempt).toHaveBeenCalledExactlyOnceWith(
      WS,
      'recovery',
      {
        stop_id: 'recovery',
        grant: '  push 해도 된다\n한 번만  ',
        instructions: '검사부터'
      }
    );
  });

  test.each([
    ['a permission without its stop', { grant: 'push' }],
    ['a blank permission', { stop_id: 'recovery', grant: '  ' }],
    ['a long permission', { stop_id: 'recovery', grant: 'x'.repeat(4001) }],
    [
      'a permission long only by its blanks',
      { stop_id: 'recovery', grant: 'x' + ' '.repeat(4000) }
    ],
    ['a permission that is no text', { stop_id: 'recovery', grant: 1 }],
    ['a stop that is no text', { stop_id: 1 }],
    ['an empty stop', { stop_id: '' }]
  ])('rejects %s', async (_label, payload) => {
    const reply = await resumeWait('authority', payload);

    expect(reply).toMatchObject({ ok: false, error: { code: 'bad_request' } });
    expect(resumeWorkerAttempt).not.toHaveBeenCalled();
  });

  test.each([
    [{ pending: 'slot_wait' }, { reason: null, pending: 'slot_wait' }],
    [{ pending: 'delivery' }, { reason: null, pending: 'delivery' }],
    [
      { pending: 'delivery', reason: 'resume_reserved' },
      { reason: 'resume_reserved', pending: 'delivery' }
    ]
  ])('answers a reserved resume %o as resumed', async (result, expected) => {
    vi.mocked(resumeWorkerAttempt).mockResolvedValueOnce(
      /** @type {any} */ ({ ok: true, ...result })
    );

    const reply = await resumeWait('authority');

    expect(reply.payload).toMatchObject({ resumed: true, ...expected });
  });

  test('reports the refusal of a changed stop', async () => {
    vi.mocked(resumeWorkerAttempt).mockResolvedValueOnce({
      ok: false,
      reason: 'stop_changed'
    });

    const forced = vi.mocked(forceWorker).mock.calls.length;
    const reply = await resumeWait('authority', { stop_id: 'earlier' });

    expect(vi.mocked(forceWorker).mock.calls).toHaveLength(forced);
    expect(reply.payload).toMatchObject({
      resumed: false,
      reason: 'stop_changed'
    });
  });

  test('projects what a person may continue onto the attempt summary', () => {
    const stop = (/** @type {string} */ reason) => ({
      attempt_id: reason,
      bead_id: 'UI-' + reason,
      status: 'waiting',
      cause_detail: { recovery: { reason } }
    });

    const { attempts } = summarizeQueue({
      attempts: { authority: stop('authority'), provider: stop('provider') }
    });

    expect(attempts.authority.human_resume).toEqual({
      stop_id: 'authority',
      reason: 'authority',
      window: 'closed',
      grant: true
    });
    expect(attempts.provider.human_resume).toBeNull();
  });
  test('routes the parked tile click to worker-resolve-in-session', async () => {
    const store = getWorkerRuntime().queueStore;
    store.appendAttempt(WS, {
      expected_revision: store.snapshot(WS).revision,
      attempt: {
        attempt_id: 'att-1',
        bead_id: 'UI-1',
        status: 'parked',
        repo: '/repo',
        cause_detail: {
          awaiting_user: 'impl_review_conflict:design',
          summary: '설계 충돌'
        }
      }
    });

    const { reply } = await dispatch(
      handlers.handleWorkerResolveInSession,
      'worker-resolve-in-session',
      {
        bead_id: 'UI-1',
        expected_revision: store.snapshot(WS).revision
      }
    );

    expect(inquiry_calls).toEqual([
      {
        workspace: WS,
        bead_id: 'UI-1',
        attempt_id: 'att-1',
        repo: '/repo',
        awaiting_user: 'impl_review_conflict:design'
      }
    ]);
    expect(reply.payload).toMatchObject({
      session: 'already_running',
      tmux_window: 'UI-1'
    });
  });
});
