/**
 * Forced exits from everything that waits (worker-force-api §3): seats,
 * prerequisites, provider holds, external jobs and unanswered questions.
 */
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { requestStartNow } from '../scheduler.js';
import { queueFilePath } from '../state-paths.js';
import {
  accountOf,
  createAttachedForceFixture,
  stepsOf
} from './force-attached-fixture.js';
import {
  SHA_A,
  SHA_B,
  attemptRecord,
  conversationRecord,
  operationRecord
} from './force-fixture.js';

/** @type {ReturnType<typeof createAttachedForceFixture>[]} */
const fixtures = [];

/** @param {Parameters<typeof createAttachedForceFixture>[0]} [input] */
function fixture(input) {
  const made = createAttachedForceFixture(input);
  fixtures.push(made);
  return made;
}

afterEach(() => {
  for (const made of fixtures.splice(0)) {
    made.dispose();
  }
});

const SEAT = {
  kind: /** @type {const} */ ('queue_entry'),
  bead_id: 'UI-1'
};

test.each([
  ['adopts one linked success before clearing conversations', 0, false],
  ['adopts one linked success after the automatic tries are spent', 2, false],
  ['returns to an unanswered question before any linked success', 0, true]
])('%s', async (_name, rejections, asked) => {
  const target = {
    kind: /** @type {const} */ ('attempt'),
    attempt_id: 'UI-1-1'
  };
  const bead_id = 'UI-1';
  const made = fixture({
    beads: {
      [bead_id]: {
        status: 'resolved',
        route: 'quick_fix',
        metadata: { impl_review: 'reviewer@' + SHA_A }
      }
    },
    queue: (repo) => ({
      attempts: {
        [target.attempt_id]: attemptRecord({
          bead_id,
          attempt_id: target.attempt_id,
          repo,
          status: 'failed',
          quickfix_lane: true,
          target_base: 'main',
          cause: 'quickfix_landing_failed:script_failed',
          ...(asked ? { worker_decision: { outcome: { action: 'ask' } } } : {}),
          ...(rejections
            ? {
                quickfix_coverage: {
                  repo,
                  bead_id,
                  attempt_id: target.attempt_id,
                  target_base: 'main',
                  failure_id: 'failed',
                  tip_id: 'failed',
                  success_id: 'later',
                  merged_sha: SHA_A,
                  state: 'rejected',
                  ordinal: 2,
                  rejections,
                  manual: null,
                  reason: 'store_busy'
                }
              }
            : {}),
          quickfix_landing: {
            cursor: 'repo_operations',
            reason: 'script_failed',
            head_sha: SHA_A,
            deploy_operation_id: 'failed'
          }
        })
      },
      interactive_sessions: {
        'UI-1:resolve': conversationRecord({ bead_id })
      },
      repo_operations: {
        failed: operationRecord({
          repo_id: repo,
          state: 'failed',
          exit_code: 1,
          finished_at: 200,
          superseded_by: 'later'
        }),
        later: operationRecord({
          repo_id: repo,
          state: 'succeeded',
          attempt_id: 'success',
          started_at: 220,
          finished_at: 230,
          exit_code: 0,
          target_sha: SHA_B
        })
      }
    }),
    git: (args) => ({
      code: 0,
      stdout: args[0] === 'rev-parse' ? SHA_B : '',
      stderr: ''
    })
  });

  const first = await made.force(target, 'resume');
  if (asked) {
    expect(stepsOf(first)[0]).toContain('returned_to_question');
    expect(
      made.queue().attempts[target.attempt_id].quickfix_coverage
    ).toBeUndefined();
    return;
  }
  const replay = await made.force(target, 'resume', {
    request_id: 'request-0001'
  });
  const repeated = await made.force(target, 'resume');

  expect(first.failure).toBeNull();
  expect(replay.outcome).toBe(first.outcome);
  expect(repeated.failure).toBeNull();
  expect(
    made.queue().attempts[target.attempt_id].quickfix_coverage
  ).toMatchObject({ state: 'adopted', rejections });
  expect(
    made.queue().interactive_sessions['UI-1:resolve'].settled_at
  ).toBeNull();
  expect(made.spawns).toHaveLength(0);
  expect(Object.keys(made.queue().repo_operations)).toHaveLength(2);
});

