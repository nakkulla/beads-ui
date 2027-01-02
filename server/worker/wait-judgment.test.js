import { afterEach, describe, expect, test, vi } from 'vitest';
import { isExternalWaitObservation } from '../../app/protocol.js';
import { interactiveTurnTail } from '../../app/views/worker/lanes.js';
import {
  __resetTimingSettingsForTest,
  __setTimingOverridesForTest
} from '../timing-settings.js';
import { createWaitJudge, projectExternalWait } from './attach.js';
import { TAKEOVER_SETTLE_MS } from './external-wait/takeover.js';
import {
  WAIT_THRESHOLDS,
  conversationVerdict,
  externalJobHeadline,
  humanResumeOf,
  judgeHumanResume,
  judgeWaitReasons,
  providerWaitResumeCandidate,
  providerWaitResumeSchedule
} from './wait-judgment.js';

const NOW = new Date(2026, 8, 15, 12, 0).getTime();
const ROOT = '/repo';
const MINUTE = 60_000;

describe('operation recovery wait reasons', () => {
  /** @param {Record<string, any>} [patch] */
  function operation(patch = {}) {
    return {
      state: 'failed',
      subjects: [{ bead_id: 'UI-consumer' }],
      finished_at: NOW - MINUTE,
      failure: { code: 'script_failed' },
      recovery: {
        disposition: 'repair',
        reason: null,
        handoff: { handoff_bead_id: 'UI-repair', recorded_at: NOW - 30_000 }
      },
      ...patch
    };
  }

  test('shows the repair reference for a subject waiting on cleanup', () => {
    const result = run({
      queue: queue({
        repo_operations: { op: operation() },
        pr_wait: [{ bead_id: 'UI-consumer' }]
      })
    });

    expect(result.wait_reasons).toContainEqual(
      expect.objectContaining({
        kind: 'recovery',
        headline: '수정 작업 대기 · UI-repair · 원인 script_failed',
        release: '수정 Bead의 PR·배포 뒤 [정리 재시도]',
        targets: [{ id: 'UI-repair', kind: 'issue' }],
        since: NOW - 30_000,
        verdict: 'normal',
        actions: []
      })
    );
    expect(result.wait_reasons[0].verdict_reason).toBeUndefined();
  });

  test.each(['unclassified', 'reconcile'])(
    'requests confirmation for operation recovery %s',
    (reason) => {
      const result = run({
        queue: queue({
          repo_operations: {
            op: operation({
              recovery: {
                disposition: reason === 'reconcile' ? 'reconcile' : 'wait',
                reason,
                handoff: null
              }
            })
          }
        })
      });

      expect(result.wait_reasons).toContainEqual(
        expect.objectContaining({
          kind: 'recovery',
          verdict: 'action_required',
          verdict_reason: expect.objectContaining({ code: 'decision' })
        })
      );
    }
  );

  test('suppresses only the failed verification under active repair', () => {
    const failed = operation({
      kind: 'verify',
      failure: { code: 'script_failed', summary: 'guard, install' },
      recovery: { disposition: 'reconcile' }
    });
    const repair = {
      attempt_id: 'repair',
      bead_id: 'UI-consumer',
      status: 'running',
      verify_repair: true,
      pr_url: 'pr'
    };
    const input = queue({
      attempts: { repair },
      verify_repairs: {
        pr: {
          bead_id: repair.bead_id,
          reservation: {
            attempt_id: repair.attempt_id,
            hold: { operation_id: 'op' }
          }
        }
      },
      repo_operations: {
        op: failed,
        other: { ...failed, failure: { summary: 'independent failure' } }
      }
    });

    const active = run({ queue: input });
    repair.status = 'failed';
    const ended = run({ queue: input });

    expect(active.wait_reasons.map((reason) => reason.headline)).toEqual([
      'independent failure'
    ]);
    expect(ended.wait_reasons.map((reason) => reason.headline)).toContain(
      'guard, install'
    );
  });

  test('requires a decision for operation verification', () => {
    const result = run({
      queue: queue({
        repo_operations: {
          op: operation({
            recovery: {
              disposition: 'wait',
              reason: 'verification',
              handoff: null
            }
          })
        }
      })
    });

    expect(result.wait_reasons).toContainEqual(
      expect.objectContaining({ kind: 'recovery', verdict: 'action_required' })
    );
  });

  test('keeps a schema-2 verification repair without a handoff visible', () => {
    const result = run({
      queue: queue({
        repo_operations: {
          op: operation({
            failure: { code: 'script_failed', summary: 'npm test 실패\n상세' },
            recovery: {
              classification: 'verification_failure',
              disposition: 'repair',
              reason: null,
              code_defect: false,
              handoff: null
            }
          })
        }
      })
    });

    expect(result.wait_reasons).toContainEqual(
      expect.objectContaining({
        kind: 'recovery',
        headline: 'npm test 실패',
        release: expect.stringContaining('[Worker에 작업 재개 요청]'),
        verdict: 'action_required',
        actions: [
          expect.objectContaining({ op: 'worker-resolve-in-session' }),
          expect.objectContaining({ op: 'worker-discard' })
        ]
      })
    );
  });

  test('leaves a code-defect repair to its handoff Bead', () => {
    const result = run({
      queue: queue({
        repo_operations: {
          op: operation({
            recovery: {
              disposition: 'repair',
              reason: null,
              code_defect: true,
              handoff: null
            }
          })
        }
      })
    });

    expect(result.wait_reasons).toEqual([]);
  });

  test.each([
    { cause_detail: { recovery: { reason: 'unclassified' } } },
    {
      cause: 'prerequisite_unmet',
      cause_detail: { blockers: [{ id: 'UI-blocker', status: 'open' }] }
    }
  ])(
    'keeps the existing attempt reason ahead of operation recovery %j',
    (patch) => {
      const result = run({
        queue: queue({
          attempts: { a: waiting(patch) },
          repo_operations: { op: operation() }
        })
      });

      expect(
        result.wait_reasons.filter(
          (row) => row.subject.bead_id === 'UI-consumer'
        )
      ).toHaveLength(1);
      expect(
        result.wait_reasons.some((row) =>
          row.headline.startsWith('수정 작업 대기')
        )
      ).toBe(false);
    }
  );

  test('shows one recovery row when multiple failed operations share a subject', () => {
    const result = run({
      queue: queue({
        repo_operations: { first: operation(), second: operation() }
      })
    });

    expect(
      result.wait_reasons.filter((row) => row.kind === 'recovery')
    ).toHaveLength(1);
  });

  test('omits a closed original Bead', () => {
    const result = run({
      queue: queue({ repo_operations: { op: operation() } }),
      blocker_facts: { 'UI-consumer': { status: 'closed' } }
    });

    expect(result.wait_reasons).toEqual([]);
  });

  test.each([
    { state: 'running' },
    { recovery: undefined },
    { dismissed: { at: 1 } },
    { superseded_by: 'new-op' }
  ])('omits inactive recovery evidence %j', (patch) => {
    expect(
      run({ queue: queue({ repo_operations: { op: operation(patch) } }) })
        .wait_reasons
    ).toEqual([]);
  });
});

describe('deploy condition wait rows (dotfiles-rnyd9)', () => {
  const POLICY = {
    failure_code: 'condition_wait',
    interval_ms: 30 * MINUTE,
    deadline_ms: 24 * 60 * MINUTE
  };

  /** @param {Record<string, any>} [patch] */
  function waitOperation(patch = {}) {
    return {
      kind: 'deploy',
      state: 'failed',
      source: 'automatic',
      subjects: [{ bead_id: 'UI-consumer' }],
      finished_at: NOW - 10 * MINUTE,
      superseded_by: null,
      failure: {
        code: 'condition_wait',
        summary: 'live checkout has uncommitted edits'
      },
      recovery: {
        classification: 'condition_wait',
        disposition: 'wait',
        reason: 'condition',
        code_defect: false,
        handoff: null
      },
      ...patch
    };
  }

  /** @param {Record<string, any>} operations */
  function judge(operations) {
    return run({
      queue: queue({ repo_operations: operations }),
      condition_wait_policy: POLICY
    }).wait_reasons;
  }

  test('keeps a row inside its deadline normal', () => {
    const [row] = judge({ op: waitOperation() });

    expect(row).toMatchObject({
      kind: 'recovery',
      verdict: 'normal',
      headline: '배포 조건 대기 · live checkout has uncommitted edits',
      actions: []
    });
    expect(row.verdict_reason).toBeUndefined();
  });

  test('keeps the row of a PR cleanup its completion intent drives normal', () => {
    const [row] = run({
      queue: queue({
        pr_wait: [{ bead_id: 'UI-consumer' }],
        completion_intents: { 'UI-consumer': { phase: 'cleaning' } },
        cleanup_failed: {
          'UI-consumer': { step: 'repo_operations', reason: 'condition_wait' }
        },
        repo_operations: { op: waitOperation() }
      }),
      condition_wait_policy: POLICY
    }).wait_reasons;

    expect(row).toMatchObject({
      verdict: 'normal',
      next_check_at: NOW + 20 * MINUTE
    });
  });

  test('carries the next recheck time inside the deadline', () => {
    const [row] = judge({ op: waitOperation() });

    expect(row.next_check_at).toBe(NOW + 20 * MINUTE);
    expect(row.release).toBe(
      '다음 자동 재확인 12:20 · 기한 09/16 11:50 — 지금 다시 돌리려면 [정리 재시도]'
    );
  });

  test('times the deadline from the chain head', () => {
    const [row] = judge({
      head: waitOperation({
        finished_at: NOW - 23 * 60 * MINUTE,
        superseded_by: 'tip'
      }),
      tip: waitOperation({ retry_of: 'head' })
    });

    expect(row.release).toContain('기한 09/15 13:00');
    expect(row.since).toBe(NOW - 23 * 60 * MINUTE);
  });

  test('asks for a decision once the deadline passed', () => {
    const [row] = judge({
      op: waitOperation({ finished_at: NOW - 25 * 60 * MINUTE })
    });

    expect(row).toMatchObject({
      verdict: 'action_required',
      verdict_reason: expect.objectContaining({ code: 'decision' }),
      release: '기한 지남 — [세션에서 해결]로 원인을 보거나 [정리 재시도]'
    });
    expect(row.next_check_at).toBeUndefined();
  });

  test('asks for a decision on a Bead-less manual run nothing rechecks', () => {
    const [row] = judge({
      op: waitOperation({
        source: 'manual',
        subjects: [{ bead_id: 'manual' }]
      })
    });

    expect(row).toMatchObject({
      headline: '배포 조건 대기 · live checkout has uncommitted edits',
      verdict: 'action_required'
    });
  });
});

/**
 * @param {Record<string, any>} [overrides]
 * @returns {Record<string, any>}
 */
function queue(overrides = {}) {
  return {
    attempts: {},
    admission: {},
    queue: [],
    serial_lanes: [],
    pr_wait: [],
    done: [],
    auto_advance: true,
    provider_hold: {},
    ...overrides
  };
}

/**
 * @param {Record<string, any>} [patch]
 * @returns {any}
 */
function external(patch = {}) {
  return {
    wait_id: 'w-0123456789ab',
    root_dir: '/repo',
    bead_id: 'UI-consumer',
    owner_kind: 'worker',
    stage: 'hold',
    budget: { turns_total: 3, turns_used: 3 },
    registered_at: new Date(NOW - 192 * MINUTE).toISOString(),
    next_observation_at: new Date(NOW + MINUTE).toISOString(),
    error_count: 0,
    last_error: null,
    jobs: [
      {
        adapter: 'slurm',
        ssh_host: 'wallace',
        job_id: '42',
        submitted_at: new Date(NOW - 192 * MINUTE).toISOString(),
        log_path: '/logs/job.log',
        state: 'RUNNING',
        observed_at: '2026-09-21T03:12:00Z',
        terminal: null
      }
    ],
    completion: null,
    resume: null,
    ...patch
  };
}

/** @param {Record<string, any>} [overrides] */
function waiting(overrides = {}) {
  return {
    attempt_id: 'a',
    bead_id: 'UI-consumer',
    status: 'waiting',
    finished_at: NOW - 60 * MINUTE,
    cause: 'prerequisite_unmet',
    cause_detail: { blockers: [{ id: 'UI-blocker', status: 'open' }] },
    ...overrides
  };
}

/**
 * One stored session-inquiry row (UI-gske §3.1) whose registered session the
 * last pass judged dead.
 *
 * @param {Record<string, any>} [patch]
 * @returns {any}
 */
function inquiryRow(patch = {}) {
  return {
    id: 'si-0123456789ab',
    repo: '/repo',
    ref: 'refs/set-aside/main/2026-10-13-base-sync',
    session_id: '11111111-1111-4111-8111-111111111111',
    runner: 'claude',
    cwd: '/repo',
    summary: '보관한 묶음을 다시 적용할까요?',
    bundles: [],
    related_beads: [],
    state: 'waiting',
    created_at: NOW - 10 * MINUTE,
    updated_at: NOW - 10 * MINUTE,
    notified_at: NOW - 10 * MINUTE,
    auto_resume_consumed: [],
    liveness: { state: 'dead', at: NOW - MINUTE, tmux: null },
    closed_reason: null,
    note: null,
    ...patch
  };
}

