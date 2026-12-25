/**
 * The lists the 강제 조작 창 draws (worker-force-api §4). The screen judges
 * nothing again, so what is offered here has to be exactly what the exits do.
 */
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  HEAD_SHA,
  createAttachedForceFixture
} from './force-attached-fixture.js';
import {
  attemptRecord,
  conversationRecord,
  operationRecord
} from './force-fixture.js';
import { createRepoForceFixture } from './force-repo-fixture.js';
import { forceWindow } from './window.js';

const PR_URL = 'https://github.com/example/repo/pull/7';
const BEAD = /** @type {const} */ ({ kind: 'bead', bead_id: 'UI-1' });
const LIVE = { pid: 501, pgid: 501, started_at: 4_000 };

/** @type {{ dispose: () => void }[]} */
const fixtures = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const made of fixtures.splice(0)) {
    made.dispose();
  }
});

/**
 * @template {{ dispose: () => void }} T
 * @param {T} made
 * @returns {T}
 */
function keep(made) {
  fixtures.push(made);
  return made;
}

/**
 * @param {any} made
 * @param {Parameters<typeof forceWindow>[1]} subject
 */
function windowOf(made, subject) {
  return forceWindow(
    { workspace: made.workspace, runtime: made.runtime, att: made.att },
    subject
  );
}

/** @param {{ options: { target: { kind: string }, action: string }[] }} shown */
function namesOf(shown) {
  return shown.options.map(({ target, action }) => `${target.kind}.${action}`);
}

/** @param {Record<string, unknown>} [fields] */
const running = (fields) =>
  attemptRecord({
    attempt_id: 'UI-1-1',
    bead_id: 'UI-1',
    process_identity: LIVE,
    ...fields
  });

describe('operations of one Bead', () => {
  test('offers what the table has for each record the Bead stands on', () => {
    const made = keep(
      createAttachedForceFixture({
        queue: {
          queue: [{ bead_id: 'UI-1', added_at: 1 }],
          attempts: { 'UI-1-1': running({ status: 'paused' }) },
          interactive_sessions: {
            'UI-1:resolve': conversationRecord({ bead_id: 'UI-1' })
          }
        }
      })
    );

    const shown = windowOf(made, BEAD);

    expect(namesOf(shown)).toEqual([
      'attempt.resume',
      'attempt.end',
      'attempt.discard',
      'queue_entry.start',
      'queue_entry.remove',
      'conversation.settle',
      'bead.clear'
    ]);
    expect(shown.revision).toBe(made.queue().revision);
    expect(shown.options[1]).toMatchObject({
      target: { kind: 'attempt', attempt_id: 'UI-1-1' },
      about: '시도 UI-1-1 · 일시정지',
      label: '실행 끝내기',
      description: expect.stringContaining('작업 폴더와 브랜치는 그대로'),
      live: []
    });
  });

  test('only ends an attempt that was already continued', () => {
    const made = keep(
      createAttachedForceFixture({
        queue: {
          attempts: {
            'UI-1-1': running({ status: 'paused' }),
            'UI-1-2': running({
              attempt_id: 'UI-1-2',
              resumed_from: 'UI-1-1'
            })
          }
        }
      })
    );

    const { options } = windowOf(made, BEAD);

    expect(
      options
        .filter(({ target }) => target.attempt_id === 'UI-1-1')
        .map(({ action }) => action)
    ).toEqual(['end']);
  });

  /** What an `end` leaves that found no process it could identify. */
  const unconfirmedFixture = () =>
    keep(
      createAttachedForceFixture({
        queue: {
          attempts: {
            'UI-1-1': running({
              status: 'stopped',
              process_identity: null,
              started_at: null,
              finished_at: 200
            })
          },
          process_unconfirmed: {
            'UI-1': { attempt_id: 'UI-1-1', reason: 'identity_unknown', at: 5 }
          }
        }
      })
    );

  test('offers to look again and to start after an end nobody could confirm', () => {
    const made = unconfirmedFixture();

    const names = namesOf(windowOf(made, BEAD));

    expect(names).toContain('attempt.end');
    expect(names).toContain('queue_entry.start');
    expect(names).not.toContain('queue_entry.remove');
  });

  test('takes both of them from the row it lists as a leftover', async () => {
    const outcomes = [];
    for (const wanted of ['end', 'start']) {
      const made = unconfirmedFixture();
      const [{ subject }] = windowOf(made, null).leftovers;
      const option = windowOf(made, subject).options.find(
        ({ action }) => action === wanted
      );

      const answer = await made.force(
        /** @type {any} */ (option).target,
        wanted
      );

      outcomes.push([wanted, answer.outcome, made.spawns.length]);
    }

    expect(outcomes).toEqual([
      ['end', 'applied', 0],
      ['start', 'started', 1]
    ]);
  });

  test('lists a held run whose last Bead was cleared, to be settled from there', async () => {
    const made = keep(
      createRepoForceFixture({
        queue: (repo_id) => ({
          repo_operations: {
            ver: operationRecord({
              repo_id,
              kind: 'verify',
              state: 'running',
              execution_hold: 'cleanup_unconfirmed',
              hold_reason: 'supervisor_lost'
            })
          }
        })
      })
    );
    await made.force(BEAD, 'clear');

    const { leftovers } = windowOf(made, null);
    const offered = windowOf(made, leftovers[0]?.subject ?? BEAD);

    expect(leftovers).toEqual([
      {
        subject: { kind: 'repo_operation', operation_id: 'ver' },
        title: '검증 ver · 실행 중',
        detail: '종료 미확인 · 뒤의 실행을 막습니다'
      }
    ]);
    expect(namesOf(offered)).toEqual(
      expect.arrayContaining(['repo_operation.cancel', 'repo_operation.fail'])
    );
  });

  test('names the PR and commit it saw for a merge', () => {
    const made = keep(
      createAttachedForceFixture({
        queue: {
          pr_wait: [{ bead_id: 'UI-1', added_at: 1, pr_url: PR_URL }]
        }
      })
    );
    const before = namesOf(windowOf(made, BEAD));
    vi.spyOn(made.runtime.prObservations, 'get').mockReturnValue(
      /** @type {any} */ ({
        pr: { number: 7, state: 'OPEN', head_sha: HEAD_SHA }
      })
    );

    const shown = windowOf(made, BEAD);

    expect(before).not.toContain('pr_wait.merge');
    expect(shown.options.find(({ action }) => action === 'merge')?.pin).toEqual(
      { pr_number: 7, head_sha: HEAD_SHA }
    );
    expect(namesOf(shown)).toContain('review_hold.release');
  });

  test('offers to pass the review of a PR whose Bead names no spec', () => {
    const made = keep(
      createAttachedForceFixture({
        queue: {
          pr_wait: [{ bead_id: 'UI-1', added_at: 1, pr_url: PR_URL }]
        }
      })
    );
    vi.spyOn(made.runtime.prObservations, 'get').mockReturnValue(
      /** @type {any} */ ({
        pr: { number: 7, state: 'OPEN', head_sha: HEAD_SHA },
        review_receipt: { head_sha: HEAD_SHA, state: 'spec_id_missing' }
      })
    );

    const shown = windowOf(made, BEAD);

    expect(namesOf(shown)).toContain('review_hold.release');
  });

  test('says nothing of a Bead the Worker has no record of', () => {
    const made = keep(createAttachedForceFixture({}));

    const shown = windowOf(made, { kind: 'bead', bead_id: 'UI-unknown' });

    expect(shown.options).toEqual([]);
  });
});

