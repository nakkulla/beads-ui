import path from 'node:path';
import { validateRuntimeIdentity } from '../runtime-identity.js';

/**
 * Match the identity published after listen against the bdui-shared launch
 * settings. A development server can publish a valid identity of its own.
 *
 * @param {any} identity
 * @param {NodeJS.ProcessEnv} env
 */
function isSharedRuntime(identity, env) {
  return (
    validateRuntimeIdentity(identity) &&
    identity.pid === process.pid &&
    identity.source_repo === env.BDUI_REPO_DIR &&
    path.basename(identity.source_repo) === '.repo-ops-deploy' &&
    path.basename(path.dirname(identity.source_repo)) === '.worktrees' &&
    identity.host === env.BDUI_HOST &&
    identity.port === Number(env.BDUI_PORT || 3000)
  );
}

/**
 * One controller per workspace, invoked only after that workspace recovers.
 *
 * @param {{
 *   runtime_identity?: unknown,
 *   env?: NodeJS.ProcessEnv,
 *   workspace: string,
 *   repo: string,
 *   store: ReturnType<typeof import('./queue-store.js').createQueueStore>,
 *   locks: ReturnType<typeof import('./locks.js').createLockManager>,
 *   notifyChanged: (workspace: string) => void,
 *   tick: (workspace: string) => Promise<void>,
 *   log?: (format: string, ...args: unknown[]) => void
 * }} deps
 */
export function createAutoAdvanceRestoreController(deps) {
  const { workspace, repo, store, locks } = deps;
  let done = !isSharedRuntime(deps.runtime_identity, deps.env ?? process.env);

  async function restore() {
    if (done) {
      return;
    }
    try {
      const release = await locks.repoOperationLock(repo);
      try {
        if (done) {
          return;
        }
        const result = store.restoreAutoAdvanceAfterRestart(workspace);
        done = result.queue.auto_advance_restart_pending !== true;
        if (!result.ok) {
          return;
        }
      } finally {
        release();
      }
    } catch (err) {
      deps.log?.('auto-advance restore failed for %s: %o', workspace, err);
      return;
    }
    try {
      deps.notifyChanged(workspace);
    } catch (err) {
      deps.log?.('auto-advance notification failed for %s: %o', workspace, err);
    }
    try {
      await deps.tick(workspace);
    } catch (err) {
      deps.log?.('auto-advance tick failed for %s: %o', workspace, err);
    }
  }

  return { restore };
}