/** @param {Record<string, any>} [overrides] */
function run(overrides = {}) {
  return judgeWaitReasons({
    root_dir: ROOT,
    queue: queue(),
    now: NOW,
    ...overrides
  });
}

/** @param {Record<string, any>} [target] */
function provider(target = {}) {
  return queue({
    attempts: {
      a: waiting({
        runner: 'codex',
        status: 'paused',
        cause: 'provider_outage:usage_limit',
        cause_detail: { kind: 'provider_outage' }
      })
    },
    provider_hold: {
      codex: {
        since: NOW - MINUTE,
        targets: [
          {
            kind: 'usage_limit',
            account: 'abcdefghijk',
            rearm_count: 0,
            model: 'astra',
            attempt_ids: ['a'],
            resets_at: NOW + MINUTE,
            ...target
          }
        ]
      }
    }
  });
}

describe('recovery wait judgment', () => {
  afterEach(() => {
    __resetTimingSettingsForTest();
  });
  /** @param {Record<string, any>} [patch] */
  function providerWait(patch = {}) {
    return recoveryAttempt('provider', {
      cause: 'session_recovery_wait',
      provider_leaf_checked_at: NOW,
      ...patch
    });
  }

  test('selects an unheld provider wait even after its leaf judgment', () => {
    const attempt = providerWait();

    const candidate = providerWaitResumeCandidate(
      queue({ attempts: { a: attempt } }),
      attempt
    );

    expect(candidate).toBe(true);
  });

  test.each([
    'hold_member',
    'hold_target',
    'withdrawn',
    'dismissed',
    'discard',
    'running_sibling',
    'pending_sibling',
    'continued_sibling',
    'no_progress',
    'done',
    'newer',
    'live_session_lane'
  ])('excludes a provider wait with %s', (exclusion) => {
    const attempt = providerWait({
      ...(exclusion === 'withdrawn' ? { withdrawn: { at: NOW } } : {}),
      ...(exclusion === 'dismissed' ? { dismissed_at: NOW } : {}),
      ...(exclusion === 'live_session_lane'
        ? { status: 'running', exec: 'session' }
        : {}),
      ...(exclusion === 'no_progress'
        ? { cause_detail: { recovery: { reason: 'no_progress' } } }
        : {})
    });
    const material = queue({ attempts: { a: attempt } });
    if (exclusion === 'hold_member') {
      material.provider_hold_members = { a: { target_id: 'target' } };
    }
    if (exclusion === 'hold_target') {
      material.provider_hold = { codex: { targets: [{ attempt_ids: ['a'] }] } };
    }
    if (exclusion === 'discard') {
      material.discard_operations = {
        discard: { bead_id: attempt.bead_id, phase: 'archiving' }
      };
    }
    if (exclusion === 'done') {
      material.done = [{ bead_id: attempt.bead_id }];
    }
    if (
      [
        'running_sibling',
        'pending_sibling',
        'continued_sibling',
        'newer'
      ].includes(exclusion)
    ) {
      material.attempts.sibling = {
        attempt_id: 'sibling',
        bead_id: attempt.bead_id,
        status:
          exclusion === 'running_sibling'
            ? 'running'
            : exclusion === 'pending_sibling'
              ? 'pending'
              : 'failed',
        started_at: exclusion === 'newer' ? NOW + 1 : NOW - 2 * MINUTE,
        ...(exclusion === 'continued_sibling' ? { resumed_from: 'a' } : {})
      };
    }

    const candidate = providerWaitResumeCandidate(material, attempt);

    expect(candidate).toBe(false);
  });

  test.each(['claimed', 'resume_in_flight', 'running', 'settling'])(
    'excludes runtime ownership in %s',
    (owner) => {
      const attempt = providerWait();
      const key = owner === 'claimed' ? attempt.bead_id : attempt.attempt_id;
      const runtime = {
        [owner]: owner === 'running' ? new Map([[key, {}]]) : new Set([key])
      };

      const candidate = providerWaitResumeCandidate(
        queue({ attempts: { a: attempt } }),
        attempt,
        runtime
      );

      expect(candidate).toBe(false);
    }
  );

  test('selects a session-lane provider wait after its window settled', () => {
    const attempt = providerWait({ exec: 'session' });

    const candidate = providerWaitResumeCandidate(
      queue({ attempts: { a: attempt } }),
      attempt
    );

    expect(candidate).toBe(true);
  });

  test.each([
    [0, 3600],
    [1, 18000]
  ])('derives rung %i from the repeat count', (count, seconds) => {
    const attempt = providerWait({
      cause_detail: { recovery: { no_progress: { count } } }
    });

    const schedule = providerWaitResumeSchedule(attempt);

    expect(schedule).toEqual({
      at: NOW + seconds * 1000,
      step: count,
      total: 2
    });
  });

  test('reads a changed provider wait timing ladder at the next derivation', () => {
    const attempt = providerWait();
    __setTimingOverridesForTest({
      provider_wait_resume_delays_seconds: [60, 120]
    });

    const schedule = providerWaitResumeSchedule(attempt);

    expect(schedule?.at).toBe(NOW + MINUTE);
  });

  test.each([0, 8 * 60 * MINUTE])(
    'shows a normal automatic resume clock after %i ms',
    (elapsed) => {
      const attempt = providerWait();

      const result = run({
        queue: queue({ attempts: { a: attempt } }),
        now: NOW + elapsed
      }).wait_reasons[0];

      expect(result).toMatchObject({
        next_check_at: NOW + 60 * MINUTE,
        verdict: 'normal',
        release:
          '공급자·사용량 조건 해제를 기다리며, 예정 시각에 자동으로 이어갑니다(1/2).'
      });
      expect(
        result.actions.map((/** @type {any} */ action) => action.op)
      ).toEqual([
        'worker-resolve-in-session',
        'worker-attempt-resume',
        'worker-discard'
      ]);
    }
  );

  test('omits automatic resume timing when automatic advancement is off', () => {
    const attempt = providerWait();

    const [result] = run({
      queue: queue({ auto_advance: false, attempts: { a: attempt } })
    }).wait_reasons;

    expect(result.next_check_at).toBeUndefined();
    expect(result.release).not.toContain('자동');
  });

  test('shows the second provider wait rung on its card', () => {
    const attempt = providerWait({
      cause_detail: {
        recovery: { reason: 'provider', no_progress: { count: 1 } }
      }
    });

    const result = run({ queue: queue({ attempts: { a: attempt } }) })
      .wait_reasons[0];

    expect(result.next_check_at).toBe(NOW + 300 * MINUTE);
    expect(result.release).toContain('(2/2)');
  });
  /**
   * @param {string} reason
   * @param {Record<string, any>} [patch]
   * @returns {Record<string, any>}
   */
  function recoveryAttempt(reason, patch = {}) {
    return waiting({
      started_at: NOW - MINUTE,
      finished_at: NOW,
      cause: 'session_ended_unresolved',
      session_id: 'saved-session',
      cause_detail: {
        recovery: {
          classification: 'session_recovery_wait',
          disposition: 'wait',
          reason,
          policy_schema: 1
        }
      },
      ...patch
    });
  }

  test.each([
    'authority',
    'verification',
    'no_progress',
    'reconcile',
    'unclassified',
    'prerequisite'
  ])(
    'requires a decision for session recovery %s regardless of elapsed time',
    (token) => {
      const material = queue({ attempts: { a: recoveryAttempt(token) } });

      const result = run({ queue: material, now: NOW + 24 * 60 * MINUTE })
        .wait_reasons[0];

      expect(result).toMatchObject({
        kind: 'recovery',
        verdict: 'action_required',
        verdict_reason: { code: 'decision' }
      });
    }
  );

  /**
   * @param {Record<string, any>} [patch]
   * @returns {Record<string, any>}
   */
  function liveInquiry(patch = {}) {
    return {
      'UI-consumer:inquiry': {
        bead_id: 'UI-consumer',
        kind: 'inquiry',
        state: 'live',
        settled_at: null,
        turn_state: 'running',
        ...patch
      }
    };
  }

  const DISCARD_ONLY = [
    {
      op: 'worker-discard',
      label: '폐기',
      payload: { root_dir: ROOT, bead_id: 'UI-consumer', attempt_id: 'a' }
    }
  ];

  test('keeps the human decision without a live inquiry session', () => {
    const material = queue({
      attempts: { a: recoveryAttempt('verification') }
    });

    const result = run({ queue: material }).wait_reasons[0];

    expect(result).toMatchObject({
      verdict: 'action_required',
      verdict_reason: { code: 'decision', message: '사용자의 답변이 필요함' }
    });
    expect(result.actions.map((/** @type {any} */ a) => a.op)).toEqual([
      'worker-resolve-in-session',
      'worker-attempt-resume',
      'worker-discard'
    ]);
  });

  test.each(['question', 'limit'])(
    'asks for the inquiry answer while the live inquiry is at %s',
    (turn_state) => {
      const material = queue({
        attempts: { a: recoveryAttempt('verification') },
        interactive_sessions: liveInquiry({ turn_state })
      });

      const result = run({ queue: material }).wait_reasons[0];

      expect(result).toMatchObject({
        verdict: 'action_required',
        verdict_reason: {
          code: 'decision',
          message:
            '대화 세션이 답을 기다림 — Discord 스레드 또는 대화 세션 창에서 답'
        }
      });
      expect(result.actions.map((/** @type {any} */ a) => a.op)).toEqual([
        'worker-resolve-in-session',
        'worker-discard'
      ]);
    }
  );

  test.each(['running', 'idle', null])(
    'judges a live inquiry at %s as normal with discard only',
    (turn_state) => {
      const material = queue({
        attempts: { a: recoveryAttempt('verification') },
        interactive_sessions: liveInquiry({ turn_state })
      });

      const result = run({ queue: material }).wait_reasons[0];

      expect(result.verdict).toBe('normal');
      expect(result.verdict_reason).toBeUndefined();
      expect(result.actions).toEqual(DISCARD_ONLY);
    }
  );

  test('ignores a settled inquiry session', () => {
    const material = queue({
      attempts: { a: recoveryAttempt('verification') },
      interactive_sessions: liveInquiry({ settled_at: 5 })
    });

    const result = run({ queue: material }).wait_reasons[0];

    expect(result.verdict_reason).toEqual({
      code: 'decision',
      message: '사용자의 답변이 필요함'
    });
  });

  test('keeps provider recovery unchanged beside a live inquiry', () => {
    const material = queue({
      attempts: { a: recoveryAttempt('provider') },
      interactive_sessions: liveInquiry({ turn_state: 'question' })
    });

    const result = run({ queue: material }).wait_reasons[0];

    expect(result.verdict).toBe('normal');
    expect(result.actions.map((/** @type {any} */ a) => a.op)).toEqual([
      'worker-resolve-in-session',
      'worker-attempt-resume',
      'worker-discard'
    ]);
  });

  /**
   * @param {Record<string, any>} [record]
   * @param {Record<string, any>} [conversation]
   */
  function conversationQueue(record = {}, conversation = {}) {
    return queue({
      attempts: { a: recoveryAttempt('authority') },
      interactive_sessions: liveInquiry({
        attempt_id: 'a',
        mode: 'resume',
        launched_at: NOW - 10 * MINUTE,
        conversation: {
          stop: 'recovery:authority',
          processed_message_at: null,
          message_excerpt: null,
          result: null,
          handoff: null,
          takeover_notified_at: null,
          ...conversation
        },
        ...record
      })
    });
  }

  /** @param {any} result */
  const ops = (result) =>
    result.actions.map((/** @type {any} */ action) => action.op);

  test('judges a running conversation turn normal with discard only', () => {
    const material = conversationQueue(
      { turn_state: 'running' },
      { processed_message_at: NOW - MINUTE }
    );

    const result = run({ queue: material }).wait_reasons[0];

    expect(result.verdict).toBe('normal');
    expect(ops(result)).toEqual(['worker-discard']);
  });

  test.each(['idle', null])(
    'judges a starting conversation at %s normal before any message',
    (turn_state) => {
      const material = conversationQueue({ turn_state });

      const result = run({ queue: material }).wait_reasons[0];

      expect(result.verdict).toBe('normal');
      expect(ops(result)).toEqual(['worker-discard']);
    }
  );

  test('asks for the answer once an idle turn left a processed message', () => {
    const material = conversationQueue(
      { turn_state: 'idle' },
      { processed_message_at: NOW - MINUTE, message_excerpt: '어느 쪽?' }
    );

    const result = run({ queue: material }).wait_reasons[0];

    expect(result).toMatchObject({
      verdict: 'action_required',
      verdict_reason: {
        code: 'decision',
        message: '확인 필요 — Discord 스레드 또는 대화 세션 창에서 답'
      }
    });
    expect(ops(result)).toEqual([
      'worker-resolve-in-session',
      'worker-conversation-handoff',
      'worker-discard'
    ]);
  });

  test.each(['question', 'limit'])(
    'asks for the answer while the conversation is at %s',
    (turn_state) => {
      const material = conversationQueue({ turn_state });

      const result = run({ queue: material }).wait_reasons[0];

      expect(result.verdict).toBe('action_required');
      expect(result.actions[1]).toMatchObject({
        op: 'worker-conversation-handoff',
        label: '[Worker에 작업 재개 요청]',
        payload: { root_dir: ROOT, bead_id: 'UI-consumer', attempt_id: 'a' }
      });
    }
  );

  test.each([
    ['question', '확인 필요', 'Discord 스레드 또는 대화 세션 창에서 답'],
    ['limit', '한도', '한도가 풀리거나 계정을 바꾸면 이어짐']
  ])(
    'matches the wait reason to the %s conversation badge',
    (turn_state, label, detail) => {
      const material = conversationQueue({ turn_state });
      const record = material.interactive_sessions['UI-consumer:inquiry'];

      const result = run({ queue: material }).wait_reasons[0];
      const badge = interactiveTurnTail(record, NOW);

      expect([badge, result.verdict_reason]).toEqual([
        label,
        { code: 'decision', message: `${label} — ${detail}` }
      ]);
    }
  );

  test('judges a reserved handoff normal with discard only', () => {
    const material = conversationQueue(
      { state: 'exiting', turn_state: 'idle' },
      {
        processed_message_at: NOW - MINUTE,
        result: { kind: 'handoff', line: '인계 · 승인', at: NOW },
        handoff: {
          line: '인계 · 승인',
          source: 'result_line',
          message_at: NOW - MINUTE,
          reserved_at: NOW
        }
      }
    );

    const result = run({ queue: material }).wait_reasons[0];

    expect(result.verdict).toBe('normal');
    expect(ops(result)).toEqual(['worker-discard']);
  });

  test('judges a takeover normal with discard only', () => {
    const material = conversationQueue(
      { turn_state: 'running' },
      { result: { kind: 'takeover', line: '인수 · 끝까지 간다', at: NOW } }
    );

    const result = run({ queue: material }).wait_reasons[0];

    expect(result.verdict).toBe('normal');
    expect(ops(result)).toEqual(['worker-discard']);
  });

  test('offers the handoff button after the window vanished without a result line', () => {
    const attempt = recoveryAttempt('authority');
    attempt.cause_detail.conversation = {
      launched_at: NOW - 10 * MINUTE,
      ended_at: NOW,
      ended_by: 'pane_gone',
      refusal: null
    };

    const result = run({ queue: queue({ attempts: { a: attempt } }) })
      .wait_reasons[0];

    expect(result.verdict).toBe('action_required');
    expect(ops(result)).toEqual([
      'worker-resolve-in-session',
      'worker-conversation-handoff',
      'worker-discard'
    ]);
  });

  test.each([
    ['hold', []],
    ['handoff', ['worker-attempt-resume']],
    ['takeover', []]
  ])(
    'withholds the handoff button after a conversation ended by %s',
    (ended_by, resume) => {
      const attempt = recoveryAttempt('authority');
      attempt.cause_detail.conversation = {
        launched_at: NOW - 10 * MINUTE,
        ended_at: NOW,
        ended_by,
        refusal: null
      };

      const result = run({ queue: queue({ attempts: { a: attempt } }) })
        .wait_reasons[0];

      expect(ops(result)).toEqual([
        'worker-resolve-in-session',
        ...resume,
        'worker-discard'
      ]);
    }
  );

  test('offers the handoff button after a takeover window closed with handback_allowed', () => {
    const attempt = recoveryAttempt('authority');
    attempt.cause_detail.conversation = {
      launched_at: NOW - 10 * MINUTE,
      ended_at: NOW,
      ended_by: 'takeover',
      refusal: null,
      handback_allowed: true
    };

    const result = run({ queue: queue({ attempts: { a: attempt } }) })
      .wait_reasons[0];

    expect(ops(result)).toEqual([
      'worker-resolve-in-session',
      'worker-conversation-handoff',
      'worker-discard'
    ]);
  });

  test('names a not_open handback refusal on a closed takeover', () => {
    const attempt = recoveryAttempt('authority');
    attempt.cause_detail.conversation = {
      launched_at: NOW - 10 * MINUTE,
      ended_at: NOW,
      ended_by: 'takeover',
      refusal: 'not_open'
    };

    const result = run({ queue: queue({ attempts: { a: attempt } }) })
      .wait_reasons[0];

    expect(result.verdict_reason?.message).toContain('이어가기 거절: not_open');
    expect(ops(result)).not.toContain('worker-conversation-handoff');
  });

  test('names a handoff refusal on the returned decision', () => {
    const attempt = recoveryAttempt('authority');
    attempt.cause_detail.conversation = {
      launched_at: NOW - 10 * MINUTE,
      ended_at: NOW,
      ended_by: 'handoff',
      refusal: 'worktree_missing'
    };

    const result = run({ queue: queue({ attempts: { a: attempt } }) })
      .wait_reasons[0];

    expect(result.verdict_reason).toEqual({
      code: 'decision',
      message: '사용자의 답변이 필요함 · 이어가기 거절: worktree_missing'
    });
  });

  test('judges a parked conversation by the same table', () => {
    const material = queue({
      attempts: {
        a: waiting({
          status: 'parked',
          cause_detail: { awaiting_user: 'impl_review_conflict:design' }
        })
      },
      interactive_sessions: liveInquiry({
        turn_state: 'idle',
        conversation: {
          stop: 'awaiting_user=impl_review_conflict:design',
          processed_message_at: NOW - MINUTE,
          message_excerpt: '어느 쪽?',
          result: null,
          handoff: null,
          takeover_notified_at: null
        }
      })
    });

    const result = run({ queue: material }).wait_reasons[0];

    expect(result).toMatchObject({
      kind: 'awaiting_user',
      verdict: 'action_required'
    });
    expect(ops(result)).toContain('worker-conversation-handoff');
  });

  test('technical_wait keeps a stopped check visible without a decision request', () => {
    const attempt = {
      ...recoveryAttempt('no_progress'),
      worker_decision: { outcome: { action: 'wait' } }
    };

    const result = run({ queue: queue({ attempts: { a: attempt } }) })
      .wait_reasons[0];

    expect(result).toMatchObject({ kind: 'recovery', verdict: 'normal' });
    expect(ops(result)).toContain('worker-resolve-in-session');
  });

  test('uses only the first session blocker sentence as the headline', () => {
    const attempt = recoveryAttempt('authority');
    attempt.cause_detail.summary =
      '대기 · recovery:authority · blocker: 승인 범위를 골라 주세요\n둘째 줄';
    attempt.cause_detail.recovery.no_progress = { count: 3, key: 'repeat' };

    const result = run({ queue: queue({ attempts: { a: attempt } }) })
      .wait_reasons[0];

    expect(result.headline).toBe('승인 범위를 골라 주세요');
  });

  test('falls back to the release sentence when the session left no summary', () => {
    const result = run({
      queue: queue({ attempts: { a: recoveryAttempt('verification') } })
    }).wait_reasons[0];

    expect(result.headline).toBe(
      '검증 오류의 정정을 기다리며, 원인이 고쳐지면 이어갈 수 있습니다.'
    );
  });

  test.each(['saved-session', '', null, undefined])(
    'offers session resolution, Worker resume and discard for session %s',
    (session_id) => {
      const result = run({
        queue: queue({
          attempts: { a: recoveryAttempt('authority', { session_id }) }
        })
      }).wait_reasons[0];

      expect(result.actions).toEqual([
        {
          op: 'worker-resolve-in-session',
          label: '[이어하기]',
          payload: { root_dir: ROOT, bead_id: 'UI-consumer', attempt_id: 'a' }
        },
        {
          op: 'worker-attempt-resume',
          label: '[Worker에 작업 재개 요청]',
          title: '보존된 작업 공간에서 Worker가 같은 세션을 이어갑니다',
          payload: { root_dir: ROOT, bead_id: 'UI-consumer', attempt_id: 'a' }
        },
        {
          op: 'worker-discard',
          label: '폐기',
          payload: { root_dir: ROOT, bead_id: 'UI-consumer', attempt_id: 'a' }
        }
      ]);
    }
  );

  test.each(['approval', 'reconcile'])(
    'offers one Worker resume on an authority wait recorded as %s',
    (action) => {
      const attempt = {
        ...recoveryAttempt('authority'),
        worker_decision: { outcome: { action } }
      };

      const result = run({ queue: queue({ attempts: { a: attempt } }) })
        .wait_reasons[0];

      expect(
        ops(result).filter(
          (/** @type {string} */ op) => op === 'worker-attempt-resume'
        )
      ).toHaveLength(1);
    }
  );

  test('asks a person to release an authority wait recorded as an approval', () => {
    const attempt = {
      ...recoveryAttempt('authority'),
      worker_decision: { outcome: { action: 'approval' } }
    };

    const result = run({ queue: queue({ attempts: { a: attempt } }) })
      .wait_reasons[0];

    expect(result).toMatchObject({
      kind: 'recovery',
      verdict: 'action_required'
    });
  });

  test('withholds the Worker resume while a conversation is open', () => {
    const attempt = {
      ...recoveryAttempt('no_progress'),
      worker_decision: { outcome: { action: 'wait' } }
    };
    const material = queue({
      attempts: { a: attempt },
      interactive_sessions: liveInquiry({ turn_state: 'question' })
    });

    const result = run({ queue: material }).wait_reasons[0];

    expect(ops(result)).not.toContain('worker-attempt-resume');
  });

  test('uses prerequisite reasons when recovery carries actual blockers', () => {
    const attempt = recoveryAttempt('prerequisite');
    attempt.cause_detail.blockers = [{ id: 'UI-first', status: 'open' }];

    const result = run({
      queue: queue({ attempts: { a: attempt } })
    }).wait_reasons;

    expect(result.map((row) => row.kind)).toEqual(['prerequisite']);
  });

  test('keeps historic provider recovery out of overdue judgment', () => {
    const result = run({
      queue: queue({ attempts: { a: recoveryAttempt('provider') } }),
      now: NOW + 24 * 60 * MINUTE
    }).wait_reasons[0];

    expect(result.verdict).toBe('normal');
  });

  test('projects a direct Worker resume between provider session and discard actions', () => {
    const result = run({
      queue: queue({ attempts: { a: recoveryAttempt('provider') } })
    }).wait_reasons[0];

    expect(result.actions.map((action) => action.op)).toEqual([
      'worker-resolve-in-session',
      'worker-attempt-resume',
      'worker-discard'
    ]);
    expect(result.actions[1]).toMatchObject({
      label: '[Worker에 작업 재개 요청]',
      payload: { root_dir: ROOT, bead_id: 'UI-consumer', attempt_id: 'a' }
    });
  });

  test.each([
    ['authority', true],
    ['credential', true],
    ['no_progress', true],
    ['verification', true],
    ['reconcile', true],
    ['unclassified', true],
    ['prerequisite', false]
  ])('decides direct Worker resume for %s recovery as %s', (token, offered) => {
    const result = run({
      queue: queue({ attempts: { a: recoveryAttempt(token) } })
    }).wait_reasons[0];

    expect(
      result.actions.some((action) => action.op === 'worker-attempt-resume')
    ).toBe(offered);
  });

  test('requires a person for credential recovery', () => {
    const material = queue({ attempts: { a: recoveryAttempt('credential') } });

    const result = run({ queue: material }).wait_reasons[0];

    expect(result).toMatchObject({
      kind: 'recovery',
      verdict: 'action_required',
      verdict_reason: { code: 'decision' },
      resolution:
        '⋯ 다른 작업에서 [Worker에 작업 재개 요청]으로 막힌 곳부터 다시 확인하게 하거나, [이어하기]로 대화해 정한다'
    });
    expect(result.actions).toContainEqual(
      expect.objectContaining({
        op: 'worker-resolve-in-session',
        label: '[이어하기]'
      })
    );
  });

  test.each(['future_reason', 'constructor'])(
    'keeps unknown recovery reason %s raw',
    (token) => {
      const result = run({
        queue: queue({ attempts: { a: recoveryAttempt(token) } })
      }).wait_reasons[0];

      expect(result.headline).toBe(token);
    }
  );

  test('does not infer a finish clock', () => {
    const result = run({
      queue: queue({
        attempts: {
          a: recoveryAttempt('authority', { finished_at: undefined })
        }
      })
    }).wait_reasons[0];

    expect(result.since).toBeUndefined();
  });

  test.each([NOW - 2 * MINUTE, NOW + MINUTE])(
    'suppresses recovery while a writer is live at %s',
    (started_at) => {
      const result = run({
        queue: queue({
          attempts: {
            live: {
              attempt_id: 'live',
              bead_id: 'UI-consumer',
              status: 'running',
              started_at
            },
            a: recoveryAttempt('unclassified')
          }
        })
      });

      expect(result.wait_reasons).toEqual([]);
    }
  );

  test.each(['done', 'pr_wait'])(
    'omits recovery subjects already in %s',
    (lane) => {
      const result = run({
        queue: queue({
          [lane]: [{ bead_id: 'UI-consumer' }],
          attempts: { a: recoveryAttempt('unclassified') }
        })
      });

      expect(result.wait_reasons).toEqual([]);
    }
  );

  test.each([
    {
      ended: 'a later attempt took it over',
      successor: {
        next: {
          attempt_id: 'next',
          bead_id: 'UI-consumer',
          status: 'done',
          resumed_from: 'a',
          started_at: NOW - MINUTE,
          finished_at: NOW
        }
      }
    },
    {
      ended: 'its Bead closed',
      successor: {},
      blocker_facts: { 'UI-consumer': { status: 'closed' } }
    }
  ])(
    'omits the agy review wait of a released hold once $ended',
    ({ successor, blocker_facts }) => {
      const stale = providerWait({ started_at: NOW - 60 * MINUTE });
      stale.cause_detail.agy_review = {
        state: 'unconfirmed',
        reason: 'slot_hold_unavailable'
      };

      const result = run({
        queue: queue({ attempts: { a: stale, ...successor } }),
        blocker_facts
      });

      expect(result.wait_reasons).toEqual([]);
    }
  );
});

