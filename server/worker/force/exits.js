/**
 * The force exit table (worker-force-api spec §3): every kind of state the
 * Worker holds, the operations a person can force on it, and what each one
 * skips. The handler, the 강제 조작 창 and the completeness test all read this
 * one table. An operation that is not here does not exist.
 *
 * @typedef {'attempt'|'bead'|'queue_entry'|'prerequisite'|'provider_hold'|'review_hold'|'pr_wait'|'repo_operation'|'cleanup'|'discard'|'conversation'|'external_wait'|'queue'} ForceTargetKind
 * @typedef {'end'|'resume'|'discard'|'clear'|'remove'|'start'|'skip'|'release'|'merge'|'settle'|'run'|'pass'|'fail'|'cancel'|'abandon'|'finish'|'patch'} ForceAction
 */
import { WAIVABLE_REVIEW_HOLDS } from './review-waiver.js';

/**
 * @typedef {Object} ForceExit
 * @property {string} label - The operation name the window shows.
 * @property {string} description - One line saying what the request skips.
 * @property {ReadonlyArray<string>} skips - The ordinary conditions skipped,
 * echoed in the response as `skipped_checks`.
 * @property {'pr'} [pin] - The caller must name the PR and commit it saw.
 * @property {'bead'|'operation'|'repository'|'cleanup'|'pre_merge_verify'} [waits_for] -
 * Whose running verify, deploy or job the request stands behind (spec §2): this
 * Bead's, this operation, the repository's one execution slot, whichever of
 * those the stopped cleanup step needs, or the verification of the Bead's open
 * PR. Absent when it waits for none.
 * @property {'always'} [reason] - A reason is required from every caller, not
 * only from a session.
 * @property {false} [ui] - Never offered in the window.
 */

/**
 * The identifier each target kind is named by. `repo_operation` and `bead`
 * accept the other's id too: a Bead-scoped request touches only that Bead's
 * link to a shared operation (spec §3).
 *
 * @type {Readonly<Record<ForceTargetKind, ReadonlyArray<string>>>}
 */
export const FORCE_TARGET_IDS = Object.freeze({
  attempt: ['attempt_id'],
  bead: ['bead_id'],
  queue_entry: ['bead_id'],
  prerequisite: ['bead_id'],
  provider_hold: ['runner'],
  review_hold: ['bead_id'],
  pr_wait: ['bead_id'],
  repo_operation: ['operation_id'],
  cleanup: ['bead_id'],
  discard: ['operation_id'],
  conversation: ['conversation_key'],
  external_wait: ['wait_id'],
  queue: []
});

/** Target fields a request may carry beside the required identifier. */
export const FORCE_TARGET_FIELDS = Object.freeze([
  'kind',
  'attempt_id',
  'bead_id',
  'operation_id',
  'runner',
  'target_id',
  'conversation_key',
  'wait_id'
]);

/** @type {ReadonlyArray<string>} */
const REPO_RESULT_SKIPS = Object.freeze([
  'script_exit_code',
  'execution_unconfirmed'
]);

/**
 * @type {Readonly<Record<ForceTargetKind, Readonly<Partial<Record<ForceAction, ForceExit>>>>>}
 */
