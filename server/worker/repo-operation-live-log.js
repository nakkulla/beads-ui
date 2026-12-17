import fs from 'node:fs';
import {
  createLiveLogLines,
  liveLogTimesPath,
  scanBoundaryLines
} from './repo-operation-log.js';

/** @import { LiveLogStep, LiveLogTimes, LiveOperationKind } from './repo-operation-log.js' */

const READ_SIZE = 64 * 1024;
const CACHE_IDLE_MS = 15_000;

/**
 * @param {Record<string, any>} record
 */
function invocationKey(record) {
  const identity = record.process_identity;
  return JSON.stringify([
    record.attempt_id,
    record.started_at,
    identity?.pid,
    identity?.started_at,
    record.retry?.consumed_key
  ]);
}

/**
 * @param {string} log_path
 * @returns {LiveLogTimes|null}
 */
function readTimes(log_path) {
  try {
    const fd = fs.openSync(
      liveLogTimesPath(log_path),
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK
    );
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.size > 4096) {
        return null;
      }
      return JSON.parse(fs.readFileSync(fd, 'utf8'));
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}

/**
 * @param {number} fd
 * @param {number} from
 * @param {number} size
 */
function readAt(fd, from, size) {
  const buffer = Buffer.allocUnsafe(size);
  return buffer.subarray(0, fs.readSync(fd, buffer, 0, size, from));
}

/**
 * The checkpoint gives new invocations an exact seek position. Legacy logs
 * locate their last boundary in reverse, so earlier attempts need no replay.
 *
 * @param {number} fd
 * @param {number} size
 * @param {LiveLogTimes|null} times
 * @param {boolean} [start_only]
 */
function lastBoundary(fd, size, times, start_only = false) {
  if (
    times &&
    Number.isSafeInteger(times.start_offset) &&
    Number.isSafeInteger(times.body_offset) &&
    times.start_offset >= 0 &&
    times.body_offset <= size &&
    times.body_offset - times.start_offset > 0 &&
    times.body_offset - times.start_offset <= READ_SIZE
  ) {
    const buffer = readAt(
      fd,
      times.start_offset,
      times.body_offset - times.start_offset
    );
    const start = scanBoundaryLines(buffer).at(-1);
    if (
      start?.event === 'start' &&
      start.payload.at === times.started_at &&
      start.end === buffer.length
    ) {
      return {
        ...start,
        start: start.start + times.start_offset,
        end: times.body_offset
      };
    }
  }

  let right = Buffer.alloc(0);
  for (let end = size; end > 0; ) {
    const from = Math.max(0, end - READ_SIZE);
    const chunk = readAt(fd, from, end - from);
    const block = Buffer.concat([chunk, right]);
    const first = from === 0 ? 0 : chunk.indexOf(0x0a) + 1;
    const last_newline = block.lastIndexOf(0x0a);
    if ((from === 0 || first > 0) && last_newline >= first) {
      const last = scanBoundaryLines(block.subarray(first, last_newline + 1))
        .reverse()
        .find((row) => !start_only || row.event === 'start');
      if (last) {
        return {
          ...last,
          start: from + first + last.start,
          end: from + first + last.end
        };
      }
    }
    // A boundary can straddle two reads. A large unbroken output line cannot
    // be a runner boundary, so cap the bytes retained across reads.
    right = block.subarray(
      0,
      Math.min(block.indexOf(0x0a) + 1 || block.length, READ_SIZE)
    );
    end = from;
  }
  return null;
}

/**
 * @param {Record<string, any>} history
 * @param {string} id
 * @param {Record<string, any>} current
 */
export function typicalRepoOperationMs(history, id, current) {
  const durations = Object.entries(history)
    .filter(
      ([other_id, run]) =>
        other_id !== id &&
        run &&
        run.repo_id === current.repo_id &&
        run.kind === current.kind &&
        run.state === 'succeeded' &&
        Number.isFinite(run.started_at) &&
        Number.isFinite(run.finished_at) &&
        run.finished_at > run.started_at
    )
    .sort(([, left], [, right]) => right.finished_at - left.finished_at)
    .slice(0, 5)
    .map(([, run]) => run.finished_at - run.started_at)
    .sort((left, right) => left - right);
  const mid = Math.floor(durations.length / 2);
  if (durations.length === 0) {
    return null;
  }
  return (
    (durations[mid] + durations[Math.floor((durations.length - 1) / 2)]) / 2
  );
}

/**
 * @param {string} key
 * @param {fs.Stats} stat
 * @param {LiveOperationKind} kind
 */
function createCursor(key, stat, kind) {
  const cursor = {
    key,
    dev: stat.dev,
    ino: stat.ino,
    position: 0,
    start: -1,
    started_at: /** @type {number|null} */ (null),
    attempt_id: /** @type {string|null} */ (null),
    ended: false,
    line: /** @type {{text: string, offset: number}|null} */ (null),
    step: /** @type {LiveLogStep|null} */ (null),
    touched_at: Date.now()
  };
  /** @param {number} offset */
  function startLines(offset) {
    return createLiveLogLines(offset, ({ boundary, text, step, offset }) => {
      if (boundary) {
        cursor.ended = true;
      } else if (!cursor.ended && step?.kind === kind) {
        cursor.step = step;
      } else if (!cursor.ended && text) {
        cursor.line = { text, offset };
      }
    });
  }
  return { cursor, startLines };
}

