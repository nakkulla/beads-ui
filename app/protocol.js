/**
 * Protocol definitions for beads-ui WebSocket communication.
 *
 * Conventions
 * - All messages are JSON objects.
 * - Client → Server uses RequestEnvelope.
 * - Server → Client uses ReplyEnvelope.
 * - Every request is correlated by `id` in replies.
 * - Server can also send unsolicited events (e.g., subscription `snapshot`).
 */

/** @typedef {{ provider: 'claude'|'codex'|'agy', role: string, scope_id?: string, turn_id: string, model: string|null, usage: Record<string, number>, observed_from?: number|null, observed_through?: number|null, partial?: boolean, partial_reasons?: string[], cost_covered?: boolean }} UsageSegment */
/** @typedef {{ provider: 'claude'|'codex'|'agy', session_id: string|null, observed_at: number, model: string|null, usage: Record<string, number>|null, usage_legs: UsageSegment[], delegations: Array<Record<string, unknown>>, partial?: boolean }} SessionObservation */

/** @typedef {'relay-defaults-get'|'relay-defaults-set'|'update-status'|'edit-text'|'update-priority'|'create-issue'|'update-assignee'|'dep-add'|'dep-remove'|'update-exec-settings'|'update-impl-target'|'get-session-defaults'|'set-session-defaults'|'set-worker-url-common'|'get-workspace-accounts'|'set-workspace-accounts'|'update-workflow-meta'|'label-add'|'label-remove'|'subscribe-list'|'unsubscribe-list'|'snapshot'|'upsert'|'delete'|'get-comments'|'add-comment'|'delete-issue'|'list-workspaces'|'set-workspace'|'set-workspace-visibility'|'get-workspace'|'workspace-changed'|'git-pull-workspace'|'subscribe-worker-queue'|'unsubscribe-worker-queue'|'worker-queue-snapshot'|'worker-queue-patch'|'worker-queue-place'|'worker-queue-place-plan'|'worker-queue-place-bundle'|'worker-placement-batch'|'worker-placement-batch-status'|'worker-queue-replan'|'worker-placement-preview'|'worker-placement-rejudge'|'worker-queue-reorder'|'worker-queue-toggle'|'worker-automation-toggle'|'worker-provider-limit-policy-set'|'worker-repo-ops-opt-out-toggle'|'worker-repo-operation-dismiss'|'worker-repo-operation-confirm-deployment'|'worker-repo-operation-cancel-running'|'worker-repo-operation-verify-run'|'worker-repo-operation-deploy-run'|'worker-queue-set-slots'|'worker-queue-set-serial-lane-count'|'worker-queue-set-orchestration-defaults'|'worker-queue-remove'|'worker-queue-start-now'|'worker-attempt-pause'|'worker-attempt-recheck-pr'|'worker-attempt-withdraw'|'worker-attempt-retry-now'|'worker-attempt-stop'|'worker-attempt-resume'|'worker-cleanup-retry'|'worker-pr-wait-settle'|'worker-resolve-in-session'|'worker-conversation-handoff'|'worker-provider-probe-now'|'external_wait_check'|'external_wait_stop'|'external_wait_resume'|'external_wait_takeover'|'worker-merge-direct'|'worker-merge-queue-add'|'worker-merge-queue-add-all'|'worker-merge-auto-toggle'|'worker-merge-queue-remove'|'worker-merge-shelve'|'worker-bead-defer-preview'|'worker-bead-defer'|'worker-bead-revive-preview'|'worker-bead-revive'|'worker-discard'|'worker-discard-abandon'|'worker-pr-discard'|'worker-revise-fix'|'worker-revise-approve'|'subscribe-display-policy'|'unsubscribe-display-policy'|'display-policy-set'|'display-policy-snapshot'|'subscribe-session-log'|'unsubscribe-session-log'|'session-log-snapshot'|'session-log-append'|'get-attempt-prompt'|'get-bead-prompt'|'get-bead-timeline'|'subscribe-bead-detail'|'page-bead-detail'|'unsubscribe-bead-detail'|'bead-detail-changed'|'get-session-refs'|'get-worker-system-prompt'|'subscribe-adr'|'unsubscribe-adr'|'adr-snapshot'|'subscribe-monitor-pipeline'|'unsubscribe-monitor-pipeline'|'monitor-pipeline-snapshot'|'monitor-pipeline-patch'|'subscribe-impl-presets'|'unsubscribe-impl-presets'|'impl-presets-snapshot'|'impl-preset-create'|'impl-preset-update'|'impl-preset-delete'|'impl-preset-bind'|'chip-preset-toggle'|'chip-session-toggle'|'apply-impl-preset'|'apply-impl-preset-global'|'subscribe-model-visibility'|'unsubscribe-model-visibility'|'model-visibility-set'|'model-visibility-snapshot'|'subscribe-auto-pool'|'unsubscribe-auto-pool'|'auto-pool-set'|'auto-pool-snapshot'|'subscribe-timing-settings'|'unsubscribe-timing-settings'|'timing-settings-set'|'timing-settings-snapshot'|'subscribe-limit-policy-settings'|'unsubscribe-limit-policy-settings'|'limit-policy-settings-set'|'limit-policy-settings-snapshot'|'subscribe-external-wait-settings'|'unsubscribe-external-wait-settings'|'external-wait-settings-set'|'external-wait-settings-snapshot'|'subscribe-codex-credits'|'unsubscribe-codex-credits'|'codex-credits-set'|'codex-credits-snapshot'|'subscribe-automation-schedule'|'unsubscribe-automation-schedule'|'automation-schedule-set'|'automation-schedule-cancel'|'automation-schedule-snapshot'|'conversation-settings-get'|'conversation-settings-set'|'get-compare'|'compare-snapshot'|'search-issues'} CoreMessageType */
/** @typedef {CoreMessageType|'worker-force'|'list-worker-force-targets'|'worker-queue-set-repo-ops-auto-resolve'|'worker-queue-set-spec-authoring-auto-open'|'worker-spec-authoring-session'|'worker-session-continue'|'worker-session-finish'|'session-worker-handoff'|'worker-placement-refresh-progress'|'worker-queue-set-placement-strategy'|'difficulty-preview'|'difficulty-action'|'controller-grade-table-get'|'controller-grade-table-set'|'controller-grade-table-snapshot'} MessageType */