export const FORCE_EXITS = Object.freeze({
  attempt: {
    end: {
      label: '실행 끝내기',
      description:
        '실행 중이면 끝내고 기록을 닫아 레인을 놓습니다. 작업 폴더와 브랜치는 그대로 둡니다.',
      skips: [
        'attempt_running',
        'already_resumed',
        'not_withdrawable',
        'parked',
        'recovery_wait',
        'identity_unknown'
      ]
    },
    resume: {
      label: '지금 잇기',
      description:
        '대기 조건을 건너뛰고 지금 이어서 실행합니다. 답하지 않은 질문이 있으면 그 질문으로 돌아갑니다.',
      skips: ['wait_condition', 'retry_backoff', 'provider_gate']
    },
    discard: {
      label: '폐기',
      description:
        '원본을 보관한 뒤 실행을 끝내고 PR·작업 폴더·브랜치를 정리합니다.',
      skips: ['identity_unknown', 'attempt_not_discardable', 'attempt_not_leaf']
    }
  },
  bead: {
    clear: {
      label: 'Worker 기록 모두 치우기',
      description:
        '이 Bead의 자리·시도·PR 대기·대화·정리 기록과 저장소 작업 연결을 모두 치웁니다. 작업 폴더와 브랜치는 그대로 둡니다.',
      skips: [
        'attempt_running',
        'repo_operation_active',
        'discard_in_progress',
        'conversation_open',
        'cleanup_not_stopped'
      ],
      waits_for: 'bead'
    },
    pass: {
      label: '이 Bead만 통과 처리',
      description:
        '저장소 작업의 실제 결과와 무관하게 이 Bead만 통과로 확정하고 정리로 넘깁니다.',
      skips: REPO_RESULT_SKIPS,
      waits_for: 'operation'
    },
    fail: {
      label: '이 Bead만 실패 처리',
      description:
        '저장소 작업의 실제 결과와 무관하게 이 Bead만 실패로 확정합니다.',
      skips: REPO_RESULT_SKIPS,
      waits_for: 'operation'
    },
    skip: {
      label: '이 Bead만 건너뛰기',
      description: '이 저장소 작업 없이 이 Bead의 정리를 이어 갑니다.',
      skips: REPO_RESULT_SKIPS,
      waits_for: 'operation'
    }
  },
  queue_entry: {
    remove: {
      label: '자리에서 빼기',
      description: '대기열·레인 자리에서 뺍니다.',
      skips: ['selection_changed']
    },
    start: {
      label: '지금 시작',
      description:
        '선행 작업·공급자 보류·레인 순서·자리 수와 무관하게 지금 시작합니다.',
      skips: [
        'prerequisite_unmet',
        'provider_gate',
        'serial_lane_not_head',
        'serial_lane_occupied',
        'slots_full',
        'queue_grace',
        'process_unconfirmed'
      ]
    }
  },
  prerequisite: {
    skip: {
      label: '선행 건너뛰기',
      description: '선행 작업이 닫히지 않았어도 이어서 실행합니다.',
      skips: ['prerequisite_unmet']
    }
  },
  provider_hold: {
    release: {
      label: '공급자 보류 풀기',
      description: '회복 확인을 기다리지 않고 보류를 풉니다.',
      skips: ['provider_probe']
    }
  },
  review_hold: {
    release: {
      label: '리뷰 조건 넘기기',
      description:
        '이 PR의 이 커밋에 한해 리뷰 영수증 조건만 넘깁니다. 머지 전 검증은 그대로 돕니다.',
      skips: ['review_receipt'],
      pin: 'pr'
    }
  },
  pr_wait: {
    merge: {
      label: '머지',
      description:
        '리뷰·공유 스펙·실행 기록 보류와 머지 전 검증 결과를 건너뛰고 병합합니다. 이 PR의 검증이 돌고 있으면 끝난 뒤 병합합니다. GitHub가 거절하면 병합하지 않습니다.',
      skips: [
        'review_receipt',
        'shared_spec',
        'execution_receipt',
        'resolution_yield',
        'verify',
        'attempt_running',
        'conversation_open',
        'discard_in_progress',
        'merge_shelved',
        'merge_decision_pending'
      ],
      pin: 'pr',
      waits_for: 'pre_merge_verify'
    },
    settle: {
      label: '완료로 내리기',
      description:
        '배포 없이 완료로 내립니다. 병합과 base 포함이 확인되지 않으면 행만 내리고 Bead는 닫지 않습니다.',
      skips: [
        'attempt_running',
        'repo_operation_active',
        'discard_in_progress',
        'conversation_open',
        'cleanup_not_stopped',
        'merge_sha_missing',
        'merge_sha_changed'
      ],
      waits_for: 'bead'
    },
    remove: {
      label: '행만 빼기',
      description: 'PR과 Bead는 그대로 두고 PR 대기 행만 뺍니다.',
      skips: ['attempt_running', 'conversation_open']
    }
  },
  repo_operation: {
    run: {
      label: '지금 다시 실행',
      description:
        '앞선 결과와 무관하게 지금 다시 실행합니다. 다른 검증·배포가 돌고 있으면 끝난 뒤 실행합니다.',
      skips: ['condition_wait', 'execution_unconfirmed', 'deploy_retry_stale'],
      waits_for: 'repository'
    },
    pass: {
      label: '통과로 확정',
      description:
        '스크립트 결과와 무관하게 통과로 확정하고 다음 단계로 넘깁니다. 다른 작업의 성공 근거로는 쓰이지 않습니다.',
      skips: REPO_RESULT_SKIPS,
      waits_for: 'operation'
    },
    fail: {
      label: '실패로 확정',
      description:
        '스크립트 결과와 무관하게 실패로 확정하고 예약된 재시도를 취소합니다.',
      skips: REPO_RESULT_SKIPS,
      waits_for: 'operation'
    },
    skip: {
      label: '건너뛰기',
      description: '이 작업 없이 정리를 이어 갑니다.',
      skips: REPO_RESULT_SKIPS,
      waits_for: 'operation'
    },
    cancel: {
      label: '끝내기',
      description:
        '대기 중이면 취소하고, 실행 중이면 끝내고 종료를 확인합니다.',
      skips: ['repo_operation_active']
    }
  },
  cleanup: {
    run: {
      label: '정리 다시 실행',
      description: '멈춘 단계부터 정리를 다시 실행합니다.',
      skips: ['condition_wait', 'cleanup_not_stopped', 'conversation_open'],
      waits_for: 'cleanup'
    },
    skip: {
      label: '정리 건너뛰기',
      description: '남은 정리를 건너뛰고 완료로 넘깁니다.',
      skips: ['cleanup_not_stopped', 'condition_wait'],
      waits_for: 'bead'
    }
  },
  discard: {
    abandon: {
      label: '폐기 포기',
      description:
        '어느 단계에서든 폐기를 멈춥니다. 이미 닫은 PR이나 지운 브랜치는 되돌리지 않습니다.',
      skips: ['phase_not_abandonable', 'operation_not_failed']
    },
    finish: {
      label: '폐기 마저 하기',
      description: '끝난 단계 다음부터 폐기를 이어 갑니다.',
      skips: ['operation_not_retryable']
    }
  },
  conversation: {
    settle: {
      label: '대화 기록 정산',
      description: '창은 닫지 않고 대화 기록만 끝난 것으로 정산합니다.',
      skips: ['conversation_open']
    }
  },
  external_wait: {
    resume: {
      label: '지금 이어 가기',
      description: '외부 작업이 끝나기를 기다리지 않고 지금 이어 갑니다.',
      skips: ['external_job_running']
    },
    end: {
      label: '대기 끝내기',
      description:
        '외부 작업 관찰을 멈추고 대기를 끝냅니다. 원격 작업은 그대로 둡니다.',
      skips: ['external_job_running']
    }
  },
  queue: {
    patch: {
      label: '대기열 상태 고치기',
      description: '대기열 상태의 한 경로를 새 값으로 바꿉니다.',
      skips: ['ownership_rules'],
      reason: 'always',
      ui: false
    }
  }
});