describe('forced seat exits', () => {
  test('takes a Bead out of its serial lane', async () => {
    const { force, queue } = fixture({
      queue: {
        serial_lane_count: 1,
        serial_lanes: [
          { id: 's1', entries: [{ bead_id: 'UI-1', added_at: 1 }] }
        ]
      }
    });

    const answer = await force(SEAT, 'remove');

    expect(answer.outcome).toBe('applied');
    expect(queue().serial_lanes[0].entries).toEqual([]);
  });

  test('starts a blocked Bead from behind the head of an occupied lane', async () => {
    const { force, queue, spawns } = fixture({
      beads: { 'UI-1': { ready: false, blocked: true } },
      queue: {
        slots: 1,
        serial_lane_count: 1,
        serial_lanes: [
          {
            id: 's1',
            entries: [
              { bead_id: 'UI-0', added_at: 1 },
              { bead_id: 'UI-1', added_at: 2 }
            ]
          }
        ],
        attempts: {
          'UI-9-1': attemptRecord({
            attempt_id: 'UI-9-1',
            bead_id: 'UI-9',
            serial_lane_id: 's1'
          })
        }
      }
    });

    const answer = await force(SEAT, 'start');

    expect(answer.failure).toBeNull();
    expect(answer.outcome).toBe('started');
    expect(spawns.map((spawn) => spawn.bead.id)).toEqual(['UI-1']);
    expect(
      Object.values(queue().attempts).find(
        (attempt) => attempt.bead_id === 'UI-1'
      )
    ).toMatchObject({ status: 'running' });
  });

  test('fails naming the reason for a Bead that is already closed', async () => {
    const { force, spawns } = fixture({
      beads: { 'UI-1': { status: 'closed', ready: false } },
      queue: { queue: [{ bead_id: 'UI-1', added_at: 1 }] }
    });

    const answer = await force(SEAT, 'start');

    expect(answer).toMatchObject({
      outcome: 'failed',
      failure: { step: 'start:bead UI-1' }
    });
    expect(spawns).toEqual([]);
  });

  test('keeps a new run out of a folder whose process nobody could confirm until a person starts it', async () => {
    const { force, queue, att, workspace, spawns, store } = fixture({
      queue: {
        auto_advance: true,
        attempts: {
          'UI-1-1': attemptRecord({
            attempt_id: 'UI-1-1',
            bead_id: 'UI-1',
            process_identity: null,
            started_at: null
          })
        }
      }
    });
    await force({ kind: 'attempt', attempt_id: 'UI-1-1' }, 'end');
    store.place(workspace, {
      bead_id: 'UI-1',
      expected_revision: store.snapshot(workspace).revision
    });
    store.setAutoAdvance(workspace, true);
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 60_000);
    await att.scheduler.tick(workspace);
    const before_start = spawns.length;

    const answer = await force(SEAT, 'start');

    expect(before_start).toBe(0);
    expect(answer.outcome).toBe('started');
    expect(spawns).toHaveLength(1);
    expect(queue().process_unconfirmed).toEqual({});
  });
});

