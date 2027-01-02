/**
 * @import { ForceTarget } from './force/records.js'
 * @import { Queue } from './queue-store.js'
 */
import crypto from 'node:crypto';

/**
 * Keep this predicate independent of queue-store. The verification launcher
 * also checks window ownership and must not load the session databases.
 *
 * @param {any} queue
 * @param {string} bead_id
 * @returns {import('./queue-store.js').DirectWait|undefined}
 */
export function activeDirectWait(queue, bead_id) {
  const row = queue.direct_prerequisites?.[bead_id];
  return row && row.state !== 'claimed' && row.state !== 'cancelled'
    ? row
    : undefined;
}

/**
 * Each key remembers the last transition, including removal. Comparing only the
 * two endpoint values would let a click outlive a cancellation and re-entry.
 *
 * @param {Queue} queue
 */
export function actionFacts(queue) {
  /** @type {Map<string,string>} */
  const facts = new Map();
  /** @param {string} name
   * @param {unknown} value */
  function add(name, value) {
    facts.set(name, JSON.stringify(value));
  }
  const lanes = [
    { id: 'parallel', entries: queue.queue },
    ...queue.serial_lanes
  ];
  const occupants = [
    ...queue.pr_wait
      .filter((row) => !queue.merge_shelved[row.bead_id])
      .map((row) => [
        row.serial_lane_id || 'parallel',
        row.bead_id,
        row.added_at
      ]),
    ...Object.values(queue.attempts)
      .filter((a) => a.status === 'running')
      .map((a) => [a.serial_lane_id || 'parallel', a.bead_id, a.attempt_id])
  ];
  for (const lane of lanes) {
    add('lane:' + lane.id, [
      lane.entries.map((e) => [e.bead_id, e.added_at]),
      occupants.filter(([id]) => id === lane.id)
    ]);
    add('exists:' + lane.id, true);
    lane.entries.forEach((row, index) => {
      add('seat:' + row.bead_id, [lane.id, index]);
      add('member:' + row.bead_id, [
        lane.id,
        row.added_at,
        row.shared_placement_id,
        row.handoff
      ]);
    });
  }
  for (const row of queue.pr_wait) {
    add('pr:' + row.bead_id, [
      row.added_at,
      row.pr_url,
      row.merge_sha,
      row.serial_lane_id,
      row.cleanup_cursor,
      row.external
    ]);
  }
  for (const row of queue.done) {
    add('done:' + row.bead_id, [row.added_at, row.merge_sha]);
  }
  for (const entry of queue.merge_queue) {
    add('merge:' + entry.bead_id, [
      entry.authority,
      entry.resolution,
      entry.resolution_rounds,
      entry.rebase_rounds,
      entry.continuation_action,
      entry.review_dispatch,
      entry.hold?.reason,
      entry.hold?.head_sha
    ]);
  }
  add(
    'merge_queue',
    queue.merge_queue.map((entry) => [entry.bead_id, entry.authority?.id])
  );
  for (const [id, intent] of Object.entries(queue.completion_intents)) {
    add('intent:' + id, [
      intent.phase,
      intent.subject,
      intent.target_base,
      intent.active_op,
      intent.terminal_reason
    ]);
  }
  for (const name of [
    'merge_shelved',
    'authoring_openings',
    'auto_merge_skips',
    'direct_merges',
    'session_handoffs',
    'direct_prerequisites',
    'authoring_placements',
    'followup_requests',
    'followup_invalid_through',
    'cleanup_failed',
    'attempt_failure_resume'
  ]) {
    for (const [id, value] of Object.entries(
      /** @type {any} */ (queue)[name] || {}
    )) {
      add(name + ':' + id, value);
    }
  }
  for (const op of Object.values(queue.discard_operations)) {
    add('discard:' + op.bead_id, [op.operation_id, op.attempt_id, op.phase]);
  }
  for (const [id, op] of Object.entries(queue.repo_operations)) {
    add('operation:' + id, [
      op.kind,
      op.attempt_id,
      op.state,
      op.target_base,
      op.target_sha,
      op.retry,
      op.subjects
    ]);
  }
  /** @type {Map<string,unknown[]>} */
  const attempts = new Map();
  for (const a of Object.values(queue.attempts)) {
    if (!attempts.has(a.bead_id)) {
      attempts.set(a.bead_id, []);
    }
    attempts.get(a.bead_id)?.push([
      a.attempt_id,
      a.kind,
      a.status,
      a.withdrawn,
      a.dismissed_at,
      a.cause,
      a.retry,
      a.control,
      a.session_id,
      a.resumed_from,
      a.parked_resumed_at,
      a.awaiting_user_present,
      a.serial_lane_id,
      a.repo,
      a.target_base,
      a.head_oid,
      a.pr_url,
      a.conflict_resolution,
      // One attempt stops more than once, so the stop is part of the target.
      a.continuity?.stop_id
    ]);
  }
  for (const [id, values] of attempts) {
    add('attempts:' + id, values);
  }
  for (const name of [
    'slots',
    'auto_advance',
    'auto_advance_restart_pending',
    'serial_lane_count',
    'placement_strategy',
    'auto_merge',
    'repo_ops_auto_resolve',
    'spec_authoring_auto_open',
    'provider_limit_policy',
    'applied_exec_preset',
    'applied_quick_fix_preset'
  ]) {
    add(name, /** @type {any} */ (queue)[name]);
  }
  for (const [name, value] of Object.entries(queue)) {
    if (
      name.startsWith('orchestration_') ||
      name.startsWith('quick_fix_orchestration_')
    ) {
      add(name, value);
    }
  }
  for (const kind of ['verify', 'deploy']) {
    add('opt:' + kind, /** @type {any} */ (queue.repo_ops_opt_out)?.[kind]);
  }
  return facts;
}