/** @typedef {{total: number, done: number, failed: number, changed: number}} PlacementRefreshCounts */
/** @typedef {'empty'|'key_missing'|'no_input'} PlacementRefreshReason */
/** @typedef {{request_id: string, root_dir: string}} PlacementRefreshIdentity */
/** @typedef {PlacementRefreshIdentity & PlacementRefreshCounts} PlacementRefreshProgress */
/** @typedef {PlacementRefreshIdentity & {cleared: number, total: number, reason?: PlacementRefreshReason}} PlacementRefreshReceipt */

/**
 * @typedef {{
 *   status: 'accepted'|'already_handled'|'unconfirmed'|'out_of_scope'|'lookup_failed',
 *   reason: string|null
 * }} WorkerAttemptPrRecheckResult
 */

/**
 * @typedef {Object} WorkerQueueSnapshotPayload
 * @property {'worker-queue-snapshot'} type
 * @property {string} id
 * @property {number} seq
 * @property {string} root_dir
 * @property {WorkerQueueSnapshot} queue
 */

/**
 * @typedef {'restricted'|'unreadable'} SessionLogReadError
 * @typedef {{id:string,attempt_id:string,launch_id?:string,lines:unknown[],last_event_at:number|null,expired?:boolean,notice?:string,read_error?:SessionLogReadError}} SessionLogSnapshot
 * @typedef {{bead_id:string,feedback_id?:string,root_dir?:string}} LaunchRequest
 * @typedef {{state:'waiting'|'running',reason?:'repo_limit'|'capacity'|'reserved'|'cpu_delay'|'critical_memory'|'sampling'}} InstallProgress
 * @typedef {{feedback_id:string,operation:'start'|'retry',stage:'checking'|'worktree'|'install'|'rechecking'|'session'|'waiting'|'failed'|'launched',attempt_id?:string,source_attempt_id?:string,reason?:string,runner?:string,next_check_at?:number,install?:InstallProgress}} LaunchFeedback
 * @typedef {Record<string, unknown> & { launch_feedback?: Record<string,LaunchFeedback>, external_waits?: ExternalWaitObservation[], external_wait_feedback?: Record<string, ExternalWaitFeedback>, wait_reasons?: WaitReason[] }} WorkerQueueSnapshot
 */

/**
 * @typedef {Object} MonitorPipelineSnapshotPayload
 * @property {'monitor-pipeline-snapshot'} type
 * @property {string} id
 * @property {number} seq
 * @property {Array<Record<string, unknown>>} workspaces
 * @property {Array<Record<string, unknown>>} workspaces_state
 */

/**
 * @typedef {Object} KeyedPatchPayload
 * @property {'worker-queue-patch'|'monitor-pipeline-patch'} type
 * @property {string} id
 * @property {number} seq
 * @property {Record<string, unknown>} set
 * @property {string[]} unset
 * @property {string} [root_dir] - Required for worker-queue patches.
 */

/**
 * @typedef {Object} RequestEnvelope
 * @property {string} id - Unique id to correlate request/response.
 * @property {MessageType} type - Message type.
 * @property {unknown} [payload] - Message payload.
 */

/**
 * @typedef {Object} ErrorObject
 * @property {string} code - Stable error code.
 * @property {string} message - Human-readable message.
 * @property {unknown} [details] - Optional extra info for debugging.
 */

/**
 * @typedef {Object} ReplyEnvelope
 * @property {string} id - Correlates to the originating request.
 * @property {boolean} ok - True when request succeeded; false on error.
 * @property {MessageType} type - Echoes request type (or event type).
 * @property {unknown} [payload] - Response payload.
 * @property {ErrorObject} [error] - Present when ok=false.
 */

/**
 * @typedef {Object} ExternalWaitFeedback
 * @property {string} bead_id
 * @property {'session_resume'|'worker_resume'|'conversation_handoff'} kind
 * @property {string} reason
 * @property {number} at
 * @property {string|null} session_ref
 * @property {string|null} owner_tmux
 * @property {number} version
 * @property {string|null} [focus_error]
 */

/**
 * Public projection of a consumer Bead's external-wait record.
 * Logs and expected artifact contents never cross this boundary.
 *
 * @typedef {Object} ExternalWaitObservation
 * @property {string} wait_id
 * @property {ExternalWaitFeedback|null} [feedback]
 * @property {string} root_dir
 * @property {string} bead_id
 * @property {'worker'|'session'} owner_kind
 * @property {'hold'|'detached'|'completing'|'done'|'resumed'|'stopped'} stage
 * @property {{turns_total:number, turns_used:number}} budget
 * @property {string} registered_at
 * @property {string} next_observation_at
 * @property {number} error_count
 * @property {string|null} last_error
 * @property {Array<{adapter:'slurm'|'process'|'sjob_local', ssh_host?:string, job_id?:string, pid?:number, local_id?:string, cpus?:number, mem_gb?:number, takeover_from?:TakeoverFromView, takeover?:TakeoverMarkerView, submitted_at:string, log_path:string, state?:string, observed_at?:string, name?:string, anchor?:{user:string, workdir:string, started_at:string}, spawned?:SpawnedView, capacity?:CapacityView, terminal:null|{exit_code:number|null, evidence:string, recovery_needed:boolean, expected_results:Array<{path:string, exists:boolean, size:number|null, mtime:number|null}>}}>} jobs - Slurm jobs may carry the display-only `name`·`anchor`·`spawned` (UI-q15q §3.4), while pending `capacity` (UI-qbgj §3.1), and a `takeover` progress marker (UI-qbgj §3.4). A takeover's local run is `sjob_local` with `ssh_host`·`local_id`·`pid`·`cpus`·`mem_gb`·`takeover_from` and the last slurm `name`·`spawned` (UI-qbgj §3.5).
 * @property {{digest:string, completed_at:string, recovery_needed:boolean}|null} completion
 * @property {{mode:'fork'|'fresh', attempt_id:string|null, reserved_at:string|null, launched_at:string|null, session_id:string|null, error:string|null}|null} resume
 */