describe('forced prerequisite skip', () => {
  test('goes on although the prerequisite is still open', async () => {
    const { force, spawns } = fixture({
      beads: { 'UI-1': { ready: false, blocked: true } },
      queue: {
        attempts: {
          'UI-1-1': attemptRecord({
            attempt_id: 'UI-1-1',
            bead_id: 'UI-1',
            status: 'waiting',
            cause: 'prerequisite_unmet',
            finished_at: 200
          })
        }
      }
    });

    const answer = await force(
      { kind: 'prerequisite', bead_id: 'UI-1' },
      'skip'
    );

    expect(answer.failure).toBeNull();
    expect(answer.outcome).toBe('started');
    expect(spawns.map((spawn) => spawn.bead.id)).toEqual(['UI-1']);
  });

  /**
   * What a run that found its prerequisite open leaves behind: its session,
   * its work folder, and the promise to check the blockers again.
   */
  const LEFT_WAITING = {
    beads: {
      'UI-1': {
        status: 'open',
        ready: false,
        blocked: true,
        labels: ['has:spec']
      }
    },
    worktree: { exists: () => true },
    git: (/** @type {string[]} */ args) =>
      args.includes('--abbrev-ref')
        ? { code: 0, stdout: 'UI-1\n', stderr: '' }
        : null,
    queue: (/** @type {string} */ workspace) => ({
      queue: [{ bead_id: 'UI-1', added_at: 1 }],
      attempts: {
        'UI-1-1': attemptRecord({
          attempt_id: 'UI-1-1',
          bead_id: 'UI-1',
          status: 'waiting',
          cause: 'prerequisite_unmet',
          cause_detail: {
            summary: 'UI-7',
            verify_blockers: true,
            blockers: [{ id: 'UI-7', rig: 'beads-ui', status: 'open' }],
            bead_status: null
          },
          session_id: 'session-of-the-wait',
          claude_account: accountOf(workspace),
          target_base: 'main',
          model: 'opus',
          effort: 'high',
          finished_at: 200
        })
      }
    })
  };

  /** @param {ReturnType<typeof fixture>} made */
  function leaveSession(made) {
    fs.mkdirSync(path.join(made.dir, 'worktrees', 'UI-1'), { recursive: true });
    const dir = path.join(made.dir, 'home', '.claude', 'projects', 'one');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'session-of-the-wait.jsonl'), '{}\n');
  }

  test('continues the very session that found the prerequisite open', async () => {
    const made = fixture(LEFT_WAITING);
    leaveSession(made);
    const { force, spawns } = made;

    const answer = await force(
      { kind: 'prerequisite', bead_id: 'UI-1' },
      'skip'
    );

    expect(answer.failure).toBeNull();
    expect(answer.outcome).toBe('started');
    expect(answer.steps.at(-1)).toEqual({
      step: 'resume:attempt UI-1-1',
      result: 'ok'
    });
    expect(spawns.map((spawn) => spawn.settings.resume_session_id)).toEqual([
      'session-of-the-wait'
    ]);
    expect(spawns[0].bead.prompt).toContain('그 선행을 기다리지 말고');
  });

  test('stands on a question the Bead still carries', async () => {
    const made = fixture({
      ...LEFT_WAITING,
      beads: {
        'UI-1': {
          ...LEFT_WAITING.beads['UI-1'],
          metadata: { awaiting_user: '어느 쪽으로 할까요?' }
        }
      }
    });
    leaveSession(made);

    const answer = await made.force(
      { kind: 'prerequisite', bead_id: 'UI-1' },
      'skip'
    );

    expect(answer).toMatchObject({
      outcome: 'failed',
      failure: { reason: 'awaiting_user' }
    });
    expect(made.spawns).toEqual([]);
  });
});

