import { spawn, spawnSync } from 'node:child_process';
import {
  appendFileSync,
  closeSync,
  constants,
  fstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  writeFileSync,
  writeSync
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import {
  createProcessController,
  processGroupAlive
} from './process-controller.js';
import {
  createLiveLogLines,
  formatBoundaryLine,
  liveLogTimesPath
} from './repo-operation-log.js';
import {
  KILL_GRACE_MS,
  TERM_GRACE_MS,
  watchProgress
} from './repo-operation-runner-watchdog.js';
import { queueFilePath } from './state-paths.js';
import { wrappedVerification } from './verification-operations.js';
import { privateRecord } from './verification-queue.js';
import {
  sinceSeatWait,
  verificationGroup,
  workspaceName
} from './verification-records.js';

/** @import { LiveLogTimes } from './repo-operation-log.js' */

const READ_SIZE = 64 * 1024;
// Drain queued bytes at exit without waiting for inherited writers or allowing
// a surviving process to keep settlement busy indefinitely.
const DRAIN_READS = 256;

function openOutputPipe() {
  let dir = '';
  let reader = -1;
  try {
    dir = mkdtempSync(path.join(os.tmpdir(), 'repo-ops-pipe-'));
    const fifo_path = path.join(dir, 'output');
    if (spawnSync('mkfifo', [fifo_path], { stdio: 'ignore' }).status !== 0) {
      return null;
    }
    reader = openSync(fifo_path, constants.O_RDONLY | constants.O_NONBLOCK);
    return { reader, writer: openSync(fifo_path, constants.O_WRONLY) };
  } catch {
    if (reader !== -1) {
      closeSync(reader);
    }
    return null;
  } finally {
    if (dir) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // The open descriptors work even when temporary directory cleanup fails.
      }
    }
  }
}

/**
 * @param {number} reader
 * @param {number} fd
 * @param {string} log_path
 * @param {LiveLogTimes} times
 */
function copyOutput(reader, fd, log_path, times) {
  const buffer = Buffer.alloc(READ_SIZE);
  const time_path = liveLogTimesPath(log_path);
  const temp = `${time_path}.${process.pid}.tmp`;
  let changed = false;
  let tracking = true;
  let eof = false;
  let received = 0;
  function save() {
    try {
      writeFileSync(temp, JSON.stringify(times), { mode: 0o600 });
      renameSync(temp, time_path);
    } catch {
      // Live timestamps are optional. Keep consuming the shared pipe.
      try {
        rmSync(temp, { force: true });
      } catch {
        // A failed temporary file cleanup cannot affect the script either.
      }
    }
    changed = false;
  }
  // Legacy invocations have no kind, so retain both interpretations.
  const lines = createLiveLogLines(
    times.body_offset,
    ({ offset, text, step }) => {
      if (!text) {
        return;
      }
      const at = Date.now();
      for (const kind of /** @type {const} */ (['verify', 'deploy'])) {
        if (step?.kind !== kind) {
          times.output[kind] = { offset, at };
          changed = true;
        }
      }
    }
  );
  save();

  function drain() {
    for (let count = 0; count < DRAIN_READS; count += 1) {
      let size;
      try {
        size = readSync(reader, buffer, 0, buffer.length, null);
      } catch (error) {
        if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'EAGAIN') {
          throw error;
        }
        break;
      }
      if (size === 0) {
        eof = true;
        break;
      }
      received += size;
      const bytes = buffer.subarray(0, size);
      try {
        writeFileSync(fd, bytes);
      } catch {
        // Keep draining even if the destination runs out of space.
        continue;
      }
      if (tracking) {
        lines.accept(bytes);
      }
    }
    if (changed) {
      save();
    }
  }

  const timer = setInterval(drain, 20);
  function beforeEnd() {
    clearInterval(timer);
    drain();
    lines.finish();
    if (changed) {
      save();
    }
    tracking = false;
  }

  /** @param {boolean} [abandon] */
  function afterEnd(abandon = false) {
    if (!eof && !abandon) {
      drain();
    }
    if (eof || abandon) {
      closeSync(reader);
      closeSync(fd);
    } else {
      // The exit marker already settled the invocation. Preserve any later
      // writes from descendants as ordinary log bytes after the end boundary.
      setTimeout(afterEnd, 100);
    }
  }

  function receivedBytes() {
    // Output still queued in the pipe also counts as received by now.
    drain();
    return received;
  }

  return { beforeEnd, afterEnd, receivedBytes };
}

/**
 * The final failure the entry point of this check left for this target.
 *
 * @param {string} verdict_path
 * @param {string|null} target_sha
 */