export function createRepoOperationLiveLog() {
  /** @type {Map<string, Map<string, { cursor: ReturnType<typeof createCursor>['cursor'], lines: ReturnType<typeof createLiveLogLines> }>>} */
  const workspaces = new Map();
  let expiry = /** @type {ReturnType<typeof setTimeout>|null} */ (null);

  function expireIdle() {
    expiry = null;
    const cutoff = Date.now() - CACHE_IDLE_MS;
    for (const [workspace, entries] of workspaces) {
      for (const [id, { cursor }] of entries) {
        if (cursor.touched_at <= cutoff) {
          entries.delete(id);
        }
      }
      if (entries.size === 0) {
        workspaces.delete(workspace);
      }
    }
    scheduleExpiry();
  }

  function scheduleExpiry() {
    if (expiry === null && workspaces.size > 0) {
      expiry = setTimeout(expireIdle, CACHE_IDLE_MS);
      expiry.unref();
    }
  }

  /**
   * @param {string} workspace
   * @param {Record<string, any>} history
   */
  function reconcile(workspace, history) {
    const entries = workspaces.get(workspace);
    if (!entries) {
      return;
    }
    for (const [id, { cursor }] of entries) {
      const record = history[id];
      if (record?.state !== 'running' || cursor.key !== invocationKey(record)) {
        entries.delete(id);
      }
    }
    if (entries.size === 0) {
      workspaces.delete(workspace);
    }
  }

  /**
   * @param {string} workspace
   * @param {string} log_path
   * @param {string} id
   * @param {Record<string, any>} record
   * @param {Record<string, any>} history
   * @param {boolean} [include_ended] - Keep the last structured step for a failure notice.
   */
  function read(
    workspace,
    log_path,
    id,
    record,
    history,
    include_ended = false
  ) {
    const empty = {
      ok: true,
      status: 'ended',
      attempt: null,
      line: null,
      output_at: null,
      step: null,
      typical_ms: null
    };
    if (record.state !== 'running' && !include_ended) {
      return empty;
    }
    const kind = /** @type {LiveOperationKind} */ (record.kind);
    const times = readTimes(log_path);
    const fd = fs.openSync(
      log_path,
      fs.constants.O_RDONLY | fs.constants.O_NONBLOCK
    );
    try {
      const stat = fs.fstatSync(fd);
      if (!stat.isFile()) {
        throw new Error('Log is not a file');
      }
      const key = invocationKey(record);
      const current_pid = record.process_identity?.pid;
      const checkpoint =
        times && (current_pid === undefined || times.pid === current_pid)
          ? times
          : null;
      const entries = workspaces.get(workspace) || new Map();
      let entry = entries.get(id);
      if (
        entry &&
        (entry.cursor.key !== key ||
          entry.cursor.ino !== stat.ino ||
          entry.cursor.dev !== stat.dev ||
          entry.cursor.position > stat.size ||
          (checkpoint && entry.cursor.position < checkpoint.body_offset))
      ) {
        entries.delete(id);
        entry = null;
      }
      if (!entry) {
        const boundary = lastBoundary(fd, stat.size, checkpoint, include_ended);
        // The queue marks an invocation running before its runner writes the
        // start boundary. Until that boundary exists the log holds nothing of
        // this invocation, and an `ended` answer would stop the card polling.
        if (
          boundary?.event !== 'start' ||
          boundary.payload.attempt_id !== (record.attempt_id ?? null) ||
          (include_ended &&
            record.retry?.consumed_key &&
            !(Number(boundary.payload.at) >= record.retry.first_failed_at))
        ) {
          return {
            ...empty,
            status: 'running',
            typical_ms: typicalRepoOperationMs(history, id, record)
          };
        }
        const { cursor, startLines } = createCursor(key, stat, kind);
        cursor.start = boundary.start;
        cursor.started_at = Number.isFinite(boundary.payload.at)
          ? Number(boundary.payload.at)
          : null;
        cursor.attempt_id =
          typeof boundary.payload.attempt_id === 'string'
            ? boundary.payload.attempt_id
            : null;
        cursor.position = boundary.end;
        entry = { cursor, lines: startLines(cursor.position) };
        entries.set(id, entry);
        workspaces.set(workspace, entries);
        scheduleExpiry();
      }
      const { cursor, lines } = entry;
      while (cursor.position < stat.size && !cursor.ended) {
        const bytes = readAt(
          fd,
          cursor.position,
          Math.min(READ_SIZE, stat.size - cursor.position)
        );
        if (bytes.length === 0) {
          break;
        }
        lines.accept(bytes);
        cursor.position += bytes.length;
      }
      if (cursor.ended || include_ended) {
        entries.delete(id);
        return include_ended ? { ...empty, step: cursor.step } : empty;
      }
      cursor.touched_at = Date.now();
      const time =
        checkpoint?.started_at === cursor.started_at
          ? checkpoint?.output?.[kind]
          : null;
      const step = cursor.step;
      return {
        ...empty,
        status: 'running',
        attempt: {
          id: cursor.attempt_id,
          started_at: cursor.started_at,
          offset: cursor.start
        },
        line: cursor.line?.text ?? null,
        output_at:
          checkpoint &&
          time &&
          time.offset === cursor.line?.offset &&
          Number.isFinite(time.at) &&
          time.at >= checkpoint.started_at
            ? time.at
            : null,
        step: step
          ? { name: step.name, index: step.index, total: step.total }
          : null,
        typical_ms: typicalRepoOperationMs(history, id, record)
      };
    } finally {
      fs.closeSync(fd);
    }
  }

  return { read, reconcile };
}