describe('a work folder whose process nobody could confirm gone', () => {
  const MARK = {
    'UI-1': { attempt_id: 'UI-1-1', reason: 'identity_unknown', at: 5 }
  };

  /** @param {Record<string, unknown>} attempt */
  function marked(attempt) {
    return fixture({
      queue: {
        queue: [{ bead_id: 'UI-1', added_at: 1 }],
        attempts: {
          'UI-1-1': attemptRecord({
            attempt_id: 'UI-1-1',
            bead_id: 'UI-1',
            process_identity: null,
            finished_at: 200,
            ...attempt
          })
        },
        process_unconfirmed: MARK
      }
    });
  }

  test.each([
    {
      name: 'a resume',
      attempt: { status: 'paused' },
      target: { kind: 'attempt', attempt_id: 'UI-1-1' },
      action: 'resume'
    },
    {
      name: 'a skipped prerequisite',
      attempt: { status: 'waiting', cause: 'prerequisite_unmet' },
      target: { kind: 'prerequisite', bead_id: 'UI-1' },
      action: 'skip'
    },
    {
      name: 'a skipped prerequisite with no attempt left standing',
      attempt: { status: 'stopped' },
      target: { kind: 'prerequisite', bead_id: 'UI-1' },
      action: 'skip'
    }
  ])('takes no new run from $name', async ({ attempt, target, action }) => {
    const { force, queue, spawns } = marked(attempt);

    const answer = await force(/** @type {any} */ (target), action);

    expect(answer).toMatchObject({
      outcome: 'failed',
      failure: { reason: 'process_unconfirmed' }
    });
    expect(spawns).toEqual([]);
    expect(queue().process_unconfirmed).toEqual(MARK);
  });

  test('is what an ordinary start says it stopped on', async () => {
    const { att, workspace, spawns } = marked({ status: 'stopped' });
    requestStartNow(workspace, 'UI-1', Date.now());

    await att.scheduler.tick(workspace, {
      bead_id: 'UI-1',
      feedback_id: 'f'.repeat(32)
    });

    expect(att.scheduler.launchFeedback(workspace)['UI-1']).toMatchObject({
      stage: 'waiting',
      reason: 'process_unconfirmed'
    });
    expect(spawns).toEqual([]);
  });

  test('takes one from a start, also when nothing waits in a lane', async () => {
    const { force, queue, spawns, store, workspace } = marked({
      status: 'stopped'
    });
    store.remove(workspace, {
      bead_id: 'UI-1',
      expected_revision: queue().revision
    });

    const answer = await force(SEAT, 'start');

    expect(answer.failure).toBeNull();
    expect(spawns).toHaveLength(1);
    expect(queue().process_unconfirmed).toEqual({});
  });
});

