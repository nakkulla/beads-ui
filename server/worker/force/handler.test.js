import fs from 'node:fs';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { beadTimelinePath } from '../state-paths.js';
import {
  CLICK,
  SESSION,
  WS,
  attemptRecord,
  conversationRecord,
  createForceFixture
} from './force-fixture.js';
import { normalizeForceRequests, pruneForceRequests } from './records.js';
import { parseForceRequest } from './request.js';

/** @type {ReturnType<typeof createForceFixture>[]} */
const fixtures = [];

/** @param {Parameters<typeof createForceFixture>[0]} [options] */
function fixture(options) {
  const made = createForceFixture(options);
  fixtures.push(made);
  vi.stubEnv('XDG_STATE_HOME', made.dir);
  return made;
}

afterEach(() => {
  vi.unstubAllEnvs();
  for (const made of fixtures.splice(0)) {
    made.dispose();
  }
});

const OPEN_CONVERSATION = {
  interactive_sessions: {
    'UI-1:resolve': conversationRecord({ bead_id: 'UI-1' })
  }
};
const CONVERSATION = {
  kind: /** @type {const} */ ('conversation'),
  conversation_key: 'UI-1:resolve'
};

describe('force request', () => {
  test('answers with the outcome, the steps and the checks it skipped', async () => {
    const { force, queue } = fixture({ queue: OPEN_CONVERSATION });

    const answer = await force(CONVERSATION, 'settle');

    expect(answer).toMatchObject({
      ok: true,
      outcome: 'applied',
      steps: [{ step: 'settle:conversation UI-1:resolve', result: 'ok' }],
      skipped_checks: ['conversation_open'],
      failure: null
    });
    expect(queue().interactive_sessions['UI-1:resolve']).toMatchObject({
      settled_by: 'forced'
    });
  });

  test('gives a resent request its saved answer without doing it again', async () => {
    const { force, queue } = fixture({ queue: OPEN_CONVERSATION });
    const request_id = 'request-resent';
    const first = await force(CONVERSATION, 'settle', { request_id });
    const revision = queue().revision;

    const second = await force(CONVERSATION, 'settle', { request_id });

    expect(second).toEqual(first);
    expect(queue().revision).toBe(revision);
  });

  test('keeps the saved answer across a restart', async () => {
    const { force, restart } = fixture({ queue: OPEN_CONVERSATION });
    const request_id = 'request-restart';
    const first = await force(CONVERSATION, 'settle', { request_id });

    const second = await restart().force(CONVERSATION, 'settle', {
      request_id
    });

    expect(second).toEqual(first);
  });

  test('leaves a Bead a stopped request closed for a server that can look at it', async () => {
    const asked = {
      request_id: 'request-cut-off',
      target: { kind: 'pr_wait', bead_id: 'UI-1' },
      action: 'settle',
      actor: SESSION,
      reason: '시험'
    };
    const parsed = /** @type {any} */ (
      parseForceRequest(asked, 'rest', { runningSessions: () => [] })
    );
    const closing = { bead_id: 'UI-1', status: 'resolved' };
    const { handler, queue } = fixture({
      queue: {
        pr_wait: [{ bead_id: 'UI-1', added_at: 1 }],
        force_requests: {
          'request-cut-off': {
            ...parsed.request,
            bead_id: 'UI-1',
            at: 100,
            state: 'running',
            closing
          }
        }
      }
    });

    const answer = await handler.request(asked, 'rest');

    expect(answer).toMatchObject({
      outcome: 'failed',
      failure: { step: 'restore:bead UI-1', reason: 'worker_not_attached' }
    });
    expect(queue().force_requests['request-cut-off']).toMatchObject({
      state: 'running',
      closing
    });
  });

  test('turns away one id used for two different requests', async () => {
    const { force } = fixture({ queue: OPEN_CONVERSATION });
    const request_id = 'request-reused';
    await force(CONVERSATION, 'settle', { request_id });

    const other = await force(CONVERSATION, 'settle', {
      request_id,
      reason: '다른 사유'
    });

    expect(other).toMatchObject({ ok: false, code: 'request_id_reused' });
  });

  test('replaces a request still waiting behind a running script', async () => {
    const waiting = {
      request_id: 'request-waiting',
      digest: '{}',
      target: CONVERSATION,
      bead_id: 'UI-1',
      action: 'settle',
      actor: SESSION,
      reason: '시험',
      at: 100,
      state: 'queued',
      outcome: 'queued',
      waiting_for: { operation_id: 'op-1', generation: 'run-1' }
    };
    const { force, queue } = fixture({
      queue: {
        ...OPEN_CONVERSATION,
        force_requests: { [waiting.request_id]: waiting }
      }
    });

    await force(CONVERSATION, 'settle');

    expect(queue().force_requests['request-waiting']).toMatchObject({
      state: 'done',
      outcome: 'failed',
      failure: { reason: 'superseded' }
    });
  });

  test.each([
    { kind: 'pr_wait', bead_id: 'UI-1' },
    { kind: 'bead', bead_id: 'UI-1', operation_id: 'op-1' }
  ])(
    'leaves a waiting request on another record of the Bead: $kind',
    async (target) => {
      const waiting = {
        request_id: 'request-waiting',
        digest: '{}',
        target,
        bead_id: 'UI-1',
        action: target.kind === 'bead' ? 'pass' : 'settle',
        actor: SESSION,
        reason: '시험',
        at: 100,
        state: 'queued',
        outcome: 'queued',
        waiting_for: { operation_id: 'op-1', generation: 'run-1' }
      };
      const { force, queue } = fixture({
        queue: {
          ...OPEN_CONVERSATION,
          force_requests: { [waiting.request_id]: waiting }
        }
      });

      await force(CONVERSATION, 'settle');

      expect(queue().force_requests['request-waiting'].state).toBe('queued');
    }
  );
});

