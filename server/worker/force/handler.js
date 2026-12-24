/**
 * The one entry every forced request goes through (worker-force-api spec §1):
 * REST, the WebSocket, and the buttons that already existed.
 *
 * A thin dispatcher. It checks the request, opens its durable record, runs the
 * exit the table names, and answers with the steps. Every state change belongs
 * to the module that owns the state; nothing here edits the queue by hand.
 *
 * @import { ForceRequestRecord, ForceStep, ForceTarget } from './records.js'
 * @import { ForceRun } from './run.js'
 */
import { debug } from '../../logging.js';
import { FORCE_ACTIONS } from './actions.js';
import { operationLive, unconfirmedExecutions } from './executions.js';
import { forceExit, operationTakes } from './exits.js';
import { mergeVerdict, reopenCutOff } from './pr-waits.js';
import { operationMeant } from './repo-operations.js';
import {
  badForceRequest,
  parseForceRequest,
  unattendedSessions
} from './request.js';
import { resultLine } from './result-line.js';
import {
  ForceFailure,
  ForceQueued,
  createForceRun,
  failureReason
} from './run.js';
import {
  executionGeneration,
  locateTarget,
  targetIdentity
} from './targets.js';

const log = debug('worker:force');

/**
 * What an exit's implementation is given. The ports are read when it runs:
 * a workspace with no attachment still answers everything the store alone can
 * do.
 *
 * @typedef {Object} ForceContext
 * @property {string} workspace
 * @property {ReturnType<typeof import('../queue-store.js').createQueueStore>} store
 * @property {ForceRequestRecord} request
 * @property {any} att - The workspace attachment, or null.
 * @property {any} runtime - The process-wide Worker runtime, or null.
 * @property {string|null} bead_id - The Bead the target belongs to.
 * @property {() => number} now
 * @property {number} answer_wait_ms - How long an answer waits for work that
 * may take minutes. What takes longer answers `started` and goes on.
 */

/**
 * @typedef {(ctx: ForceContext, run: ForceRun) => Promise<'applied'|'started'|void>} ForceExitWork
 */

/**
 * @typedef {Object} ForceResponse
 * @property {true} ok
 * @property {string} request_id
 * @property {import('./records.js').ForceOutcome} outcome
 * @property {Omit<ForceStep, 'data'>[]} steps
 * @property {string[]} skipped_checks
 * @property {{ step: string, reason: string }|null} failure
 * @property {import('./records.js').ForceWaiting|null} waiting_for
 * @property {string[]} notes
 * @property {string} line - What a card shows, notes included.
 * @property {'ok'|'failed'|null} history
 */

/**
 * @typedef {ForceResponse|import('./request.js').BadForceRequest} ForceAnswer
 */

/**
 * @param {ForceRequestRecord} record
 * @returns {ForceResponse}
 */
function responseOf(record) {
  return {
    ok: true,
    request_id: record.request_id,
    outcome: record.outcome ?? 'failed',
    steps: record.steps.map(({ step, result, reason }) => ({
      step,
      result,
      ...(reason ? { reason } : {})
    })),
    skipped_checks: record.skipped_checks,
    failure: record.failure,
    waiting_for: record.waiting_for,
    notes: record.notes ?? [],
    line: record.line ?? resultLine(record),
    history: record.history
  };
}

/** @type {Readonly<Record<import('./records.js').ForceOutcome, string>>} */
const OUTCOME_WORDS = Object.freeze({
  applied: '처리',
  started: '시작',
  queued: '대기',
  failed: '실패'
});

/**
 * @param {{ workspace: string, store: ReturnType<typeof import('../queue-store.js').createQueueStore>, attachment?: () => any, runtime?: () => any, runningSessions?: () => string[], ports?: () => import('./targets.js').ForceTargetPorts, startup?: () => Promise<unknown>|undefined, notifyChanged?: (workspace: string) => void, now?: () => number, answer_wait_ms?: number }} deps
 */
