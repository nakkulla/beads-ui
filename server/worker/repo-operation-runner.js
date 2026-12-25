/**
 * Detached one-shot executor for a pinned RepoOperation script.
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import nodeFs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { failedFiles } from './failure-class.js';
import { createProcessController } from './process-controller.js';
import {
  queueFilePath,
  repoOperationLaunchMarkerPath,
  repoOperationLogDir,
  repoOperationMarkerPath
} from './state-paths.js';
import { integratedVerification } from './verification-operations.js';
import { privateRecord } from './verification-queue.js';

const CHILD_PATH = fileURLToPath(
  new URL('./repo-operation-runner-child.js', import.meta.url)
);

/**
 * Read how the files that failed alone failed in each run. Half a record
 * cannot show that both runs failed the same way.
 *
 * @param {any} value
 */
function runFailures(value) {
  const [full, alone] = [value?.full, value?.alone].map((run) => {
    const files = failedFiles(run?.files);
    return files && /^[0-9a-f]{64}$/.test(run.digest)
      ? { digest: String(run.digest), files }
      : null;
  });
  return full && alone ? { full, alone } : null;
}

/**
 * @param {{ fs?: typeof import('node:fs'), spawn?: typeof spawn, kill?: (pid: number, signal: NodeJS.Signals) => void, term_grace_ms?: number, processController?: ReturnType<typeof createProcessController>, logDir?: typeof repoOperationLogDir, markerPath?: typeof repoOperationMarkerPath, integratedVerification?: typeof integratedVerification }} [deps]
 */