/**
 * Server-owned display judgment; consumers never recompute verdicts.
 *
 * @typedef {'external_job'|'prerequisite'|'prerequisite_foreign'|'provider_hold'|'awaiting_user'|'retry_wait'|'recovery'} WaitKind
 * @typedef {'check_overdue'|'settle_overdue'|'observe_failing'|'service_down'|'monitor_stopped'|'reset_passed'|'probe_stalled'|'retry_stalled'|'decision'|'resume_failed'|'wait_key_missing'|'wait_record_missing'|'takeover_unresolved'} VerdictCode
 * @typedef {{ code: VerdictCode, message: string }} VerdictReason
 * @typedef {Object} WaitReason
 * @property {WaitKind} kind
 * @property {{ bead_id: string, root_dir: string }} subject
 * @property {string} headline
 * @property {string} release
 * @property {string} [error]
 * @property {number} [completed_at]
 * @property {number} [since]
 * @property {number} [next_check_at]
 * @property {{attempt_id: string, resume: {number: number, total: number}|null}} [provider_wait] - Scheduled session continuations, independent of account switches.
 * @property {number} [resets_at]
 * @property {'normal'|'overdue'|'action_required'} verdict
 * @property {VerdictReason} [verdict_reason]
 * @property {string} [resolution] - An `action_required` reason's sentence
 * naming the button that resolves it and where it stands (UI-9w5l §3.1).
 * @property {string} [subject_label] - What a summary list shows in place of
 * a Bead-less subject's row key (`보관 <ref 끝부분>`, UI-gske §3.4).
 * @property {Array<{ id: string, rig?: string, status?: string, kind: 'gate'|'issue' }>} targets
 * @property {Array<{ op: string, label: string, title?: string, placement?: 'card'|'detail', confirm?: string, payload: Record<string, any> }>} actions
 * @property {{ on_complete: 'discord'|'none', on_overdue: 'discord'|'none' }} notify_plan
 */

/**
 * A repair owns just the failed verification named by its current reservation.
 *
 * @param {Record<string, any>} queue
 * @param {Record<string, any>} attempt
 * @returns {{operation_id: string, summary?: string}|null}
 */
export function activeVerifyRepairHold(queue, attempt) {
  if (
    attempt.status !== 'running' ||
    !attempt.verify_repair ||
    !attempt.pr_url
  ) {
    return null;
  }
  const repair = queue.verify_repairs?.[attempt.pr_url];
  const reservation = repair?.reservation;
  return repair?.bead_id === attempt.bead_id &&
    reservation?.attempt_id === attempt.attempt_id &&
    reservation?.hold?.operation_id
    ? reservation.hold
    : null;
}

/** Slurm states of a running job (UI-q15q §3.4). */
export const SLURM_RUNNING_STATES = Object.freeze(['RUNNING', 'COMPLETING']);

/**
 * Slurm states that end a job. The observer, the card and the completion
 * block share these pure sub-job helpers (UI-q15q §3.3·§3.4), so they live in
 * this module the server and the client both load.
 */
export const SLURM_TERMINAL_STATES = Object.freeze([
  'COMPLETED',
  'FAILED',
  'CANCELLED',
  'TIMEOUT',
  'NODE_FAIL',
  'OUT_OF_MEMORY',
  'PREEMPTED',
  'BOOT_FAIL',
  'DEADLINE',
  'REVOKED',
  'SPECIAL_EXIT'
]);

/**
 * @typedef {'running'|'pending'|'completed'|'failed'|'unknown'} SpawnedClass
 * @typedef {{ name?: string, rule?: string }} NamedJob
 * @typedef {{ job_id: string, name?: string, rule?: string, state?: string, submitted_at?: string, started_at?: string|null, ended_at?: string|null, elapsed_seconds?: number|null, time_limit_seconds?: number|null, unlimited?: boolean, cpus?: number|null, memory?: string, exit_code?: number|null }} SpawnedRowView
 * @typedef {{ total: number, counts: Record<SpawnedClass, number>, rows: SpawnedRowView[], omitted: number }} SpawnedView
 * @typedef {{ reason: string, est_start?: string|null, partition: string, ahead: { jobs: number, cpus: number }, slurm: { cpu_alloc: number, cpu_total: number, mem_alloc_mb: number, mem_total_mb: number }, host?: { name: string, cpus: number, load1: number, mem_available_mb: number }|null, observed_at: string, takeover_blocker?:'no_launch_record'|'workflow_local_profile_missing' }} CapacityView
 * @typedef {{ state: 'pending'|'unknown', requested_at: string, cpus: number, mem_gb: number }} TakeoverMarkerView
 * @typedef {{ job_id: string, at: string, cancel_failed: boolean }} TakeoverFromView
 */

/**
 * The one identity of an external job: the Slurm job id, the process pid, or
 * `<ssh_host>:<local_id>` for a takeover's local run (UI-qbgj §3.5).
 *
 * @param {{ adapter?: string, job_id?: string, pid?: number, ssh_host?: string, local_id?: string }} job
 * @returns {string}
 */
export function externalJobIdentity(job) {
  if (job.adapter === 'slurm') {
    return String(job.job_id ?? '');
  }
  if (job.adapter === 'sjob_local') {
    return `${job.ssh_host ?? ''}:${job.local_id ?? ''}`;
  }
  return String(job.pid ?? '');
}

/**
 * One sub-job's class (UI-q15q §3.4 table). `UNKNOWN` is the server's mark
 * for a job that vanished from both observation materials; a state that is
 * neither running nor terminal still waits.
 *
 * @param {{ state?: string, exit_code?: number|null }} row
 * @returns {SpawnedClass}
 */