export function createForceHandler(deps) {
  const { workspace, store, answer_wait_ms = 5_000 } = deps;
  const now = deps.now ?? (() => Date.now());
  const attachment = deps.attachment ?? (() => null);
  const notifyChanged = deps.notifyChanged ?? (() => {});
  /**
   * One line per target: a request on the same thing waits for the one before
   * it and then reads the state that one left.
   *
   * @type {Map<string, Promise<unknown>>}
   */
  const lines = new Map();
  /** @type {Map<string, { digest: string, done: Promise<ForceResponse> }>} */
  const in_flight = new Map();
  /**
   * Requests whose Bead is being put back outside a run of their own.
   *
   * @type {Map<string, Promise<void>>}
   */
  const reopening = new Map();

  /**
   * The end of the server's start, whatever came of it. The cleanups it goes on
   * with may still finish the row of a Bead a stopped request closed.
   */
  async function started() {
    await Promise.resolve(deps.startup?.()).catch(() => {});
  }

  /** @param {string} request_id */
  function recordOf(request_id) {
    return store.snapshot(workspace).force_requests[request_id] ?? null;
  }

  /**
   * @param {ForceTarget} target
   */
  function locate(target) {
    return locateTarget(
      store.snapshot(workspace),
      target,
      deps.ports?.() ?? {}
    );
  }

  /**
   * Which requests take turns with this one: everything about one Bead, or one
   * repository-level thing.
   *
   * @param {Pick<ForceRequestRecord, 'target'|'bead_id'>} about
   */
  function lineOf({ target, bead_id }) {
    return bead_id !== null && target.kind !== 'repo_operation'
      ? `bead:${bead_id}`
      : `${target.kind}:${target.operation_id ?? target.runner ?? ''}`;
  }

  /**
   * @template T
   * @param {string} line
   * @param {() => Promise<T>} work
   * @returns {Promise<T>}
   */
  function inLine(line, work) {
    const before = lines.get(line) ?? Promise.resolve();
    const turn = before.then(work, work);
    const settled = turn.catch(() => {});
    lines.set(line, settled);
    void settled.then(() => {
      if (lines.get(line) === settled) {
        lines.delete(line);
      }
    });
    return turn;
  }

  /**
   * Write the finished request's history line (spec §5). A lost line changes
   * nothing about the result; the response only says so.
   *
   * @param {ForceRequestRecord} record
   */
  function writeHistory(record) {
    const { label } = forceExit(record.target.kind, record.action) ?? {
      label: record.action
    };
    const outcome = record.outcome ?? 'failed';
    const notes = record.notes ?? [];
    const landed = store.recordForceHistory(workspace, {
      bead_id: record.target.kind === 'repo_operation' ? null : record.bead_id,
      operation_id: record.target.operation_id ?? null,
      summary: [
        `강제 조작 [${label}] · ${OUTCOME_WORDS[outcome]}${
          record.failure
            ? ` — ${record.failure.step} · ${record.failure.reason}`
            : ''
        }`,
        ...notes
      ].join(' · '),
      force: {
        request_id: record.request_id,
        action: record.action,
        target: /** @type {Record<string, string>} */ ({ ...record.target }),
        actor: record.actor,
        reason: record.reason,
        outcome,
        steps: responseOf(record).steps,
        skipped_checks: record.skipped_checks,
        ...(notes.length > 0 ? { notes } : {})
      }
    });
    store.updateForceRequest(workspace, record.request_id, {
      history: landed ? 'ok' : 'failed'
    });
  }

  /**
   * Write the history lines a restart cut off between a request's result and
   * its line. The line's id is the request's own, so one that did land is not
   * written twice.
   */
  function writeMissedHistory() {
    for (const record of Object.values(
      store.snapshot(workspace).force_requests
    )) {
      if (
        record.state === 'done' &&
        record.history === null &&
        !in_flight.has(record.request_id)
      ) {
        writeHistory(record);
      }
    }
  }

  /**
   * @param {string} request_id
   * @param {Parameters<typeof store.updateForceRequest>[2]} patch
   * @returns {ForceResponse}
   */
  function finish(request_id, patch) {
    store.updateForceRequest(workspace, request_id, {
      ...patch,
      state: 'done'
    });
    const record = recordOf(request_id);
    if (record) {
      writeHistory(record);
    }
    notifyChanged(workspace);
    return responseOf(recordOf(request_id) ?? missingRecord(request_id));
  }

  /**
   * A request whose record the disk lost. It must read as a failure, never as
   * something that went through.
   *
   * @param {string} request_id
   * @returns {ForceRequestRecord}
   */
  function missingRecord(request_id) {
    return {
      request_id,
      digest: '',
      target: { kind: 'queue' },
      bead_id: null,
      action: 'patch',
      actor: { kind: 'click' },
      reason: null,
      pin: null,
      at: now(),
      state: 'done',
      outcome: 'failed',
      steps: [],
      skipped_checks: [],
      failure: { step: 'record:request', reason: 'request_record_lost' },
      waiting_for: null,
      finished_at: now(),
      history: 'failed'
    };
  }

  /**
   * Put the Bead back that a request had closed when the server stopped
   * ({@link reopenCutOff}). Nothing may go on from the request before that.
   *
   * @param {string} request_id
   */
  async function putBack(request_id) {
    const settled = await reopenCutOff(
      { workspace, store, actions: attachment()?.prActions },
      request_id
    );
    if (settled) {
      writeMissedHistory();
      notifyChanged(workspace);
    }
  }

  /**
   * Take the place of the earlier requests on the same thing that still wait
   * behind a running script (spec §8). Judged in the target's own turn: one
   * that came a moment earlier has gone to wait by now, or is finished.
   *
   * @param {ForceRequestRecord} request
   */
  function supersedeEarlier(request) {
    const identity = targetIdentity(request.target);
    const records = Object.values(store.snapshot(workspace).force_requests);
    const own = records.findIndex(
      (record) => record.request_id === request.request_id
    );
    for (const [index, record] of records.entries()) {
      if (
        record.state === 'queued' &&
        (record.at < request.at || (record.at === request.at && index < own)) &&
        targetIdentity(record.target) === identity
      ) {
        store.supersedeForceRequest(
          workspace,
          record.request_id,
          request.request_id
        );
      }
    }
    writeMissedHistory();
  }

  /**
   * @param {string} request_id
   * @returns {Promise<ForceResponse>}
   */
  async function execute(request_id) {
    const opened = recordOf(request_id);
    if (opened && opened.state !== 'done') {
      supersedeEarlier(opened);
      await putBack(request_id);
    }
    const request = recordOf(request_id);
    if (request?.state === 'done' && request.history === null) {
      // It ended on a Bead that could not be put back. The answer says whether
      // its line was written.
      writeHistory(request);
    }
    if (!request || request.state === 'done') {
      return responseOf(recordOf(request_id) ?? missingRecord(request_id));
    }
    if (request.closing) {
      // Without an attachment nobody can look at the Bead. The request keeps
      // its mark for a server that can, and answers without ending.
      return responseOf({
        ...request,
        outcome: 'failed',
        failure: {
          step: `restore:bead ${request.closing.bead_id}`,
          reason: 'worker_not_attached'
        }
      });
    }
    const run = createForceRun({
      record: request,
      persist: (step, { reopens }) => {
        if (reopens) {
          store.settleForceClosing(workspace, request_id, { step });
        } else {
          store.recordForceStep(workspace, request_id, step);
        }
      }
    });
    const name = `${request.target.kind}.${request.action}`;
    try {
      const outcome = await FORCE_ACTIONS[name](
        {
          workspace,
          store,
          request,
          att: attachment(),
          runtime: deps.runtime?.() ?? null,
          bead_id: request.bead_id,
          now,
          answer_wait_ms
        },
        run
      );
      const follow = run.followed();
      return finish(request_id, {
        outcome: outcome ?? 'applied',
        failure: null,
        notes: run.notes(),
        skipped_checks: run.skippedChecks(),
        ...(follow ? { follow } : {})
      });
    } catch (error) {
      if (error instanceof ForceQueued) {
        store.updateForceRequest(workspace, request_id, {
          state: 'queued',
          outcome: 'queued',
          waiting_for: error.waiting_for,
          notes: run.notes()
        });
        notifyChanged(workspace);
        return responseOf(recordOf(request_id) ?? missingRecord(request_id));
      }
      if (!(error instanceof ForceFailure)) {
        log('force %s failed for %s: %o', name, workspace, error);
      }
      return finish(request_id, {
        outcome: 'failed',
        failure: {
          step: run.failedAt(error) ?? name,
          reason: failureReason(error)
        },
        notes: run.notes(),
        skipped_checks: run.skippedChecks()
      });
    }
  }

  /**
   * Run a request that already has its record, one at a time per target.
   *
   * @param {ForceRequestRecord} record
   * @returns {Promise<ForceResponse>}
   */
  function drive(record) {
    const running = in_flight.get(record.request_id);
    if (running) {
      return running.done;
    }
    const turn = () => inLine(lineOf(record), () => execute(record.request_id));
    // Outside the line, or a new request about the same Bead would wait for the
    // start too.
    const done = (record.closing ? started().then(turn) : turn()).finally(
      () => {
        in_flight.delete(record.request_id);
      }
    );
    in_flight.set(record.request_id, { digest: record.digest, done });
    return done;
  }

  /**
   * @param {unknown} body
   * @param {'rest'|'ws'} channel
   * @returns {Promise<ForceAnswer>}
   */
  async function request(body, channel) {
    const parsed = parseForceRequest(body, channel, {
      runningSessions:
        deps.runningSessions ??
        (() => unattendedSessions(store.snapshot(workspace)))
    });
    if (!parsed.ok) {
      return parsed;
    }
    const { interrupt, ...input } = parsed.request;
    settleFollowed();
    const known = recordOf(input.request_id);
    if (known) {
      if (known.digest !== input.digest) {
        return badForceRequest(
          'request_id_reused',
          'request_id already names a different request'
        );
      }
      if (
        known.state === 'queued' &&
        known.closing &&
        !in_flight.has(known.request_id)
      ) {
        // It waits, and its Bead is still to be put back. What becomes of that
        // may end it.
        void goOn(known).catch((error) => {
          log('force request %s did not go on: %o', known.request_id, error);
        });
        await reopen(known);
        return responseOf(
          recordOf(known.request_id) ?? missingRecord(known.request_id)
        );
      }
      // Finished: the saved answer. Waiting: still waiting. Cut off by a
      // restart: go on from the steps the record holds.
      return known.state === 'running' ? drive(known) : responseOf(known);
    }
    // A session applies to the newest state with no revision check: it names
    // its target by id and `pin`, and the revision it read has usually moved
    // by the time a person's sentence becomes a call. A click keeps its own
    // check, which the WebSocket handler makes before it gets here.
    const located = locate(input.target);
    if (!located.found) {
      return badForceRequest(
        'target_unknown',
        `no ${input.target.kind} with that identifier`
      );
    }
    if (['repo_operation', 'bead'].includes(input.target.kind)) {
      const { repo_operations } = store.snapshot(workspace);
      const meant = operationMeant(
        store.snapshot(workspace),
        input.target,
        located.bead_id
      );
      if (meant && !operationTakes(repo_operations[meant], input.action)) {
        return badForceRequest(
          'action_unknown',
          `no forced operation ${input.action} for this ${repo_operations[meant].kind}`
        );
      }
    }
    const opened = store.openForceRequest(workspace, {
      ...input,
      bead_id: located.bead_id,
      ...(interrupt ? { interrupt: /** @type {const} */ (true) } : {}),
      skipped_checks: [
        ...(forceExit(input.target.kind, input.action)?.skips ?? [])
      ]
    });
    const record = opened.ok ? recordOf(input.request_id) : null;
    return record ? drive(record) : responseOf(missingRecord(input.request_id));
  }

  /**
   * Whether the execution a queued request stands behind is over, or its own
   * run began. Judged by the same question that made it wait, so a request
   * woken here never goes straight back to the same place.
   *
   * @param {ForceRequestRecord} record
   */
  function turnCame(record) {
    const waiting = record.waiting_for;
    if (!waiting) {
      return true;
    }
    const queue = store.snapshot(workspace);
    const operation = queue.repo_operations[waiting.operation_id];
    if (waiting.own) {
      const request = queue.manual_deploy_requests.find(
        (row) => row.operation_id === waiting.operation_id
      );
      return operation
        ? !['queued', 'retry_pending'].includes(operation.state)
        : !request ||
            !!request.execution_id ||
            !!request.failure ||
            request.cancelled_at !== undefined;
    }
    return (
      !operation ||
      executionGeneration(operation) !== waiting.generation ||
      (waiting.unconfirmed
        ? !unconfirmedExecutions(attachment(), queue, operation.repo_id).some(
            (item) => item.operation_id === waiting.operation_id
          )
        : !operationLive(attachment(), queue, waiting.operation_id))
    );
  }

  /**
   * Read how the merges that answered `started` ended. A refusal is a failure
   * the history has to show too.
   */
  function settleFollowed() {
    const queue = store.snapshot(workspace);
    for (const { request_id, follow } of Object.values(queue.force_requests)) {
      const verdict = follow ? mergeVerdict(queue, follow) : null;
      if (verdict) {
        store.settleForceFollow(workspace, request_id, verdict);
        notifyChanged(workspace);
      }
    }
    writeMissedHistory();
  }

  /**
   * Put the Bead back that a request had closed when the server stopped, in the
   * request's own turn. What it asked for is left to a resend, or to its turn
   * when it still waits. Whoever asks while this is under way joins it.
   *
   * @param {ForceRequestRecord} record
   * @returns {Promise<void>}
   */
  function reopen(record) {
    const { request_id } = record;
    const under_way = reopening.get(request_id);
    if (under_way) {
      return under_way;
    }
    const done = started()
      .then(() => inLine(lineOf(record), () => putBack(request_id)))
      .catch((error) => {
        log('force request %s left its Bead closed: %o', request_id, error);
      })
      .finally(() => {
        reopening.delete(request_id);
      });
    reopening.set(request_id, done);
    return done;
  }

  /**
   * Take one unfinished request further: put its Bead back when a restart cut
   * it off, and run it when it waits and its turn came.
   *
   * @param {ForceRequestRecord} record
   */
  async function goOn(record) {
    if (record.closing) {
      await reopen(record);
    }
    const now_is = recordOf(record.request_id);
    if (
      now_is?.state === 'queued' &&
      !now_is.closing &&
      !in_flight.has(now_is.request_id) &&
      turnCame(now_is)
    ) {
      await drive(now_is);
    }
  }

  /** The unfinished requests nothing here works on now, the oldest first. */
  function idleRequests() {
    return Object.values(store.snapshot(workspace).force_requests)
      .filter(
        (record) =>
          record.state !== 'done' &&
          !in_flight.has(record.request_id) &&
          !reopening.has(record.request_id)
      )
      .sort((a, b) => a.at - b.at);
  }

  /**
   * Put back every Bead a request had closed when the server stopped, and
   * nothing else. For a start that ends early; {@link drain} does it too.
   *
   * @returns {Promise<void>}
   */
  async function reopenCutOffs() {
    await Promise.all(
      idleRequests()
        .filter((record) => record.closing)
        .map(reopen)
    );
  }

  /**
   * Put back what a restart cut off, and run every queued request whose turn
   * came. Called when the queue changes and once at startup, so a request saved
   * before a restart still runs. Requests do not wait for each other here.
   *
   * @returns {Promise<void>}
   */
  async function drain() {
    settleFollowed();
    await Promise.all(idleRequests().map(goOn));
  }

  return { request, drain, reopenCutOffs };
}

/**
 * @typedef {ReturnType<typeof createForceHandler>} ForceHandler
 */
