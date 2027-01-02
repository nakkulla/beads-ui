import {
  isImplementationAttempt,
  latestImplementationAttempts
} from '../../app/utils/active-attempts.js';
import {
  latestTerminalAttempt,
  resolvesConflict,
  reviewSessionAttemptBadges,
  sumAttemptWorkMs
} from '../../app/utils/attempt-history.js';
import {
  sumAttemptUsage,
  summarizeUsage
} from '../../app/utils/token-usage.js';
import { liveRetry } from '../worker/queue-hold.js';
import { humanResumeOf } from '../worker/wait-judgment.js';

const ATTEMPT_FIELDS = [
  'attempt_id',
  'bead_id',
  'kind',
  'origin',
  'status',
  'cause',
  'started_at',
  'finished_at',
  'dismissed_at',
  'resumed_from',
  'continuation_mode',
  'serial_lane_id',
  'conflict_resolution',
  'target_base',
  'done_kind',
  'runner',
  'model',
  'effort',
  'observed_effort',
  'speed',
  'session_id',
  'session_return',
  'bead_session_ref',
  'exec',
  'exec_values',
  'exec_default_preset_id',
  'exec_default_preset_revision',
  'impl_actor',
  'quickfix_lane',
  'claude_account',
  'codex_account',
  'withdrawn',
  // PR 대기 행은 done attempt의 Discord 전달 상태를 읽는다.
  'discord_delivery'
];

const ACTIVE_FIELDS = [
  'base_oid',
  'head_oid',
  'merge_sha',
  'last_event_at',
  'last_activity',
  'legs',
  'codex_children',
  'usage',
  'usage_legs',
  'usage_segments',
  'retry',
  'halted_auto_advance',
  'quickfix_landing',
  'quickfix_deploy',
  'worktree',
  'worktree_path',
  'resume_refused',
  'attempt_failure_resume_pending',
  'continuation_choice',
  'auto_resume_refused',
  'auto_resume_refusal',
  'live_preempt_last_skip',
  'delegation_sessions',
  'continuity',
  'control',
  'hub_handoff_accounts',
  'session_unconfirmed',
  'hub_unconfirmed',
  'restored_window',
  'restored_window_reason',
  'result_unconfirmed_notified',
  'verify_repair',
  'pr_url',
  'auto_resume_kind',
  'account_switched_from',
  'external_conflict',
  'difficulty'
];

/**
 * @param {Record<string,any>} record
 * @param {string[]} fields
 */
function pickFields(record, fields) {
  return Object.fromEntries(
    fields
      .filter((key) => Object.hasOwn(record, key))
      .map((key) => [key, record[key]])
  );
}

/**
 * Only the recorded assignment chip and its dialog need historical settings.
 *
 * @param {Record<string, any>} difficulty
 */
function recordedAssignment(difficulty) {
  const assignment = pickFields(difficulty, [
    'status',
    'grade',
    'rating_source',
    'source',
    'name',
    'mismatch',
    'legacy',
    'dispatch',
    'session_read_failed',
    'reason',
    'values',
    'recommendation',
    'sources'
  ]);
  const controller = difficulty.controller;
  if (controller) {
    assignment.controller = pickFields(controller, [
      'status',
      'axes',
      'reason',
      'grade_table'
    ]);
    const selection = controller.selection;
    if (selection) {
      const selected = pickFields(selection, [
        'runtime',
        'model',
        'effort',
        'source',
        'tier',
        'effort_range',
        'table_version',
        'assessment'
      ]);
      if (selection.controller_grade_table) {
        selected.controller_grade_table = pickFields(
          selection.controller_grade_table,
          ['source', 'revision']
        );
      }
      assignment.controller.selection = selected;
    }
  }
  return assignment;
}

/**
 * @param {Record<string, any>} queue
 * @param {any} [catalog]
 */
