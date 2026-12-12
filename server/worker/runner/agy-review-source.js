import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const AGY_RUN_ID =
  /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const LAUNCH_ID = /^[A-Za-z0-9][\w.:-]{0,199}$/;
const MODEL_ID = /^gemini-4-[a-z0-9]+-(?:low|medium|high|xhigh)$/;
const SHA256 = /^[a-f0-9]{64}$/;
const MAX_FILE_BYTES = 4 * 1024 * 1024;
const PRIVATE_MODE = 0o700;
const OPEN_MODE =
  fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;
const TRANSIENT_READ_ERRORS = new Set([
  'EACCES',
  'EPERM',
  'EBUSY',
  'EIO',
  'EMFILE',
  'ENFILE',
  'ESTALE',
  'EAGAIN',
  'EINTR',
  'ETIMEDOUT'
]);

/** @typedef {{root: string, attempt_id: string, receipt_dir: string}} AgyReviewSource */
/** @typedef {{run_id: string, launch_id: string, status_path: string, stdout_path: string, stderr_path: string}} AgyOuterStart */

export function agyReviewOuterRoot() {
  return (
    process.env.AGY_RUNNER_OUTER_ROOT ||
    path.join(
      process.env.DOTFILES_AGY_BASE_HOME || os.homedir(),
      '.local/state/dotfiles/agy/agy-runner-outer'
    )
  );
}

/**
 * @param {fs.Stats} left
 * @param {fs.Stats} right
 */
function sameIdentity(left, right) {
  return (
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.uid === right.uid &&
    left.mode === right.mode
  );
}

/**
 * @param {fs.Stats} left
 * @param {fs.Stats} right
 */
function sameFile(left, right) {
  return (
    sameIdentity(left, right) &&
    left.size === right.size &&
    right.nlink === 1 &&
    left.mtimeMs === right.mtimeMs &&
    left.ctimeMs === right.ctimeMs
  );
}

/**
 * @param {string} directory
 * @param {number} uid
 */
function directoryChain(directory, uid) {
  if (!path.isAbsolute(directory) || directory !== path.normalize(directory)) {
    throw new Error('invalid outer directory');
  }
  /** @type {{name: string, stat: fs.Stats}[]} */
  const chain = [];
  let name = directory;
  while (true) {
    const stat = fs.lstatSync(name);
    if (
      !stat.isDirectory() ||
      (stat.uid !== uid && stat.uid !== 0) ||
      ((stat.mode & 0o022) !== 0 &&
        (stat.uid !== 0 || (stat.mode & 0o1000) === 0))
    ) {
      throw new Error('unsafe outer directory');
    }
    chain.push({ name, stat });
    const parent = path.dirname(name);
    if (parent === name) {
      return chain;
    }
    name = parent;
  }
}

/** @param {{name: string, stat: fs.Stats}[]} chain */
function checkChain(chain) {
  if (chain.some(({ name, stat }) => !sameIdentity(stat, fs.lstatSync(name)))) {
    throw new Error('outer directory changed');
  }
}

/** @param {string} name */
function exists(name) {
  try {
    fs.lstatSync(name);
    return true;
  } catch (err) {
    if (/** @type {NodeJS.ErrnoException} */ (err).code === 'ENOENT') {
      return false;
    }
    throw err;
  }
}

/**
 * @param {string} name
 * @param {number} uid
 * @param {{name: string, stat: fs.Stats}[]} chain
 */
function privateFile(name, uid, chain) {
  const fd = fs.openSync(name, OPEN_MODE);
  try {
    const stat = fs.fstatSync(fd);
    if (
      !stat.isFile() ||
      stat.uid !== uid ||
      (stat.mode & 0o777) !== 0o600 ||
      stat.nlink !== 1 ||
      stat.size > MAX_FILE_BYTES ||
      !sameIdentity(stat, fs.lstatSync(name))
    ) {
      throw new Error('unsafe outer file');
    }
    checkChain(chain);
    const data = Buffer.alloc(stat.size + 1);
    let bytes = 0;
    while (bytes < data.length) {
      const read = fs.readSync(fd, data, bytes, data.length - bytes, bytes);
      if (read === 0) {
        break;
      }
      bytes += read;
    }
    const after = fs.fstatSync(fd);
    checkChain(chain);
    if (
      bytes !== stat.size ||
      !sameFile(stat, after) ||
      !sameFile(after, fs.lstatSync(name))
    ) {
      throw new Error('outer file changed');
    }
    return { name, data: data.subarray(0, bytes), stat };
  } finally {
    fs.closeSync(fd);
  }
}

/** @param {Buffer} data */
function record(data) {
  const value = JSON.parse(data.toString('utf8'));
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('invalid outer record');
  }
  return value;
}

/** @param {string|Buffer} data */
function digest(data) {
  return createHash('sha256').update(data).digest('hex');
}

/** @param {string} directory */
function physicalReceiptPath(directory) {
  // macOS publishes these system-owned aliases for paths such as TMPDIR.
  if (process.platform === 'darwin' && /^\/(?:var|tmp)\//.test(directory)) {
    return '/private' + directory;
  }
  return directory;
}

