import { constants } from 'node:fs';
import { lstat, mkdir, open, rename } from 'node:fs/promises';
import path from 'node:path';

const LIMIT = 1 << 20;
const MAX_PENDING = 128;
const FLAGS =
  constants.O_RDWR |
  constants.O_APPEND |
  constants.O_CREAT |
  constants.O_NOFOLLOW |
  constants.O_NONBLOCK;

/** @param {import('node:fs').Stats} info */
function checkFile(info) {
  if (
    !info.isFile() ||
    info.size > LIMIT ||
    info.nlink !== 1 ||
    info.uid !== process.getuid?.() ||
    (info.mode & 0o7777) !== 0o600
  ) {
    throw new Error('unsafe diagnostic file');
  }
}

/**
 * @param {string} directory
 * @param {boolean} private_mode
 */
async function ensureDirectory(directory, private_mode) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const info = await lstat(directory);
  if (
    !info.isDirectory() ||
    info.uid !== process.getuid?.() ||
    (private_mode ? (info.mode & 0o7777) !== 0o700 : (info.mode & 0o022) !== 0)
  ) {
    throw new Error('unsafe diagnostic directory');
  }
}

/**
 * @param {string} root
 * @param {string} line
 */
export async function appendDiagnostic(root, line) {
  if (Buffer.byteLength(line) > LIMIT) {
    throw new Error('diagnostic too large');
  }
  const directory = path.join(root, 'health-diagnostics');
  await ensureDirectory(root, false);
  await ensureDirectory(directory, true);
  const file = path.join(directory, 'server.jsonl');
  const archive = file + '.1';
  const handle = await open(file, FLAGS, 0o600);
  try {
    const info = await handle.stat();
    checkFile(info);
    const last = Buffer.alloc(1);
    if (info.size) {
      await handle.read(last, 0, 1, info.size - 1);
    }
    // A partial last write must not absorb the next valid JSON line.
    const separated = info.size && last[0] !== 10 ? '\n' + line : line;
    if (info.size + Buffer.byteLength(separated) <= LIMIT) {
      await handle.writeFile(separated);
      return;
    }
  } finally {
    await handle.close();
  }
  try {
    checkFile(await lstat(archive));
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'ENOENT') {
      throw error;
    }
  }
  await rename(file, archive);
  const fresh = await open(file, FLAGS | constants.O_EXCL, 0o600);
  try {
    checkFile(await fresh.stat());
    await fresh.writeFile(line);
  } finally {
    await fresh.close();
  }
}

/** @param {(line:string) => Promise<void>} write */
export function diagnosticQueue(write) {
  /** @type {Record<string, unknown>[]} */
  const pending = [];
  let lost = 0;
  let writing = false;
  let idle = Promise.resolve();

  async function drain() {
    while (pending.length) {
      const row = pending.shift();
      const skipped = lost;
      lost = 0;
      try {
        await write(JSON.stringify({ ...row, lost: skipped }) + '\n');
      } catch {
        lost += skipped + 1;
      }
    }
    writing = false;
  }

  /** @param {Record<string, unknown>} row */
  function enqueue(row) {
    if (pending.length >= MAX_PENDING) {
      lost++;
      return;
    }
    pending.push(row);
    if (!writing) {
      writing = true;
      idle = Promise.resolve().then(drain);
    }
  }
  return { enqueue, idle: () => idle };
}
