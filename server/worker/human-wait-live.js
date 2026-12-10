import path from 'node:path';
import { isImplementationAttempt } from '../../app/utils/active-attempts.js';
import { requireBdJsonCapabilityForWorkspace } from '../bd-effect-gate.js';
import { runBd, runBdJsonProjected } from '../bd.js';
import { getConfig } from '../config.js';
import { debug } from '../logging.js';
import { parseWorkerCreatedFrom } from '../workflow-enrich.js';
import { signalWorkspaceSnapshotMutation } from '../workspace-snapshot-runtime.js';
import { stopHumanWaitExecution, workerWorktreePath } from './attach.js';
import { hubAttemptDirectory, readHubRecord } from './hub-attempt.js';
import { registeredHumanWaitSessions } from './human-wait-session.js';
import { createHumanWaitService } from './human-wait.js';
import { createNotifier } from './notify.js';
import { createProcessController } from './process-controller.js';
import { emitQueueChanged } from './queue-events.js';
import { getWorkerRuntime } from './runtime.js';
import { parseSessionRef } from './session-ref.js';

const log = debug('worker:human-wait');
/** @type {WeakMap<ReturnType<typeof getWorkerRuntime>, ReturnType<typeof createHumanWaitService>>} */
const services = new WeakMap();

/**
 * @param {string} root
 * @param {import('./queue-store.js').Attempt} attempt
 * @returns {import('./human-wait-store.js').WaitOwner|null}
 */
function pinnedAttempt(root, attempt) {
  if (attempt.transport === 'hub') {
    const owner = readHubRecord(
      hubAttemptDirectory(root, attempt.attempt_id),
      'owner.json',
      attempt.attempt_id
    );
    if (
      !owner ||
      owner.bead_id !== attempt.bead_id ||
      typeof owner.pane_id !== 'string' ||
      (attempt.interactive?.pane_id &&
        owner.pane_id !== attempt.interactive.pane_id) ||
      !Number.isInteger(owner.bootstrap_pid) ||
      owner.bootstrap_pid < 2 ||
      !Number.isInteger(owner.pane_group) ||
      owner.pane_group < 2 ||
      !Number.isFinite(owner.bootstrap_started_at)
    ) {
      return null;
    }
    return {
      attempt_id: attempt.attempt_id,
      identity: {
        pid: owner.bootstrap_pid,
        pgid: owner.pane_group,
        started_at: owner.bootstrap_started_at
      },
      pane_id: owner.pane_id
    };
  }
  const identity = attempt.process_identity;
  if (!identity || identity.pid < 2 || identity.pid !== identity.pgid) {
    return null;
  }
  return { attempt_id: attempt.attempt_id, identity };
}

/**
 * @param {string} root
 * @param {import('./queue-store.js').Attempt} attempt
 */
export function humanWaitWorkerOwner(root, attempt) {
  if (
    !isImplementationAttempt(attempt) ||
    attempt.status !== 'running' ||
    attempt.control
  ) {
    return null;
  }
  const owner = pinnedAttempt(root, attempt);
  return (
    owner && {
      attempt_id: attempt.attempt_id,
      execution_generation: String(owner.identity.started_at),
      origin_status: 'in_progress'
    }
  );
}

/**
 * @param {import('./queue-store.js').Queue} queue
 * @param {string} bead_id
 */
function activeAttempts(queue, bead_id) {
  return Object.values(queue.attempts).filter(
    (attempt) => attempt.bead_id === bead_id && attempt.status === 'running'
  );
}

/**
 * @param {any} issue
 * @param {import('./queue-store.js').Attempt} attempt
 * @param {string} [ref]
 */
function sessionMatches(issue, attempt, ref) {
  const current = parseSessionRef(issue.metadata?.session_ref).at(-1);
  if (
    !current ||
    !attempt.session_id ||
    current.session_id !== attempt.session_id ||
    current.provider !== attempt.runner
  ) {
    return false;
  }
  return (
    ref === undefined ||
    ref === `${current.provider}:${current.session_id}@${current.host}`
  );
}

/**
 * @param {import('./session-ref.js').SessionRefEntry} ref
 */
function sessionRefText(ref) {
  return `${ref.provider}:${ref.session_id}@${ref.host}`;
}

/**
 * @param {string} root
 * @param {string} bead_id
 * @param {import('./session-ref.js').SessionRefEntry} ref
 */
export function humanWaitSessionOwner(root, bead_id, ref) {
  const sessions = registeredHumanWaitSessions(ref);
  const session = sessions && sessions.length === 1 ? sessions[0] : null;
  if (!session || session.identity.pid !== session.identity.pgid) {
    return null;
  }
  const cwd = path.resolve(session.cwd);
  if (cwd !== root && cwd !== workerWorktreePath(root, bead_id)) {
    return null;
  }
  return {
    identity: session.identity,
    field: {
      session_ref: sessionRefText(ref),
      session_pid: session.identity.pid,
      session_start: session.session_start,
      execution_generation: String(session.identity.started_at),
      origin_status: 'in_progress'
    }
  };
}