export function createRepoOperationRunner(deps = {}) {
  const fs = deps.fs || nodeFs;
  const spawn_impl = deps.spawn || spawn;
  const controller = deps.processController || createProcessController();
  const logDir = deps.logDir || repoOperationLogDir;
  const markerPath = deps.markerPath || repoOperationMarkerPath;
  const kill = deps.kill || ((pid, signal) => process.kill(pid, signal));
  const integrated = deps.integratedVerification || integratedVerification;

  /**
   * @param {{ workspace: string, operation_id: string, attempt_id: string, deploy_request_id?:string, bead_id?:string, retry?:boolean, script_path: string, cwd: string, target_sha: string, target_base: string, timeout_ms: number, kind?: 'verify'|'deploy'|'job', timeout_mode?: 'progress'|'total', repo?: string, readback_instance?:string, verification_turn?:string, effective_base_sha?:string }} input
   */
  async function start(input) {
    // The common runner proves an operation from the queue of the repository it
    // checks. Another repository's queue never holds this workspace's record.
    const verify_repo =
      input.kind === 'verify' &&
      input.repo &&
      queueFilePath(input.repo) === queueFilePath(input.workspace)
        ? input.repo
        : null;
    let wrap = false;
    if (verify_repo && !input.verification_turn) {
      try {
        wrap = !(await integrated(verify_repo, input.effective_base_sha ?? ''));
      } catch {
        return { ok: false, code: 'verification_integration_unconfirmed' };
      }
    }
    const log_path = path.join(
      logDir(input.workspace),
      `${input.operation_id}.log`
    );
    const marker_path = markerPath(
      input.workspace,
      input.operation_id,
      input.attempt_id
    );
    const launch_marker_path = repoOperationLaunchMarkerPath(
      input.workspace,
      input.operation_id,
      input.attempt_id
    );
    fs.mkdirSync(path.dirname(log_path), { recursive: true });
    try {
      fs.unlinkSync(marker_path);
    } catch {
      // A missing prior marker is the normal first-attempt case.
    }
    try {
      fs.unlinkSync(launch_marker_path);
    } catch {
      // Same for the launch handshake.
    }
    // The verify entry point leaves its final failure here for this one run.
    const verdict_path =
      input.kind === 'verify'
        ? path.join(marker_path + '.verdict', 'verdict.json')
        : undefined;
    if (verdict_path) {
      fs.rmSync(path.dirname(verdict_path), { recursive: true, force: true });
    }
    // Only a consumed, explicitly authorized script retry starts another lease.
    const run_id = input.attempt_id + (input.retry ? '/retry' : '');
    const reference = input.verification_turn
      ? privateRecord(input.verification_turn)?.reference
      : null;
    // Only a user or parent deadline ends a check at a fixed time. The
    // operation's own limit measures silence.
    const deadline = reference?.deadline_ms ?? Infinity;
    const verification_env = {
      ...(verify_repo ? { VERIFICATION_REPO_ROOT: verify_repo } : {}),
      ...(input.verification_turn
        ? {
            VERIFICATION_PR_CONTEXT: input.verification_turn,
            VERIFICATION_PR_ADAPTER: fileURLToPath(
              new URL('../../scripts/run-verification.js', import.meta.url)
            )
          }
        : {}),
      VERIFICATION_RUN_ID: run_id,
      VERIFICATION_REQUEST_ID:
        (reference?.request_id ?? input.operation_id) +
        (input.retry ? '/retry' : ''),
      VERIFICATION_ATTEMPT_ID: reference?.attempt_id ?? input.attempt_id,
      ...(input.bead_id ? { VERIFICATION_BEAD_ID: input.bead_id } : {}),
      VERIFICATION_IDLE_MS: String(input.timeout_ms),
      ...(Number.isFinite(deadline)
        ? { VERIFICATION_DEADLINE_MS: String(deadline) }
        : {}),
      ...(verdict_path ? { VERIFICATION_VERDICT_FILE: verdict_path } : {})
    };
    const protocol_env = {
      ...(input.kind === 'deploy' && input.deploy_request_id && input.repo
        ? {
            REPO_OPS_DEPLOY_REQUEST_ID: input.deploy_request_id,
            REPO_OPS_PRESSURE_CHECKED: createHash('sha256')
              .update(
                [
                  path.basename(input.repo),
                  input.deploy_request_id,
                  input.target_sha
                ].join('\n')
              )
              .digest('hex')
          }
        : {}),
      ...(input.kind === 'verify' || input.kind === 'deploy'
        ? verification_env
        : {}),
      REPO_OPS_TARGET_SHA: input.target_sha,
      REPO_OPS_TARGET_BASE: input.target_base,
      REPO_OPS_REPO_ROOT: input.cwd,
      ...(input.readback_instance
        ? { BDUI_DEPLOY_READBACK_INSTANCE: input.readback_instance }
        : {})
    };
    const check_kind =
      input.kind === 'verify' || input.kind === 'deploy' ? input.kind : null;
    const progress_kind = input.timeout_mode === 'progress' ? check_kind : null;
    const operator_name = process.env.USER || os.userInfo().username;
    const child = spawn_impl(
      process.execPath,
      [
        CHILD_PATH,
        JSON.stringify({
          script_path: input.script_path,
          wrap,
          cwd: input.cwd,
          env: protocol_env,
          log_path,
          marker_path,
          launch_marker_path,
          timeout_ms: input.timeout_ms,
          progress_kind,
          // Without a progress channel, growing output is the only sign that
          // a check or deploy still works. A job keeps its total limit.
          output_is_progress: check_kind !== null && !progress_kind,
          confirm_group_exit: input.kind === 'deploy',
          verdict_path,
          term_grace_ms: deps.term_grace_ms,
          repo: input.repo ?? input.cwd,
          // Reference only on the log's boundary lines (UI-i8cy §5.1): an
          // automatic retry re-uses the id, so it never tells attempts apart.
          attempt_id: input.attempt_id
        })
      ],
      {
        cwd: input.cwd,
        env: {
          PATH: process.env.PATH || '',
          HOME: process.env.HOME || '',
          ...(verify_repo && process.env.XDG_STATE_HOME
            ? { XDG_STATE_HOME: process.env.XDG_STATE_HOME }
            : {}),
          // A launchd-started server may carry no USER, and tools the script
          // runs (the Claude CLI's keychain lookup) need the account name.
          USER: operator_name,
          LOGNAME: operator_name,
          ...protocol_env
        },
        shell: false,
        detached: process.platform !== 'win32',
        stdio: 'ignore'
      }
    );
    child.unref();
    if (typeof child.pid !== 'number') {
      return { ok: false, code: 'repo_operation_spawn_failed' };
    }
    // The detached child becomes its own group leader only after its setsid
    // runs; capture immediately after spawn races that, so retry briefly.
    let captured = controller.capture(child.pid);
    for (let attempt = 0; !captured.ok && attempt < 25; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      captured = controller.capture(child.pid);
    }
    if (!captured.ok) {
      if (progress_kind) {
        const launch = readLaunchMarker(
          input.workspace,
          input.operation_id,
          input.attempt_id
        );
        if (
          launch?.pid === child.pid &&
          launch.target_sha === input.target_sha
        ) {
          return { ok: true, process_identity: launch, log_path, marker_path };
        }
      }
      return { ok: false, code: 'repo_operation_identity_failed' };
    }
    return {
      ok: true,
      process_identity: captured.identity,
      log_path,
      marker_path
    };
  }

  /**
   * Read the pre-execution launch handshake the child wrote, if any.
   *
   * @param {string} workspace
   * @param {string} operation_id
   * @param {string} attempt_id
   * @param {boolean} [strict] - Only absence proves no marker for cancellation.
   */
  function readLaunchMarker(
    workspace,
    operation_id,
    attempt_id,
    strict = false
  ) {
    try {
      const marker = JSON.parse(
        fs.readFileSync(
          repoOperationLaunchMarkerPath(workspace, operation_id, attempt_id),
          'utf8'
        )
      );
      if (
        !marker ||
        typeof marker !== 'object' ||
        !Number.isInteger(marker.pid) ||
        !Number.isInteger(marker.pgid) ||
        typeof marker.started_at !== 'number'
      ) {
        throw new Error('invalid_launch_marker');
      }
      const script = marker.script_identity;
      return {
        script_identity:
          script &&
          Number.isInteger(script.pid) &&
          script.pid > 1 &&
          script.pgid === script.pid &&
          Number.isFinite(script.started_at)
            ? {
                pid: Number(script.pid),
                pgid: Number(script.pgid),
                started_at: Number(script.started_at)
              }
            : null,
        pid: Number(marker.pid),
        pgid: Number(marker.pgid),
        started_at: marker.started_at,
        // Invocation identity, absent on a handshake written before this field
        // existed. The adopter treats absence as "no proof of invocation"
        // rather than substituting a guess.
        log_path: typeof marker.log_path === 'string' ? marker.log_path : null,
        target_sha:
          typeof marker.target_sha === 'string' &&
          /^[0-9a-f]{40}$/.test(marker.target_sha)
            ? marker.target_sha
            : null,
        // A supervisor written before running cancel existed would die on
        // the cancel signal without a marker, so only an advertised
        // capability authorizes sending it.
        cancel: marker.cancel === 1
      };
    } catch (error) {
      if (
        strict &&
        /** @type {NodeJS.ErrnoException} */ (error).code !== 'ENOENT'
      ) {
        throw error;
      }
      return null;
    }
  }

  /**
   * @param {string} workspace
   * @param {string} operation_id
   * @param {string} attempt_id
   * @param {boolean} [strict] - Only absence proves no marker for cancellation.
   */
  function readMarker(workspace, operation_id, attempt_id, strict = false) {
    try {
      const marker = JSON.parse(
        fs.readFileSync(markerPath(workspace, operation_id, attempt_id), 'utf8')
      );
      if (
        !marker ||
        typeof marker !== 'object' ||
        typeof marker.started_at !== 'number' ||
        typeof marker.finished_at !== 'number'
      ) {
        throw new Error('invalid_exit_marker');
      }
      return {
        exit_code: Number.isInteger(marker.exit_code) ? marker.exit_code : null,
        raw_exit_code: Number.isInteger(marker.raw_exit_code)
          ? Number(marker.raw_exit_code)
          : null,
        timed_out: marker.timed_out === true,
        cleanup_unconfirmed: marker.cleanup_unconfirmed === true,
        cancelled: marker.cancelled === true,
        final_failure: marker.final_failure === true,
        run_failures: runFailures(marker.run_failures),
        target_sha:
          typeof marker.target_sha === 'string' ? marker.target_sha : null,
        signal: typeof marker.signal === 'string' ? marker.signal : null,
        started_at: marker.started_at,
        finished_at: marker.finished_at
      };
    } catch (error) {
      if (
        strict &&
        /** @type {NodeJS.ErrnoException} */ (error).code !== 'ENOENT'
      ) {
        throw error;
      }
      return null;
    }
  }

  /**
   * Ask an owned supervisor to end its script. The signal goes to the
   * supervisor process alone, never its group, so helper processes the
   * supervisor runs at that moment are not hit.
   *
   * @param {{pid: number, pgid: number, started_at: number}} identity
   * @returns {{ ok: boolean, state: 'owned'|'gone'|'recycled'|'unknown' }}
   */
  function cancel(identity) {
    const observed = controller.probe(identity);
    if (observed.state !== 'owned') {
      return { ok: false, state: observed.state };
    }
    try {
      kill(identity.pid, 'SIGUSR2');
      return { ok: true, state: 'owned' };
    } catch {
      return { ok: false, state: 'unknown' };
    }
  }

  return {
    start,
    readMarker,
    readLaunchMarker,
    cancel,
    processController: controller
  };
}