function readFinalFailure(verdict_path, target_sha) {
  try {
    const verdict = privateRecord(verdict_path);
    return verdict?.version === 1 &&
      verdict.target_sha === target_sha &&
      Array.isArray(verdict.failed) &&
      verdict.failed.length > 0
      ? verdict
      : null;
  } catch {
    // Without a readable verdict the failure keeps its ordinary handling.
    return null;
  }
}

/**
 * @param {string} marker_path
 * @param {object} marker
 */
function writeMarker(marker_path, marker) {
  mkdirSync(path.dirname(marker_path), { recursive: true });
  const temp = `${marker_path}.tmp`;
  writeFileSync(temp, JSON.stringify(marker));
  renameSync(temp, marker_path);
}

/**
 * Append one attempt boundary line (UI-i8cy §5.1). The line must start a line
 * of its own, so when the output so far does not end with a newline one is
 * written first and the line records that as `sep` for the stripper.
 *
 * @param {number} fd - The log, opened for reading and appending.
 * @param {Record<string, unknown>} payload
 */
function writeBoundary(fd, payload) {
  let sep = false;
  try {
    const size = fstatSync(fd).size;
    if (size > 0) {
      const last = Buffer.alloc(1);
      readSync(fd, last, 0, 1, size - 1);
      sep = last[0] !== 0x0a;
    }
  } catch {
    sep = false;
  }
  try {
    writeSync(fd, formatBoundaryLine(payload, sep));
  } catch {
    // A boundary line is display material; failing to write one must never
    // change how the script runs or how its result is recorded.
  }
}

