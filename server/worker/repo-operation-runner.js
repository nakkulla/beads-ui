/**
 * Detached one-shot executor for a pinned RepoOperation script.
 */
import { spawn } from 'node:child_process';
import nodeFs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createProcessController } from './process-controller.js';
import {
  repoOperationLaunchMarkerPath,
  repoOperationLogDir,
  repoOperationMarkerPath
} from './state-paths.js';

const CHILD_PATH = fileURLToPath(
  new URL('./repo-operation-runner-child.js', import.meta.url)
);

/**
 * @param {{ fs?: typeof import('node:fs'), spawn?: typeof spawn, processController?: ReturnType<typeof createProcessController>, logDir?: typeof repoOperationLogDir, markerPath?: typeof repoOperationMarkerPath }} [deps]
 */
export function createRepoOperationRunner(deps = {}) {
  const fs = deps.fs || nodeFs;
  const spawn_impl = deps.spawn || spawn;
  const controller = deps.processController || createProcessController();
  const logDir = deps.logDir || repoOperationLogDir;
  const markerPath = deps.markerPath || repoOperationMarkerPath;

  /**
   * @param {{ workspace: string, operation_id: string, attempt_id: string, script_path: string, cwd: string, target_sha: string, target_base: string, timeout_ms: number }} input
   */
  async function start(input) {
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
    const protocol_env = {
      REPO_OPS_TARGET_SHA: input.target_sha,
      REPO_OPS_TARGET_BASE: input.target_base,
      REPO_OPS_REPO_ROOT: input.cwd
    };
    const operator_name = process.env.USER || os.userInfo().username;
    const child = spawn_impl(
      process.execPath,
      [
        CHILD_PATH,
        JSON.stringify({
          script_path: input.script_path,
          cwd: input.cwd,
          env: protocol_env,
          log_path,
          marker_path,
          launch_marker_path,
          timeout_ms: input.timeout_ms,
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
      return {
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
            : null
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

  return { start, readMarker, readLaunchMarker, processController: controller };
}
