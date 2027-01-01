/**
 * Private v1 transport. A diagnostic sample never serves as a queue receipt.
 *
 * @typedef {ReturnType<typeof createVerificationQueue>} VerificationQueue
 */
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ACTIONS = ['submit', 'status', 'cancel', 'result'];
const TURN_FEATURES = [
  'turn',
  'claim',
  'yield',
  'resume',
  'retarget',
  'begin-write',
  'observe'
];
const FEATURES = {
  priority: ['priority-v1', 'run', ...TURN_FEATURES],
  run: ['run', 'reconcile', 'resume', 'yield', 'retarget'],
  progress: [
    'run',
    'reconcile',
    'resume',
    'yield',
    'retarget',
    'worker-progress-v1',
    'authorize-repair'
  ],
  session_progress: [
    'run',
    'reconcile',
    'resume',
    'yield',
    'retarget',
    'worker-progress-v1',
    'session-progress-v1',
    'authorize-repair'
  ],
  turn: TURN_FEATURES,
  void: ['void', 'attempt-refund-v1', 'resume'],
  adopt: ['adopt-result', 'turn-result-v1', ...TURN_FEATURES],
  seat_wait: ['seat-wait-v1'],
  seats: ['issue-seats-v1']
};

/** The host refuses a direct session's check with this error. */
export const APPROVAL_MISSING = 'session approval missing';

/** @param {unknown} value */
export function digest(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

/** @param {string} dir */
export function privateDirectory(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(dir);
  if (
    !stat.isDirectory() ||
    stat.uid !== process.getuid?.() ||
    (stat.mode & 0o7777) !== 0o700
  ) {
    throw new Error('unsafe verification directory');
  }
  return dir;
}

/** @param {string} file */
export function privateBytes(file) {
  const fd = fs.openSync(
    file,
    fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK
  );
  try {
    const stat = fs.fstatSync(fd);
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      stat.uid !== process.getuid?.() ||
      (stat.mode & 0o7777) !== 0o600
    ) {
      throw new Error('unsafe verification evidence');
    }
    return fs.readFileSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/** @param {string} file */
export function privateRecord(file) {
  try {
    const record = JSON.parse(privateBytes(file).toString());
    if (!record || typeof record !== 'object' || Array.isArray(record)) {
      throw new Error('invalid verification evidence');
    }
    return record;
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code === 'ENOENT') {
      return null;
    }
    throw error;
  }
}

/**
 * @param {string} file
 * @param {unknown} record
 * @param {boolean} [exclusive]
 */
export function savePrivate(file, record, exclusive = false) {
  privateDirectory(path.dirname(file));
  const tmp = file + '.' + randomUUID();
  fs.writeFileSync(tmp, JSON.stringify(record), {
    mode: 0o600,
    flag: 'wx',
    flush: true
  });
  if (!exclusive) {
    fs.renameSync(tmp, file);
    return true;
  }
  try {
    fs.linkSync(tmp, file);
    return true;
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code === 'EEXIST') {
      return false;
    }
    throw error;
  } finally {
    fs.unlinkSync(tmp);
  }
}

/**
 * Each terminal request has at most one immutable successor. Appending
 * with savePrivate(..., true) is atomic across processes; an old receipt
 * can still be queried after the active request has changed.
 *
 * @param {string} root
 */
export function privateSequence(root) {
  const seen = new Set();
  /** @type {any[]} */
  const history = [];
  /** @type {string[]} */
  const files = [];
  let file = root;
  for (;;) {
    const record = privateRecord(file);
    if (!record) {
      return { file, files, history };
    }
    const id = record.request_id;
    if (typeof id !== 'string' || !id || seen.has(id)) {
      throw new Error('invalid verification sequence');
    }
    seen.add(id);
    history.push(record);
    files.push(file);
    file = root + '.after-' + digest(id);
  }
}