describe('the records kept for a resent request', () => {
  /**
   * Finished requests, the oldest first.
   *
   * @param {number} count
   */
  const finished = (count) =>
    Object.fromEntries(
      Array.from({ length: count }, (_, index) => {
        const request_id = `request-old-${String(index).padStart(5, '0')}`;
        return [
          request_id,
          {
            request_id,
            digest: 'd',
            target: CONVERSATION,
            bead_id: 'UI-1',
            action: 'settle',
            actor: SESSION,
            reason: '시험',
            at: 2_000_000 + index,
            state: 'done',
            outcome: 'applied',
            steps: [{ step: 'settle:conversation UI-1:resolve', result: 'ok' }],
            finished_at: 2_000_000 + index,
            history: 'ok'
          }
        ];
      })
    );

  /**
   * Put more finished requests than are kept in full into the queue file.
   *
   * @param {ReturnType<typeof fixture>} made
   * @param {Record<string, any>} [others]
   */
  function fill(made, others = {}) {
    const queue = JSON.parse(fs.readFileSync(made.file, 'utf8'));
    fs.writeFileSync(
      made.file,
      JSON.stringify({
        ...queue,
        force_requests: { ...queue.force_requests, ...finished(320), ...others }
      })
    );
  }

  test('answers one whose full record is gone as it answered then', async () => {
    const made = fixture({ queue: {} });
    const request_id = 'request-first-of-many';
    const target = { kind: /** @type {const} */ ('queue') };
    const patch = { request_id, path: ['nowhere', 'at', 'all'], value: 1 };
    const first = await made.force(target, 'patch', patch);
    fill(made);
    const later = made.restart();
    await later.force(target, 'patch', { path: ['slots'], value: 3 });

    const again = await made.restart().force(target, 'patch', patch);
    const other = await made.restart().force(target, 'patch', {
      ...patch,
      value: 2
    });

    expect(first.outcome).toBe('failed');
    expect(later.queue().force_requests[request_id].steps).toEqual([]);
    expect(again).toMatchObject({
      outcome: 'failed',
      failure: first.failure,
      line: first.line
    });
    expect(other).toMatchObject({ ok: false, code: 'request_id_reused' });
  });

  test('keeps a merge whose end is still followed whole', () => {
    const [sample] = Object.values(finished(1));
    const requests = normalizeForceRequests({
      ...finished(320),
      'request-followed': {
        ...sample,
        outcome: 'started',
        finished_at: 1,
        follow: {
          kind: 'merge',
          bead_id: 'UI-1',
          authority_id: 'merge-1',
          head_sha: 'a'.repeat(40)
        }
      }
    });

    pruneForceRequests(requests);

    expect(requests['request-followed']).toMatchObject({
      follow: { authority_id: 'merge-1' },
      steps: [{ result: 'ok' }]
    });
  });

  test('forgets the oldest once their number passes the limit', () => {
    const requests = normalizeForceRequests(finished(2_305));

    pruneForceRequests(requests);

    expect(Object.keys(requests)).toHaveLength(2_300);
    expect(requests['request-old-00004']).toBeUndefined();
    expect(requests['request-old-00005']).toBeDefined();
  });

  test('writes the history of a request that waited behind all of them', async () => {
    const made = fixture({ queue: OPEN_CONVERSATION });
    fill(made, {
      'request-waited-long': {
        request_id: 'request-waited-long',
        digest: 'd',
        target: CONVERSATION,
        bead_id: 'UI-1',
        action: 'settle',
        actor: SESSION,
        reason: '시험',
        at: 1,
        state: 'queued',
        outcome: 'queued',
        steps: [],
        waiting_for: null
      }
    });
    const later = made.restart();

    await later.handler.drain();

    expect(later.queue().force_requests['request-waited-long']).toMatchObject({
      outcome: 'applied',
      history: 'ok',
      steps: [{ result: 'ok' }]
    });
  });
});

