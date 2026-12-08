import { spawn, spawnSync } from 'node:child_process';
import {
  appendFileSync,
  closeSync,
  constants,
  fstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readSync,
  renameSync,
  rmSync,
  writeFileSync,
  writeSync
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createLiveLogLines,
  formatBoundaryLine,
  liveLogTimesPath
} from './repo-operation-log.js';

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
  // The coordinator does not send the operation kind to this executor.
  // Record both interpretations of a step line using the same classifier.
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

  function afterEnd() {
    if (!eof) {
      drain();
    }
    if (eof) {
      closeSync(reader);
      closeSync(fd);
    } else {
      // The exit marker already settled the invocation. Preserve any later
      // writes from descendants as ordinary log bytes after the end boundary.
      setTimeout(afterEnd, 100);
    }
  }

  return { beforeEnd, afterEnd };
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
  /** @type {{ script_path: string, cwd: string, env: Record<string, string>, log_path: string, marker_path: string, launch_marker_path?: string, timeout_ms: number, attempt_id?: string }} */
  const input = JSON.parse(encoded);
  const attempt_id =
    typeof input.attempt_id === 'string' ? input.attempt_id : null;
  mkdirSync(path.dirname(input.log_path), { recursive: true });
  // `a+` rather than `a`: the boundary writer reads the last byte back to know
  // whether the output ended its line. Writes still always append.
  const fd = openSync(input.log_path, 'a+');
  const started_at = Date.now();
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
    writeMarker(input.launch_marker_path, {
      pid: process.pid,
      pgid: process.pid,
      started_at,
      log_path: input.log_path,
      target_sha: input.env.REPO_OPS_TARGET_SHA || null
    });
  }
  const start_offset = fstatSync(fd).size;
  writeBoundary(fd, { event: 'start', attempt_id, at: started_at });
  const body_offset = fstatSync(fd).size;
  const pipe = openOutputPipe();
  const out = pipe ? pipe.writer : fd;
  const child = spawn(input.script_path, [], {
    cwd: input.cwd,
    env: {
      PATH: process.env.PATH || '',
      HOME: process.env.HOME || '',
      ...(process.env.USER ? { USER: process.env.USER } : {}),
      ...(process.env.LOGNAME ? { LOGNAME: process.env.LOGNAME } : {}),
      ...input.env
    },
    shell: false,
    detached: process.platform !== 'win32',
    stdio: ['ignore', out, out]
  });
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
  let timed_out = false;
  const timer = setTimeout(() => {
    timed_out = true;
    try {
      if (typeof child.pid === 'number') {
        process.kill(-child.pid, 'SIGKILL');
      }
    } catch {
      child.kill('SIGKILL');
    }
  }, input.timeout_ms);
  timer.unref();
  /**
   * @param {number|null} exit_code
   * @param {NodeJS.Signals|null} signal
   */
  function settle(exit_code, signal) {
    clearTimeout(timer);
    output?.beforeEnd();
    writeBoundary(fd, {
      event: 'end',
      attempt_id,
      at: Date.now(),
      exit_code: timed_out ? 124 : exit_code,
      signal: signal || null,
      timed_out
    });
    writeMarker(input.marker_path, {
      exit_code: timed_out ? 124 : exit_code,
      signal: signal || null,
      started_at,
      finished_at: Date.now()
    });
    if (output) {
      output.afterEnd();
    } else {
      closeSync(fd);
    }
  }
  child.once('error', () => {
    appendFileSync(input.log_path, 'repo operation spawn failed\n');
  });
  child.once('exit', settle);
  // A spawn error has no `exit` event. `close` preserves Node's failure code.
  child.once('close', (exit_code, signal) => {
    if (child.pid === undefined) {
      settle(exit_code, signal);
    }
  });
}