describe('forced resume', () => {
  test('goes back to an unanswered question instead of running', async () => {
    const { force, runtime, spawns, queue } = fixture({
      beads: { 'UI-1': { metadata: { awaiting_user: '어느 쪽으로 할까요?' } } },
      queue: {
        attempts: {
          'UI-1-1': attemptRecord({
            attempt_id: 'UI-1-1',
            bead_id: 'UI-1',
            status: 'parked',
            session_id: 'session-1',
            awaiting_user_present: true,
            finished_at: 200
          })
        }
      }
    });
    const launch = vi
      .spyOn(runtime.directionInquiry, 'launchForClick')
      .mockResolvedValue(
        /** @type {any} */ ({ launched: true, session: 'launched' })
      );

    const answer = await force(
      { kind: 'attempt', attempt_id: 'UI-1-1' },
      'resume'
    );

    expect(stepsOf(answer)).toEqual(['returned_to_question → ok']);
    expect(launch.mock.calls[0][0]).toMatchObject({
      bead_id: 'UI-1',
      attempt_id: 'UI-1-1'
    });
    expect(spawns).toEqual([]);
    expect(queue().attempts['UI-1-1'].parked_resumed_at).toBeNull();
  });

  /**
   * A closed stop a person may continue (UI-npf7), and what its resume answers.
   *
   * @param {Record<string, any>} [resumed]
   * @param {Record<string, any>} [queue]
   */
  function stopped(resumed = { attempt_id: 'UI-1-2' }, queue = {}) {
    const made = fixture({
      queue: {
        attempts: {
          'UI-1-1': {
            ...attemptRecord({
              attempt_id: 'UI-1-1',
              bead_id: 'UI-1',
              status: 'waiting',
              session_id: 'session-1',
              finished_at: 200
            }),
            cause_detail: { recovery: { reason: 'authority' } }
          }
        },
        ...queue
      }
    });
    return {
      resume: () =>
        made.force({ kind: 'attempt', attempt_id: 'UI-1-1' }, 'resume'),
      forceResume: vi
        .spyOn(made.att.scheduler, 'forceResume')
        .mockResolvedValue(/** @type {any} */ ({ ok: true, ...resumed })),
      launch: vi
        .spyOn(made.runtime.directionInquiry, 'launchForClick')
        .mockResolvedValue(
          /** @type {any} */ ({ launched: true, session: 'launched' })
        )
    };
  }

  test('continues a stop a person may continue instead of asking about it', async () => {
    const { resume, launch } = stopped();

    const answer = await resume();

    expect(answer.outcome).toBe('started');
    expect(stepsOf(answer)).toEqual([
      'stop:attempt UI-1-1 → ok',
      'resume:attempt UI-1-1 → ok'
    ]);
    expect(launch).not.toHaveBeenCalled();
  });

  test('says a stop that already went on was continued', async () => {
    const { resume } = stopped({ attempt_id: 'UI-1-2', already: true });

    const answer = await resume();

    expect(answer.outcome).toBe('applied');
    expect(stepsOf(answer)).toEqual([
      'stop:attempt UI-1-1 → ok',
      'resume:attempt UI-1-1 → skipped'
    ]);
    expect(answer.line).toContain('이미 이어');
  });

  test('asks for the stop it first saw when a restart cut the request off', async () => {
    const made = fixture({
      queue: {
        attempts: {
          'UI-1-1': {
            ...attemptRecord({
              attempt_id: 'UI-1-1',
              bead_id: 'UI-1',
              status: 'waiting',
              session_id: 'session-1',
              finished_at: 200
            }),
            transport: 'hub',
            hub_phase: 'closed',
            cause_detail: { recovery: { reason: 'authority' } },
            continuity: { phase: 'waiting', slot: false, stop_id: 'first' }
          }
        }
      }
    });
    const target = {
      kind: /** @type {const} */ ('attempt'),
      attempt_id: 'UI-1-1'
    };
    const request_id = 'request-cut-off';
    const spy = (/** @type {any} */ scheduler) =>
      vi
        .spyOn(scheduler, 'forceResume')
        .mockResolvedValue({ ok: false, reason: 'stop_changed' });
    const before = spy(made.att.scheduler);
    await made.force(target, 'resume', { request_id });
    // The server stopped after the resume and before it wrote that step. The
    // same attempt has stopped on something else since.
    const file = queueFilePath(made.workspace);
    const queue = JSON.parse(fs.readFileSync(file, 'utf8'));
    Object.assign(queue.force_requests[request_id], {
      state: 'running',
      outcome: null,
      failure: null,
      finished_at: null,
      history: null,
      steps: queue.force_requests[request_id].steps.slice(0, 1)
    });
    queue.attempts['UI-1-1'].continuity.stop_id = 'second';
    fs.writeFileSync(file, JSON.stringify(queue));
    const later = made.restart();
    const after = spy(later.att.scheduler);

    const answer = await later.force(target, 'resume', { request_id });

    const asked = ['UI-1-1', request_id, 'first'];
    expect(before.mock.calls[0].slice(1)).toEqual(asked);
    expect(after.mock.calls[0].slice(1)).toEqual(asked);
    expect(answer).toMatchObject({
      outcome: 'failed',
      failure: { reason: 'stop_changed' }
    });
  });

  test('says that a resume reserved for want of a slot goes on later', async () => {
    const { resume } = stopped({
      attempt_id: 'UI-1-1',
      pending: 'slot_wait'
    });

    const answer = await resume();

    expect(answer.outcome).toBe('applied');
    expect(answer.line).toContain('자리가 나면');
  });

  test('goes back to the conversation already open on such a stop', async () => {
    const { resume, forceResume, launch } = stopped(undefined, {
      interactive_sessions: {
        'UI-1:inquiry': {
          kind: 'inquiry',
          bead_id: 'UI-1',
          attempt_id: 'UI-1-1',
          provider: 'claude',
          pane_id: '%7',
          tmux_session: 'bdui-inquiry',
          tmux_window: 'UI-1',
          state: 'live',
          launched_at: 300,
          settled_at: null
        }
      }
    });

    const answer = await resume();

    expect(stepsOf(answer)).toEqual(['returned_to_question → ok']);
    expect(forceResume).not.toHaveBeenCalled();
    expect(launch).toHaveBeenCalledOnce();
  });

  test('continues an answered one at once', async () => {
    const { force, spawns } = fixture({
      queue: {
        attempts: {
          'UI-1-1': attemptRecord({
            attempt_id: 'UI-1-1',
            bead_id: 'UI-1',
            status: 'parked',
            awaiting_user_present: true,
            finished_at: 200
          })
        }
      }
    });

    const answer = await force(
      { kind: 'attempt', attempt_id: 'UI-1-1' },
      'resume'
    );

    expect(answer.failure).toBeNull();
    expect(answer.outcome).toBe('started');
    expect(spawns).toHaveLength(1);
  });
});

