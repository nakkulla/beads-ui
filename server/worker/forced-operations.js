/**
 * What a person can force on a repository operation (worker-force-api spec
 * §2, §3): fix its result, end its script, take a Bead off it, run it again.
 *
 * Part of the coordinator: every write happens under its repository lock with
 * the record read again inside, so a script that starts meanwhile is never
 * settled over. A run asked for here goes ahead of a hold, never of a script
 * that is alive. Past one that may still run goes only a deployment, once it
 * holds the lock every deploy script takes: no two scripts ever overlap.
 *
 * @import { RepoOperation } from './queue-store.js'
 * @import { ForcedResult } from './force/records.js'
 */
import { queryDeployEffect } from './deploy-effect.js';
import { prRepoSlugFromUrl } from './external-pr.js';
import { forcedRunId } from './force/records.js';
import { executionGeneration } from './force/targets.js';

/** How long the supervisor gets to end its script before the group is killed. */
const CANCEL_WAIT_MS = 20_000;
/** How long an ended script gets to give the deploy lock back. */
const LOCK_RELEASE_WAIT_MS = 30_000;
const POLL_MS = 200;

const TERMINAL_STATES = new Set(['succeeded', 'failed', 'cancelled']);

/**
 * @typedef {{ ok: false, code: string }} ForcedRefusal
 * @typedef {ForcedRefusal|{ ok: true, operation_id: string, state: 'started'|'waiting' }} ForcedRun
 */

/**
 * Whether the real success of an operation is one for this merge of the Bead. A
 * job's is: its ledger goes by the file alone.
 *
 * @param {RepoOperation} operation
 * @param {string} bead_id
 * @param {string} merged_sha
 */
function answersFor(operation, bead_id, merged_sha) {
  switch (operation.kind) {
    case 'deploy':
      return operation.subjects.some(
        (subject) =>
          subject.bead_id === bead_id && subject.merged_sha === merged_sha
      );
    case 'verify':
      return (
        operation.verify_stage === 'pre_merge' ||
        operation.target_sha === merged_sha
      );
    default:
      return true;
  }
}

/**
 * @param {any} deps - The coordinator's own dependencies.
 * @param {{
 *   runner: any,
 *   deployLock: (input: any) => Promise<any>,
 *   transition: any,
 *   verifyCheckout: any,
 *   log: (...args: any[]) => void,
 *   now: () => number,
 *   sleep: (ms: number) => Promise<void>,
 *   observe: (operation_id: string) => RepoOperation|null,
 *   executionState: (operation_id: string) => 'live'|'ended'|'unknown',
 *   judgeUnreadExit: (operation_id: string) => Promise<void>,
 *   currentTip: (operation_id: string) => string,
 *   logDigest: (file: string, started_at?: number) => string|null,
 *   manualTarget: (force: boolean) => Promise<any>,
 *   requestManualDeploy: (input: any) => Promise<any>,
 *   requestManualVerify: (request_id: string, force_request?: string) => Promise<any>,
 *   ensureVerifyLocked: (candidate: any) => Promise<any>,
 *   eligibleJobHead: (input: any) => Promise<string|null>,
 *   prepareJobLocked: (input: any) => Promise<any>,
 *   launchRecordedJob: (workspace: string, operation_id: string, operation: any, plan: any) => Promise<any>,
 *   reconcile: (workspace: string) => Promise<void>,
 *   refreshNotices: () => void
 * }} own - The coordinator's internals this shares.
 */