describe('wait judgment external work', () => {
  test('omits a closed Bead with a key but no record', () => {
    const result = run({
      blocker_facts: {
        'UI-consumer': {
          status: 'closed',
          external_wait: 'w-0123456789ab'
        }
      }
    });

    expect(result.wait_reasons).toEqual([]);
  });

  test.each(['hold', 'detached', 'completing'])(
    'omits a closed Bead with a live record at %s',
    (stage) => {
      const result = run({
        external_waits: [external({ stage })],
        blocker_facts: {
          'UI-consumer': {
            status: 'closed',
            external_wait: 'w-0123456789ab'
          }
        }
      });

      expect(result.wait_reasons).toEqual([]);
    }
  );

  test('projects the consumer headline without dependency targets', () => {
    const result = run({ external_waits: [external()] }).wait_reasons[0];

    expect(result).toMatchObject({
      subject: { bead_id: 'UI-consumer', root_dir: ROOT },
      headline: 'wallace 작업 42 · RUNNING · 경과 3h12m',
      release: '완료되면 같은 세션을 이어간다',
      verdict: 'normal',
      targets: []
    });
    expect(result.actions.map((action) => action.op)).toEqual([
      'external_wait_check',
      'external_wait_stop'
    ]);
  });

  test.each([
    [240000, 'normal'],
    [240001, 'overdue']
  ])('judges two Slurm intervals at %i ms', (age, verdict) => {
    const result = run({
      external_waits: [
        external({
          next_observation_at: new Date(NOW - Number(age)).toISOString()
        })
      ]
    });

    expect(result.wait_reasons[0].verdict).toBe(verdict);
  });

  describe('with the observation interval settings changed', () => {
    afterEach(() => {
      __resetTimingSettingsForTest();
    });

    test.each([
      [120000, 'normal'],
      [120001, 'overdue']
    ])('judges two overridden Slurm intervals at %i ms', (age, verdict) => {
      __setTimingOverridesForTest({
        external_wait_slurm_interval_seconds: 60
      });

      const result = run({
        external_waits: [
          external({
            next_observation_at: new Date(NOW - Number(age)).toISOString()
          })
        ]
      });

      expect(result.wait_reasons[0].verdict).toBe(verdict);
    });
  });

  test('marks three observation errors overdue and preserves the error line', () => {
    const result = run({
      external_waits: [external({ error_count: 3, last_error: 'ssh failed' })]
    }).wait_reasons[0];

    expect(result).toMatchObject({
      verdict: 'overdue',
      error: '관찰 오류 3회 · ssh failed'
    });
  });

  test.each([
    [
      'session',
      null,
      [
        'worker-resolve-in-session',
        'external_wait_resume',
        'external_wait_resume',
        'external_wait_stop'
      ]
    ],
    ['worker', null, ['external_wait_stop']],
    [
      'worker',
      { error: 'no_session_ref' },
      ['external_wait_resume', 'external_wait_resume', 'external_wait_stop']
    ],
    ['session', { error: null, attempt_id: 'reserved' }, ['external_wait_stop']]
  ])(
    'offers stage-aware completion actions for %s (%j)',
    (owner_kind, resume, actions) => {
      const result = run({
        external_waits: [
          external({
            owner_kind,
            resume,
            stage: 'completing',
            completion: { completed_at: new Date(NOW).toISOString() }
          })
        ],
        blocker_facts: { 'UI-consumer': { external_wait: 'w-0123456789ab' } }
      }).wait_reasons[0];

      expect(result.actions.map((action) => action.op)).toEqual(actions);
      expect(result.completed_at).toBe(NOW);
      expect(result.next_check_at).toBeUndefined();
      expect(result.notify_plan.on_complete).toBe(
        owner_kind === 'session' ? 'discord' : 'none'
      );
      if (resume?.error) {
        expect(result.verdict_reason?.message).toBe(
          '재개 실패 · no_session_ref'
        );
        expect(
          result.actions.slice(0, 2).map((action) => action.payload.mode)
        ).toEqual(['fork', 'fresh']);
      }
    }
  );

  test('labels hold actions with their stage-specific titles', () => {
    const next_at = new Date(2026, 8, 15, 12, 1).toISOString();

    const result = run({
      external_waits: [external({ next_observation_at: next_at })]
    }).wait_reasons[0];

    expect(
      result.actions.map((action) => [action.label, action.title])
    ).toEqual([
      ['[지금 확인]', '관찰을 지금 한 번 더 한다 (다음 예정 12:01)'],
      [
        '[관찰 중단]',
        'beads-ui가 이 작업을 더 지켜보지 않고 대기 키를 지운다 · 잡은 그대로'
      ]
    ]);
  });

  test('omits the next-check parenthetical when no observation is scheduled', () => {
    const result = run({
      external_waits: [external({ next_observation_at: undefined })]
    }).wait_reasons[0];

    expect(result.actions[0].title).toBe('관찰을 지금 한 번 더 한다');
  });

  test('orders session-owned completion exits before the detail-only release', () => {
    const result = run({
      external_waits: [
        external({
          owner_kind: 'session',
          stage: 'completing',
          completion: { completed_at: new Date(NOW).toISOString() }
        })
      ],
      blocker_facts: { 'UI-consumer': { external_wait: 'w-0123456789ab' } }
    }).wait_reasons[0];

    expect(
      result.actions.map(({ label, title, placement, confirm, payload }) => ({
        label,
        title,
        placement,
        confirm,
        mode: payload.mode
      }))
    ).toEqual([
      {
        label: '[이어하기]',
        title:
          '보존 세션을 같은 워크트리의 대화 세션 창에서 대화로 다시 엽니다 — Worker로 넘기면 Worker가 그 세션에서 attempt를 시작합니다',
        placement: 'card',
        confirm: undefined,
        mode: undefined
      },
      {
        label: '[이어하기]',
        title:
          '보존 세션을 같은 워크트리의 대화 세션 창에서 대화로 다시 엽니다 · 열리면 대기 키가 풀린다 · 원래 세션이 살아 있거나 확인되지 않으면 열지 않고 재개 명령을 복사한다',
        placement: 'detail',
        confirm: undefined,
        mode: 'session'
      },
      {
        label: '[Worker에 작업 재개 요청]',
        title: 'Worker가 보존 세션을 fork해 이어간다 — 이후 소유는 Worker',
        placement: 'card',
        confirm: undefined,
        mode: 'fork'
      },
      {
        label: '[대기 해제]',
        title:
          '이어가지 않고 대기 키를 지운다 · 잡은 그대로 · 이 대기의 표시는 카드와 상세에서 사라진다',
        placement: 'detail',
        confirm:
          '이어가지 않고 대기 키를 지웁니다. 잡은 그대로이고 이 대기의 표시는 카드와 상세에서 사라집니다. 계속할까요?',
        mode: undefined
      }
    ]);
  });

  test('offers the session resume again after a failed resume', () => {
    const result = run({
      external_waits: [
        external({
          owner_kind: 'session',
          stage: 'completing',
          resume: { mode: 'session', error: 'tmux_unavailable' },
          completion: { completed_at: new Date(NOW).toISOString() }
        })
      ],
      blocker_facts: { 'UI-consumer': { external_wait: 'w-0123456789ab' } }
    }).wait_reasons[0];

    expect(result.actions.map((action) => action.label)).toEqual([
      '[이어하기]',
      '[이어하기]',
      '[Worker에 작업 재개 요청]',
      '[새 세션으로]',
      '[대기 해제]'
    ]);
  });

  test('projects the 외부 작업 완료 session click as the one session op', () => {
    const result = run({
      external_waits: [
        external({
          owner_kind: 'session',
          stage: 'completing',
          completion: { completed_at: new Date(NOW).toISOString() }
        })
      ],
      blocker_facts: { 'UI-consumer': { external_wait: 'w-0123456789ab' } }
    }).wait_reasons[0];

    expect(
      result.actions.find((action) => action.op === 'worker-resolve-in-session')
    ).toMatchObject({
      placement: 'card',
      payload: { bead_id: 'UI-consumer', wait_id: 'w-0123456789ab' }
    });
  });

  test('omits the session resume from a worker-owned failed resume', () => {
    const result = run({
      external_waits: [
        external({
          owner_kind: 'worker',
          stage: 'completing',
          resume: { mode: 'fork', error: 'no_session_ref' },
          completion: { completed_at: new Date(NOW).toISOString() }
        })
      ],
      blocker_facts: { 'UI-consumer': { external_wait: 'w-0123456789ab' } }
    }).wait_reasons[0];

    expect(
      result.actions.some((action) => action.payload.mode === 'session')
    ).toBe(false);
  });

  test('asks for confirmation before the hold stop on the card', () => {
    const result = run({ external_waits: [external()] }).wait_reasons[0];

    expect(result.actions[1]).toMatchObject({
      label: '[관찰 중단]',
      placement: 'card',
      confirm:
        'beads-ui가 이 작업을 더 지켜보지 않고 대기 키를 지웁니다. 잡은 그대로이고 Worker가 이 Bead를 다시 집을 수 있게 됩니다. 계속할까요?'
    });
  });

  test('labels the fresh resume after a failed resume', () => {
    const result = run({
      external_waits: [
        external({
          stage: 'completing',
          resume: { error: 'no_session_ref' },
          completion: { completed_at: new Date(NOW).toISOString() }
        })
      ],
      blocker_facts: { 'UI-consumer': { external_wait: 'w-0123456789ab' } }
    }).wait_reasons[0];

    expect(
      result.actions.find((action) => action.payload.mode === 'fresh')
    ).toMatchObject({
      label: '[새 세션으로]',
      title: 'fork 없이 완료 페이로드로 새 Worker 세션을 연다'
    });
  });

  test('tells a session-owned completion to resume in session or hand off', () => {
    const result = run({
      external_waits: [
        external({
          owner_kind: 'session',
          stage: 'completing',
          completion: { completed_at: new Date(NOW).toISOString() }
        })
      ],
      blocker_facts: { 'UI-consumer': { external_wait: 'w-0123456789ab' } }
    }).wait_reasons[0];

    expect(result.release).toBe(
      '완료 · [이어하기] 또는 [Worker에 작업 재개 요청]'
    );
  });

  test('titles the stop action of a key without a record', () => {
    const result = run({
      blocker_facts: { 'UI-consumer': { external_wait: 'w-0123456789ab' } }
    }).wait_reasons[0];

    expect(result.actions[0]).toMatchObject({
      label: '[관찰 중단]',
      title: '레코드가 없는 대기 키를 지운다',
      placement: 'card',
      confirm: '레코드가 없는 대기 키를 지웁니다. 계속할까요?'
    });
  });

  test('fails closed when the detached record has no metadata key', () => {
    const result = run({ external_waits: [external({ stage: 'detached' })] })
      .wait_reasons[0];

    expect(result).toMatchObject({
      verdict: 'action_required',
      verdict_reason: { message: '키 없음' }
    });
  });

  test('requires action for an open Bead when the metadata key has no record', () => {
    const result = run({
      blocker_facts: {
        'UI-consumer': { status: 'open', external_wait: 'w-0123456789ab' }
      }
    }).wait_reasons[0];

    expect(result).toMatchObject({
      verdict: 'action_required',
      verdict_reason: {
        code: 'wait_record_missing',
        message: '대기 레코드 없음'
      }
    });
    expect(result.actions[0].op).toBe('external_wait_stop');
  });

  test('waits for a pending key set before judging a detached record', () => {
    const result = run({
      external_waits: [external({ stage: 'detached', key_write_pending: true })]
    }).wait_reasons[0];

    expect(result.verdict).toBe('normal');
  });

  test('waits for a pending key unset before judging a leftover key', () => {
    const result = run({
      external_waits: [external({ stage: 'stopped', key_write_pending: true })],
      blocker_facts: { 'UI-consumer': { external_wait: 'w-0123456789ab' } }
    });

    expect(result.wait_reasons).toEqual([]);
  });

  test('fails closed on a leftover key after its unset failed', () => {
    const result = run({
      external_waits: [
        external({
          stage: 'stopped',
          key_write_pending: false,
          last_error: 'external_wait unset readback disagrees'
        })
      ],
      blocker_facts: { 'UI-consumer': { external_wait: 'w-0123456789ab' } }
    }).wait_reasons[0];

    expect(result).toMatchObject({
      verdict: 'action_required',
      verdict_reason: { code: 'wait_record_missing' }
    });
  });

  test.each(['done', 'resumed', 'stopped'])(
    'omits terminal records at %s',
    (stage) => {
      const result = run({ external_waits: [external({ stage })] });

      expect(result.wait_reasons).toEqual([]);
    }
  );

  test('summarizes multiple jobs by terminal count', () => {
    const jobs = [
      external().jobs[0],
      { ...external().jobs[0], terminal: { exit_code: 0 } }
    ];

    expect(externalJobHeadline({ jobs }, NOW)).toBe('잡 2건 · 완료 1 · 실행 1');
  });
});