/** @param {string} id */
export function targetKeys(id) {
  return [
    'member',
    'pr',
    'done',
    'attempts',
    'discard',
    'merge_shelved',
    'merge',
    'direct_merges',
    'auto_merge_skips',
    'intent',
    'session_handoffs',
    'direct_prerequisites',
    'authoring_placements',
    'followup_requests',
    'followup_invalid_through',
    'cleanup_failed',
    'attempt_failure_resume'
  ].map((kind) => kind + ':' + id);
}

/**
 * What a person takes back from a clicked merge: the cancel, the shelf, and
 * the row being another one. The Worker's own moves in the merge queue are not
 * here, so they never cost a person the click. `merge_cancel` has no value in
 * the queue; the store marks it when a person cancels.
 *
 * @param {string} id
 */
export function mergeRevocationKeys(id) {
  return ['merge_cancel', 'merge_shelved', 'pr', 'done'].map(
    (kind) => kind + ':' + id
  );
}

/**
 * What tells the record a person saw in the 강제 조작 창 from a later one with
 * the same identifier. Only for records whose changes the queue's own history
 * does not follow: a provider hold, an external wait, a deployment request
 * nothing launched yet, and a conversation. The window sends it with the
 * option and the click brings it back.
 *
 * @param {Queue} queue
 * @param {ForceTarget} target
 * @param {{ owner: unknown, stage: unknown }|null|undefined} wait - The
 * external wait the target names.
 * @returns {string|null} Null when there is no such record.
 */
export function forceTargetSeen(queue, target, wait) {
  /** @type {unknown} */
  let facts = null;
  if (target.kind === 'provider_hold') {
    const hold = queue.provider_hold[target.runner ?? ''];
    const targets = (hold?.targets ?? []).filter(
      (item) =>
        target.target_id === undefined || item.target_id === target.target_id
    );
    facts =
      targets.length > 0
        ? [
            hold.generation,
            hold.since,
            targets.map((item) => [item.target_id, item.kind, item.account])
          ]
        : null;
  } else if (target.kind === 'external_wait') {
    facts = wait ? [wait.owner, wait.stage] : null;
  } else if (target.kind === 'conversation') {
    const record = queue.interactive_sessions[target.conversation_key ?? ''];
    facts = record ? [record.launched_at, record.settled_at] : null;
  } else if (
    target.kind === 'repo_operation' &&
    !Object.hasOwn(queue.repo_operations, target.operation_id ?? '')
  ) {
    const request = queue.manual_deploy_requests.find(
      (row) => row.operation_id === target.operation_id
    );
    facts = request
      ? [
          request.request_id,
          request.execution_id,
          request.failure,
          request.cancelled_at
        ]
      : null;
  }
  return facts === null
    ? null
    : crypto
        .createHash('sha256')
        .update(JSON.stringify(facts))
        .digest('hex')
        .slice(0, 16);
}

/**
 * @param {Queue} queue
 * @param {string} type
 * @param {any} payload
 * @returns {string[]}
 */