export function externalSpawnedClass(row) {
  const state = typeof row.state === 'string' ? row.state : '';
  if (state === 'UNKNOWN') {
    return 'unknown';
  }
  if (SLURM_RUNNING_STATES.includes(state)) {
    return 'running';
  }
  if (SLURM_TERMINAL_STATES.includes(state)) {
    return state === 'COMPLETED' &&
      (typeof row.exit_code !== 'number' || row.exit_code === 0)
      ? 'completed'
      : 'failed';
  }
  return 'pending';
}

/** sjob's generated name tail `__YYYYmmdd_HHMMSS_<hex>`. */
const SJOB_NAME_TAIL_RE = /__\d{8}_\d{6}_[0-9a-f]+$/;
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const RULE_COMMENT_RE = /^rule_(.+?)(?:_wildcards_(.*))?$/;

/**
 * The display name of a registered or spawned Slurm job (UI-q15q §3.3). A
 * `rule_<rule>[_wildcards_<w>]` comment names the rule and moves wildcards to
 * `detail`; otherwise the JobName loses the sjob tail. An empty name or one
 * carrying a UUID run id yields `''`, so the caller shows the job number.
 *
 * @param {NamedJob|null|undefined} job
 * @returns {{ name: string, detail: string }}
 */
export function externalJobDisplayName(job) {
  const rule = RULE_COMMENT_RE.exec(
    typeof job?.rule === 'string' ? job.rule : ''
  );
  if (rule) {
    return {
      name: rule[1],
      detail: rule[2] ? `wildcards ${rule[2]}` : ''
    };
  }
  const name = (typeof job?.name === 'string' ? job.name : '')
    .replace(SJOB_NAME_TAIL_RE, '')
    .trim();
  if (!name || UUID_RE.test(name)) {
    return { name: '', detail: '' };
  }
  return { name, detail: '' };
}

/** Count words of the sub-job summary, in drawing order (UI-q15q §3.5). */
const SPAWNED_COUNT_WORDS = Object.freeze(
  /** @type {Array<[SpawnedClass, string]>} */ ([
    ['completed', '완료'],
    ['running', '실행'],
    ['pending', '대기'],
    ['failed', '실패'],
    ['unknown', '확인 중']
  ])
);

/**
 * The nonzero count parts of a sub-job summary, `0` items dropped.
 *
 * @param {Partial<Record<SpawnedClass, number>>|null|undefined} counts
 * @returns {Array<{ key: SpawnedClass, label: string, count: number }>}
 */
export function externalSpawnedCountParts(counts) {
  return SPAWNED_COUNT_WORDS.map(([key, label]) => ({
    key,
    label,
    count: Number.isInteger(counts?.[key]) ? Number(counts?.[key]) : 0
  })).filter((part) => part.count > 0);
}

const EXTERNAL_WAIT_FIELDS = new Set([
  'wait_id',
  'root_dir',
  'bead_id',
  'owner_kind',
  'stage',
  'budget',
  'registered_at',
  'next_observation_at',
  'error_count',
  'last_error',
  'jobs',
  'completion',
  'resume',
  'feedback'
]);

/**
 * Validate the record projection before attaching it to a consumer card.
 *
 * @param {unknown} value
 * @returns {value is ExternalWaitObservation}
 */