describe('a start a restart cut off', () => {
  const PAUSED = {
    queue: {
      queue: [{ bead_id: 'UI-1', added_at: 1 }],
      attempts: {
        'UI-1-1': attemptRecord({
          attempt_id: 'UI-1-1',
          bead_id: 'UI-1',
          status: 'paused',
          process_identity: null,
          finished_at: 200
        })
      }
    }
  };

  /**
   * Bring the queue file back to the moment the attempt was registered and
   * nothing after it was written, with that attempt failed since.
   *
   * @param {ReturnType<typeof fixture>} made
   * @param {string} request_id
   * @param {boolean} step_kept - Whether the step was recorded too.
   */
  function cutOff(made, request_id, step_kept) {
    const file = queueFilePath(made.workspace);
    const queue = JSON.parse(fs.readFileSync(file, 'utf8'));
    const record = queue.force_requests[request_id];
    Object.assign(record, {
      state: 'running',
      outcome: null,
      finished_at: null,
      history: null,
      ...(step_kept ? {} : { steps: [] })
    });
    for (const attempt of Object.values(queue.attempts)) {
      if (attempt.status === 'running') {
        Object.assign(attempt, {
          status: 'failed',
          finished_at: 300,
          resumed_from: 'UI-1-1'
        });
      }
    }
    fs.writeFileSync(file, JSON.stringify(queue));
    return made.restart();
  }

  test.each([
    { name: 'resume', step_kept: true },
    { name: 'resume', step_kept: false },
    { name: 'start', step_kept: false }
  ])(
    'is not started again by a resent $name (step kept: $step_kept)',
    async ({ name, step_kept }) => {
      const made = fixture(PAUSED);
      const request_id = 'request-cut-off';
      const target =
        name === 'start'
          ? SEAT
          : {
              kind: /** @type {const} */ ('attempt'),
              attempt_id: 'UI-1-1'
            };
      await made.force(target, name, { request_id });
      const later = cutOff(made, request_id, step_kept);

      const again = await later.force(target, name, { request_id });

      expect(again.outcome).toBe('started');
      expect(again.steps).toHaveLength(1);
      expect(made.spawns).toHaveLength(1);
      expect(Object.keys(later.queue().attempts)).toHaveLength(2);
    }
  );
});