describe('wait judgment prerequisites', () => {
  const serial = queue({
    serial_lanes: [
      {
        id: 's1',
        entries: [{ bead_id: 'UI-head' }, { bead_id: 'UI-consumer' }]
      }
    ]
  });

  test('finds a blocker on the second serial entry without attempt or admission', () => {
    const result = run({
      queue: serial,
      bead_blocked_by: { 'UI-consumer': ['UI-blocker'] },
      blocker_facts: { 'UI-blocker': { title: '선행 작업', status: 'open' } }
    });

    expect(result.wait_reasons).toMatchObject([
      {
        kind: 'prerequisite',
        subject: { bead_id: 'UI-consumer' },
        headline: '',
        release: '선행이 닫히면 bd ready 재스캔으로 자동 복귀'
      }
    ]);
  });

  test('reads blocked_by past an admission record about something else', () => {
    const result = run({
      queue: queue({
        ...serial,
        admission: {
          'UI-consumer': { reason: 'spec_review_stale', stale: true }
        }
      }),
      bead_blocked_by: { 'UI-consumer': ['UI-blocker'] },
      blocker_facts: { 'UI-blocker': { status: 'open' } }
    });

    expect(result.wait_reasons).toMatchObject([
      { kind: 'prerequisite', subject: { bead_id: 'UI-consumer' } }
    ]);
  });

  test('leaves a running implementation attempt without a prerequisite reason', () => {
    const result = run({
      queue: queue({
        ...serial,
        attempts: { a: waiting({ status: 'running', cause_detail: {} }) }
      }),
      bead_blocked_by: { 'UI-consumer': ['UI-blocker'] }
    });

    expect(result.wait_reasons).toEqual([]);
  });

  test('judges a waiting attempt with blockers through the held branch', () => {
    const result = run({
      queue: queue({ ...serial, attempts: { a: waiting() } }),
      bead_blocked_by: { 'UI-consumer': ['UI-blocker', 'UI-extra'] }
    });

    expect(result.wait_reasons[0].targets).toEqual([
      { id: 'UI-blocker', kind: 'issue', status: 'open' }
    ]);
  });

  test('uses the held attempt finish time as the prerequisite start', () => {
    const finished_at = NOW - 12 * MINUTE;
    const result = run({
      queue: queue({ ...serial, attempts: { a: waiting({ finished_at }) } }),
      bead_blocked_by: { 'UI-consumer': ['UI-blocker'] }
    });

    expect(result.wait_reasons[0].since).toBe(finished_at);
  });

  test('uses the admission record time as the prerequisite start', () => {
    const admitted_at = NOW - 12 * MINUTE;
    const result = run({
      queue: queue({
        ...serial,
        admission: {
          'UI-consumer': {
            at: admitted_at,
            blockers: ['UI-blocker'],
            reason: 'prerequisite_unmet'
          }
        }
      }),
      bead_blocked_by: { 'UI-consumer': ['UI-blocker'] }
    });

    expect(result.wait_reasons[0].since).toBe(admitted_at);
  });

  test.each([{}, { 'UI-consumer': [] }])(
    'does not invent prerequisites from %j',
    (bead_blocked_by) => {
      const result = run({ queue: serial, bead_blocked_by });

      expect(result.wait_reasons).toEqual([]);
    }
  );

  test('unions attempt and admission blockers without counting duplicate ids', () => {
    const material = queue({
      ...serial,
      attempts: { a: waiting() },
      admission: {
        'UI-consumer': {
          reason: 'prerequisite_unmet',
          blockers: ['UI-blocker', 'UI-second']
        }
      }
    });

    const result = run({
      queue: material,
      bead_blocked_by: { 'UI-consumer': ['UI-blocker', 'UI-second'] }
    });

    expect(result.wait_reasons[0].targets.map((item) => item.id)).toEqual([
      'UI-blocker',
      'UI-second'
    ]);
  });

  test.each(['pr_wait', 'done', 'running'])('excludes %s subjects', (lane) => {
    const material =
      lane === 'running'
        ? queue({ ...serial, attempts: { a: waiting({ status: 'running' }) } })
        : queue({ ...serial, [lane]: [{ bead_id: 'UI-consumer' }] });

    const result = run({
      queue: material,
      bead_blocked_by: { 'UI-consumer': ['UI-blocker'] }
    });

    expect(result.wait_reasons).toEqual([]);
  });

  test.each([
    [
      'local blocked',
      { blocker_facts: { 'UI-blocker': { status: 'blocked' } } }
    ],
    [
      'local deferred',
      { blocker_facts: { 'UI-blocker': { status: 'deferred' } } }
    ],
    [
      'local worker-ineligible',
      {
        blocker_facts: {
          'UI-blocker': { status: 'in_progress', labels: ['worker-ineligible'] }
        }
      }
    ],
    [
      'foreign deferred readback',
      {
        bead_blocked_by: { 'UI-consumer': ['OTHER-a'] },
        foreign_readback: { 'OTHER-a': { rig: 'OTHER', status: 'deferred' } }
      }
    ]
  ])(
    'keeps a prerequisite wait normal for blocked, deferred and worker-ineligible blockers (%s)',
    (_label, facts) => {
      const result = run({
        queue: serial,
        bead_blocked_by: { 'UI-consumer': ['UI-blocker'] },
        ...facts
      }).wait_reasons[0];

      expect(result.kind).toMatch(/^prerequisite/);
      expect(result.verdict).toBe('normal');
      expect(result.verdict_reason).toBeUndefined();
    }
  );

  test('keeps an unknown foreign blocker unjudged despite a frozen blocked status', () => {
    const attempt = waiting({
      cause_detail: {
        blockers: [{ id: 'OTHER-a', rig: 'OTHER', status: 'blocked' }]
      }
    });

    const result = run({ queue: queue({ attempts: { a: attempt } }) })
      .wait_reasons[0];

    expect(result).toMatchObject({
      kind: 'prerequisite_foreign',
      verdict: 'normal',
      headline: '',
      release: '다른 저장소 선행이 닫히면 자동 복귀'
    });
  });

  test('omits a legacy base movement wait reason', () => {
    const result = run({
      queue: queue({
        attempts: { a: waiting({ cause: 'base_moved', cause_detail: {} }) }
      })
    });

    expect(result.wait_reasons).toEqual([]);
  });

  test.each([
    [WAIT_THRESHOLDS.grace_ms - 1, 'normal'],
    [WAIT_THRESHOLDS.grace_ms, 'overdue']
  ])(
    'projects a scheduled base movement at age %i as %s retry wait',
    (age, verdict) => {
      const material = queue({
        attempts: {
          a: waiting({
            cause: 'base_moved',
            cause_detail: { blockers: [] },
            retry: { cause: 'base_moved', next_at: NOW }
          })
        }
      });

      const result = run({ queue: material, now: NOW + Number(age) });

      expect(result.wait_reasons).toMatchObject([
        {
          kind: 'retry_wait',
          next_check_at: NOW,
          verdict,
          ...(verdict === 'overdue'
            ? { verdict_reason: { code: 'retry_stalled' } }
            : {})
        }
      ]);
    }
  );

  test('ignores an older waiting attempt after a newer run starts', () => {
    const result = run({
      queue: queue({
        attempts: {
          a: waiting({ started_at: 1 }),
          b: waiting({ attempt_id: 'b', status: 'running', started_at: 2 })
        }
      })
    });

    expect(result.wait_reasons).toEqual([]);
  });
});

