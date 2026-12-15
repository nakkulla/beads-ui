import { AsyncLocalStorage } from 'node:async_hooks';
import { execFile, spawn } from 'node:child_process';
import { accessSync, constants, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

/** @typedef {{root:string,bead_id:string,attempt_id:string,active:boolean}} Context */
/** @type {AsyncLocalStorage<Context|null>} */
const context = new AsyncLocalStorage();
let executable = '';

/** @template T
 * @param {string} root
 * @param {string} bead_id
 * @param {string} attempt_id
 * @param {()=>Promise<T>} operation */
export async function forAttempt(root, bead_id, attempt_id, operation) {
  const owner = { root, bead_id, attempt_id, active: true };
  try {
    return await context.run(owner, operation);
  } finally {
    owner.active = false;
  }
}

/** @template T
 * @param {()=>T} operation */
export function sharedCommands(operation) {
  return context.run(null, operation);
}

// Build once outside the checkout. With no compiler, callers retain direct spawn.
export async function startCommandMeter() {
  if (process.platform !== 'darwin') {
    return () => {};
  }
  const dir = mkdtempSync(path.join(os.tmpdir(), 'bdui-cpu-'));
  const file = path.join(dir, 'meter');
  function stop() {
    if (executable === file) {
      executable = '';
    }
    process.off('exit', stop);
    rmSync(dir, { recursive: true, force: true });
  }
  process.once('exit', stop);
  try {
    await promisify(execFile)(
      '/usr/bin/clang',
      [path.join(import.meta.dirname, 'command-cpu.c'), '-o', file],
      { timeout: 15000 }
    );
    await promisify(execFile)(file, ['/usr/bin/true'], { timeout: 2000 });
    executable = file;
    return stop;
  } catch (error) {
    stop();
    throw error;
  }
}

/** @param {string} bin
 * @param {string[]} args
 * @param {import('node:child_process').SpawnOptionsWithoutStdio & {cwd:string}} options
 * @param {string|null} [issue] - undefined for Git, null for shared bd commands. */
export function spawnCommand(bin, args, options, issue) {
  if (executable) {
    try {
      accessSync(executable, constants.X_OK);
    } catch {
      executable = '';
    }
  }
  if (!executable) {
    return spawn(bin, args, options);
  }
  const owner = context.getStore();
  const assigned =
    owner?.active &&
    owner.root === path.resolve(options.cwd) &&
    (issue === undefined || issue === owner.bead_id)
      ? owner
      : null;
  const child = spawn(executable, [bin, ...args], {
    ...options,
    detached: true,
    stdio: ['pipe', 'pipe', 'pipe', 'pipe']
  });
  const pipe = /** @type {import('node:stream').Readable|null} */ (
    child.stdio[3]
  );
  if (pipe) {
    let data = '';
    pipe.on('data', (chunk) => {
      data += String(chunk);
    });
    pipe.on('error', () => {
      data = 'invalid';
    });
    pipe.on('end', () => {
      if (/^\d+\n$/u.test(data) && Number.isSafeInteger(Number(data))) {
        commandCpu.record(
          assigned?.root ?? null,
          assigned?.bead_id ?? null,
          assigned?.attempt_id ?? null,
          Number(data) / 1e6
        );
      }
    });
  }
  return child;
}

/** @type {Map<string,number>} */
let completed = new Map();

export const commandCpu = {
  /** @param {string|null} root
   * @param {string|null} bead_id
   * @param {string|null} attempt_id
   * @param {number} seconds */
  record(root, bead_id, attempt_id, seconds) {
    if (!Number.isFinite(seconds) || seconds < 0) {
      return;
    }
    const key =
      root === null
        ? 'shared'
        : JSON.stringify([JSON.stringify([root, bead_id]), attempt_id]);
    completed.set(key, (completed.get(key) ?? 0) + seconds);
  },
  drain() {
    const batch = completed;
    completed = new Map();
    return batch;
  }
};