/** @type {ReadonlyArray<ForceAction>} */
const LEAF_ATTEMPT = Object.freeze(['resume', 'end', 'discard']);
/** @type {ReadonlyArray<ForceAction>} */
const LIVE_ATTEMPT = Object.freeze(['end', 'discard']);
/** @type {ReadonlyArray<ForceAction>} */
const CLOSED_ATTEMPT = Object.freeze(['end']);

/** @type {ReadonlyArray<ForceAction>} */
const LIVE_OPERATION = Object.freeze(['run', 'pass', 'fail', 'skip', 'cancel']);
/** @type {ReadonlyArray<ForceAction>} */
const ENDED_OPERATION = Object.freeze(['run', 'pass', 'fail', 'skip']);

/** @type {ReadonlyArray<ForceAction>} */
const PR_WAIT = Object.freeze(['merge', 'settle', 'remove']);
/** @type {ReadonlyArray<ForceAction>} */
const CLEANUP = Object.freeze(['run', 'skip']);
/** @type {ReadonlyArray<ForceAction>} */
const DISCARD = Object.freeze(['abandon', 'finish']);
/**
 * Phases no discard reaches any more. Their records name none of the children
 * the rest would delete, so there is nothing to finish them by.
 *
 * @type {ReadonlyArray<ForceAction>}
 */
const RETIRED_DISCARD = Object.freeze(['abandon']);

/**
 * Which operations stand for each value a Worker record can hold. The keys
 * are the vocabularies their owners export; `exits.test.js` walks those
 * exports, so a value added there without a line here fails the suite instead
 * of leaving a state nobody can force.
 *
 * @type {Readonly<Record<string, { target: ForceTargetKind, values: Readonly<Record<string, ReadonlyArray<ForceAction>>> }>>}
 */