describe('wait judgment holds and manual waits', () => {
  test.each(['usage_limit', 'outage'])(
    'asks for relogin on a credential hold of kind %s',
    (kind) => {
      const queue = provider({
        kind,
        detail: 'credential',
        resets_at: NOW - 10 * MINUTE
      });

      const [hold] = run({ queue }).wait_reasons;

      expect(hold).toMatchObject({
        headline: 'codex abcdefgh 로그인 풀림 · 재로그인 필요',
        release: '사용량 [관리]에서 재로그인 뒤 자동 프로브',
        verdict: 'normal',
        actions: [expect.objectContaining({ op: 'probe_now' })]
      });
      expect(hold).not.toHaveProperty('resets_at');
    }
  );

  test('offers a probe for a paused provider outage attempt', () => {
    const result = run({ queue: provider() });

    expect(result.wait_reasons).toMatchObject([
      {
        kind: 'provider_hold',
        subject: { bead_id: 'UI-consumer', root_dir: ROOT },
        actions: [
          {
            op: 'probe_now',
            label: '↻ 지금 프로브',
            payload: { root_dir: ROOT, runner: 'codex' }
          }
        ]
      }
    ]);
  });

  test('flags a stalled probe on a credential outage', () => {
    const queue = provider({
      kind: 'outage',
      detail: 'credential',
      next_probe_at: NOW - 5 * MINUTE
    });

    const [hold] = run({ queue }).wait_reasons;

    expect(hold).toMatchObject({
      verdict: 'overdue',
      verdict_reason: { code: 'probe_stalled' }
    });
  });

  test.each([
    { status: 'failed' },
    { cause: 'user_paused' },
    { cause: 'provider_outage' },
    { cause: undefined }
  ])('omits a hold for an attempt outside provider pause %j', (patch) => {
    const snapshot = provider();
    Object.assign(snapshot.attempts.a, patch);

    const result = run({ queue: snapshot });

    expect(result.wait_reasons).toEqual([]);
  });

  test('omits a hold when the latest attempt is not its target', () => {
    const snapshot = provider();
    snapshot.attempts.b = {
      ...snapshot.attempts.a,
      attempt_id: 'b',
      started_at: NOW
    };

    const result = run({ queue: snapshot });

    expect(result.wait_reasons).toEqual([]);
  });

  test.each([
    [new Date(2026, 8, 15, 23, 59, 59, 999).getTime(), '23:59'],
    [new Date(2026, 8, 16, 0, 0, 0, 0).getTime(), '00:00']
  ])('formats a reset at the local midnight boundary %i as %s', (at, clock) => {
    const result = run({ queue: provider({ resets_at: at }) }).wait_reasons[0];

    expect(result).toMatchObject({
      release: `리셋 ${clock} 뒤 자동 프로브 (상한 없음)`,
      resets_at: at,
      since: NOW - MINUTE
    });
  });

  test.each([
    [5 * MINUTE - 1, 'normal'],
    [5 * MINUTE, 'overdue']
  ])('checks the reset grace boundary %i', (age, verdict) => {
    const result = run({ queue: provider({ resets_at: NOW - Number(age) }) })
      .wait_reasons[0];

    expect(result).toMatchObject({
      verdict,
      ...(verdict === 'overdue'
        ? { verdict_reason: { code: 'reset_passed' } }
        : {})
    });
  });

  test('keeps a usage hold normal after its reset with a retired disarm marker', () => {
    const result = run({
      queue: provider({
        resets_at: NOW,
        last_error: 'auto_resume_disarmed:rearm_cap'
      })
    }).wait_reasons[0];

    expect(result.verdict).toBe('normal');
  });

  test('uses catalog identity and plan in a usage limit headline', () => {
    const result = run({
      queue: provider(),
      account_catalog: {
        abcdefghijk: { alias: '계정', plan: 'business', window: '5h' }
      }
    });

    expect(result.wait_reasons[0].headline).toBe(
      'codex 계정(business) 5h 한도 초과'
    );
  });

  test('falls back to the account key prefix without a catalog', () => {
    const result = run({ queue: provider() });

    expect(result.wait_reasons[0].headline).toBe('codex abcdefgh 한도 초과');
  });

  test('names spent workspace credits in a leaf limit headline', () => {
    const result = run({
      queue: provider({ limit_kind: 'workspace_credits' }),
      account_catalog: {
        abcdefghijk: { alias: '계정', plan: 'business', window: '5h' }
      }
    });

    expect(result.wait_reasons[0].headline).toBe(
      'codex 계정(business) 크레딧 소진'
    );
  });

  test('keeps the window headline for an account leaf limit', () => {
    const result = run({
      queue: provider({ limit_kind: 'account' }),
      account_catalog: {
        abcdefghijk: { alias: '계정', plan: 'business', window: '5h' }
      }
    });

    expect(result.wait_reasons[0].headline).toBe(
      'codex 계정(business) 5h 한도 초과'
    );
  });

  test('keeps automatic probing beyond three rearms', () => {
    const result = run({ queue: provider({ rearm_count: 3 }) }).wait_reasons[0];

    expect(result).toMatchObject({
      release: expect.stringMatching(/^리셋 .* 뒤 자동 프로브 \(상한 없음\)$/),
      verdict: 'normal'
    });
  });

  test.each([
    [5 * MINUTE - 1, 'normal'],
    [5 * MINUTE, 'overdue']
  ])(
    'checks outage probe grace %i without creating action-required',
    (age, verdict) => {
      const result = run({
        queue: provider({
          kind: 'outage',
          detail: '접속 실패',
          next_probe_at: NOW - Number(age),
          resets_at: NOW - 60 * MINUTE,
          last_error: 'auto_resume_disarmed:rearm_cap'
        })
      }).wait_reasons[0];

      expect(result).toMatchObject({
        verdict,
        ...(verdict === 'overdue'
          ? { verdict_reason: { code: 'probe_stalled' } }
          : {})
      });
    }
  );

  test('omits reset and resume-count language from outage holds', () => {
    const result = run({
      queue: provider({
        kind: 'outage',
        detail: '접속 실패',
        next_probe_at: NOW
      })
    }).wait_reasons[0];

    expect(result).toMatchObject({
      headline: 'codex 공급자 장애 · 접속 실패',
      release: '12:00에 자동 프로브 (상한 없음, ADR UI-o5ll)',
      next_check_at: NOW
    });
    expect(result).not.toHaveProperty('resets_at');
  });

  test('omits a retired systemic queue hold', () => {
    const result = run({
      queue: queue({
        hold: {
          kind: 'systemic',
          cause: 'verify_failed',
          bead_ids: ['UI-consumer']
        }
      })
    });

    expect(result.wait_reasons).toEqual([]);
  });

  test('builds the user-decision reason from a parked attempt', () => {
    const result = run({
      queue: queue({
        attempts: {
          a: waiting({
            status: 'parked',
            cause_detail: { awaiting_user: '방향 선택' }
          })
        }
      })
    });

    expect(result.wait_reasons[0]).toMatchObject({
      kind: 'awaiting_user',
      headline: '사용자 결정 대기 · 방향 선택',
      release:
        '같은 세션과의 대화에서 답하고 Worker로 넘기면 Worker가 이어간다',
      verdict_reason: { code: 'decision' }
    });
  });

  test('judges a parked decision normal while its inquiry session works', () => {
    const material = queue({
      attempts: {
        a: waiting({
          status: 'parked',
          cause_detail: { awaiting_user: '방향 선택' }
        })
      },
      interactive_sessions: {
        'UI-consumer:inquiry': {
          state: 'live',
          settled_at: null,
          turn_state: 'running'
        }
      }
    });

    const result = run({ queue: material }).wait_reasons[0];

    expect(result).toMatchObject({ kind: 'awaiting_user', verdict: 'normal' });
  });

  test('late delivery uses the matching current deadline without changing total wait', () => {
    const result = run({
      queue: queue({
        lineages: [
          {
            bead_id: 'UI-consumer',
            attempts: 1,
            origin_attempt_id: 'a',
            next_at: NOW
          }
        ],
        attempts: {
          a: waiting({
            status: 'retry_wait',
            retry: { cause: 'network', attempts: 1, next_at: NOW - 60 * MINUTE }
          })
        }
      })
    });

    expect(result.wait_reasons[0]).toMatchObject({
      kind: 'retry_wait',
      since: NOW - 60 * MINUTE,
      headline: 'network 재시도 대기',
      release: '12:00에 자동 재시도',
      verdict: 'normal',
      next_check_at: NOW
    });
  });

  test('omits legacy stale-work disposition reasons', () => {
    const result = run({
      queue: queue({
        queue: [{ bead_id: 'UI-consumer' }],
        admission: {
          'UI-consumer': {
            reason: 'worktree_stale_work',
            stale_work: { action_id: 'choose' }
          }
        }
      })
    });

    expect(result.wait_reasons).toEqual([]);
  });

  test('leaves all input material unchanged', () => {
    const input = {
      queue: queue({ attempts: { a: waiting() } }),
      bead_blocked_by: { 'UI-consumer': [] },
      observed_at: { settle_observed_at: {} },
      external_waits: [external({ stage: 'terminal_recorded' })]
    };
    const before = structuredClone(input);

    run(input);

    expect(input).toEqual(before);
  });
});