describe('forced provider release', () => {
  test('releases a standing hold without a probe', async () => {
    const { force, queue, runtime } = fixture({});
    runtime.providerHolds.enter({
      runner: 'claude',
      origin: '/elsewhere',
      target: {
        kind: 'usage_limit',
        model: 'opus',
        account: 'person@example.test'
      }
    });
    const held = Object.keys(queue().provider_hold);

    const answer = await force(
      { kind: 'provider_hold', runner: 'claude' },
      'release'
    );

    expect(held).toEqual(['claude']);
    expect(stepsOf(answer)).toEqual(['release:provider_hold claude → ok']);
    expect(queue().provider_hold).toEqual({});
  });
});

describe('forced external wait exits', () => {
  const WAIT_ID = 'w-0123456789ab';

  function waitingFixture() {
    const made = fixture({
      queue: {
        attempts: {
          'UI-1-1': attemptRecord({
            attempt_id: 'UI-1-1',
            bead_id: 'UI-1',
            status: 'waiting',
            cause: 'external_job',
            cause_detail: { wait_id: 'w-0123456789ab' },
            finished_at: 200
          })
        }
      }
    });
    vi.spyOn(made.runtime.externalWaitStore, 'get').mockReturnValue(
      /** @type {any} */ ({
        wait_id: WAIT_ID,
        bead_id: 'UI-1',
        stage: 'detached',
        owner: { kind: 'worker', attempt_id: 'UI-1-1' },
        jobs: []
      })
    );
    vi.spyOn(made.runtime.externalWait, 'get').mockReturnValue(
      /** @type {any} */ ({ bead_id: 'UI-1' })
    );
    const stop = vi
      .spyOn(made.runtime.externalWait, 'stop')
      .mockResolvedValue(/** @type {any} */ ({ ok: true, stage: 'stopped' }));
    return { ...made, stop };
  }

  test('ends the wait together with the attempt that stood on it', async () => {
    const { force, queue, stop } = waitingFixture();

    const answer = await force(
      { kind: 'external_wait', wait_id: WAIT_ID },
      'end'
    );

    expect(answer.outcome).toBe('applied');
    expect(stop).toHaveBeenCalled();
    expect(queue().attempts['UI-1-1']).toMatchObject({ status: 'stopped' });
  });

  test.each([
    { target: { kind: 'external_wait', wait_id: WAIT_ID }, action: 'end' },
    { target: { kind: 'external_wait', wait_id: WAIT_ID }, action: 'resume' },
    { target: { kind: 'attempt', attempt_id: 'UI-1-1' }, action: 'end' },
    { target: { kind: 'attempt', attempt_id: 'UI-1-1' }, action: 'resume' }
  ])(
    'fails $target.kind $action when the key stays on the Bead',
    async ({ target, action }) => {
      const { force, queue, spawns, stop } = waitingFixture();
      stop.mockResolvedValue(
        /** @type {any} */ ({ status: 500, error: 'bead_write_failed' })
      );

      const answer = await force(/** @type {any} */ (target), action);

      expect(answer).toMatchObject({
        outcome: 'failed',
        failure: {
          step: `end:external_wait ${WAIT_ID}`,
          reason: 'bead_write_failed'
        }
      });
      expect(queue().attempts['UI-1-1'].status).toBe('waiting');
      expect(spawns).toEqual([]);
    }
  );

  test('ends an attempt whose wait was already released', async () => {
    const { force, stop } = waitingFixture();
    stop.mockResolvedValue(
      /** @type {any} */ ({ status: 409, error: 'invalid_stage' })
    );

    const answer = await force(
      { kind: 'attempt', attempt_id: 'UI-1-1' },
      'end'
    );

    expect(stepsOf(answer)).toEqual([
      `end:external_wait ${WAIT_ID} → skipped`,
      'end:attempt UI-1-1 → ok'
    ]);
  });

  test('goes on without waiting for the job', async () => {
    const { force, spawns } = waitingFixture();

    const answer = await force(
      { kind: 'external_wait', wait_id: WAIT_ID },
      'resume'
    );

    expect(answer.failure).toBeNull();
    expect(answer.outcome).toBe('started');
    expect(spawns).toHaveLength(1);
  });
});
