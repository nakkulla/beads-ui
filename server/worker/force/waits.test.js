/**
 * Forced exits from everything that waits (worker-force-api §3): seats,
 * prerequisites, provider holds, external jobs and unanswered questions.
 */
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  createAttachedForceFixture,
  stepsOf
} from './force-attached-fixture.js';
import { attemptRecord } from './force-fixture.js';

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