describe('wait-judge runtime', () => {
  test('projects changed records before broadcasting the judgment', async () => {
    const record = {
      ...external(),
      owner: { kind: 'worker', attempt_id: 'a' },
      worktree: '/repo/tree',
      execution_sha: 'a'.repeat(40)
    };
    const onChanged = vi.fn();
    const judge = createWaitJudge({
      workspace: ROOT,
      repo: ROOT,
      store: /** @type {any} */ ({
        snapshot: () => queue(),
        claimWaitNotifications: () => []
      }),
      listRecords: () => [record],
      requestSnapshot: /** @type {any} */ (
        async () => ({ ok: true, snapshot: {} })
      ),
      readFacts: async () => ({}),
      onChanged,
      now: () => NOW
    });

    await judge.refresh();
    record.error_count = 3;
    record.last_error = 'ssh failed';
    await judge.refresh();

    expect(judge.get().wait_reasons[0].verdict).toBe('overdue');
    expect(onChanged).toHaveBeenCalledTimes(2);
    expect(isExternalWaitObservation(projectExternalWait(record))).toBe(true);
    expect(projectExternalWait(record)).not.toHaveProperty('worktree');
    judge.stop();
  });

  /**
   * @param {Record<string, any>} deps
   */
  function pendingJudge(deps) {
    return createWaitJudge({
      workspace: ROOT,
      repo: ROOT,
      store: /** @type {any} */ ({
        snapshot: () => queue(),
        claimWaitNotifications: () => []
      }),
      requestSnapshot: /** @type {any} */ (
        async () => ({ ok: true, snapshot: {} })
      ),
      readFacts: async () => ({}),
      onChanged: vi.fn(),
      now: () => NOW,
      ...deps
    });
  }

  /** @param {Record<string, any>} [patch] */
  function stored(patch = {}) {
    return {
      ...external(patch),
      owner: { kind: 'worker', attempt_id: 'a' },
      worktree: '/repo/tree',
      execution_sha: 'a'.repeat(40)
    };
  }

  test('holds the verdict while a record key write is pending', async () => {
    const judge = pendingJudge({
      listRecords: () => [
        { ...stored({ stage: 'detached' }), key_write_pending: true }
      ]
    });

    await judge.refresh();

    expect(judge.get().wait_reasons[0].verdict).toBe('normal');
    judge.stop();
  });

  test('keeps the key write state out of the public projection', async () => {
    const judge = pendingJudge({
      listRecords: () => [
        { ...stored({ stage: 'detached' }), key_write_pending: true }
      ]
    });

    await judge.refresh();

    expect(judge.get().external_waits[0]).not.toHaveProperty(
      'key_write_pending'
    );
    judge.stop();
  });

  /** @param {import('vitest').Mock} claim */
  function claimedCodes(claim) {
    return claim.mock.calls.flatMap(([, keys]) =>
      keys.map((/** @type {string} */ key) => JSON.parse(key)[2])
    );
  }

  test('drops a round whose key unset settles during the facts read', async () => {
    let pending = true;
    let snapshots = 0;
    const record = stored({ stage: 'stopped' });
    const claim = vi.fn(() => []);
    const judge = pendingJudge({
      store: { snapshot: () => queue(), claimWaitNotifications: claim },
      listRecords: () => [{ ...record, key_write_pending: pending }],
      requestSnapshot: async () => {
        snapshots += 1;
        pending = false;
        return { ok: true, snapshot: {} };
      },
      readFacts: async () => ({
        blocker_facts: {
          'UI-consumer':
            snapshots === 1 ? { external_wait: record.wait_id } : {}
        }
      })
    });

    await judge.refresh();
    await judge.refresh();

    expect(claimedCodes(claim)).not.toContain('wait_record_missing');
    judge.stop();
  });

  test('drops a round whose stop starts and settles during the facts read', async () => {
    let stage = 'completing';
    const claim = vi.fn(() => []);
    const judge = pendingJudge({
      store: { snapshot: () => queue(), claimWaitNotifications: claim },
      listRecords: () => [{ ...stored({ stage }), key_write_pending: false }],
      requestSnapshot: async () => {
        stage = 'stopped';
        return { ok: true, snapshot: {} };
      },
      readFacts: async () => ({ blocker_facts: { 'UI-consumer': {} } })
    });

    await judge.refresh();
    await judge.refresh();

    expect(claimedCodes(claim)).not.toContain('wait_key_missing');
    judge.stop();
  });
});

describe('wait judgment prerequisite headline (UI-0bvr §4.2)', () => {
  const serial = queue({
    serial_lanes: [{ id: 's1', entries: [{ bead_id: 'UI-consumer' }] }]
  });

  test('leaves the prerequisite headline empty', () => {
    const result = run({
      queue: serial,
      bead_blocked_by: { 'UI-consumer': ['UI-blocker'] },
      blocker_facts: {
        'UI-blocker': { title: '선행 작업', status: 'open' }
      }
    });

    expect(result.wait_reasons[0].headline).toBe('');
  });

  test('carries each open blocker status on the reason targets', () => {
    const result = run({
      queue: serial,
      bead_blocked_by: { 'UI-consumer': ['UI-blocker', 'UI-second'] },
      blocker_facts: {
        'UI-blocker': { status: 'open' },
        'UI-second': { status: 'in_progress' }
      }
    });

    expect(result.wait_reasons[0].targets).toEqual([
      { id: 'UI-blocker', kind: 'issue', status: 'open' },
      { id: 'UI-second', kind: 'issue', status: 'in_progress' }
    ]);
  });

  test('omits a prerequisite reason after frozen blockers resolve', () => {
    const result = run({
      queue: queue({ attempts: { a: waiting() } }),
      bead_blocked_by: { 'UI-consumer': [] }
    });

    expect(result.wait_reasons).toEqual([]);
  });
});

describe('auto-advance-off queues (UI-3pu9 §3)', () => {
  test('emits no reason for idle parallel entries and serial lanes', () => {
    const result = run({
      queue: queue({
        auto_advance: false,
        queue: [{ bead_id: 'UI-parallel' }],
        serial_lanes: [
          {
            id: 's1',
            entries: [
              { bead_id: 'UI-serial-head' },
              { bead_id: 'UI-serial-tail' }
            ]
          }
        ]
      })
    });

    expect(result.wait_reasons).toEqual([]);
  });

  test('emits no start_now action anywhere', () => {
    const result = run({
      queue: queue({
        auto_advance: false,
        queue: [{ bead_id: 'UI-consumer' }, { bead_id: 'UI-idle' }]
      }),
      bead_blocked_by: { 'UI-consumer': ['UI-blocker'] }
    });

    expect(
      result.wait_reasons.flatMap((row) =>
        row.actions.map((action) => action.op)
      )
    ).toEqual([]);
  });

  test('omits a retired queue hold while auto advance is paused', () => {
    const result = run({
      queue: queue({
        auto_advance: false,
        hold: { kind: 'systemic', cause: 'disk_full', bead_ids: ['UI-idle'] }
      })
    });

    expect(result.wait_reasons).toEqual([]);
  });

  test('keeps the provider hold reason', () => {
    const result = run({
      queue: { ...provider(), auto_advance: false }
    });

    expect(result.wait_reasons.map((row) => row.kind)).toEqual([
      'provider_hold'
    ]);
  });

  test('keeps the prerequisite reason', () => {
    const result = run({
      queue: queue({
        auto_advance: false,
        queue: [{ bead_id: 'UI-consumer' }, { bead_id: 'UI-idle' }]
      }),
      bead_blocked_by: { 'UI-consumer': ['UI-blocker'] },
      blocker_facts: { 'UI-blocker': { title: '선행 작업', status: 'open' } }
    });

    expect(result.wait_reasons).toMatchObject([
      { kind: 'prerequisite', subject: { bead_id: 'UI-consumer' } }
    ]);
  });
});

test('marks a retry overdue exactly after its scheduled grace', () => {
  const material = queue({
    lineages: [
      {
        bead_id: 'UI-consumer',
        attempts: 1,
        origin_attempt_id: 'a',
        next_at: NOW
      }
    ],
    attempts: {
      a: waiting({
        status: 'retry_wait',
        retry: { cause: 'network', attempts: 1, next_at: NOW }
      })
    }
  });

  const before = run({
    queue: material,
    now: NOW + WAIT_THRESHOLDS.grace_ms - 1
  }).wait_reasons[0];
  const after = run({ queue: material, now: NOW + WAIT_THRESHOLDS.grace_ms })
    .wait_reasons[0];

  expect([before.verdict, after.verdict_reason?.code]).toEqual([
    'normal',
    'retry_stalled'
  ]);
});

describe('conversation answer-wait verdict (UI-18a5 §3.4)', () => {
  /**
   * One live conversation record of `kind`.
   *
   * @param {'inquiry'|'resolve'|'external_resume'} kind
   * @param {Record<string, any>} [patch]
   */
  function conversationRecord(kind, patch = {}) {
    return {
      kind,
      state: 'live',
      settled_at: null,
      turn_state: 'idle',
      conversation: {
        stop: 's',
        processed_message_at: 900,
        result: null,
        handoff: null
      },
      ...patch
    };
  }

  test.each(['inquiry', 'resolve', 'external_resume'])(
    'reads an idle turn after a processed message as the answer wait for %s',
    (kind) => {
      const record = conversationRecord(
        /** @type {'inquiry'|'resolve'|'external_resume'} */ (kind)
      );

      const verdict = conversationVerdict(record);

      expect(verdict).toBe('answer');
    }
  );

  test.each(['inquiry', 'resolve', 'external_resume'])(
    'reads a running turn as working for %s',
    (kind) => {
      const record = conversationRecord(
        /** @type {'inquiry'|'resolve'|'external_resume'} */ (kind),
        { turn_state: 'running' }
      );

      const verdict = conversationVerdict(record);

      expect(verdict).toBe('working');
    }
  );

  test('reads a decided result as ended', () => {
    const record = conversationRecord('resolve', {
      conversation: {
        stop: 's',
        processed_message_at: 900,
        result: { kind: 'hold', line: '보류 · x', at: 1 },
        handoff: null
      }
    });

    const verdict = conversationVerdict(record);

    expect(verdict).toBe('ended');
  });

  test('reads a record without a conversation as no conversation', () => {
    const record = conversationRecord('resolve', { conversation: null });

    const verdict = conversationVerdict(record);

    expect(verdict).toBeNull();
  });
});

