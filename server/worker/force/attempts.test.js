/**
 * Forced exits of attempts and of everything one Bead left behind
 * (worker-force-api §2, §3).
 */
import { afterEach, describe, expect, test } from 'vitest';
import {
  createAttachedForceFixture,
  stepsOf
} from './force-attached-fixture.js';
import {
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

const IDENTITY = { pid: 501, pgid: 501, started_at: 4_000 };

/** @param {Record<string, unknown>} [fields] */
function runningQueue(fields = {}) {
  return {
    queue: [{ bead_id: 'UI-1', added_at: 1 }],
    attempts: {
      'UI-1-1': attemptRecord({
        attempt_id: 'UI-1-1',
        bead_id: 'UI-1',
        session_id: 'session-1',
        process_identity: IDENTITY,
        serial_lane_id: 's1',
        ...fields
      })
    }
  };
}

const ATTEMPT = {
  kind: /** @type {const} */ ('attempt'),
  attempt_id: 'UI-1-1'
};
const BEAD = { kind: /** @type {const} */ ('bead'), bead_id: 'UI-1' };

describe('forced end of an attempt', () => {
  test('ends the recorded process, closes the record and gives the lane back', async () => {
    const { force, queue, processes } = fixture({
      queue: runningQueue(),
      processes: [IDENTITY]
    });

    const answer = await force(ATTEMPT, 'end');

    expect(answer).toMatchObject({ outcome: 'applied' });
    expect(stepsOf(answer)).toEqual(['end:attempt UI-1-1 → ok']);
    expect(processes.size).toBe(0);
    expect(queue().attempts['UI-1-1']).toMatchObject({ status: 'stopped' });
    expect(queue().queue).toEqual([]);
  });

  test('leaves another process of the same work folder alone', async () => {
    const other = { pid: 502, started_at: 4_100 };
    const { force, processes } = fixture({
      queue: runningQueue(),
      processes: [IDENTITY, other]
    });

    await force(ATTEMPT, 'end');

    expect([...processes.keys()]).toEqual([502]);
  });

  test('closes the record at once when the process is already gone', async () => {
    const { force, queue, signals } = fixture({ queue: runningQueue() });

    const answer = await force(ATTEMPT, 'end');

    expect(answer.outcome).toBe('applied');
    expect(signals).toEqual([]);
    expect(queue().attempts['UI-1-1']).toMatchObject({ status: 'stopped' });
  });

  test('fails naming the step when the process outlives the signals', async () => {
    const { force, queue } = fixture({
      queue: {
        ...runningQueue(),
        interactive_sessions: {
          'UI-1:resolve': conversationRecord({ bead_id: 'UI-1' })
        }
      },
      processes: [{ ...IDENTITY, survives: true }]
    });

    const answer = await force(BEAD, 'clear');

    expect(answer).toMatchObject({
      outcome: 'failed',
      failure: { step: 'end:attempt UI-1-1', reason: 'process_still_running' }
    });
    expect(stepsOf(answer)).toEqual([
      'clear:conversation_record → ok',
      'end:attempt UI-1-1 → failed'
    ]);
    expect(queue().attempts['UI-1-1']).toMatchObject({ status: 'running' });
  });

  test('marks the Bead when nobody can say whose process is left', async () => {
    const { force, queue, restart } = fixture({
      queue: runningQueue({ process_identity: null, started_at: null })
    });

    const answer = await force(ATTEMPT, 'end');

    expect(answer).toMatchObject({
      outcome: 'applied',
      steps: [{ result: 'unconfirmed', reason: 'identity_unknown' }]
    });
    expect(queue().attempts['UI-1-1']).toMatchObject({ status: 'stopped' });
    expect(restart().queue().process_unconfirmed).toMatchObject({
      'UI-1': { attempt_id: 'UI-1-1' }
    });
  });

  test('closes an older paused attempt together with the ones that continued it', async () => {
    const { force, queue } = fixture({
      queue: {
        attempts: {
          'UI-1-1': attemptRecord({
            attempt_id: 'UI-1-1',
            bead_id: 'UI-1',
            status: 'paused'
          }),
          'UI-1-2': attemptRecord({
            attempt_id: 'UI-1-2',
            bead_id: 'UI-1',
            status: 'paused',
            resumed_from: 'UI-1-1'
          })
        }
      }
    });

    const answer = await force(ATTEMPT, 'end');

    expect(stepsOf(answer)).toEqual([
      'end:attempt UI-1-2 → ok',
      'end:attempt UI-1-1 → ok'
    ]);
    expect(
      Object.values(queue().attempts).map((attempt) => attempt.status)
    ).toEqual(['stopped', 'stopped']);
  });

  test.each(['parked', 'retry_wait', 'failed', 'orphaned', 'paused'])(
    'closes a %s attempt',
    async (status) => {
      const { force, queue } = fixture({
        queue: {
          attempts: {
            'UI-1-1': attemptRecord({
              attempt_id: 'UI-1-1',
              bead_id: 'UI-1',
              status
            })
          }
        }
      });

      const answer = await force(ATTEMPT, 'end');

      expect(answer.outcome).toBe('applied');
      expect(queue().attempts['UI-1-1']).toMatchObject({ status: 'stopped' });
    }
  );
});

describe('forced clear of a Bead', () => {
  test('clears the waiting attempts a closed Bead left outside the queue', async () => {
    const ids = ['UI-1-1', 'UI-1-2', 'UI-1-3'];
    const { force, queue, restart } = fixture({
      beads: { 'UI-1': { status: 'closed' } },
      queue: {
        attempts: Object.fromEntries(
          ids.map((attempt_id) => [
            attempt_id,
            attemptRecord({
              attempt_id,
              bead_id: 'UI-1',
              status: 'waiting',
              cause: 'prerequisite_unmet',
              finished_at: 200
            })
          ])
        )
      }
    });

    const answer = await force(BEAD, 'clear');

    expect(answer.outcome).toBe('applied');
    expect(queue().attempts).toEqual({});
    expect(restart().queue().attempts).toEqual({});
  });

  test('settles a conversation another workspace opened without closing its window', async () => {
    const { force, queue, runtime } = fixture({
      queue: {
        interactive_sessions: {
          'UI-1:inquiry': conversationRecord({
            bead_id: 'UI-1',
            kind: 'inquiry',
            cwd: '/elsewhere'
          })
        }
      }
    });
    const { killWindow, sendExit } = runtime.interactiveLauncher;

    const answer = await force(BEAD, 'clear');

    expect(stepsOf(answer)).toContain('clear:conversation_record → ok');
    expect(queue().interactive_sessions['UI-1:inquiry']).toMatchObject({
      settled_by: 'forced'
    });
    expect(runtime.interactiveLauncher).toMatchObject({ killWindow, sendExit });
  });

  test('takes only this Bead off an operation another Bead still waits on', async () => {
    const { force, queue } = fixture({
      queue: {
        repo_operations: {
          'op-1': operationRecord({
            subjects: [
              { bead_id: 'UI-1', merged_sha: 'a'.repeat(40) },
              { bead_id: 'UI-2', merged_sha: 'd'.repeat(40) }
            ]
          })
        }
      }
    });

    await force(BEAD, 'clear');

    expect(queue().repo_operations['op-1']).toMatchObject({
      state: 'queued',
      subjects: [{ bead_id: 'UI-2' }]
    });
  });

  test('cancels a waiting operation no Bead is left on', async () => {
    const { force, queue } = fixture({
      queue: { repo_operations: { 'op-1': operationRecord() } }
    });

    await force(BEAD, 'clear');

    expect(queue().repo_operations['op-1']).toMatchObject({
      state: 'cancelled',
      cancellation_reason: 'user_request'
    });
  });

  test('empties every place the Worker keeps the Bead in', async () => {
    const { force, queue } = fixture({
      queue: {
        pr_wait: [
          {
            bead_id: 'UI-1',
            added_at: 1,
            pr_url: 'https://github.com/o/r/pull/7'
          }
        ],
        merge_queue: [{ bead_id: 'UI-1' }],
        cleanup_failed: {
          'UI-1': { step: 'branch_cleanup', reason: 'error', at: 1 }
        },
        merge_shelved: { 'UI-1': { at: 1 } },
        admission: { 'UI-1': { reason: 'git_error', at: 1 } }
      }
    });

    await force(BEAD, 'clear');

    const left = queue();
    expect({
      pr_wait: left.pr_wait,
      merge_queue: left.merge_queue,
      cleanup_failed: left.cleanup_failed,
      merge_shelved: left.merge_shelved,
      admission: left.admission
    }).toEqual({
      pr_wait: [],
      merge_queue: [],
      cleanup_failed: {},
      merge_shelved: {},
      admission: {}
    });
  });
});