/**
 * @param {any} issue
 * @param {Iterable<{bead_id: string}>} attempts
 * @param {string} creator_bead_id
 * @param {number} started_at
 */
export function matchesCreatedFollowup(
  issue,
  attempts,
  creator_bead_id,
  started_at
) {
  if (
    parseWorkerCreatedFrom(issue.metadata?.worker_created_from, issue.id) !==
      creator_bead_id ||
    !(Date.parse(issue.created_at) > started_at)
  ) {
    return false;
  }
  for (const attempt of attempts) {
    if (attempt.bead_id === issue.id) {
      return false;
    }
  }
  return issue.status === 'open';
}

export function getHumanWaitService() {
  const runtime = getWorkerRuntime();
  const existing = services.get(runtime);
  if (existing) {
    return existing;
  }
  const { queueStore, humanWaitStore, locks } = runtime;
  const controller = createProcessController({ start_tolerance_ms: 0 });
  const service = createHumanWaitService({
    store: humanWaitStore,
    locks,
    async show(root, id) {
      const result = await runBdJsonProjected('show', ['show', id, '--json'], {
        cwd: root,
        expected_id: id
      });
      if (!result.ok) {
        throw new Error('bead_read_failed');
      }
      return result.data;
    },
    async authorize(input, issue) {
      const allowed = await requireBdJsonCapabilityForWorkspace(
        'write',
        input.root_dir
      );
      if (!allowed.ok) {
        return null;
      }
      if (
        typeof issue.metadata?.external_wait === 'string' &&
        issue.metadata.external_wait.trim()
      ) {
        return null;
      }
      const queue = queueStore.snapshot(input.root_dir);
      const active = activeAttempts(queue, input.bead_id);
      if (queue.pr_wait.some((entry) => entry.bead_id === input.bead_id)) {
        return null;
      }
      const creator = input.attempt_id && queue.attempts[input.attempt_id];
      if (
        input.origin_status === 'open' &&
        creator &&
        creator.bead_id !== input.bead_id
      ) {
        const owner = humanWaitWorkerOwner(input.root_dir, creator);
        const pinned = owner && pinnedAttempt(input.root_dir, creator);
        if (
          !pinned ||
          String(pinned.identity.started_at) !== input.execution_generation ||
          !matchesCreatedFollowup(
            issue,
            Object.values(queue.attempts),
            creator.bead_id,
            pinned.identity.started_at
          ) ||
          controller.probe(pinned.identity).state !== 'owned'
        ) {
          return null;
        }
        return { ...pinned, creator_bead_id: creator.bead_id };
      }
      if (!active.length && input.session_ref) {
        const ref = parseSessionRef(issue.metadata?.session_ref).at(-1);
        if (!ref || sessionRefText(ref) !== input.session_ref) {
          return null;
        }
        const registered = humanWaitSessionOwner(
          input.root_dir,
          input.bead_id,
          ref
        );
        if (
          !registered ||
          registered.field.execution_generation !==
            input.execution_generation ||
          registered.field.session_pid !== input.session_pid ||
          ![
            registered.field.session_start,
            registered.field.execution_generation,
            new Date(registered.identity.started_at).toISOString()
          ].includes(input.session_start || '') ||
          controller.probe(registered.identity).state !== 'owned'
        ) {
          return null;
        }
        return { attempt_id: null, identity: registered.identity };
      }
      const attempt = active[0];
      if (active.length !== 1 || !attempt) {
        return null;
      }
      const owner = humanWaitWorkerOwner(input.root_dir, attempt);
      const pinned = pinnedAttempt(input.root_dir, attempt);
      if (
        !pinned ||
        !owner ||
        owner.execution_generation !== input.execution_generation
      ) {
        return null;
      }
      const { identity } = pinned;
      if (
        input.attempt_id
          ? input.attempt_id !== attempt.attempt_id
          : input.session_pid !== identity.pid ||
            ![
              String(identity.started_at),
              new Date(identity.started_at).toISOString()
            ].includes(String(input.session_start)) ||
            !sessionMatches(issue, attempt, input.session_ref)
      ) {
        return null;
      }
      if (controller.probe(identity).state !== 'owned') {
        return null;
      }
      return pinned;
    },
    owns(row, issue) {
      const queue = queueStore.snapshot(row.root_dir);
      if (row.owner.creator_bead_id) {
        return (
          (issue.status === 'open' || issue.status === 'deferred') &&
          !queue.pr_wait.some((entry) => entry.bead_id === row.bead_id) &&
          matchesCreatedFollowup(
            { ...issue, status: 'open' },
            Object.values(queue.attempts),
            row.owner.creator_bead_id,
            row.owner.identity.started_at
          )
        );
      }
      if (row.owner.attempt_id === null) {
        const ref = parseSessionRef(issue.metadata?.session_ref).at(-1);
        if (
          !ref ||
          sessionRefText(ref) !== row.session_ref ||
          activeAttempts(queue, row.bead_id).length ||
          queue.pr_wait.some((entry) => entry.bead_id === row.bead_id)
        ) {
          return false;
        }
        const live = registeredHumanWaitSessions(ref);
        return (
          live !== null &&
          live.every(
            ({ identity }) =>
              identity.pid === row.owner.identity.pid &&
              identity.pgid === row.owner.identity.pgid &&
              identity.started_at === row.owner.identity.started_at
          )
        );
      }
      const attempt = queue.attempts[row.owner.attempt_id];
      const pinned = attempt && pinnedAttempt(row.root_dir, attempt);
      const identity = pinned && pinned.identity;
      if (
        !identity ||
        attempt.bead_id !== row.bead_id ||
        pinned.pane_id !== row.owner.pane_id ||
        identity.pid !== row.owner.identity.pid ||
        identity.pgid !== row.owner.identity.pgid ||
        identity.started_at !== row.owner.identity.started_at ||
        activeAttempts(queue, row.bead_id).some(
          (other) => other.attempt_id !== attempt.attempt_id
        ) ||
        queue.pr_wait.some((entry) => entry.bead_id === row.bead_id)
      ) {
        return false;
      }
      if (row.session_ref) {
        return sessionMatches(issue, attempt, row.session_ref);
      }
      const current_ref = parseSessionRef(issue.metadata?.session_ref).at(-1);
      const prior_ref = parseSessionRef(attempt.bead_session_ref).at(-1);
      return (
        !current_ref ||
        (current_ref.session_id === prior_ref?.session_id &&
          current_ref.provider === prior_ref?.provider &&
          current_ref.host === prior_ref?.host) ||
        sessionMatches(issue, attempt)
      );
    },
    async stop(row) {
      if (row.owner.attempt_id !== null) {
        return stopHumanWaitExecution(row, controller);
      }
      const result = await controller.terminate(row.owner.identity);
      return result.ok && controller.probe(row.owner.identity).state === 'gone'
        ? null
        : result.reason || 'execution_termination_unconfirmed';
    },
    withdraw(row) {
      const result = queueStore.withdrawHumanWait(
        row.root_dir,
        row.bead_id,
        row.owner.creator_bead_id ? null : row.owner.attempt_id
      );
      return result.ok ? null : 'lane_withdrawal_refused';
    },
    withdrawn(row) {
      const q = queueStore.snapshot(row.root_dir);
      return (
        (Boolean(row.owner.creator_bead_id) ||
          row.owner.attempt_id === null ||
          q.attempts[row.owner.attempt_id]?.withdrawn != null) &&
        ![
          ...q.queue,
          ...q.serial_lanes.flatMap((lane) => lane.entries),
          ...q.pr_wait
        ].some((entry) => entry.bead_id === row.bead_id) &&
        !q.lineages.some((lineage) => lineage.bead_id === row.bead_id) &&
        !q.attempt_failure_resumes[row.bead_id] &&
        q.followup_requests[row.bead_id]?.state !== 'pending' &&
        !activeAttempts(q, row.bead_id).length &&
        !q.auto_resume_pending.some(
          (entry) => q.attempts[entry.attempt_id]?.bead_id === row.bead_id
        )
      );
    },
    async beforeWrite(row) {
      const allowed = await requireBdJsonCapabilityForWorkspace(
        'write',
        row.root_dir
      );
      if (!allowed.ok) {
        throw new Error('bd_write_unavailable');
      }
    },
    async write(row, args) {
      const result = await runBd(args, { cwd: row.root_dir });
      if (result.code === 0) {
        signalWorkspaceSnapshotMutation(row.root_dir);
      }
      return result.code === 0;
    },
    notifyFactWait: createNotifier({ getConfig }).factWaitConfirmed,
    timezone: () => Intl.DateTimeFormat().resolvedOptions().timeZone,
    changed(root, row) {
      if (row.final_status) {
        runtime.externalPrs.noteStatus(root, row.bead_id, row.final_status);
      }
      runtime.runnableCache.invalidate(root);
      emitQueueChanged(root);
    },
    failed(row, error) {
      log(
        '%s/%s human-wait stage %s: %o',
        row.root_dir,
        row.request_id,
        row.stage,
        error
      );
    }
  });
  services.set(runtime, service);
  return service;
}

/**
 * @param {string[]} roots
 */
export function recoverHumanWaits(roots) {
  for (const root of roots) {
    try {
      getHumanWaitService().recover(root);
    } catch (err) {
      log('recovery read failed for %s: %o', root, err);
    }
  }
}