describe('operations of a verification', () => {
  test.each([
    { stage: 'pre_merge', offered: false },
    { stage: 'post_merge', offered: true }
  ])('offer a skip $stage: $offered', ({ stage, offered }) => {
    const made = keep(
      createRepoForceFixture({
        queue: (repo_id) => ({
          repo_operations: {
            op: operationRecord({
              repo_id,
              kind: 'verify',
              verify_stage: stage,
              state: 'queued'
            })
          }
        })
      })
    );

    const shown = [
      ...namesOf(windowOf(made, BEAD)),
      ...namesOf(windowOf(made, { kind: 'repo_operation', operation_id: 'op' }))
    ];

    expect(shown.includes('bead.skip')).toBe(offered);
    expect(shown.includes('repo_operation.skip')).toBe(offered);
    expect(shown).toContain('repo_operation.pass');
  });
});

describe('a verification that never got a seat', () => {
  test('is offered to run again on the row of its PR', () => {
    const made = keep(
      createRepoForceFixture({
        queue: (repo_id) => ({
          repo_operations: {
            op: operationRecord({
              repo_id,
              kind: 'verify',
              verify_stage: 'pre_merge',
              state: 'cancelled',
              cancellation_reason: 'seat_wait_expired'
            })
          }
        })
      })
    );

    const { options } = windowOf(made, BEAD);

    expect(options).toContainEqual(
      expect.objectContaining({
        target: { kind: 'repo_operation', operation_id: 'op' },
        action: 'run',
        about: expect.stringContaining('자원 대기 만료 · 실행 안 됨')
      })
    );
  });
});