export function isExternalWaitObservation(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const row = /** @type {Record<string, any>} */ (value);
  return (
    Object.keys(row).every((key) => EXTERNAL_WAIT_FIELDS.has(key)) &&
    typeof row.wait_id === 'string' &&
    /^w-[0-9a-f]{12}$/.test(row.wait_id) &&
    ['root_dir', 'bead_id', 'registered_at', 'next_observation_at'].every(
      (key) => typeof row[key] === 'string' && row[key].length > 0
    ) &&
    ['worker', 'session'].includes(row.owner_kind) &&
    ['hold', 'detached', 'completing', 'done', 'resumed', 'stopped'].includes(
      row.stage
    ) &&
    Number.isInteger(row.error_count) &&
    row.error_count >= 0 &&
    (row.last_error === null || typeof row.last_error === 'string') &&
    row.budget &&
    Number.isInteger(row.budget.turns_total) &&
    Number.isInteger(row.budget.turns_used) &&
    Array.isArray(row.jobs) &&
    row.jobs.every(
      (/** @type {any} */ job) =>
        job &&
        ['slurm', 'process', 'sjob_local'].includes(job.adapter) &&
        typeof job.submitted_at === 'string' &&
        typeof job.log_path === 'string' &&
        (job.adapter === 'slurm'
          ? typeof job.ssh_host === 'string' && typeof job.job_id === 'string'
          : job.adapter === 'sjob_local'
            ? isSjobLocalFields(job)
            : Number.isInteger(job.pid)) &&
        (job.terminal === null ||
          (job.terminal && Array.isArray(job.terminal.expected_results))) &&
        isSpawnedFields(job) &&
        isCapacityField(job) &&
        isTakeoverMarker(job)
    )
  );
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
function isPositiveCount(value) {
  return Number.isInteger(value) && /** @type {number} */ (value) >= 1;
}

/**
 * The identity of a takeover's local run (UI-qbgj §3.5): the ssh host, the
 * sjob local id, the pid, its resources, and where it was taken over from.
 *
 * @param {Record<string, any>} job
 * @returns {boolean}
 */
function isSjobLocalFields(job) {
  const from = job.takeover_from;
  return (
    typeof job.ssh_host === 'string' &&
    job.ssh_host.length > 0 &&
    typeof job.local_id === 'string' &&
    /^L\d+$/.test(job.local_id) &&
    Number.isInteger(job.pid) &&
    isPositiveCount(job.cpus) &&
    isPositiveCount(job.mem_gb) &&
    !!from &&
    typeof from === 'object' &&
    typeof from.job_id === 'string' &&
    from.job_id.length > 0 &&
    typeof from.at === 'string' &&
    from.at.length > 0 &&
    typeof from.cancel_failed === 'boolean'
  );
}

/**
 * The optional takeover progress marker of a slurm job (UI-qbgj §3.4). The
 * shape is strict, and only a slurm job may carry one.
 *
 * @param {Record<string, any>} job
 * @returns {boolean}
 */
function isTakeoverMarker(job) {
  const marker = job.takeover;
  if (marker === undefined) {
    return true;
  }
  return (
    job.adapter === 'slurm' &&
    !!marker &&
    typeof marker === 'object' &&
    ['pending', 'unknown'].includes(marker.state) &&
    typeof marker.requested_at === 'string' &&
    marker.requested_at.length > 0 &&
    isPositiveCount(marker.cpus) &&
    isPositiveCount(marker.mem_gb)
  );
}

/**
 * The optional display-only fields of a slurm job (UI-q15q §3.4). Old jobs
 * without them pass unchanged.
 *
 * @param {Record<string, any>} job
 * @returns {boolean}
 */
function isSpawnedFields(job) {
  const anchor = job.anchor;
  const spawned = job.spawned;
  return (
    (job.name === undefined || typeof job.name === 'string') &&
    (anchor === undefined ||
      (!!anchor &&
        typeof anchor === 'object' &&
        ['user', 'workdir', 'started_at'].every(
          (key) => typeof anchor[key] === 'string'
        ))) &&
    (spawned === undefined ||
      (!!spawned &&
        typeof spawned === 'object' &&
        Number.isInteger(spawned.total) &&
        !!spawned.counts &&
        typeof spawned.counts === 'object' &&
        Array.isArray(spawned.rows) &&
        Number.isInteger(spawned.omitted)))
  );
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
function isCount(value) {
  return Number.isInteger(value) && /** @type {number} */ (value) >= 0;
}

/**
 * The optional display-only `capacity` of a slurm job (UI-qbgj §3.1). The
 * shape is strict: a malformed value is rejected, never partly shown.
 *
 * @param {Record<string, any>} job
 * @returns {boolean}
 */
function isCapacityField(job) {
  const capacity = job.capacity;
  if (capacity === undefined) {
    return true;
  }
  if (job.adapter !== 'slurm' || !capacity || typeof capacity !== 'object') {
    return false;
  }
  const ahead = capacity.ahead;
  const slurm = capacity.slurm;
  const host = capacity.host;
  return (
    typeof capacity.reason === 'string' &&
    capacity.reason.length > 0 &&
    (capacity.est_start === undefined ||
      capacity.est_start === null ||
      typeof capacity.est_start === 'string') &&
    typeof capacity.partition === 'string' &&
    capacity.partition.length > 0 &&
    typeof capacity.observed_at === 'string' &&
    (capacity.takeover_blocker === undefined ||
      capacity.takeover_blocker === 'no_launch_record' ||
      capacity.takeover_blocker === 'workflow_local_profile_missing') &&
    !!ahead &&
    typeof ahead === 'object' &&
    isCount(ahead.jobs) &&
    isCount(ahead.cpus) &&
    !!slurm &&
    typeof slurm === 'object' &&
    isCount(slurm.cpu_alloc) &&
    isCount(slurm.cpu_total) &&
    isCount(slurm.mem_alloc_mb) &&
    isCount(slurm.mem_total_mb) &&
    (host === undefined ||
      host === null ||
      (typeof host === 'object' &&
        typeof host.name === 'string' &&
        host.name.length > 0 &&
        isCount(host.cpus) &&
        Number.isFinite(host.load1) &&
        host.load1 >= 0 &&
        isCount(host.mem_available_mb)))
  );
}

/** @type {MessageType[]} */
export const MESSAGE_TYPES = /** @type {const} */ ([
  'update-status',
  'edit-text',
  'update-priority',
  'create-issue',
  'dep-add',
  'dep-remove',
  'update-assignee',
  // Execution-preference metadata (12 keys + workflow_mode), plus the linked
  // implementation target's atomic three-key mutation.
  'update-exec-settings',
  'update-impl-target',
  // Workspace-global SESSION defaults (`bd kv workflow_session_defaults`). One
  // request/response pair, not a subscription: the layer changes only when a
  // human edits the settings dialog, and every consumer re-reads on open.
  'get-session-defaults',
  'set-session-defaults',
  'set-worker-url-common',
  'get-workspace-accounts',
  'set-workspace-accounts',
  // Workflow metadata enum edits (route)
  'update-workflow-meta',
  'label-add',
  'label-remove',
  'subscribe-list',
  'unsubscribe-list',
  // vNext per-subscription full-issue push events
  'snapshot',
  'upsert',
  'delete',
  // Comments
  'get-comments',
  'add-comment',
  // Delete issue
  'delete-issue',
  // Workspace management
  'list-workspaces',
  'set-workspace',
  'set-workspace-visibility',
  'get-workspace',
  'workspace-changed',
  'git-pull-workspace',
  // Worker queue channel (subscription + CAS-guarded mutations + push snapshot)
  'subscribe-worker-queue',
  'unsubscribe-worker-queue',
  'worker-queue-snapshot',
  'worker-queue-patch',
  // auto_position takes bead_id or ordered bead_ids. queue_actions:1 opts
  // into action-specific comparisons with the original expected_revision.
  'worker-queue-place',
  'worker-queue-place-plan',
  // One placement-plan 묶음 in one CAS (UI-blx2 §3.4): bind at most one
  // lane-less occupant to a serial lane and move or add the steps in order.
  'worker-queue-place-bundle',
  'worker-placement-batch',
  'worker-placement-batch-status',
  'worker-queue-replan',
  'worker-queue-set-placement-strategy',
  'worker-placement-preview',
  'difficulty-preview',
  'difficulty-action',
  'controller-grade-table-get',
  'controller-grade-table-set',
  'controller-grade-table-snapshot',
  'worker-placement-rejudge',
  'worker-placement-refresh-progress',
  'worker-queue-reorder',
  'worker-queue-toggle',
  'worker-automation-toggle',
  'worker-provider-limit-policy-set',
  // Per-kind workspace opt-out from the repository's DECLARED verify/deploy
  // operations (UI-lsti §3). Not a config edit: the declaration and every other
  // workspace are untouched, and only NEW operations in THIS workspace stop.
  'worker-queue-set-repo-ops-auto-resolve',
  'worker-queue-set-spec-authoring-auto-open',
  'worker-repo-ops-opt-out-toggle',
  // 「기록 닫기」 for one FAILED RepoOperation row (UI-q0uy §4.6-2). Marks it
  // acknowledged; the row stays failed and auditable, and only the 해결 필요
  // tally and its action buttons drop it.
  'worker-repo-operation-dismiss',
  'worker-repo-operation-confirm-deployment',
  // 취소 for one RUNNING verify/deploy row after the person confirmed its target
  // and impact (UI-v474). `ok` means the signal was requested; the row is
  // recorded cancelled only after the run's end is confirmed.
  'worker-repo-operation-cancel-running',
  // 「배포 실행」 for the declared deploy lane (UI-s582 §3). Payload
  // `{ repo_id }`; the target SHA is NOT an input — the server pins the fetched
  // remote tip through the workspace's own base resolver and reads the declared
  // script from THAT tip.
  'worker-repo-operation-verify-run',
  'worker-repo-operation-deploy-run',
  // Concurrency cap edit (integer ≥ 1; CAS-guarded, worker-phase2 §3)
  'worker-queue-set-slots',
  // Fixed serial-lane count (1..5; CAS-guarded, UI-04vo §1). Replaces the
  // retired merge-serial slot-hold toggle — serial lanes carry that meaning now.
  'worker-queue-set-serial-lane-count',
  // Workspace orchestration defaults stored as VALUES (spec §C.5). Replaces
  // the retired `worker-queue-set-default-exec-preset` preset reference.
  'worker-queue-set-orchestration-defaults',
  'worker-queue-remove',
  // `[지금 시작]` (2026-09-03 monitor-exec-material-queue-grace §3.3): payload
  // `{ bead_id }`. 대기 진입 유예(20초)를 그 행 하나에 대해서만 걷고 `▶ 진행`과
  // 같은 명시적 실행 경로로 dispatch한다. `added_at`은 건드리지 않는다.
  'worker-queue-start-now',
  // Pause (⏸) a running attempt: resumable, bead stays queued. Payload:
  // { attempt_id, require_durable? } — `require_durable: true` is the
  // instructions-restart entry (UI-qce9 §4): confirmed termination plus the
  // parent's settled chain, or a refusal.
  'worker-attempt-pause',
  'worker-attempt-recheck-pr',
  // ✕ Worker에서 내리기 (2026-10-01 stall-reconcile D7): payload
  // { attempt_id }. Ends the runner, stops the attempt's automatic
  // continuations, settles it `paused` + `withdrawn` and returns the bead to
  // the candidates with its worktree, branch and session kept.
  'worker-attempt-withdraw',
  // [지금 재시도] (D9): payload { bead_id }. Pulls ONE bead's retry rung to
  // now; not the retired queue-wide retry-now (ADR UI-a5l2).
  'worker-attempt-retry-now',
  // Retired legacy action; server returns action_retired without mutation.
  'worker-attempt-stop',
  // Manual resume (↻ / paused ▶) in the attempt's existing worktree; payload:
  // { attempt_id, expected_revision, continuation?, decision_token?, instructions?,
  //   exec_override?: { exec: 'worker' } | { runner?, model?, effort?, claude_account?, codex_account? } }
  // `continuation` is 'auto'|'prior_session'|'fresh_current'|'prior_attempt';
  // `prior_attempt` (UI-qce9 §5) reuses the recorded session AND the recorded
  // execution tuple/account, takes no decision_token and refuses exec_override.
  'worker-attempt-resume',
  // Human-authorized retry of the canonical post-merge cleanup action.
  'worker-cleanup-retry',
  // [완료로 내리기] (UI-sdcc): a person ends a merged pr_wait row whose cleanup
  // stopped. Records end only; no verification or deployment evidence.
  'worker-pr-wait-settle',
  // One forced request (worker-force-api §1). Payload `{ request_id, target,
  // action, actor: { kind: 'click' }, reason?, pin?, interrupt?,
  // expected_revision, root_dir? }`. The reply's `outcome` is one of
  // applied·started·queued·failed; there is no refusal.
  'worker-force',
  // What the 강제 조작 창 shows (worker-force-api §4). Payload `{ subject?,
  // root_dir? }`: a row's operations, or without a subject the targets no row
  // is drawn for. A read.
  'list-worker-force-targets',
  // [이어하기] also returns to a held Worker question. Opening or
  // focusing a conversation never grants authority to resume work.
  'worker-resolve-in-session',
  // Manual bead starts use precheck, then review_target and review_answers.
  'worker-spec-authoring-session',
  'worker-session-continue',
  'worker-session-finish',
  'session-worker-handoff',
  // [Worker에 작업 재개 요청] (UI-nuwy §3.6): hand a conversation stop back to the
  // Worker — reserve the handoff on a live conversation waiting for its
  // answer, or continue one whose window vanished without a result line.
  // A pending reentry requires its own fresh user answer.
  'worker-conversation-handoff',
  // `↻ 지금 프로브` (UI-o5ll §3.3): 공급자 보류의 회복 프로브를 그 러너 전체에
  // 대해 지금 발화시킨다. target을 지우지 않으므로 `since`는 낡은 화면에서 온
  // 클릭을 거르는 몫만 하고, 중복 클릭은 서버의 in-flight 술어가 흡수한다.
  'worker-provider-probe-now',
  'external_wait_check',
  'external_wait_stop',
  'external_wait_resume',
  // `▶ 바로 실행` (UI-qbgj §3.4): payload `{ root_dir, wait_id, cpus, mem_gb }`.
  // The server moves the record's single pending Slurm job to a local run on
  // the same host and replaces it in place with an `sjob_local` job.
  'external_wait_takeover',
  // Sequential merge queue (UI-5v7d): the [머지] click QUEUES, [일괄 머지]
  // queues every mergeable row at once, and remove cancels a waiting item. The
  // server-side driver is the only thing that merges, one item at a time.
  // Requires merge_direct and a pinned PR. Mixed choices are bad_request. Never retry unknown_type via queue-add.
  'worker-merge-direct',
  'worker-merge-queue-add',
  'worker-merge-queue-add-all',
  'worker-merge-auto-toggle',
  'worker-merge-queue-remove',
  // [보관]/[보관 해제] (UI-sd12): withdraw one local PR-wait row from every
  // automatic merge path until the person releases it.
  'worker-merge-shelve',
  // [보류로 전환]/[되살리기] (UI-0d9i): the contract's `deferred` transitions
  // with their preview reads — defer a shelved PR-wait Bead and cut its chosen
  // same-rig `blocks` edges, or revive a deferred Bead and restore them.
  'worker-bead-defer-preview',
  'worker-bead-defer',
  'worker-bead-revive-preview',
  'worker-bead-revive',
  // Unified restart-safe discard operation for every worker-owned phase.
  'worker-discard',
  // Give up one failed requested discard without performing destructive work.
  'worker-discard-abandon',
  // Retired legacy action; server returns action_retired without mutation.
  'worker-pr-discard',
  // REVISE-parking disposition clicks (UI-hs11): finding acceptance dispatches
  // the repair session, delta approval refreshes the receipt server-side.
  'worker-revise-fix',
  'worker-revise-approve',
  // Manual UI-order channel: subscription + CAS-guarded set + push snapshot (§2)
  // Label/metadata display-policy channel: subscription + CAS-guarded set +
  // push snapshot. Replaces the one-shot `config.toml [labels]` bootstrap.
  'subscribe-display-policy',
  'unsubscribe-display-policy',
  'display-policy-set',
  'display-policy-snapshot',
  // Session-log (transcript) channel: subscribe → snapshot + live appends (§5.6)
  'subscribe-session-log',
  'unsubscribe-session-log',
  'session-log-snapshot',
  'session-log-append',
  // Prompt inspection (UI-rxp3 §5): on-demand reads of what a session was
  // actually sent. Deliberately request/response rather than snapshot fields —
  // the prompts are multi-kilobyte and almost never rendered, so they are
  // stripped from the queue push and fetched only when a reader opens them.
  'get-attempt-prompt',
  'get-bead-prompt',
  // 이 bead의 Worker 이력 전체 (record-timeline-retention §9), 최근순.
  'get-bead-timeline',
  'subscribe-bead-detail',
  'page-bead-detail',
  'unsubscribe-bead-detail',
  'bead-detail-changed',
  'get-worker-system-prompt',
  // Session-ref inspection (UI-4xzk §4.2): the `session_ref` items of one bead,
  // resolved against THIS server's filesystem. Request/response for the same
  // reason as the prompts — the issue detail panel asks only when it is open.
  'get-session-refs',
  // Monitor pipeline channel (UI-nprg): ONE server-global subscription that
  // aggregates every visible workspace's worker pipeline into a single
  // snapshot. Unlike `worker-queue`, it is not scoped to the connection's
  // current workspace — the monitor tab is a cross-repo dashboard.
  'subscribe-adr',
  'unsubscribe-adr',
  'adr-snapshot',
  'subscribe-monitor-pipeline',
  'unsubscribe-monitor-pipeline',
  'monitor-pipeline-snapshot',
  'monitor-pipeline-patch',
  // Server-global IMPLEMENTATION presets (spec §C.6). One subscription survives
  // tab and workspace changes; the snapshot is total state with its own CAS
  // revision. Two apply paths: one Bead's metadata, or the workspace kv layer.
  'subscribe-impl-presets',
  'unsubscribe-impl-presets',
  'impl-presets-snapshot',
  'impl-preset-create',
  'impl-preset-update',
  'impl-preset-delete',
  // Server-global chip → preset bindings and the chip click that applies or
  // restores one (UI-wg68 §3, §4). Both ride the preset list's CAS revision.
  'impl-preset-bind',
  'chip-preset-toggle',
  // The `session-preferred` chip click (UI-lbm5 §4.7, UI-57us): toggles one
  // issue's `exec_lane` between `worker` and unset, serialized per issue.
  'chip-session-toggle',
  'apply-impl-preset',
  'apply-impl-preset-global',
  // Server-global model visibility (UI-ooc0 §3.2): which catalog models the
  // selectors hide. Display-only; the catalog and stored values are unchanged.
  'subscribe-model-visibility',
  'unsubscribe-model-visibility',
  'model-visibility-set',
  'model-visibility-snapshot',
  // Server-global auto pool (UI-y7h1 §3.4): per runtime the candidate models
  // and effort range the dotfiles judgment uses for an `auto` implementation
  // unit. `GET /api/auto-pool` reads the same stored document.
  'subscribe-auto-pool',
  'unsubscribe-auto-pool',
  'auto-pool-set',
  'auto-pool-snapshot',
  // Server-global timing settings (UI-ny0h §3.4): wait, observation, retry, and
  // refresh durations. A snapshot carries the effective values, the overrides,
  // and the per-key field table (range, rungs, unit, off value).
  'subscribe-timing-settings',
  'unsubscribe-timing-settings',
  'timing-settings-set',
  'timing-settings-snapshot',
  // Server-global limit-policy settings (UI-giog §4.2, UI-32oq §4.1): each
  // runner's active-login auto switch, default account, targets and trigger.
  'subscribe-limit-policy-settings',
  'unsubscribe-limit-policy-settings',
  'limit-policy-settings-set',
  'limit-policy-settings-snapshot',
  // Server-global external-wait settings (UI-qbgj §3.6): the `▶ 바로 실행`
  // default resource ratio. Same snapshot shape as the timing channel, kept
  // apart because the timing table stores only integer seconds.
  'subscribe-external-wait-settings',
  'unsubscribe-external-wait-settings',
  'external-wait-settings-set',
  'external-wait-settings-snapshot',
  // Server-global Codex credit settings and today's consumption (UI-9y1k
  // §4.5): each account's credit permission and daily cap. The snapshot also
  // moves when a usage read observes a balance, not only on a set.
  'subscribe-codex-credits',
  'unsubscribe-codex-credits',
  'codex-credits-set',
  'codex-credits-snapshot',
  // Server-global one-shot automation schedule (UI-c4ic3): when the server
  // turns every visible repo's `auto_advance` on and/or off. The snapshot also
  // moves when a time fires or a missed turn-on is found at start.
  'subscribe-automation-schedule',
  'unsubscribe-automation-schedule',
  'automation-schedule-set',
  'automation-schedule-cancel',
  'automation-schedule-snapshot',
  // Server-global conversation settings (UI-jbl1 §3.4): the shared automatic
  // launch switch and the fresh runtime and model/effort of every Worker
  // session conversation. A request/response pair read when the `운영` tab
  // opens; nothing pushes it.
  'conversation-settings-get',
  'conversation-settings-set',
  'relay-defaults-get',
  'relay-defaults-set',
  // Preset comparison table (preset-compare §3.5). A request/response pair, not
  // a subscription: the answer is read from dozens of attempt record files and
  // nothing a Worker tick changes needs to redraw it.
  'get-compare',
  'compare-snapshot',
  // Issue search (UI-f2sy §6.3). Request/response over each repository's last
  // workspace snapshot only — it never starts a bd process.
  'search-issues'
]);

/**
 * Generate a lexically sortable request id.
 *
 * @returns {string}
 */
export function nextId() {
  const now = Date.now().toString(36);
  const rand = Math.random().toString(36).slice(2, 8);
  return `${now}-${rand}`;
}

/**
 * Create a request envelope.
 *
 * @param {MessageType} type - Message type.
 * @param {unknown} [payload] - Message payload.
 * @param {string} [id] - Optional id; generated if omitted.
 * @returns {RequestEnvelope}
 */
export function makeRequest(type, payload, id = nextId()) {
  return { id, type, payload };
}

/**
 * Create a successful reply envelope for a given request.
 *
 * @param {RequestEnvelope} req - Original request.
 * @param {unknown} [payload] - Reply payload.
 * @returns {ReplyEnvelope}
 */
export function makeOk(req, payload) {
  return { id: req.id, ok: true, type: req.type, payload };
}

/**
 * Create an error reply envelope for a given request.
 *
 * @param {RequestEnvelope} req - Original request.
 * @param {string} code
 * @param {string} message
 * @param {unknown} [details]
 * @returns {ReplyEnvelope}
 */
export function makeError(req, code, message, details) {
  return {
    id: req.id,
    ok: false,
    type: req.type,
    error: { code, message, details }
  };
}

/**
 * Check if a value is a plain object.
 *
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isRecord(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Type guard for MessageType values.
 *
 * @param {unknown} value
 * @returns {value is MessageType}
 */
export function isMessageType(value) {
  return (
    typeof value === 'string' &&
    MESSAGE_TYPES.includes(/** @type {MessageType} */ (value))
  );
}

/**
 * Type guard for RequestEnvelope.
 *
 * @param {unknown} value
 * @returns {value is RequestEnvelope}
 */
export function isRequest(value) {
  if (!isRecord(value)) {
    return false;
  }
  return (
    typeof value.id === 'string' &&
    typeof value.type === 'string' &&
    (value.payload === undefined || 'payload' in value)
  );
}

/**
 * Type guard for ReplyEnvelope.
 *
 * @param {unknown} value
 * @returns {value is ReplyEnvelope}
 */
export function isReply(value) {
  if (!isRecord(value)) {
    return false;
  }
  if (
    typeof value.id !== 'string' ||
    typeof value.ok !== 'boolean' ||
    !isMessageType(value.type)
  ) {
    return false;
  }
  if (value.ok === false) {
    const err = value.error;
    if (
      !isRecord(err) ||
      typeof err.code !== 'string' ||
      typeof err.message !== 'string'
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Normalize and validate an incoming JSON value as a RequestEnvelope.
 * Throws a user-friendly error if invalid.
 *
 * @param {unknown} json
 * @returns {RequestEnvelope}
 */
export function decodeRequest(json) {
  if (!isRequest(json)) {
    throw new Error('Invalid request envelope');
  }
  return json;
}

/**
 * Normalize and validate an incoming JSON value as a ReplyEnvelope.
 *
 * @param {unknown} json
 * @returns {ReplyEnvelope}
 */
export function decodeReply(json) {
  if (!isReply(json)) {
    throw new Error('Invalid reply envelope');
  }
  return json;
}
/** @typedef {'checking'|'pending'|'ready'|'stopped'|'unreadable'|'invalid'} DiscordConnection */
/** @typedef {{kind:'verify'|'deploy',current:string,beads:string[],operations:string[],reason?:string|null}} SharedResolution */

/** @param {any} record */
export function conversationRows(record) {
  const shared = record?.shared_resolution;
  return shared && Array.isArray(shared.beads)
    ? shared.beads
    : [record?.bead_id];
}

/**
 * @param {any} record
 * @param {string} row
 */
export function conversationForRow(record, row) {
  return record.bead_id === row
    ? record
    : {
        kind: record.kind,
        provider: record.provider,
        session_id: record.session_id,
        state: record.state,
        shared_resolution: record.shared_resolution,
        related: true,
        tmux_session: record.tmux_session,
        tmux_window: record.tmux_window,
        launched_at: record.launched_at,
        discord_url: record.discord_url,
        discord_state: record.discord_state,
        discord_pending: record.discord_pending
      };
}

/**
 * @param {unknown} value
 * @returns {value is string}
 */
export function isDiscordThread(value) {
  return (
    typeof value === 'string' &&
    /^https:\/\/discord\.com\/channels\/[1-9]\d*\/[1-9]\d*$/.test(value)
  );
}

/** @param {any} record */
export function isResolveWindow(record) {
  return (
    !!record &&
    ['resolve', 'inquiry', 'external_resume'].includes(record.kind) &&
    ['starting', 'live'].includes(record.state) &&
    !record.closing &&
    record.settled_at == null
  );
}