export function actionKeys(queue, type, payload) {
  switch (type) {
    case 'worker-force': {
      // The facts of whatever the click named, so one that arrives after the
      // target was cancelled or replaced asks for a new choice.
      const target = payload.target ?? {};
      const bead_id =
        target.bead_id ??
        queue.attempts[target.attempt_id]?.bead_id ??
        queue.discard_operations[target.operation_id]?.bead_id ??
        queue.interactive_sessions[target.conversation_key]?.bead_id;
      return [
        ...(typeof bead_id === 'string' && bead_id ? targetKeys(bead_id) : []),
        ...(Object.hasOwn(queue.repo_operations, String(target.operation_id))
          ? ['operation:' + target.operation_id]
          : [])
      ];
    }
    case 'worker-queue-set-slots':
      return ['slots'];
    case 'worker-queue-toggle':
    case 'worker-automation-toggle':
      return ['auto_advance', 'auto_advance_restart_pending'];
    case 'worker-queue-set-placement-strategy':
      return ['placement_strategy'];
    case 'worker-provider-limit-policy-set':
      return ['provider_limit_policy'];
    case 'worker-queue-set-repo-ops-auto-resolve':
      return ['repo_ops_auto_resolve'];
    case 'worker-queue-set-spec-authoring-auto-open':
      return ['spec_authoring_auto_open'];
    case 'worker-repo-ops-opt-out-toggle':
      return ['opt:' + payload.kind];
    case 'worker-queue-set-orchestration-defaults':
      return [
        ...Object.keys(payload.values || {}),
        'applied_exec_preset',
        'applied_quick_fix_preset'
      ];
    case 'worker-merge-auto-toggle':
      return ['auto_merge', 'merge_queue'];
    case 'worker-queue-set-serial-lane-count':
      return [
        'serial_lane_count',
        ...queue.serial_lanes
          .slice(payload.count)
          .map((lane) => 'lane:' + lane.id)
      ];
    case 'worker-merge-queue-add-all':
    case 'worker-merge-queue-remove':
      if (payload.all === true || type === 'worker-merge-queue-add-all') {
        return Array.isArray(payload.targets) &&
          payload.targets.length &&
          payload.targets.every(
            (/** @type {unknown} */ id) => typeof id === 'string' && !!id
          )
          ? payload.targets.flatMap(targetKeys)
          : [];
      }
      break;
    case 'worker-queue-remove':
      if (Array.isArray(payload.bead_ids)) {
        return payload.bead_ids.flatMap(targetKeys);
      }
      break;
    case 'worker-queue-reorder':
    case 'worker-queue-place':
      return typeof payload.bead_id === 'string' && !payload.append_preview
        ? [
            ...targetKeys(payload.bead_id),
            'seat:' + payload.bead_id,
            (payload.to_index === undefined && payload.index === undefined
              ? 'exists:'
              : 'lane:') + (payload.lane || 'parallel')
          ]
        : [];
    case 'worker-queue-replan':
      return [
        'placement_strategy',
        'serial_lane_count',
        'lane:parallel',
        ...queue.serial_lanes.map((lane) => 'lane:' + lane.id),
        ...[
          ...queue.queue,
          ...queue.serial_lanes.flatMap((lane) => lane.entries)
        ].flatMap((row) => targetKeys(row.bead_id)),
        ...(Array.isArray(payload.chosen)
          ? payload.chosen.flatMap(targetKeys)
          : [])
      ];
    case 'worker-merge-shelve':
    case 'worker-merge-queue-add':
    case 'worker-merge-direct':
    case 'worker-attempt-pause':
    case 'worker-attempt-stop':
    case 'worker-attempt-retry-now':
    case 'worker-attempt-withdraw':
    case 'worker-attempt-resume':
    case 'worker-queue-start-now':
    case 'worker-discard':
    case 'worker-discard-abandon':
    case 'worker-cleanup-retry':
    case 'worker-revise-approve':
    case 'worker-revise-fix':
    case 'worker-conversation-handoff':
    case 'worker-pr-wait-settle':
    case 'worker-resolve-in-session':
      break;
    default:
      return [];
  }
  const attempt = queue.attempts[payload.attempt_id];
  const id = payload.bead_id || attempt?.bead_id;
  if (!id || (payload.attempt_id && id !== attempt?.bead_id)) {
    return [];
  }
  const operation_id =
    type === 'worker-cleanup-retry'
      ? (payload.skip_failure?.operation_id ??
        payload.deploy_retry?.operation_id ??
        payload.operation_id)
      : payload.operation_id;
  return [
    ...targetKeys(id),
    ...(typeof operation_id === 'string' && operation_id
      ? ['operation:' + operation_id]
      : [])
  ];
}

export function createActionHistory() {
  /** @type {Map<string,{facts: Map<string,string>, changes: Map<string,number>, floor:number}>} */
  const workspaces = new Map();
  return {
    /** @param {string} key
     * @param {Queue} queue */
    observe(key, queue) {
      let facts;
      try {
        facts = actionFacts(queue);
      } catch {
        // A projection failure must not turn an already committed write into
        // an uncertain result. Fall back to exact revisions until observed.
        workspaces.delete(key);
        return;
      }
      const prior = workspaces.get(key);
      /** @type {Map<string,number>} */
      const changes = prior?.changes || new Map();
      const floor = Math.max(
        prior?.floor ?? queue.revision,
        queue.revision - 1023
      );
      if (prior) {
        for (const name of new Set([...prior.facts.keys(), ...facts.keys()])) {
          if (prior.facts.get(name) !== facts.get(name)) {
            changes.set(name, queue.revision);
          }
        }
        for (const [name, revision] of changes) {
          if (revision <= floor) {
            changes.delete(name);
          }
        }
      }
      workspaces.set(key, { facts, changes, floor });
    },
    /**
     * Remember something a person did that leaves no value behind.
     *
     * @param {string} key
     * @param {string[]} names
     * @param {number} revision
     */
    mark(key, names, revision) {
      for (const name of names) {
        workspaces.get(key)?.changes.set(name, revision);
      }
    },
    /** @param {string} key
     * @param {number} revision
     * @param {string[]} keys */
    matches(key, revision, keys) {
      const history = workspaces.get(key);
      return (
        !!history &&
        Number.isSafeInteger(revision) &&
        revision >= history.floor &&
        keys.length > 0 &&
        keys.every(
          (name) => (history.changes.get(name) ?? history.floor) <= revision
        )
      );
    }
  };
}