describe('wait judgment takeover (UI-qbgj §3.4)', () => {
  const CAPACITY = {
    reason: 'Resources',
    est_start: '2026-10-08T13:38:00',
    partition: 'debug',
    ahead: { jobs: 39, cpus: 624 },
    slurm: {
      cpu_alloc: 112,
      cpu_total: 112,
      mem_alloc_mb: 900000,
      mem_total_mb: 1000000
    },
    host: { name: 'wallace', cpus: 112, load1: 61, mem_available_mb: 923648 },
    observed_at: '2026-09-15T02:59:00.000Z'
  };
  const FACTS = { 'UI-consumer': { external_wait: 'w-0123456789ab' } };

  /**
   * @param {Record<string, any>} [patch]
   * @returns {Record<string, any>}
   */
  function pendingJob(patch = {}) {
    return {
      adapter: 'slurm',
      ssh_host: 'wallace',
      job_id: '249043',
      submitted_at: new Date(NOW - 192 * MINUTE).toISOString(),
      log_path: '/logs/job.log',
      state: 'PENDING',
      observed_at: '2026-09-21T03:12:00Z',
      terminal: null,
      ...patch
    };
  }

  /**
   * @param {Record<string, any>} [patch]
   * @returns {any}
   */
  function judged(patch = {}) {
    return run({
      external_waits: [external({ jobs: [pendingJob()], ...patch })],
      blocker_facts: FACTS
    }).wait_reasons[0];
  }

  test.each([
    ['hold', 'worker'],
    ['detached', 'session']
  ])(
    'places ▶ 바로 실행 after [지금 확인] at %s for a %s owner',
    (stage, owner_kind) => {
      const result = judged({ stage, owner_kind });

      expect(
        result.actions.map((/** @type {any} */ action) => action.op)
      ).toEqual([
        'external_wait_check',
        'external_wait_takeover',
        'external_wait_stop'
      ]);
    }
  );

  test('carries the dialog material in the payload without a confirm', () => {
    const result = judged({ jobs: [pendingJob({ capacity: CAPACITY })] });

    expect(result.actions[1]).toEqual({
      op: 'external_wait_takeover',
      label: '▶ 바로 실행',
      title:
        'Slurm 249043 대기를 멈추고 같은 서버에서 바로 실행한다 · 원 Slurm 작업은 취소된다',
      placement: 'card',
      payload: {
        root_dir: ROOT,
        wait_id: 'w-0123456789ab',
        job_id: '249043',
        ssh_host: 'wallace',
        capacity: CAPACITY
      }
    });
  });

  test.each([
    ['a completing record', { stage: 'completing' }],
    ['two jobs', { jobs: [pendingJob(), pendingJob({ job_id: '249044' })] }],
    [
      'a process job',
      {
        jobs: [
          {
            adapter: 'process',
            pid: 4242,
            submitted_at: new Date(NOW).toISOString(),
            log_path: '/logs/run.log',
            state: 'PENDING',
            terminal: null
          }
        ]
      }
    ],
    ['a running job', { jobs: [pendingJob({ state: 'RUNNING' })] }],
    [
      'a takeover marker',
      {
        jobs: [
          pendingJob({
            takeover: {
              state: 'pending',
              requested_at: new Date(NOW).toISOString(),
              cpus: 16,
              mem_gb: 64
            }
          })
        ]
      }
    ]
  ])('withholds ▶ 바로 실행 for %s', (_label, patch) => {
    const result = judged(patch);

    expect(
      result.actions.map((/** @type {any} */ action) => action.op)
    ).not.toContain('external_wait_takeover');
  });

  test.each(['pending', 'unknown'])(
    'keeps a %s takeover marker inside the settle window off the action list',
    (state) => {
      const result = judged({
        stage: 'detached',
        jobs: [
          pendingJob({
            takeover: {
              state,
              requested_at: new Date(
                NOW - TAKEOVER_SETTLE_MS + MINUTE
              ).toISOString(),
              cpus: 16,
              mem_gb: 64
            }
          })
        ]
      });

      expect(result.verdict).not.toBe('action_required');
    }
  );

  test.each(['pending', 'unknown'])(
    'asks for the takeover result once a %s marker outlives the settle window',
    (state) => {
      const result = judged({
        stage: 'detached',
        jobs: [
          pendingJob({
            takeover: {
              state,
              requested_at: new Date(NOW - TAKEOVER_SETTLE_MS).toISOString(),
              cpus: 16,
              mem_gb: 64
            }
          })
        ]
      });

      expect(result).toMatchObject({
        verdict: 'action_required',
        verdict_reason: {
          code: 'takeover_unresolved',
          message: '바로 실행 결과 확인 필요(sjob takeover 249043 --result)'
        }
      });
    }
  );

  /** @param {string} stage */
  function unresolvedTakeover(stage) {
    return judged({
      stage,
      jobs: [
        pendingJob({
          takeover: {
            state: 'unknown',
            requested_at: new Date(NOW - TAKEOVER_SETTLE_MS).toISOString(),
            cpus: 16,
            mem_gb: 64
          }
        })
      ]
    });
  }

  test.each(['hold', 'detached'])(
    'projects the session continue op on an unresolved takeover at %s',
    (stage) => {
      const result = unresolvedTakeover(stage);

      expect(result.actions).toContainEqual(
        expect.objectContaining({
          op: 'worker-resolve-in-session',
          label: '[세션에서 해결]',
          placement: 'card',
          payload: {
            root_dir: ROOT,
            bead_id: 'UI-consumer',
            wait_id: 'w-0123456789ab'
          }
        })
      );
    }
  );

  test('replaces the resume release on an unresolved takeover', () => {
    const result = unresolvedTakeover('hold');

    expect(result.release).not.toBe('완료되면 같은 세션을 이어간다');
    expect(result.resolution).toContain('[세션에서 해결]');
  });

  test('names a local run by its sjob id in the headline', () => {
    const result = judged({
      jobs: [
        {
          adapter: 'sjob_local',
          ssh_host: 'wallace',
          local_id: 'L003',
          pid: 4242,
          cpus: 16,
          mem_gb: 64,
          takeover_from: {
            job_id: '249043',
            at: new Date(NOW).toISOString(),
            cancel_failed: false
          },
          submitted_at: new Date(NOW - 192 * MINUTE).toISOString(),
          log_path: '/logs/run.log',
          state: 'RUNNING',
          terminal: null
        }
      ]
    });

    expect(result.headline).toBe('wallace 작업 L003 · RUNNING · 경과 3h12m');
  });
});

describe('action_required invariant (UI-9w5l §3.1)', () => {
  const KEY = { 'UI-consumer': { external_wait: 'w-0123456789ab' } };
  const SETTLED_TAKEOVER = {
    state: 'unknown',
    requested_at: new Date(NOW - TAKEOVER_SETTLE_MS).toISOString(),
    cpus: 16,
    mem_gb: 64
  };
  const PENDING_SLURM = {
    adapter: 'slurm',
    ssh_host: 'wallace',
    job_id: '249043',
    submitted_at: new Date(NOW - 192 * MINUTE).toISOString(),
    log_path: '/logs/job.log',
    state: 'PENDING',
    terminal: null,
    takeover: SETTLED_TAKEOVER
  };

  /** @param {string} reason */
  function stalled(reason) {
    return waiting({
      cause: 'session_ended_unresolved',
      cause_detail: {
        recovery: {
          classification: 'session_recovery_wait',
          disposition: 'wait',
          reason,
          policy_schema: 1
        }
      }
    });
  }

  /** @param {Record<string, any>} record */
  function liveInquiry(record) {
    return {
      'UI-consumer:inquiry': {
        bead_id: 'UI-consumer',
        kind: 'inquiry',
        state: 'live',
        settled_at: null,
        ...record
      }
    };
  }

  /** @type {Array<[string, Record<string, any>]>} */
  const PRODUCERS = [
    [
      'stalled recovery without a live conversation',
      { queue: queue({ attempts: { a: stalled('authority') } }) }
    ],
    [
      'stalled recovery with a legacy inquiry at question',
      {
        queue: queue({
          attempts: { a: stalled('verification') },
          interactive_sessions: liveInquiry({ turn_state: 'question' })
        })
      }
    ],
    [
      'stalled recovery with a conversation waiting for the answer',
      {
        queue: queue({
          attempts: { a: stalled('authority') },
          interactive_sessions: liveInquiry({
            turn_state: 'limit',
            conversation: {
              stop: 'recovery:authority',
              processed_message_at: null,
              result: null,
              handoff: null
            }
          })
        })
      }
    ],
    [
      'parked decision without a live conversation',
      {
        queue: queue({
          attempts: {
            a: waiting({
              status: 'parked',
              cause_detail: { awaiting_user: '방향 확인' }
            })
          }
        })
      }
    ],
    [
      'paused run conversation waiting for the answer',
      {
        queue: queue({
          attempts: {
            a: waiting({ status: 'paused', cause: null, cause_detail: null })
          },
          interactive_sessions: liveInquiry({
            turn_state: 'question',
            conversation: {
              stop: 'paused',
              processed_message_at: null,
              result: null,
              handoff: null
            }
          })
        })
      }
    ],
    [
      'operation recovery decision',
      {
        queue: queue({
          repo_operations: {
            op: {
              state: 'failed',
              subjects: [{ bead_id: 'UI-consumer' }],
              finished_at: NOW - MINUTE,
              failure: { code: 'script_failed' },
              recovery: { disposition: 'wait', reason: 'unclassified' }
            }
          }
        })
      }
    ],
    [
      'unresolved takeover at hold',
      {
        external_waits: [external({ jobs: [PENDING_SLURM] })],
        blocker_facts: KEY
      }
    ],
    [
      'unresolved takeover on a detached record without its key',
      {
        external_waits: [external({ stage: 'detached', jobs: [PENDING_SLURM] })]
      }
    ],
    [
      'worker-owned failed resume',
      {
        external_waits: [
          external({
            stage: 'completing',
            resume: { mode: 'fork', error: 'spawn_failed' }
          })
        ],
        blocker_facts: KEY
      }
    ],
    [
      'session-owned failed resume',
      {
        external_waits: [
          external({
            owner_kind: 'session',
            stage: 'completing',
            resume: { mode: 'session', error: 'tmux_unavailable' }
          })
        ],
        blocker_facts: KEY
      }
    ],
    [
      'detached record without its key',
      { external_waits: [external({ stage: 'detached' })] }
    ],
    [
      'completing record without its key',
      {
        external_waits: [
          external({ stage: 'completing', owner_kind: 'session' })
        ]
      }
    ],
    [
      'detached record whose key names another wait',
      {
        external_waits: [external({ stage: 'detached' })],
        blocker_facts: { 'UI-consumer': { external_wait: 'w-ffffffffffff' } }
      }
    ],
    ['leftover key without a record', { blocker_facts: KEY }],
    [
      'session-inquiry row whose registered session died',
      {
        queue: queue({
          session_inquiries: { 'si-0123456789ab': inquiryRow() }
        })
      }
    ]
  ];

  test.each(PRODUCERS)(
    'pairs every action_required reason with a resolving op and a resolution (%s)',
    (_label, input) => {
      const required = run(input).wait_reasons.filter(
        (reason) => reason.verdict === 'action_required'
      );

      expect(required.length).toBeGreaterThan(0);
      for (const reason of required) {
        expect(reason.resolution).toEqual(expect.any(String));
        expect(reason.resolution?.trim()).not.toBe('');
        expect(
          reason.actions.some(
            (action) =>
              !['worker-discard', 'external_wait_check'].includes(action.op)
          )
        ).toBe(true);
      }
    }
  );

  test('points a completing record without its key at the detail release', () => {
    const result = run({
      external_waits: [external({ stage: 'completing', owner_kind: 'worker' })]
    }).wait_reasons[0];

    expect(result.verdict_reason?.code).toBe('wait_key_missing');
    expect(result.resolution).toContain('상세');
    expect(result.resolution).toContain('[대기 해제]');
  });

  test('leaves the resolution off a normal reason', () => {
    const result = run({
      external_waits: [external()],
      blocker_facts: KEY
    }).wait_reasons[0];

    expect(result.verdict).toBe('normal');
    expect(result).not.toHaveProperty('resolution');
  });
});