describe('the run a request would stand behind', () => {
  /** @param {string} state */
  function deployment(state) {
    return keep(
      createRepoForceFixture({
        declares: ['deploy'],
        answer_wait_ms: 60,
        processes: state === 'running' ? [{ pid: 600, started_at: 100 }] : [],
        beads: { 'UI-1': { status: 'resolved', metadata: { pr_url: PR_URL } } },
        queue: (repo_id) => ({
          pr_wait: [
            {
              bead_id: 'UI-1',
              added_at: 1,
              pr_url: PR_URL,
              merge_sha: 'a'.repeat(40),
              cleanup_cursor: 'repo_operations'
            }
          ],
          repo_operations: {
            op: operationRecord({
              repo_id,
              state,
              ...(state === 'running'
                ? {
                    started_at: 100,
                    process_identity: { pid: 600, pgid: 600, started_at: 100 }
                  }
                : {})
            })
          }
        })
      })
    );
  }

  test('is named on every operation that really waits, and on no other', async () => {
    const { options } = windowOf(deployment('running'), BEAD);

    /** @type {[string, boolean, boolean][]} */
    const compared = [];
    for (const { target, action, live } of options) {
      const answer = await deployment('running').force(target, action);
      compared.push([
        `${target.kind}.${action}`,
        live.some((run) => run.operation_id === 'op'),
        answer.outcome === 'queued'
      ]);
    }

    expect(compared.length).toBeGreaterThan(6);
    expect(compared.filter(([, named, waited]) => named !== waited)).toEqual(
      []
    );
    expect(compared).toContainEqual(['pr_wait.settle', true, true]);
    expect(compared).toContainEqual(['repo_operation.cancel', false, false]);
  });

  test('is absent when nothing runs', () => {
    const { options } = windowOf(deployment('queued'), {
      kind: 'repo_operation',
      operation_id: 'op'
    });

    expect(options.map(({ action, live }) => [action, live])).toEqual([
      ['run', []],
      ['pass', []],
      ['fail', []],
      ['skip', []],
      ['cancel', []]
    ]);
  });
});

describe('targets with no row', () => {
  const HOLD = {
    since: 100,
    generation: 1,
    targets: [
      {
        kind: 'outage',
        model: 'opus',
        account: null,
        detail: '',
        last_error: '',
        resets_at: null,
        rearm_count: 0,
        attempt_ids: []
      }
    ]
  };

  test('lists records, holds and waiting requests, and leaves drawn Beads out', () => {
    const made = keep(
      createAttachedForceFixture({
        queue: {
          queue: [{ bead_id: 'UI-2', added_at: 1 }],
          attempts: {
            // A person took this one off the Worker: only its record is left.
            'UI-1-1': running({
              status: 'paused',
              process_identity: null,
              withdrawn: { at: 5, from_status: 'running', from_cause: null }
            }),
            'UI-2-1': running({
              attempt_id: 'UI-2-1',
              bead_id: 'UI-2',
              status: 'failed',
              process_identity: null
            }),
            'UI-3-1': running({
              attempt_id: 'UI-3-1',
              bead_id: 'UI-3',
              status: 'done',
              process_identity: null,
              finished_at: 200
            }),
            'UI-4-1': running({ attempt_id: 'UI-4-1', bead_id: 'UI-4' })
          },
          provider_hold: { claude: HOLD },
          force_requests: {
            'request-queued': {
              request_id: 'request-queued',
              digest: 'd',
              target: { kind: 'repo_operation', operation_id: 'op' },
              action: 'run',
              actor: { kind: 'click' },
              reason: null,
              pin: null,
              at: 1,
              state: 'queued',
              outcome: 'queued',
              steps: [],
              skipped_checks: [],
              failure: null,
              waiting_for: {
                operation_id: 'other',
                generation: 'g',
                kind: 'deploy',
                bead_ids: ['UI-9']
              },
              finished_at: null,
              history: null
            }
          }
        }
      })
    );

    const { leftovers, options } = windowOf(made, null);

    expect(options).toEqual([]);
    expect(leftovers).toEqual([
      {
        subject: { kind: 'bead', bead_id: 'UI-1' },
        title: 'UI-1',
        detail: '시도 일시정지'
      },
      {
        subject: { kind: 'provider_hold', runner: 'claude' },
        title: '공급자 보류 · claude',
        detail: 'claude · 서비스 장애'
      },
      {
        subject: { kind: 'repo_operation', operation_id: 'op' },
        title: '기다리는 강제 요청 · 지금 다시 실행',
        detail: 'op · 배포 뒤에 섰습니다'
      }
    ]);
  });

  test('clears the Bead a person picked from the list', async () => {
    const made = keep(
      createAttachedForceFixture({
        queue: {
          attempts: {
            'UI-1-1': running({
              status: 'paused',
              process_identity: null,
              withdrawn: { at: 5, from_status: 'running', from_cause: null }
            })
          }
        }
      })
    );
    const [{ subject }] = windowOf(made, null).leftovers;
    const clear = windowOf(made, subject).options.at(-1);

    const answer = await made.force(
      /** @type {any} */ (clear).target,
      /** @type {any} */ (clear).action
    );

    expect(answer.outcome).toBe('applied');
    expect(windowOf(made, null).leftovers).toEqual([]);
  });
});