export function createForcedOperations(deps, own) {
  const { workspace, repo, store } = deps;
  const { runner, observe, executionState } = own;
  const executionLive = (/** @type {string} */ operation_id) =>
    executionState(operation_id) === 'live';

  /**
   * @template T
   * @param {() => Promise<T>} work
   * @returns {Promise<T>}
   */
  async function underLock(work) {
    const release = await deps.locks.repoOperationLock(repo);
    try {
      return await work();
    } finally {
      release();
      own.refreshNotices();
    }
  }

  /**
   * Read the exit a script already reported, so nothing a person forces is
   * written over a result that is there but not recorded yet.
   *
   * @param {string} operation_id
   */
  async function readExit(operation_id) {
    const operation = observe(operation_id);
    if (
      operation?.state === 'running' &&
      runner.readMarker(workspace, operation_id, operation.attempt_id)
    ) {
      await own.reconcile(workspace);
    }
  }

  /**
   * Give back what an ended operation still keeps on disk.
   *
   * @param {string} operation_id
   * @param {RepoOperation} operation
   */
  async function reclaim(operation_id, operation) {
    try {
      own.transition.reclaim(workspace, operation_id);
      if (operation.kind === 'verify') {
        await own.verifyCheckout.cleanup({
          repo: operation.repo_id,
          path: operation.deploy_worktree,
          cancelled: true
        });
      }
    } catch (error) {
      own.log(
        'forced operation cleanup failed for %s: %o',
        operation_id,
        error
      );
    }
  }

  /**
   * The commit the deployed service answers with, or null when the repository
   * has no way to ask or it gave no answer.
   *
   * @returns {Promise<string|null>}
   */
  async function observedCommit() {
    try {
      const base = await own.manualTarget(true);
      if (!base?.declaration) {
        return null;
      }
      const effect = await queryDeployEffect({
        repo,
        tip_sha: base.target_sha,
        script_path: base.declaration.script,
        gitRun: deps.gitRun,
        run: deps.runDeployEffect
      });
      return effect?.commit ?? null;
    } catch (error) {
      own.log('deploy effect unavailable for a forced pass: %o', error);
      return null;
    }
  }

  /**
   * Fix the result of an operation nothing runs any more, for the named Beads
   * or for all of them but the ones `except_bead_ids` leaves where they are.
   *
   * @param {{ operation_id: string, forced: Omit<ForcedResult, 'at'|'replaced'|'merged_sha'>, bead_ids?: string[], except_bead_ids?: string[], merged_shas?: Record<string, string> }} input
   * - `merged_shas` is the merge the request confirmed of each Bead that has one.
   * @returns {Promise<ForcedRefusal|{ ok: true, already: boolean, kind: RepoOperation['kind'], bead_ids: string[], observed_sha?: string|null }>}
   */
  async function forceResult(input) {
    await readExit(input.operation_id);
    return underLock(async () => {
      const {
        operation_id,
        bead_ids,
        except_bead_ids = [],
        merged_shas = {}
      } = input;
      const operation = observe(operation_id);
      if (!operation) {
        return { ok: false, code: 'repo_operation_missing' };
      }
      if (executionLive(operation_id)) {
        return { ok: false, code: 'repo_operation_running' };
      }
      const subjects = operation.subjects.map((subject) => subject.bead_id);
      if (bead_ids?.some((id) => !subjects.includes(id))) {
        return { ok: false, code: 'repo_operation_subject_missing' };
      }
      const answer = {
        ok: /** @type {const} */ (true),
        already: false,
        kind: operation.kind,
        bead_ids: (bead_ids ?? subjects).filter(
          (id) => !except_bead_ids.includes(id)
        )
      };
      if (operation.state === 'succeeded' && input.forced.action !== 'fail') {
        // The script really succeeded; there is nothing to force, except for a
        // row whose merge that success says nothing about. Its step would run
        // once more although a person just let it pass.
        const unanswered = answer.bead_ids.filter(
          (id) => merged_shas[id] && !answersFor(operation, id, merged_shas[id])
        );
        if (unanswered.length === 0) {
          return { ...answer, already: true };
        }
        store.forceRepoOperationResult(workspace, {
          operation_id,
          forced: input.forced,
          bead_ids: unanswered,
          merged_shas
        });
        return answer;
      }
      const observed_sha =
        operation.kind === 'deploy' && input.forced.action === 'pass'
          ? await observedCommit()
          : undefined;
      store.forceRepoOperationResult(workspace, {
        operation_id,
        forced: {
          ...input.forced,
          ...(observed_sha === undefined ? {} : { observed_sha })
        },
        ...(bead_ids ? { bead_ids } : {}),
        except_bead_ids,
        merged_shas
      });
      if (!bead_ids && !TERMINAL_STATES.has(operation.state)) {
        await reclaim(operation_id, operation);
      }
      return {
        ...answer,
        ...(observed_sha === undefined ? {} : { observed_sha })
      };
    });
  }

  /**
   * End the script of one operation: ask its supervisor, then kill the group
   * it recorded. Only identities this very launch wrote are ever signalled.
   *
   * @param {string} operation_id
   * @param {RepoOperation} operation
   * @returns {Promise<boolean>} Whether nothing of it is known to be left. A
   * group nobody could look at, or a script whose group was never recorded, is
   * not over because its supervisor is.
   */
  async function endScript(operation_id, operation) {
    const launch = runner.readLaunchMarker(
      workspace,
      operation_id,
      operation.attempt_id
    );
    const identity = operation.process_identity ?? launch;
    if (identity && launch?.cancel && launch.pid === identity.pid) {
      // Durable first: a restart half-way must not read the ended script as a
      // failure that earns a retry.
      store.requestRepoOperationCancel(workspace, {
        operation_id,
        attempt_id: operation.attempt_id,
        repo_id: operation.repo_id,
        pid: identity.pid,
        started_at: identity.started_at
      });
      runner.cancel(identity);
      const deadline = own.now() + CANCEL_WAIT_MS;
      while (executionLive(operation_id) && own.now() < deadline) {
        await own.sleep(POLL_MS);
      }
    }
    for (const target of [launch?.script_identity, identity]) {
      if (target && executionState(operation_id) !== 'ended') {
        await runner.processController.terminate(target);
      }
    }
    return executionState(operation_id) === 'ended';
  }

  /**
   * Record an operation whose end is known as cancelled, with the exit its
   * script reported when there is one.
   *
   * @param {string} operation_id
   * @param {RepoOperation} operation
   * @param {'user_request'|'forced_interrupt'} reason
   */
  async function recordCancelled(operation_id, operation, reason) {
    const marker = runner.readMarker(
      workspace,
      operation_id,
      operation.attempt_id
    );
    store.forceCancelRepoOperation(workspace, {
      operation_id,
      reason,
      ...(marker
        ? {
            exit_code: marker.exit_code,
            signal: marker.signal,
            finished_at: marker.finished_at,
            log_digest: operation.log_path
              ? own.logDigest(operation.log_path, marker.started_at)
              : null
          }
        : {})
    });
    await reclaim(operation_id, operation);
  }

  /**
   * End one operation and record it as cancelled, once nothing of it is known
   * to be left: until then it goes on holding back what comes after it.
   * `generation` names the one run the caller saw: any other run is left alone.
   *
   * @param {{ operation_id: string, reason: 'user_request'|'forced_interrupt', generation?: string }} input
   * @returns {Promise<ForcedRefusal|{ ok: true, state: 'ended'|'stopped_waiting'|'already_ended'|'replaced', kind: string, bead_ids: string[] }>}
   */
  async function forceEnd(input) {
    await readExit(input.operation_id);
    return underLock(async () => {
      const { operation_id, reason, generation } = input;
      const operation = observe(operation_id);
      if (!operation) {
        // A deployment a person asked for and nothing launched yet.
        const cancelled = store.cancelRepoOperation(workspace, {
          operation_id,
          repo_id: repo,
          expected_revision: store.snapshot(workspace).revision,
          canCancel: () => false
        });
        return cancelled.ok
          ? {
              ok: true,
              state: 'stopped_waiting',
              kind: 'deploy',
              bead_ids: []
            }
          : { ok: false, code: 'repo_operation_missing' };
      }
      const answer = {
        ok: /** @type {const} */ (true),
        kind: operation.kind,
        bead_ids: operation.subjects.map((subject) => subject.bead_id)
      };
      // An interrupt cut off by a restart finds its own cancel settled as a
      // person's, and still has to say what it was for.
      if (
        TERMINAL_STATES.has(operation.state) &&
        !(
          reason === 'forced_interrupt' &&
          operation.cancellation_reason === 'user_request'
        )
      ) {
        return { ...answer, state: 'already_ended' };
      }
      if (generation && executionGeneration(operation) !== generation) {
        return { ...answer, state: 'replaced' };
      }
      const open = executionState(operation_id) !== 'ended';
      if (open && !(await endScript(operation_id, operation))) {
        return {
          ok: false,
          code: executionLive(operation_id)
            ? 'still_alive_after_kill'
            : 'process_unconfirmed'
        };
      }
      if (open && operation.kind !== 'verify') {
        // The script held the deploy lock. Whoever goes next needs it back.
        const lock = await own.deployLock({
          repo,
          timeout_ms: LOCK_RELEASE_WAIT_MS
        });
        if (!lock.ok) {
          return { ok: false, code: lock.code };
        }
        await lock.release();
      }
      await recordCancelled(operation_id, operation, reason);
      return { ...answer, state: open ? 'ended' : 'stopped_waiting' };
    });
  }

  /**
   * Take one Bead off an operation, leaving the operation and every other
   * Bead on it alone.
   *
   * With nobody left on it nobody waits for its result either. An exit it
   * reported and nobody read is judged first, so a success stays one. Then a
   * run that is over is cancelled as {@link forceEnd} would, before the next
   * pass could give it a retry, and one nobody can say it of is kept, held.
   *
   * @param {{ operation_id: string, bead_id: string }} input
   * @returns {Promise<ForcedRefusal|{ ok: true }>}
   */
  function forceDetach(input) {
    const { operation_id, bead_id } = input;
    const last = () =>
      !!observe(operation_id)?.subjects.every(
        (subject) => subject.bead_id === bead_id
      );
    return underLock(async () => {
      if (executionLive(operation_id)) {
        return { ok: false, code: 'repo_operation_running' };
      }
      if (last()) {
        await own.judgeUnreadExit(operation_id);
      }
      const operation = observe(operation_id);
      const state = executionState(operation_id);
      if (
        operation &&
        last() &&
        state === 'ended' &&
        !TERMINAL_STATES.has(operation.state)
      ) {
        await recordCancelled(operation_id, operation, 'user_request');
      } else {
        store.detachRepoOperation(workspace, {
          ...input,
          unconfirmed: state === 'unknown',
          ended: state === 'ended'
        });
      }
      return { ok: true };
    });
  }

  /**
   * Cancel a held operation no Bead is on any more, once its end is known. The
   * caller holds the repository lock.
   *
   * @param {string} operation_id
   * @param {RepoOperation} operation
   */
  async function endDetached(operation_id, operation) {
    if (executionState(operation_id) === 'ended') {
      await recordCancelled(operation_id, operation, 'user_request');
    }
  }

  /**
   * How a run asked for here stands now.
   *
   * @param {string} operation_id
   * @returns {{ ok: true, operation_id: string, state: 'started'|'waiting' }}
   */
  function runState(operation_id) {
    const state = observe(operation_id)?.state;
    return {
      ok: true,
      operation_id,
      state:
        state === 'queued' || state === 'retry_pending' ? 'waiting' : 'started'
    };
  }

  /**
   * How a deployment asked for by hand stands now. It has a record of its own
   * only once it launched.
   *
   * @param {string} operation_id
   * @returns {ForcedRun}
   */
  function requestState(operation_id) {
    const request = store
      .snapshot(workspace)
      .manual_deploy_requests.find(
        (/** @type {any} */ row) => row.operation_id === operation_id
      );
    if (!request || request.failure || request.cancelled_at !== undefined) {
      return {
        ok: false,
        code: request?.failure ?? 'repo_operation_cancelled'
      };
    }
    return request.execution_id
      ? { ok: true, operation_id: request.execution_id, state: 'started' }
      : { ok: true, operation_id, state: 'waiting' };
  }

  /**
   * Whether a job record was written and its script demonstrably never ran: a
   * restart came before the spawn, and nothing launches a queued job later
   * (UI-i60a §3). Any trace of a start makes the outcome unknown instead, and
   * an unknown outcome is not run again.
   *
   * @param {string} operation_id
   * @param {RepoOperation} operation
   */
  function jobNeverStarted(operation_id, operation) {
    return (
      operation.kind === 'job' &&
      operation.state === 'failed' &&
      typeof operation.started_at !== 'number' &&
      !operation.process_identity &&
      !runner.readLaunchMarker(workspace, operation_id, operation.attempt_id) &&
      !runner.readMarker(workspace, operation_id, operation.attempt_id)
    );
  }

  /**
   * The run a forced request already has, or null. Sending the request again
   * finds it here instead of starting another. A job record nothing ever ran
   * is no run: the request goes on from there and makes one.
   *
   * @param {string} request_id
   * @returns {ForcedRun|null}
   */
  function forcedRun(request_id) {
    const { repo_operations, manual_deploy_requests } =
      store.snapshot(workspace);
    const started = Object.entries(repo_operations).find(
      ([operation_id, row]) =>
        /** @type {RepoOperation} */ (row).force_request === request_id &&
        !jobNeverStarted(operation_id, /** @type {RepoOperation} */ (row))
    );
    if (started) {
      return runState(started[0]);
    }
    const request = manual_deploy_requests.find(
      (/** @type {any} */ row) => row.request_id === forcedRunId(request_id)
    );
    return request ? requestState(request.operation_id) : null;
  }

  /**
   * Deploy the remote base now, past a deployment whose end nobody could
   * confirm. Its success covers the outstanding deliveries it contains, by the
   * same proof as a deployment asked for in the settings.
   *
   * @param {string} request_id
   * @param {string|null} [failed_target_sha] - The commit of the deployment it
   * runs again. The target is picked at the launch, which may come later, so it
   * is checked against this there.
   * @param {() => void} [begin] - As in {@link forceRun}.
   * @returns {Promise<ForcedRun>}
   */
  async function runDeploy(request_id, failed_target_sha = null, begin) {
    begin?.();
    const admitted = await own.requestManualDeploy({
      placement: 'front',
      request_id: forcedRunId(request_id),
      forced: true,
      ...(failed_target_sha ? { failed_target_sha } : {})
    });
    if (!admitted.ok) {
      return { ok: false, code: admitted.reason };
    }
    await own.reconcile(workspace);
    return requestState(admitted.operation_id);
  }

  /**
   * Verify the same candidate once more in a record of its own.
   *
   * @param {string} operation_id
   * @param {RepoOperation} operation
   * @param {string} request_id
   * @param {() => void} [begin] - As in {@link forceRun}.
   * @returns {Promise<ForcedRun>}
   */
  async function runVerify(operation_id, operation, request_id, begin) {
    if (operation.source === 'manual' || operation.target === 'base_only') {
      begin?.();
      const requested = await own.requestManualVerify(
        forcedRunId(request_id),
        request_id
      );
      return requested.ok
        ? runState(requested.operation_id)
        : { ok: false, code: requested.reason };
    }
    return underLock(async () => {
      const bead_id = operation.subjects[0].bead_id;
      const binding = operation.pr_verifications?.[bead_id];
      const post_merge = operation.verify_stage === 'post_merge';
      begin?.();
      const ensured = await own.ensureVerifyLocked({
        repo: operation.repo_id,
        origin: 'origin',
        target_base: operation.target_base,
        base_sha: operation.effective_base_sha,
        head_sha: operation.verify_head_sha,
        ...(post_merge ? { final_sha: operation.target_sha } : {}),
        bead_id,
        pr_number: binding?.pr_number ?? 0,
        ...(binding ? { pr_url: binding.pr_url } : {}),
        ...(operation.repo_id !== repo
          ? {
              foreign: {
                slug: prRepoSlugFromUrl(binding?.pr_url),
                path: operation.repo_id,
                remote: 'origin'
              }
            }
          : {}),
        script_path: operation.script_path,
        display_requested_at: own.now(),
        forced_run: { request_id, from_operation_id: operation_id }
      });
      return ensured.ok && ensured.operation_id
        ? runState(ensured.operation_id)
        : { ok: false, code: ensured.code || 'verify_not_declared' };
    });
  }

  /**
   * Run one post-merge job file again. The ledger names one run at a time, so
   * the new run takes the key over before it starts; even an applied key is
   * given back, because a person asked for this very job.
   *
   * @param {string} operation_id
   * @param {RepoOperation} operation
   * @param {string} request_id
   * @param {() => void} [begin] - As in {@link forceRun}.
   * @returns {Promise<ForcedRun>}
   */
  function runJob(operation_id, operation, request_id, begin) {
    return underLock(async () => {
      begin?.();
      const name = (operation.script_path ?? '').split('/').at(-1);
      const key = `${name}@${operation.script_blob_sha}`;
      const { post_merge_jobs, repo_operations } = store.snapshot(workspace);
      const named = post_merge_jobs[key]?.operation_id ?? '';
      const holder = repo_operations[named];
      // The key may already name the record an earlier pass of this very
      // request wrote and nothing ever ran.
      if (
        named !== operation_id &&
        !(
          holder?.force_request === request_id && jobNeverStarted(named, holder)
        )
      ) {
        return { ok: false, code: 'post_merge_job_replaced' };
      }
      const merged_sha = operation.subjects[0].merged_sha;
      const head = await own.eligibleJobHead({
        target_base: operation.target_base,
        merge_sha: merged_sha
      });
      const at_head = head
        ? await deps.gitRun(['rev-parse', `${head}:${operation.script_path}`], {
            cwd: repo
          })
        : null;
      const prepared = await own.prepareJobLocked({
        target_base: operation.target_base,
        // The deploy worktree only moves forward; the job runs where it stands
        // when that commit still carries the same file.
        target_sha:
          at_head?.code === 0 &&
          at_head.stdout.trim() === operation.script_blob_sha
            ? head
            : merged_sha,
        bead_id: operation.subjects[0].bead_id,
        script_path: operation.script_path,
        script_mode: operation.script_mode,
        script_blob_sha: operation.script_blob_sha,
        force_request: request_id
      });
      if (!prepared.ok) {
        return { ok: false, code: prepared.code };
      }
      if (
        !store.forcePostMergeJobRun(workspace, {
          key,
          operation_id: prepared.operation_id,
          from_operation_id: named
        }).ok
      ) {
        return { ok: false, code: 'post_merge_job_ledger_write_failed' };
      }
      const launched = await own.launchRecordedJob(
        workspace,
        prepared.operation_id,
        observe(prepared.operation_id),
        {}
      );
      return launched?.ok
        ? runState(prepared.operation_id)
        : { ok: false, code: launched?.code || 'post_merge_job_failed' };
    });
  }

  /**
   * Run an operation again whatever its record says. A run that is still
   * waiting its own turn is started instead of doubled; one a person cannot
   * wait for any more is ended first.
   *
   * `begin` is called with the repository's lock held where the run takes it,
   * and with nothing awaited after it but the start. It throws when what the
   * run was asked for is over, and then nothing was changed (UI-n22x).
   *
   * @param {{ operation_id: string, request_id: string, begin?: () => void }} input
   * @returns {Promise<ForcedRun>}
   */
  async function forceRun(input) {
    const { request_id, begin } = input;
    const prior = forcedRun(request_id);
    if (prior) {
      return prior;
    }
    const operation_id = own.currentTip(input.operation_id);
    const operation = observe(operation_id);
    if (!operation) {
      // A deployment asked for and never launched. The forced one takes its
      // place at the head of the line.
      begin?.();
      await forceEnd({
        operation_id: input.operation_id,
        reason: 'user_request'
      });
      return runDeploy(request_id);
    }
    if (executionLive(operation_id)) {
      return { ok: false, code: 'repo_operation_running' };
    }
    if (operation.kind === 'deploy') {
      return runDeploy(
        request_id,
        operation.state === 'succeeded' ? null : operation.target_sha,
        begin
      );
    }
    if (!TERMINAL_STATES.has(operation.state)) {
      // A halt never stands on a run that is not over, so this turns one away.
      begin?.();
      if (!operation.execution_hold) {
        await own.reconcile(workspace);
        if (!TERMINAL_STATES.has(observe(operation_id)?.state ?? '')) {
          return runState(operation_id);
        }
      } else if (executionState(operation_id) === 'unknown') {
        // Until its end shows or a person settles the held record, the run
        // waits.
        return { ok: false, code: 'repo_operation_running' };
      } else if (
        !(await forceEnd({ operation_id, reason: 'user_request' })).ok
      ) {
        return { ok: false, code: 'repo_operation_running' };
      }
    }
    const current = /** @type {RepoOperation} */ (observe(operation_id));
    return operation.kind === 'verify'
      ? runVerify(operation_id, current, request_id, begin)
      : runJob(operation_id, current, request_id, begin);
  }

  return {
    forceResult,
    forceEnd,
    forceDetach,
    endDetached,
    forceRun,
    forcedRun,
    executionLive,
    executionState
  };
}