/**
 * Read only Worker-attributed original files for an observed outer run.
 *
 * @param {AgyReviewSource} source
 * @param {AgyOuterStart} start
 */
export function readAgyOuterReview(source, start) {
  const invalid = /** @type {const} */ ({ state: 'invalid' });
  const pending = /** @type {const} */ ({ state: 'pending' });
  const uid = process.getuid?.();
  if (
    uid === undefined ||
    !AGY_RUN_ID.test(start.run_id) ||
    !LAUNCH_ID.test(start.launch_id)
  ) {
    return invalid;
  }
  const { root, receipt_dir, attempt_id } = source;
  const run_dir = path.join(root, 'runs', start.run_id);
  if (
    !path.isAbsolute(root) ||
    root !== path.normalize(root) ||
    start.status_path !== path.join(run_dir, 'state.json') ||
    start.stdout_path !== path.join(run_dir, 'stdout.log') ||
    start.stderr_path !== path.join(run_dir, 'stderr.log')
  ) {
    return invalid;
  }
  try {
    const outer_chain = directoryChain(run_dir, uid);
    if (
      outer_chain
        .slice(0, 3)
        .some(
          ({ stat }) => stat.uid !== uid || (stat.mode & 0o777) !== PRIVATE_MODE
        )
    ) {
      return invalid;
    }
    const tombstone = path.join(run_dir, 'tombstone.json');
    if (exists(tombstone)) {
      return invalid;
    }
    const inbox_chain = directoryChain(physicalReceiptPath(receipt_dir), uid);
    const inbox = inbox_chain[0].stat;
    const original_request = privateFile(
      path.join(run_dir, 'request.json'),
      uid,
      outer_chain
    );
    const request = record(original_request.data);
    const receipt = request.receipt_binding;
    if (
      !receipt ||
      inbox.uid !== uid ||
      (inbox.mode & 0o777) !== PRIVATE_MODE ||
      receipt.attempt_id !== attempt_id ||
      receipt.directory !== receipt_dir ||
      receipt.device !== inbox.dev ||
      receipt.inode !== inbox.ino ||
      receipt.uid !== inbox.uid ||
      request.launch_id !== start.launch_id ||
      request.mode !== 'review' ||
      typeof request.cwd !== 'string' ||
      !path.isAbsolute(request.cwd) ||
      request.cwd !== path.normalize(request.cwd) ||
      typeof request.model !== 'string' ||
      !MODEL_ID.test(request.model) ||
      typeof request.packet_sha256 !== 'string' ||
      !SHA256.test(request.packet_sha256) ||
      typeof request.schema_sha256 !== 'string' ||
      !SHA256.test(request.schema_sha256) ||
      !Number.isInteger(request.timeout_seconds) ||
      request.timeout_seconds < 1 ||
      request.timeout_seconds > 7200
    ) {
      return invalid;
    }
    const {
      cwd,
      launch_id,
      mode,
      model,
      packet_sha256,
      schema_sha256,
      timeout_seconds
    } = request;
    const canonical = JSON.stringify({
      cwd,
      launch_id,
      mode,
      model,
      packet_sha256,
      schema_sha256,
      timeout_seconds
    }).replace(
      /[^\x20-\x7e]/g,
      (char) => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0')
    );
    if (request.request_hash !== digest(canonical)) {
      return invalid;
    }
    const packet_file = path.join(run_dir, 'packet.txt');
    const packet = privateFile(packet_file, uid, outer_chain);
    const packet_text = packet.data.toString('utf8');
    if (
      packet_sha256 !== digest(packet.data) ||
      packet_text.split(/\r?\n/, 1)[0] !==
        `Agy-Packet: mode=review launch-id=${launch_id}`
    ) {
      return invalid;
    }
    const result_file = path.join(run_dir, 'result.json');
    const exited = exists(path.join(run_dir, 'exit.json'));
    if (!exists(result_file)) {
      return exited ? invalid : pending;
    }
    const original_result = privateFile(result_file, uid, outer_chain);
    const manifest = record(original_result.data);
    checkChain(inbox_chain);
    if (
      exists(tombstone) ||
      [original_request, packet, original_result].some(
        ({ name, stat }) => !sameFile(stat, fs.lstatSync(name))
      ) ||
      manifest.transport !== 'agy_runner' ||
      manifest.launch_id !== launch_id ||
      manifest.mode !== mode ||
      manifest.requested_model !== model ||
      !Number.isInteger(manifest.exit_code) ||
      typeof manifest.process_started !== 'boolean' ||
      !(
        manifest.conversation_id === null ||
        typeof manifest.conversation_id === 'string'
      ) ||
      !(manifest.error_code === null || typeof manifest.error_code === 'string')
    ) {
      return invalid;
    }
    checkChain(outer_chain);
    return {
      state: /** @type {const} */ ('ready'),
      manifest,
      cwd,
      model,
      packet_file,
      packet_sha256,
      packet: packet_text
    };
  } catch (err) {
    const code = /** @type {NodeJS.ErrnoException} */ (err).code;
    return code && TRANSIENT_READ_ERRORS.has(code) ? pending : invalid;
  }
}