describe('session-inquiry rows (UI-gske §3.3)', () => {
  /**
   * @param {Record<string, any>} [patch]
   * @param {Record<string, any>} [interactive_sessions]
   */
  function judgeRow(patch = {}, interactive_sessions = {}) {
    return run({
      queue: queue({
        session_inquiries: { 'si-0123456789ab': inquiryRow(patch) },
        interactive_sessions
      })
    }).wait_reasons;
  }

  test('raises one awaiting_user reason keyed by the row key', () => {
    const reasons = judgeRow();

    expect(reasons).toHaveLength(1);
    expect(reasons[0]).toMatchObject({
      kind: 'awaiting_user',
      subject: { root_dir: ROOT, bead_id: 'session-inquiry:si-0123456789ab' },
      headline: '사람 필요 · 보관 …ain/2026-10-13-base-sync',
      release: '해소 세션에서 답하면 그 세션이 착지·폐기·보류를 끝낸다',
      subject_label: '보관 …ain/2026-10-13-base-sync'
    });
  });

  test('requires action on a dead waiting row without a conversation', () => {
    const [reason] = judgeRow();

    expect(reason.verdict).toBe('action_required');
    expect(reason.verdict_reason?.code).toBe('decision');
    expect(reason.actions).toEqual([
      {
        op: 'worker-resolve-in-session',
        label: '[이어하기]',
        payload: { inquiry_id: 'si-0123456789ab' }
      }
    ]);
  });

  test.each([
    [
      'a live registered session',
      { liveness: { state: 'alive', at: NOW, tmux: null } }
    ],
    [
      'an unverified registered session',
      { liveness: { state: 'unverified', at: NOW, tmux: null } }
    ],
    ['an unobserved registered session', { liveness: null }],
    ['a held row', { state: 'held' }]
  ])('keeps %s normal', (_label, patch) => {
    const [reason] = judgeRow(patch);

    expect(reason.verdict).toBe('normal');
    expect(reason.actions).toEqual([]);
  });

  test('keeps a dead row with a live conversation normal', () => {
    const [reason] = judgeRow(
      {},
      {
        'session-inquiry:si-0123456789ab:external_resume': {
          bead_id: 'session-inquiry:si-0123456789ab',
          kind: 'external_resume',
          state: 'live',
          settled_at: null
        }
      }
    );

    expect(reason.verdict).toBe('normal');
  });

  test('raises nothing for a closed row', () => {
    const reasons = judgeRow({ state: 'closed', closed_reason: 'ref_absent' });

    expect(reasons).toEqual([]);
  });
});

describe('paused row conversation handoff (UI-6kj0 §3.2)', () => {
  /**
   * One user-paused attempt, optionally patched into another pause.
   *
   * @param {Record<string, any>} [patch]
   */
  function pausedAttempt(patch = {}) {
    return {
      attempt_id: 'a',
      bead_id: 'UI-consumer',
      kind: 'implementation',
      status: 'paused',
      session_id: 's-1',
      finished_at: NOW - 30 * MINUTE,
      ...patch
    };
  }

  /**
   * A paused queue with the paused conversation record of `record`.
   *
   * @param {Record<string, any>} [record]
   * @param {Record<string, any>} [attempt]
   */
  function pausedQueue(record, attempt = {}) {
    return queue({
      attempts: { a: pausedAttempt(attempt) },
      ...(record
        ? {
            interactive_sessions: {
              'UI-consumer:inquiry': {
                bead_id: 'UI-consumer',
                attempt_id: 'a',
                kind: 'inquiry',
                mode: 'resume',
                state: 'live',
                settled_at: null,
                launched_at: NOW - 10 * MINUTE,
                turn_state: 'idle',
                conversation: {
                  stop: 'paused',
                  processed_message_at: NOW - MINUTE,
                  message_excerpt: '어디까지 했는지 정리했습니다',
                  result: null,
                  handoff: null,
                  takeover_notified_at: null
                },
                ...record
              }
            }
          }
        : {})
    });
  }

  /** @param {any} result */
  const ops = (result) =>
    result.actions.map((/** @type {any} */ action) => action.op);

  test('projects the conversation handoff while the paused conversation awaits an answer', () => {
    const material = pausedQueue({});

    const [result] = run({ queue: material }).wait_reasons;

    expect(result).toMatchObject({
      kind: 'awaiting_user',
      verdict: 'action_required',
      subject: { bead_id: 'UI-consumer', root_dir: ROOT }
    });
    expect(ops(result)).toEqual([
      'worker-resolve-in-session',
      'worker-conversation-handoff',
      'worker-discard'
    ]);
    expect(result.actions[1].payload.attempt_id).toBe('a');
  });

  test('projects nothing for a pause without a conversation', () => {
    const material = pausedQueue(undefined);

    const { wait_reasons } = run({ queue: material });

    expect(wait_reasons).toEqual([]);
  });

  test('projects nothing while the paused conversation runs a turn', () => {
    const material = pausedQueue({ turn_state: 'running' });

    const { wait_reasons } = run({ queue: material });

    expect(wait_reasons).toEqual([]);
  });

  test('projects nothing once the paused conversation ended in a takeover', () => {
    const material = pausedQueue({
      conversation: {
        stop: 'paused',
        processed_message_at: NOW - MINUTE,
        result: { kind: 'takeover', line: '이 대화에서 마무리 · x', at: 1 },
        handoff: null
      }
    });

    const { wait_reasons } = run({ queue: material });

    expect(wait_reasons).toEqual([]);
  });

  test.each([
    ['a provider outage', { cause: 'provider_outage:claude' }],
    ['an account preempt', { cause: 'account_preempt:x' }],
    ['a withdrawn attempt', { withdrawn: { at: NOW - MINUTE } }],
    ['a session-lane run', { exec: 'session' }]
  ])('projects nothing for %s', (_label, patch) => {
    const material = pausedQueue({}, patch);

    const { wait_reasons } = run({ queue: material });

    expect(
      wait_reasons.filter(
        (/** @type {any} */ reason) => reason.kind === 'awaiting_user'
      )
    ).toEqual([]);
  });
});

describe('a person resuming a stopped Worker', () => {
  /** @param {Record<string, any>} [patch] */
  function open(patch = {}) {
    return {
      attempt_id: 'a',
      bead_id: 'UI-1',
      status: 'running',
      transport: 'hub',
      hub_phase: 'live',
      started_at: NOW,
      continuity: {
        phase: 'waiting',
        slot: false,
        reason: 'authority',
        stop_id: 'stop-1',
        wait: 'authority'
      },
      ...patch
    };
  }

  /**
   * @param {string} reason
   * @param {Record<string, any>} [patch]
   */
  function closed(reason, patch = {}) {
    return {
      attempt_id: 'a',
      bead_id: 'UI-1',
      status: 'waiting',
      started_at: NOW,
      cause: 'session_recovery_wait',
      cause_detail: { recovery: { reason } },
      ...patch
    };
  }

  /** @param {any} attempt */
  const offer = (attempt) =>
    humanResumeOf(attempt, { attempts: { a: attempt } });

  /** @param {Record<string, any>} [patch] */
  function closedAuthority(patch = {}) {
    const attempt = closed('authority', {
      worker_decision: { outcome: { action: 'approval' } },
      ...patch
    });
    return run({ queue: { queue: [], attempts: { a: attempt } } })
      .wait_reasons[0];
  }

  test('names both exits of a closed stop that needs a person', () => {
    const result = closedAuthority();

    expect(result.verdict).toBe('action_required');
    expect(result.resolution).toContain('[Worker에 작업 재개 요청]');
    expect(result.resolution).toContain('[이어하기]');
  });

  /**
   * A window closed on a bare `실패`/`환경` line, and its one wait reason.
   *
   * @param {string} classification
   * @param {Record<string, any>} [queue]
   */
  function closedOnLine(classification, queue = {}) {
    const attempt = closed('unclassified', {
      cause_detail: {
        summary: '실패 · 권한 없음',
        recovery: {
          classification,
          disposition: 'wait',
          reason: 'unclassified'
        }
      }
    });
    return run({ queue: { queue: [], attempts: { a: attempt }, ...queue } })
      .wait_reasons[0];
  }

  /** @param {any} result */
  const ops = (result) =>
    result.actions.map((/** @type {any} */ action) => action.op);

  test.each(['past_failure_line', 'environment_line'])(
    'offers the Worker resume of a window closed on %s once',
    (classification) => {
      const result = closedOnLine(classification);

      expect(ops(result)).toEqual([
        'worker-resolve-in-session',
        'worker-attempt-resume',
        'worker-discard'
      ]);
    }
  );

  test('withholds that resume while a conversation is open on the stop', () => {
    const result = closedOnLine('past_failure_line', {
      interactive_sessions: {
        'UI-1:inquiry': {
          bead_id: 'UI-1',
          kind: 'inquiry',
          state: 'live',
          settled_at: null,
          launched_at: 1
        }
      }
    });

    expect(ops(result)).not.toContain('worker-attempt-resume');
  });

  test('asks nothing more of a person whose resume waits for a slot', () => {
    const result = closedAuthority({
      resume_reserved: { stop_id: 'a', at: NOW }
    });

    expect(result.verdict).toBe('normal');
    expect(result.resolution).toBeUndefined();
    expect(result.release).toContain('자리가 나면');
  });

  test('keeps asking while something else holds a reserved resume up', () => {
    const result = closedAuthority({
      resume_reserved: { stop_id: 'a', at: NOW },
      resume_refused: 'owner_mismatch'
    });

    expect(result.verdict).toBe('action_required');
    expect(result.resolution).toContain('예약');
  });

  test.each([
    ['refuses while the issue that fixes the stop is open', false, null],
    [
      'offers the original stop once that issue is closed',
      true,
      { stop_id: 'stop-1', reason: 'authority', window: 'open', grant: true }
    ]
  ])('%s', (_label, fixed, expected) => {
    const attempt = open({
      continuity: {
        phase: 'waiting',
        slot: false,
        reason: 'prerequisite',
        wait: 'prerequisite',
        stop_id: 'stop-1',
        original_wait: 'authority',
        fix_ids: ['UI-9'],
        ...(fixed ? { fixed: true } : {})
      }
    });

    expect(offer(attempt)).toEqual(expected);
  });

  test.each([
    'authority',
    'credential',
    'no_progress',
    'unclassified',
    'verification',
    'reconcile',
    'failure',
    'environment'
  ])('offers an open window waiting on %s', (wait) => {
    const attempt = open({
      continuity: { ...open().continuity, reason: wait, wait }
    });

    const result = offer(attempt);

    expect(result).toEqual({
      stop_id: 'stop-1',
      reason: wait,
      window: 'open',
      grant: wait === 'authority'
    });
  });

  test('offers a paused window that still carries its wait', () => {
    const attempt = open({
      status: 'paused',
      continuity: {
        phase: 'paused',
        slot: false,
        stop_id: 'stop-1',
        wait: 'authority'
      }
    });

    const result = offer(attempt);

    expect(result).toMatchObject({ stop_id: 'stop-1', window: 'open' });
  });

  test.each([
    ['a prerequisite', { continuity: { wait: 'prerequisite' } }],
    ['a provider limit', { continuity: { wait: 'provider' } }],
    ['a PR', { continuity: { wait: 'pr' } }],
    ['a deployment', { continuity: { wait: 'deployment' } }],
    ['an open question', { continuity: { question: true } }],
    ['a held question', { continuity: { disposition: 'hold' } }],
    ['work in progress', { continuity: { phase: 'work', wait: undefined } }],
    [
      'a reserved question',
      { worker_decision: { outcome: { action: 'ask' } } }
    ],
    ['a withdrawn attempt', { withdrawn: { at: 1 }, status: 'paused' }]
  ])('withholds the offer from %s', (_label, patch) => {
    const attempt = open({
      ...patch,
      continuity: {
        ...open().continuity,
        .../** @type {any} */ (patch).continuity
      }
    });

    const result = offer(attempt);

    expect(result).toBeNull();
  });

  test('inherits the stop of the window that closed', () => {
    const attempt = closed('authority', { continuity: open().continuity });

    const result = offer(attempt);

    expect(result).toEqual({
      stop_id: 'stop-1',
      reason: 'authority',
      window: 'closed',
      grant: true
    });
  });

  test.each([
    [{ reason: 'slot_wait' }, 'slot_wait'],
    [{ reason: 'owner_mismatch' }, 'delivery'],
    [{ phase: 'resuming', reason: undefined }, 'delivery']
  ])('reads the reserved resume of an open window at %o', (patch, pending) => {
    const attempt = open({
      continuity: { ...open().continuity, reserved: true, ...patch }
    });

    const result = offer(attempt);

    expect(result?.pending).toBe(pending);
  });

  test.each([
    [{}, 'slot_wait'],
    [{ resume_refused: 'prerequisite_unmet' }, 'delivery'],
    [{ resume_reserved: { stop_id: 'a', at: 1, spent_at: 2 } }, 'delivery']
  ])('reads the reserved resume of a closed wait with %o', (patch, pending) => {
    const attempt = closed('authority', {
      resume_reserved: { stop_id: 'a', at: 1 },
      ...patch
    });

    const result = offer(attempt);

    expect(result?.pending).toBe(pending);
  });

  test('names a closed stop after its attempt when none was recorded', () => {
    const result = offer(closed('no_progress'));

    expect(result).toEqual({
      stop_id: 'a',
      reason: 'no_progress',
      window: 'closed',
      grant: false
    });
  });

  test.each([
    ['prerequisite', { cause_detail: { blockers: [{ id: 'UI-2' }] } }],
    ['provider', {}],
    ['condition', {}],
    ['authority', { worker_decision: { outcome: { action: 'ask' } } }],
    ['authority', { cause_detail: { conversation: { ended_by: 'hold' } } }]
  ])('withholds the offer from a closed %s stop with %o', (reason, patch) => {
    const attempt = closed(reason, {
      ...patch,
      cause_detail: {
        recovery: { reason },
        .../** @type {any} */ (patch).cause_detail
      }
    });

    const result = offer(attempt);

    expect(result).toBeNull();
  });

  test('refuses a stop a child already continued', () => {
    const attempt = closed('authority');
    const child = open({ attempt_id: 'b', resumed_from: 'a' });

    const result = judgeHumanResume(attempt, {
      attempts: { a: attempt, b: child }
    });

    expect(result).toBe('already_resumed');
  });
});