export const FORCE_COVERAGE = Object.freeze({
  attempt_status: {
    target: 'attempt',
    values: {
      pending: LIVE_ATTEMPT,
      running: LIVE_ATTEMPT,
      paused: LEAF_ATTEMPT,
      retry_wait: LEAF_ATTEMPT,
      waiting: LEAF_ATTEMPT,
      parked: LEAF_ATTEMPT,
      failed: LEAF_ATTEMPT,
      orphaned: LEAF_ATTEMPT,
      stopped: LEAF_ATTEMPT,
      done: CLOSED_ATTEMPT,
      discarded: CLOSED_ATTEMPT,
      superseded: CLOSED_ATTEMPT
    }
  },
  // A cause never narrows the attempt's own exits. It only says which waiting
  // record the same tile also stands on.
  attempt_cause: {
    target: 'attempt',
    values: {
      prerequisite_unmet: LEAF_ATTEMPT,
      base_moved: LEAF_ATTEMPT,
      external_job: LEAF_ATTEMPT,
      spawn_failed: LEAF_ATTEMPT,
      codex_home_prepare_failed: LEAF_ATTEMPT,
      verify_cmd_spawn_error: LEAF_ATTEMPT,
      'verify_failed:gh_observation_failed': LEAF_ATTEMPT,
      'verify_failed:bd_read_failed': LEAF_ATTEMPT,
      'verify_failed:pr_missing': LEAF_ATTEMPT,
      'quickfix_landing_failed:bd_read_failed': LEAF_ATTEMPT,
      'session_failed:is_error': LEAF_ATTEMPT,
      session_ended_unresolved: LEAF_ATTEMPT,
      'session_ended_unresolved:background_shell': LEAF_ATTEMPT,
      'session_hard_stop:environment': LEAF_ATTEMPT,
      session_parked: LEAF_ATTEMPT,
      background_wait_timeout: LEAF_ATTEMPT,
      result_correction_failed: LEAF_ATTEMPT,
      result_correction_unknown: LEAF_ATTEMPT,
      result_correction_timeout: LEAF_ATTEMPT,
      result_line_missing_after_correction: LEAF_ATTEMPT,
      unknown: LEAF_ATTEMPT
    }
  },
  repo_operation_kind: {
    target: 'repo_operation',
    values: {
      verify: LIVE_OPERATION,
      deploy: LIVE_OPERATION,
      job: LIVE_OPERATION
    }
  },
  repo_operation_state: {
    target: 'repo_operation',
    values: {
      queued: LIVE_OPERATION,
      running: LIVE_OPERATION,
      retry_pending: LIVE_OPERATION,
      succeeded: ['run', 'fail'],
      failed: ENDED_OPERATION,
      cancelled: ENDED_OPERATION
    }
  },
  // A verification before the merge cannot be left out: [머지] goes past it
  // instead (ADR UI-lwxx-2). Its result can still be fixed.
  verify_stage: {
    target: 'repo_operation',
    values: {
      pre_merge: ['run', 'pass', 'fail', 'cancel'],
      post_merge: LIVE_OPERATION
    }
  },
  repo_operation_hold: {
    target: 'repo_operation',
    values: {
      cleanup_unconfirmed: LIVE_OPERATION,
      deployment_unconfirmed: LIVE_OPERATION
    }
  },
  repo_operation_cancellation: {
    target: 'repo_operation',
    values: {
      user_request: ENDED_OPERATION,
      deploy_skipped: ENDED_OPERATION,
      newer_verify: ENDED_OPERATION,
      forced_interrupt: ENDED_OPERATION,
      seat_wait_expired: ENDED_OPERATION
    }
  },
  cleanup_step: {
    target: 'cleanup',
    values: {
      base_containment: CLEANUP,
      repo_operations: CLEANUP,
      post_merge_jobs: CLEANUP,
      branch_cleanup: CLEANUP,
      parent_close: CLEANUP
    }
  },
  completion_phase: {
    target: 'pr_wait',
    values: {
      gating: PR_WAIT,
      holding: PR_WAIT,
      merging: PR_WAIT,
      cleaning: PR_WAIT,
      waiting_metadata: PR_WAIT,
      reviewing: PR_WAIT,
      retrying: PR_WAIT,
      waiting_followup: PR_WAIT,
      paused: PR_WAIT,
      needs_human: PR_WAIT,
      completed: PR_WAIT
    }
  },
  merge_hold: {
    target: 'pr_wait',
    values: {
      review_receipt_missing: PR_WAIT,
      review_receipt_stale: PR_WAIT,
      review_receipt_invalid: PR_WAIT,
      review_receipt_undetermined: PR_WAIT,
      shared_spec_unavailable: PR_WAIT,
      shared_spec_changed: PR_WAIT
    }
  },
  // `release` passes the review receipt alone. A changed shared design is
  // another condition, which only a forced merge goes past.
  review_hold: {
    target: 'review_hold',
    values: Object.fromEntries(
      WAIVABLE_REVIEW_HOLDS.map((reason) => [
        reason,
        /** @type {ForceAction[]} */ (['release'])
      ])
    )
  },
  discard_phase: {
    target: 'discard',
    values: {
      requested: DISCARD,
      backup_verified: DISCARD,
      runner_terminated: DISCARD,
      stale_worktree_removed: DISCARD,
      stale_local_ref_removed: DISCARD,
      pr_closed: DISCARD,
      worktree_removed: DISCARD,
      local_ref_removed: DISCARD,
      remote_ref_removed: DISCARD,
      phase_children_deleted: DISCARD,
      parent_reset: DISCARD,
      bead_opened: RETIRED_DISCARD,
      bead_pr_url_cleared: RETIRED_DISCARD,
      merged_revert: DISCARD,
      revert_source_observed: DISCARD,
      revert_local_prepared: DISCARD,
      revert_local_ready: DISCARD,
      revert_remote_pushed: DISCARD,
      revert_pr_created: DISCARD,
      revert_worktree_removed: DISCARD,
      revert_bead_resolved: DISCARD,
      revert_pr_url_bound: DISCARD,
      revert_pr_wait: DISCARD,
      rollback_base_sync: DISCARD,
      rollback_verified: DISCARD,
      rollback_source_cleanup: DISCARD,
      rollback_source_local_removed: DISCARD,
      rollback_source_remote_removed: DISCARD,
      rollback_revert_local_removed: DISCARD,
      rollback_revert_remote_removed: DISCARD,
      rollback_bead_opened: RETIRED_DISCARD,
      rollback_pr_url_cleared: RETIRED_DISCARD,
      rollback_finalized: DISCARD,
      rollback_phase_children_deleting: DISCARD,
      rollback_phase_children_deleted: DISCARD,
      done: ['finish'],
      abandoned: ['finish']
    }
  },
  conversation_kind: {
    target: 'conversation',
    values: {
      resolve: ['settle'],
      inquiry: ['settle'],
      external_resume: ['settle'],
      session_lane: ['settle'],
      spec_authoring: ['settle']
    }
  },
  external_wait_stage: {
    target: 'external_wait',
    values: {
      hold: ['resume', 'end'],
      done: ['resume', 'end'],
      detached: ['resume', 'end'],
      completing: ['resume', 'end'],
      resumed: ['end'],
      stopped: ['end']
    }
  },
  provider_hold_kind: {
    target: 'provider_hold',
    values: {
      outage: ['release'],
      usage_limit: ['release']
    }
  }
});