/** @param {string} [home] */
export function createVerificationQueue(home = os.homedir()) {
  const program = path.join(home, 'bin', 'verification-resources');
  const directory = path.join(
    home,
    '.local',
    'state',
    'bdui',
    'verification-v1'
  );
  const env = {
    HOME: home,
    PATH: process.env.PATH,
    LC_ALL: 'C',
    PYTHONDONTWRITEBYTECODE: '1',
    WORKFLOW_BEAD_ID: process.env.WORKFLOW_BEAD_ID,
    BDUI_ATTEMPT_ID: process.env.BDUI_ATTEMPT_ID,
    CODEX_THREAD_ID: process.env.CODEX_THREAD_ID,
    CLAUDE_CODE_SESSION_ID: process.env.CLAUDE_CODE_SESSION_ID,
    ANTIGRAVITY_CONVERSATION_ID: process.env.ANTIGRAVITY_CONVERSATION_ID
  };

  /**
   * @param {string[]} args
   * @param {unknown} [data]
   * @param {number} [maxBuffer]
   * @param {number} [timeout]
   * @returns {Promise<any>}
   */
  function exchange(args, data, maxBuffer = 65536, timeout = 7000) {
    const allocation = args[0] === 'allocation';
    const options = allocation
      ? {
          ...env,
          VERIFICATION_PARENT: process.env.VERIFICATION_PARENT,
          VERIFICATION_GENERATION: process.env.VERIFICATION_GENERATION
        }
      : env;
    return new Promise((resolve, reject) => {
      const child = execFile(
        program,
        [...args, '--json'],
        { env: options, timeout, maxBuffer, killSignal: 'SIGKILL' },
        (error, stdout, stderr) => {
          if (error) {
            if (
              allocation &&
              error.code === 125 &&
              /^verification-resources: (wrong allocation owner|allocation reporter changed|allocation adjustment requires automatic admission)$/.test(
                stderr.trim()
              )
            ) {
              resolve(null);
              return;
            }
            if (
              !data &&
              ((error.code === 'ENOENT' && !fs.existsSync(program)) ||
                (error.code === 2 &&
                  /invalid choice: ['"]capabilities['"]/.test(stderr) &&
                  /['"]run['"]/.test(stderr)))
            ) {
              resolve(null);
              return;
            }
            reject(
              new Error('verification queue unavailable', {
                cause: stderr.includes(APPROVAL_MISSING)
                  ? APPROVAL_MISSING
                  : undefined
              })
            );
            return;
          }
          try {
            const value = JSON.parse(stdout);
            if (!value || typeof value !== 'object' || Array.isArray(value)) {
              throw new Error();
            }
            resolve(value);
          } catch {
            reject(new Error('verification queue reply invalid'));
          }
        }
      );
      child.stdin?.on('error', () => {});
      child.stdin?.end(allocation ? data : data ? JSON.stringify(data) : '');
    });
  }
  /**
   * Only the leased supervisor may send an allocation. Keep the original
   * bytes for a retry even when the next file has already finished.
   *
   * @param {string} body
   * @param {number} timeout
   */
  function allocation(body, timeout) {
    return exchange(['allocation'], body, 65536, Math.min(7000, timeout));
  }
  /** Read the runner's recorded week, which is never a queue receipt. */
  function history() {
    return exchange(['history'], undefined, 1048576);
  }
  /** @param {keyof typeof FEATURES} feature */
  async function supports(feature) {
    const reply = await exchange(['capabilities']);
    if (reply === null) {
      return false;
    }
    if (
      !Number.isSafeInteger(reply.queue_version) ||
      !Array.isArray(reply.features)
    ) {
      throw new Error('invalid queue capabilities');
    }
    return (
      reply.queue_version === 1 &&
      (feature === 'seats'
        ? FEATURES.seats
        : [...ACTIONS, ...FEATURES[feature]]
      ).every((name) => reply.features.includes(name))
    );
  }
  /**
   * @param {string} action
   * @param {Record<string,any>} request
   */
  async function call(action, request) {
    const result = await exchange(['queue', action], request);
    const progress = request.worker_repair?.progress_version === 1;
    const shared = request.obligation === 'shared-execution';
    const used = progress ? result.used_attempts : result.attempts;
    if (
      result.version !== 1 ||
      !Number.isSafeInteger(result.ticket) ||
      result.ticket <= 0 ||
      !Number.isSafeInteger(result.generation) ||
      result.generation < 1 ||
      !Number.isSafeInteger(result.attempts) ||
      result.attempts < 0 ||
      (progress &&
        (!Number.isSafeInteger(result.worker_round) ||
          (result.worker_round !== request.worker_round &&
            !(
              action === 'status' &&
              request.inspect_worker === true &&
              request.worker_round === result.worker_round + 1
            )) ||
          (!shared && result.worker_round !== result.generation) ||
          !Number.isSafeInteger(used) ||
          used < result.attempts ||
          result.attempt_limit !==
            (shared ? 1 : (request.attempt_limit ?? null)))) ||
      (!(progress && result.attempt_limit === null) &&
        (!Number.isSafeInteger(result.attempt_limit) ||
          result.attempt_limit < 1 ||
          used > result.attempt_limit)) ||
      !Number.isSafeInteger(result.accepted_ms) ||
      !result.state ||
      !/^[a-f0-9]{40}([a-f0-9]{24})?$/.test(result.candidate) ||
      (request.candidate && result.candidate !== request.candidate) ||
      (request.base_sha && result.base_sha !== request.base_sha) ||
      (request.kind && result.kind !== request.kind) ||
      (request.scope && result.scope !== request.scope)
    ) {
      throw new Error('verification queue identity mismatch');
    }
    return result;
  }
  return {
    path: program,
    home,
    directory,
    call,
    history,
    supports,
    allocation
  };
}