describe('force request that is itself wrong', () => {
  test.each([
    [
      'an unknown target kind',
      { target: { kind: 'planet' } },
      'target_invalid'
    ],
    [
      'a missing identifier',
      { target: { kind: 'conversation' } },
      'target_invalid'
    ],
    [
      'an identifier nothing has',
      { target: { kind: 'conversation', conversation_key: 'UI-9:resolve' } },
      'target_unknown'
    ],
    ['an operation the table lacks', { action: 'explode' }, 'action_unknown'],
    ['a session without a reason', { reason: '  ' }, 'reason_missing'],
    [
      'a session without its reference',
      { actor: { kind: 'session' } },
      'session_ref_missing'
    ],
    [
      'a session whose reference is blank',
      { actor: { kind: 'session', session_ref: ' \t ' } },
      'session_ref_missing'
    ],
    ['a click over REST', { actor: CLICK }, 'click_over_rest'],
    ['an unusable request id', { request_id: 'x' }, 'request_id_invalid'],
    ['an interrupt without its pin', { interrupt: true }, 'pin_missing'],
    [
      'a merge without its pin',
      { target: { kind: 'pr_wait', bead_id: 'UI-1' }, action: 'merge' },
      'pin_missing'
    ]
  ])('answers bad_request for %s', async (_name, extra, code) => {
    const { force, queue } = fixture({ queue: OPEN_CONVERSATION });

    const answer = await force(CONVERSATION, 'settle', extra);

    expect(answer).toMatchObject({ ok: false, code });
    expect(queue().force_requests).toEqual({});
  });

  test('turns away the session of a running Worker attempt', async () => {
    const { force } = fixture({
      queue: {
        ...OPEN_CONVERSATION,
        attempts: {
          'UI-2-1': attemptRecord({
            attempt_id: 'UI-2-1',
            bead_id: 'UI-2',
            session_id: 'worker-session'
          })
        }
      }
    });

    const answer = await force(CONVERSATION, 'settle', {
      actor: { kind: 'session', session_ref: 'claude:worker-session@host' }
    });

    expect(answer).toMatchObject({ ok: false, code: 'unattended_session' });
  });
});

describe('force history', () => {
  test('records a finished request on its Bead with caller, reason and steps', async () => {
    const { force, history } = fixture({ queue: OPEN_CONVERSATION });

    const answer = await force(CONVERSATION, 'settle', {
      request_id: 'request-history',
      reason: '창이 이미 닫혔다'
    });

    expect(answer.history).toBe('ok');
    expect(history.timeline.readTimeline('UI-1')).toMatchObject([
      {
        kind: 'user_action',
        force: {
          request_id: 'request-history',
          action: 'settle',
          actor: SESSION,
          reason: '창이 이미 닫혔다',
          outcome: 'applied',
          steps: answer.steps,
          skipped_checks: answer.skipped_checks
        }
      }
    ]);
  });

  test('keeps the result when the history line cannot be written', async () => {
    const { force, dir } = fixture({ queue: OPEN_CONVERSATION });
    const file = beadTimelinePath(WS, 'UI-1');
    fs.mkdirSync(file, { recursive: true });

    const answer = await force(CONVERSATION, 'settle');

    expect(dir).toBe(process.env.XDG_STATE_HOME);
    expect(answer).toMatchObject({ outcome: 'applied', history: 'failed' });
  });

  /** A request a restart cut off between its result and its history line. */
  const UNWRITTEN = {
    request_id: 'request-unwritten',
    digest: 'd',
    target: CONVERSATION,
    action: 'settle',
    actor: SESSION,
    reason: '시험',
    bead_id: 'UI-1',
    at: 100,
    state: 'done',
    outcome: 'applied',
    steps: [{ step: 'settle:conversation UI-1:resolve', result: 'ok' }],
    finished_at: 101,
    history: null
  };

  /** @param {ReturnType<typeof createForceFixture>} made */
  const linesOf = (made) =>
    made.history.timeline
      .readTimeline('UI-1')
      .map((/** @type {any} */ line) => line.force?.request_id);

  test('writes the line a restart cut off, once', async () => {
    const made = fixture({
      queue: { force_requests: { [UNWRITTEN.request_id]: UNWRITTEN } }
    });

    await made.handler.drain();
    await made.handler.drain();

    expect(linesOf(made)).toEqual(['request-unwritten']);
    expect(made.queue().force_requests['request-unwritten'].history).toBe('ok');
  });

  test('writes a line that was cut off when the request is sent again', async () => {
    const made = fixture({ queue: OPEN_CONVERSATION });
    const request_id = 'request-cut-off';
    const write = vi
      .spyOn(made.store, 'recordForceHistory')
      .mockImplementation(() => {
        throw new Error('the server stopped here');
      });
    await made
      .force(CONVERSATION, 'settle', { request_id })
      .catch(() => undefined);
    write.mockRestore();

    const answer = await made.force(CONVERSATION, 'settle', { request_id });

    expect(answer).toMatchObject({ outcome: 'applied', history: 'ok' });
    expect(linesOf(made)).toEqual([request_id]);
  });
});