/**
 * The declared exit, or null when the pair is not in the table.
 *
 * @param {unknown} kind
 * @param {unknown} action
 * @returns {ForceExit|null}
 */
export function forceExit(kind, action) {
  const actions = Object.hasOwn(FORCE_EXITS, String(kind))
    ? /** @type {Record<string, ForceExit>} */ (
        FORCE_EXITS[/** @type {ForceTargetKind} */ (kind)]
      )
    : null;
  return actions && Object.hasOwn(actions, String(action))
    ? actions[String(action)]
    : null;
}

/**
 * Whether a repository operation takes an action whatever its state. An action
 * on something else than the operation is not its to refuse. The request, the
 * exit itself and the 강제 조작 창 all ask here.
 *
 * @param {{ kind: string, verify_stage?: string }} operation
 * @param {ForceAction} action
 */
export function operationTakes(operation, action) {
  const staged =
    operation.kind === 'verify'
      ? coveredActions('verify_stage', operation.verify_stage)
      : null;
  return (
    staged === null ||
    !LIVE_OPERATION.includes(action) ||
    staged.includes(action)
  );
}

/**
 * The operations that stand for one value of a covered vocabulary, or null
 * when the table does not know the value.
 *
 * @param {string} vocabulary
 * @param {unknown} value
 * @returns {ReadonlyArray<ForceAction>|null}
 */
export function coveredActions(vocabulary, value) {
  const covered = FORCE_COVERAGE[vocabulary]?.values;
  return covered && Object.hasOwn(covered, String(value))
    ? covered[String(value)]
    : null;
}