export function summarizeQueue(queue, catalog = queue.runner_catalog ?? null) {
  const attempts = /** @type {Record<string, any>} */ (queue.attempts || {});
  const latest = latestImplementationAttempts(attempts);
  const resumed = new Set(Object.values(attempts).map((a) => a?.resumed_from));
  /** @type {Map<string, Record<string, any>>} */
  const by_bead = new Map();
  /** @type {Record<string, any>} */
  const projected = Object.create(null);
  const preserve = new Set(latest.values());
  const discards = /** @type {any[]} */ (
    Object.values(queue.discard_operations || {})
  );
  const references = new Set(
    discards.map((operation) => operation?.attempt_id)
  );
  const discarding = new Set(discards.map((operation) => operation?.bead_id));
  const pr_wait = new Set(
    (queue.pr_wait || []).map((/** @type {any} */ row) => row?.bead_id)
  );
  const by_id = new Map();

  for (const [id, attempt] of Object.entries(attempts)) {
    if (!attempt || typeof attempt.bead_id !== 'string') {
      continue;
    }
    const rows = by_bead.get(attempt.bead_id) || Object.create(null);
    rows[id] = attempt;
    by_bead.set(attempt.bead_id, rows);
    if (isImplementationAttempt(attempt)) {
      by_id.set(attempt.attempt_id, attempt);
    }
  }

  for (const [bead_id, rows] of by_bead) {
    preserve.add(latestTerminalAttempt(rows, bead_id));
    if (pr_wait.has(bead_id) || discarding.has(bead_id)) {
      let last = null;
      let last_target = null;
      for (const attempt of Object.values(rows)) {
        if (
          !last ||
          (attempt.started_at ?? attempt.finished_at ?? 0) >=
            (last.started_at ?? last.finished_at ?? 0)
        ) {
          last = attempt;
        }
        if (
          isImplementationAttempt(attempt) &&
          !resolvesConflict(attempt, by_id) &&
          (!last_target ||
            (attempt.started_at ?? 0) >= (last_target.started_at ?? 0))
        ) {
          last_target = attempt;
        }
      }
      preserve.add(last);
      preserve.add(last_target);
    }
  }

  for (const [id, attempt] of Object.entries(attempts)) {
    if (!attempt || typeof attempt.bead_id !== 'string') {
      continue;
    }
    const current_session =
      queue.session_ownership?.[attempt.bead_id]?.current_ref?.session_id;
    // A finished row may still be a resume ancestor, a discard target, or
    // evidence that the current session is owned by another attempt.
    if (
      attempt.status === 'done' &&
      !preserve.has(attempt) &&
      !references.has(attempt.attempt_id) &&
      !resumed.has(attempt.attempt_id) &&
      !attempt.resumed_from &&
      (!current_session || attempt.session_id !== current_session)
    ) {
      continue;
    }

    const active =
      attempt.status === 'running' ||
      (attempt.status === 'paused' && !resumed.has(attempt.attempt_id)) ||
      (latest.get(attempt.bead_id) === attempt &&
        ['failed', 'orphaned', 'parked', 'waiting', 'retry_wait'].includes(
          attempt.status
        ));
    const fields = active
      ? [...ATTEMPT_FIELDS, ...ACTIVE_FIELDS]
      : ATTEMPT_FIELDS;
    projected[id] = pickFields(attempt, fields);
    if (active) {
      projected[id].human_resume = humanResumeOf(attempt, queue);
      if (attempt.retry && attempt.status === 'retry_wait') {
        const rung = liveRetry(queue, attempt);
        const delivery = attempt.late_delivery;
        projected[id].retry = {
          ...attempt.retry,
          next_at: rung?.next_at ?? null,
          ...(rung?.deferred_reason
            ? { deferred_reason: rung.deferred_reason }
            : {}),
          ...(delivery
            ? {
                delivery_state: delivery.state,
                delivery_reason: delivery.reason
              }
            : {})
        };
      }
    } else if (attempt.difficulty) {
      projected[id].difficulty = recordedAssignment(attempt.difficulty);
      if (attempt.delegation_sessions?.length) {
        projected[id].delegation_sessions = attempt.delegation_sessions.map(
          (/** @type {any} */ { model, effort }) => ({ model, effort })
        );
      }
    }
    const detail = attempt.cause_detail;
    if (active && detail) {
      projected[id].cause_detail = detail;
    } else if (isImplementationAttempt(attempt) && detail?.recovery) {
      projected[id].cause_detail = { recovery: true };
    }
  }

  return {
    ...queue,
    attempts: projected,
    attempt_summary: Object.fromEntries(
      [...by_bead].map(([id, rows]) => [
        id,
        {
          usage: summarizeUsage(sumAttemptUsage(rows, id, catalog)),
          work_ms: sumAttemptWorkMs(rows, id),
          review_badges: reviewSessionAttemptBadges(rows, id)
        }
      ])
    )
  };
}