const encoded = process.argv[2];
if (typeof encoded !== 'string') {
  process.exitCode = 64;
} else {
  /** @type {{ script_path: string, cwd: string, env: Record<string, string>, log_path: string, marker_path: string, launch_marker_path?: string, timeout_ms: number, attempt_id?: string, progress_kind?: 'verify'|'deploy'|null, output_is_progress?: boolean, confirm_group_exit?: boolean, verdict_path?: string, repo?: string, term_grace_ms?: number, wrap?:boolean }} */
  const input = JSON.parse(encoded);
  const attempt_id =
    typeof input.attempt_id === 'string' ? input.attempt_id : null;
  mkdirSync(path.dirname(input.log_path), { recursive: true });
  // `a+` rather than `a`: the boundary writer reads the last byte back to know
  // whether the output ended its line. Writes still always append.
  const fd = openSync(input.log_path, 'a+');
  const started_at = Date.now();
  const kind = input.progress_kind;
  const budget = {
    timeout_mode: kind ? 'progress' : 'total',
    timeout_ms: input.timeout_ms
  };
  // A user cancel arrives as SIGUSR2 on this supervisor only; the script
  // runs in its own group. The handler is installed before the handshake
  // advertises `cancel`, because an unhandled SIGUSR2 would kill this
  // supervisor without a marker.
  let cancelled = false;
  /** @type {() => boolean} */
  let requestCancel = () => true;
  process.on('SIGUSR2', () => {
    if (!cancelled && requestCancel()) {
      cancelled = true;
    }
  });
  const launch = {
    pid: process.pid,
    pgid: process.pid,
    started_at,
    log_path: input.log_path,
    target_sha: input.env.REPO_OPS_TARGET_SHA || null,
    cancel: 1,
    ...budget
  };
  if (typeof input.launch_marker_path === 'string') {
    // Durable handshake BEFORE the script runs: a Worker that crashed between
    // spawn and its queue write re-adopts this process instead of respawning.
    // Detached spawn makes this child its own process-group leader.
    //
    // The handshake also carries the INVOCATION IDENTITY — the log this run
    // writes and the target it was pinned to. An adopted record otherwise has
    // no proof it ever reached a script, so its failure would be read as a
    // pre-spawn one and silently lose the single script retry the contract
    // grants a real invocation.
    writeMarker(input.launch_marker_path, launch);
  }
  const start_offset = fstatSync(fd).size;
  writeBoundary(fd, { event: 'start', attempt_id, at: started_at, ...budget });
  const body_offset = fstatSync(fd).size;
  let command = [input.script_path];
  const repo_root = input.env.VERIFICATION_REPO_ROOT;
  if (repo_root && !input.env.VERIFICATION_PR_CONTEXT) {
    try {
      // startRepoOperation writes the running identity after this handshake.
      const queue = queueFilePath(repo_root);
      const id = input.env.VERIFICATION_REQUEST_ID.replace(/\/retry$/, '');
      for (;;) {
        const op = JSON.parse(readFileSync(queue, 'utf8')).repo_operations[id];
        if (cancelled || op.attempt_id !== attempt_id || op.cancel_request) {
          throw new Error('verification no longer authorized');
        }
        if (op.state === 'running') {
          break;
        }
        if (op.state !== 'queued' || Date.now() - started_at > 30000) {
          throw new Error('verification launch unconfirmed');
        }
        await delay(200);
      }
      if (input.wrap) {
        command = wrappedVerification(input.env, input.script_path);
      }
    } catch {
      appendFileSync(
        input.log_path,
        'verification-resources: operation launch unconfirmed\n'
      );
      const result = {
        exit_code: 125,
        raw_exit_code: 125,
        signal: null,
        timed_out: false,
        cleanup_unconfirmed: false,
        cancelled,
        ...budget
      };
      const finished_at = Date.now();
      writeBoundary(fd, {
        event: 'end',
        attempt_id,
        at: finished_at,
        ...result
      });
      writeMarker(input.marker_path, {
        ...result,
        final_failure: false,
        target_sha: launch.target_sha,
        started_at,
        finished_at
      });
      closeSync(fd);
      process.exit(125);
    }
  }
  const pipe = openOutputPipe();
  const out = pipe ? pipe.writer : fd;
  const script_start = performance.now();
  const wrapped = command.length > 1;
  const child = spawn(command[0], command.slice(1), {
    cwd: input.cwd,
    env: {
      PATH: process.env.PATH || '',
      HOME: process.env.HOME || '',
      ...(repo_root && process.env.XDG_STATE_HOME
        ? { XDG_STATE_HOME: process.env.XDG_STATE_HOME }
        : {}),
      ...(process.env.USER ? { USER: process.env.USER } : {}),
      ...(process.env.LOGNAME ? { LOGNAME: process.env.LOGNAME } : {}),
      ...input.env,
      ...(kind
        ? {
            [`REPO_OPS_${kind.toUpperCase()}_PROGRESS_FD`]: '3',
            [`REPO_OPS_${kind.toUpperCase()}_IDLE_MS`]: String(input.timeout_ms)
          }
        : {})
    },
    shell: false,
    detached: process.platform !== 'win32',
    stdio: kind ? ['ignore', out, out, 'pipe'] : ['ignore', out, out]
  });
  const spawned_at = Date.now();
  if (pipe) {
    closeSync(pipe.writer);
  }
  const output = pipe
    ? copyOutput(pipe.reader, fd, input.log_path, {
        pid: process.pid,
        started_at,
        start_offset,
        body_offset,
        output: {}
      })
    : null;
  let settled = false;
  let fixed_timed_out = false;
  /** @type {ReturnType<typeof setTimeout>|undefined} */
  let timer;

  /**
   * Record which process group runs the script. The group number is always the
   * child's own PID, so a script that ended before it could be inspected still
   * leaves a group a later check can look for.
   *
   * @param {{ pid: number, pgid: number, started_at: number }|null} observed
   */
  function recordScriptGroup(observed) {
    if (typeof child.pid === 'number' && input.launch_marker_path) {
      writeMarker(input.launch_marker_path, {
        ...launch,
        script_identity: observed ?? {
          pid: child.pid,
          pgid: child.pid,
          started_at: spawned_at
        }
      });
    }
  }

  /**
   * @param {number|null} exit_code
   * @param {NodeJS.Signals|null} signal
   * @param {boolean} [timed_out]
   * @param {boolean} [abandoned] - The group outlived a forced stop.
   */
  function settle(
    exit_code,
    signal,
    timed_out = fixed_timed_out,
    abandoned = false
  ) {
    if (settled) {
      return;
    }
    settled = true;
    clearTimeout(timer);
    output?.beforeEnd();
    const ended_early =
      timed_out || signal || exit_code === null || exit_code === 124;
    // The leader's exit does not end what it started. Such a deploy may still
    // be changing the service, so its end stays open until the group is gone.
    const cleanup_unconfirmed =
      abandoned ||
      (input.confirm_group_exit === true &&
        !!ended_early &&
        typeof child.pid === 'number' &&
        processGroupAlive(child.pid) !== false);
    const result = {
      exit_code: timed_out ? 124 : exit_code,
      raw_exit_code: exit_code,
      signal: signal || null,
      timed_out,
      cleanup_unconfirmed,
      cancelled,
      ...budget
    };
    const finished_at = Date.now();
    writeBoundary(fd, { event: 'end', attempt_id, at: finished_at, ...result });
    const verdict =
      input.verdict_path &&
      exit_code &&
      !signal &&
      !timed_out &&
      !cancelled &&
      !cleanup_unconfirmed
        ? readFinalFailure(input.verdict_path, launch.target_sha)
        : null;
    writeMarker(input.marker_path, {
      ...result,
      final_failure: verdict !== null,
      ...(verdict?.run_failures ? { run_failures: verdict.run_failures } : {}),
      target_sha: launch.target_sha,
      started_at,
      finished_at
    });
    if (input.verdict_path) {
      try {
        rmSync(path.dirname(input.verdict_path), {
          recursive: true,
          force: true
        });
      } catch {
        // The next run of this operation clears it before it starts.
      }
    }
    if (output) {
      output.afterEnd(abandoned);
    } else {
      closeSync(fd);
    }
  }
  const seatWait = () =>
    sinceSeatWait({
      workspace: workspaceName(input.repo ?? input.cwd),
      run_id: input.env.VERIFICATION_RUN_ID,
      target_sha: launch.target_sha
    });
  let exited = settle;
  if (kind || wrapped) {
    const watchdog = watchProgress({
      child,
      kind: kind || 'verify',
      ...(wrapped
        ? {
            verificationGroup: () => verificationGroup(input.env, started_at),
            ...(!kind
              ? {
                  outputBytes:
                    output?.receivedBytes ?? (() => fstatSync(fd).size)
                }
              : {})
          }
        : {}),
      script_start,
      timeout_ms: input.timeout_ms,
      term_grace_ms: input.term_grace_ms,
      repo: input.repo ?? input.cwd,
      sinceSeatWait: seatWait,
      settle
    });
    exited = watchdog.exited;
    requestCancel = watchdog.cancel;
    recordScriptGroup(watchdog.script_identity);
  } else {
    const captured = createProcessController().capture(child.pid ?? 0);
    recordScriptGroup(captured.ok ? captured.identity : null);
    const stop = () => {
      fixed_timed_out = true;
      try {
        if (typeof child.pid === 'number') {
          process.kill(-child.pid, 'SIGKILL');
        }
      } catch {
        child.kill('SIGKILL');
      }
    };
    if (input.output_is_progress) {
      const outputBytes = output?.receivedBytes ?? (() => fstatSync(fd).size);
      let seen = outputBytes();
      let silent_since = performance.now();
      timer = setInterval(
        () => {
          const current = outputBytes();
          if (current !== seen) {
            seen = current;
            silent_since = performance.now();
            return;
          }
          const now = performance.now();
          if (now - silent_since < input.timeout_ms) {
            return;
          }
          const waited = seatWait();
          if (waited !== null) {
            silent_since = Math.max(silent_since, now - waited);
          }
          if (now - silent_since >= input.timeout_ms) {
            clearInterval(timer);
            stop();
          }
        },
        Math.min(1000, Math.max(20, input.timeout_ms / 10))
      );
    } else {
      timer = setTimeout(stop, input.timeout_ms);
    }
    timer.unref();
    /** @type {{code: number|null, signal: NodeJS.Signals|null}|null} */
    let script_exit = null;
    /** @param {NodeJS.Signals} signal */
    const signalScript = (signal) => {
      try {
        if (typeof child.pid === 'number') {
          process.kill(-child.pid, signal);
        }
      } catch {
        // Group disappearance is decided by the next probe.
      }
    };
    exited = (exit_code, signal) => {
      script_exit = { code: exit_code, signal };
      if (!cancelled) {
        settle(exit_code, signal);
      }
    };
    requestCancel = () => {
      if (settled || fixed_timed_out || script_exit || !child.pid) {
        return false;
      }
      clearTimeout(timer);
      const pgid = child.pid;
      const kill_at =
        Date.now() +
        Math.min(TERM_GRACE_MS, input.term_grace_ms ?? TERM_GRACE_MS);
      let give_up_at = 0;
      signalScript('SIGTERM');
      // Cancellation is settled only once the whole script group is gone,
      // or recorded as unconfirmed after the KILL grace.
      const poll = () => {
        if (settled) {
          return;
        }
        const now = Date.now();
        if (script_exit && processGroupAlive(pgid) === false) {
          settle(script_exit.code, script_exit.signal);
        } else if (!give_up_at && now >= kill_at) {
          // Before the reap the unreaped leader pins the pgid. After it only a
          // live member does, so an unknown group gets no signal and ends as
          // unconfirmed after the grace.
          if (!script_exit || processGroupAlive(pgid) === true) {
            signalScript('SIGKILL');
          }
          give_up_at = now + KILL_GRACE_MS;
          setTimeout(poll, 100);
        } else if (give_up_at && now >= give_up_at) {
          settle(
            script_exit?.code ?? null,
            script_exit?.signal ?? null,
            false,
            true
          );
        } else {
          setTimeout(poll, 100);
        }
      };
      setTimeout(poll, 0);
      return true;
    };
  }
  child.once('error', () => {
    appendFileSync(input.log_path, 'repo operation spawn failed\n');
  });
  child.once('exit', exited);
  // A spawn error has no `exit` event. `close` preserves Node's failure code.
  child.once('close', (exit_code, signal) => {
    if (child.pid === undefined) {
      exited(exit_code, signal);
    }
  });
}
