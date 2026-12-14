import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { prepareWorktreeContainer } from './worktree-container.js';

const HOLDER_SOURCE = String.raw`
import fcntl
import os
import sys

mode = sys.argv[2]
fd = os.open(sys.argv[1], os.O_RDWR | os.O_NOFOLLOW | (0 if mode == "observe" else os.O_CREAT), 0o600)
if mode == "wait":
    fcntl.flock(fd, fcntl.LOCK_EX)
else:
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        print("busy", flush=True)
        if mode == "try":
            sys.exit(0)
        import select
        while not select.select([sys.stdin], [], [], 0.05)[0]:
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except BlockingIOError:
                pass
if mode == "observe":
    sys.exit(0)
sys.stdout.write("acquired\n")
sys.stdout.flush()
sys.stdin.buffer.read()
`;

/** @param {string} repo */
function deployLockPath(repo) {
  return path.resolve(repo, '.worktrees', '.repo-ops-deploy.lock');
}

/**
 * Pause only during confirmed contention. Closing stdin also stops this
 * observer if the supervising runner dies before the owner releases the lock.
 *
 * @param {string} repo
 * @param {(busy: boolean) => void} onChange
 */
export function observeDeployLock(repo, onChange) {
  const child = spawn(
    'python3',
    ['-c', HOLDER_SOURCE, deployLockPath(repo), 'observe'],
    {
      cwd: repo,
      stdio: ['pipe', 'pipe', 'ignore']
    }
  );
  let active = true;
  let stdout = '';
  child.stdout.on('data', (chunk) => {
    stdout += String(chunk);
    if (active && stdout === 'busy\n') {
      onChange(true);
    }
  });
  function finish() {
    if (active) {
      active = false;
      onChange(false);
    }
  }
  child.once('error', finish);
  child.once('close', finish);
  return () => {
    active = false;
    child.stdin.end();
  };
}

/**
 * Acquire the repository's cross-process deploy lock through a small Python
 * holder. Closing the holder's stdin releases the lock; process death provides
 * the same guarantee through normal file-descriptor cleanup.
 *
 * @param {{ repo: string, timeout_ms: number, nonblocking?: boolean, shared_spec?: boolean, spawn?: typeof spawn, fs?: typeof import('node:fs') }} input
 * @returns {Promise<{ ok: true, release: () => Promise<void>, child: import('node:child_process').ChildProcess }|{ ok: false, code: 'deploy_lock_timeout'|'deploy_lock_unavailable'|'deploy_lock_busy' }>}
 */
export async function acquireDeployLock(input) {
  try {
    const fs_impl = input.fs || fs;
    const spawn_impl = input.spawn || spawn;
    const lock_path = input.shared_spec
      ? path.join(input.repo, '.git', 'shared-spec.lock')
      : deployLockPath(input.repo);
    if (!input.shared_spec) {
      prepareWorktreeContainer(input.repo, fs_impl);
    }
    const timeout_ms = Math.max(1, Math.floor(input.timeout_ms));

    return await new Promise((resolve) => {
      const child = spawn_impl(
        'python3',
        ['-c', HOLDER_SOURCE, lock_path, input.nonblocking ? 'try' : 'wait'],
        {
          cwd: input.repo,
          shell: false,
          stdio: ['pipe', 'pipe', 'pipe']
        }
      );
      let settled = false;
      let stdout = '';

      /** @param {'deploy_lock_timeout'|'deploy_lock_unavailable'|'deploy_lock_busy'} code */
      function fail(code) {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        child.kill('SIGKILL');
        resolve({ ok: false, code });
      }

      /** Release the holder and wait until the OS has closed its lock fd. */
      function release() {
        if (child.exitCode !== null || child.signalCode !== null) {
          return Promise.resolve();
        }
        return new Promise((resolve_release) => {
          child.once('exit', () => resolve_release(undefined));
          if (child.stdin) {
            child.stdin.end();
          } else {
            child.kill('SIGKILL');
          }
        });
      }

      const timer = setTimeout(() => fail('deploy_lock_timeout'), timeout_ms);
      child.once('error', () => fail('deploy_lock_unavailable'));
      child.once('close', () => {
        if (!settled) {
          fail('deploy_lock_unavailable');
        }
      });
      child.stdout?.on('data', (chunk) => {
        if (settled) {
          return;
        }
        stdout += String(chunk);
        if (!stdout.includes('\n')) {
          return;
        }
        if (input.nonblocking && stdout.startsWith('busy\n')) {
          fail('deploy_lock_busy');
          return;
        }
        if (stdout.split('\n', 1)[0] !== 'acquired') {
          fail('deploy_lock_unavailable');
          return;
        }
        settled = true;
        clearTimeout(timer);
        resolve({ ok: true, release, child });
      });
    });
  } catch {
    return { ok: false, code: 'deploy_lock_unavailable' };
  }
}
