/**
 * Test fixture for forced repository operations: the attached fixture over a
 * repository whose history is one line of commits, with the real coordinator
 * and the real runner. Only the spawn is faked, so a script "runs" until the
 * test ends it with an exit code, and what the runner leaves on disk — launch
 * and exit markers — is what the coordinator reads.
 *
 * @import { FakeProcess } from './force-attached-fixture.js'
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRepoOperationRunner } from '../repo-operation-runner.js';
import { repoOperationLaunchMarkerPath } from '../state-paths.js';
import {
  HEAD_SHA,
  MERGE_SHA,
  createAttachedForceFixture
} from './force-attached-fixture.js';

/** The commits of `main`, oldest first. The last one is where it stands. */
export const BASE_SHA = 'b'.repeat(40);
export const LATER_SHA = '4'.repeat(40);

export const DEPLOY_BLOB = 'd'.repeat(40);
export const VERIFY_BLOB = 'e'.repeat(40);
export const JOB_BLOB = 'f'.repeat(40);
const TREE = '7'.repeat(40);

/**
 * One script the coordinator started.
 *
 * @typedef {{ kind: string, operation_id: string, target_sha: string, pid: number, marker_path: string }} ScriptRun
 */

/**
 * @param {Parameters<typeof createAttachedForceFixture>[0] & {
 *   declares?: ('verify'|'deploy')[],
 *   jobs?: string[],
 *   survives?: boolean,
 *   service_commit?: string
 * }} input - `declares` is what `repo-ops/config.toml` names, `jobs` the files
 * under `repo-ops/post-merge.d` once the merge landed, and `service_commit`
 * what the deployed service answers with.
 */
export function createRepoForceFixture(input) {
  const {
    declares = ['deploy'],
    jobs = [],
    survives = false,
    service_commit,
    options,
    git: git_override,
    ...rest
  } = input;
  const commits = [BASE_SHA, HEAD_SHA, MERGE_SHA, LATER_SHA];
  // `aligned` is whether the deployed checkout stands at what a script claims.
  const repo = { tip: MERGE_SHA, lock_held: false, aligned: true };
  /** @type {ScriptRun[]} */
  const runs = [];
  /** @type {Map<number, FakeProcess>|null} */
  let processes = null;

  const answer = (/** @type {string} */ stdout) => ({
    code: 0,
    stdout,
    stderr: ''
  });
  const config = declares
    .map((kind) => `[${kind}]\nscript = "repo-ops/script/${kind}"`)
    .join('\n');
  /** @param {string[]} args */
  function git(args) {
    const last = String(args.at(-1));
    if (args[0] === 'merge-base') {
      const [older, newer] = args.slice(-2).map((sha) => commits.indexOf(sha));
      return {
        code: older >= 0 && older <= newer ? 0 : 1,
        stdout: '',
        stderr: ''
      };
    }
    if (args[0] === 'show') {
      if (last.endsWith('/deploy')) {
        return answer(service_commit ? '# repo-ops-deploy-effect-v1\n' : '');
      }
      return declares.length > 0
        ? answer(config)
        : { code: 128, stdout: '', stderr: 'missing' };
    }
    if (args[0] === 'ls-tree') {
      if (last.startsWith('repo-ops/post-merge.d')) {
        return answer(
          [MERGE_SHA, LATER_SHA].some((sha) => args.includes(sha))
            ? jobs
                .map(
                  (name) =>
                    `100755 blob ${JOB_BLOB}\trepo-ops/post-merge.d/${name}\0`
                )
                .join('')
            : ''
        );
      }
      const blob = last.endsWith('/verify')
        ? VERIFY_BLOB
        : last.endsWith('/deploy')
          ? DEPLOY_BLOB
          : 'c'.repeat(40);
      return declares.length > 0
        ? answer(
            `${last.endsWith('config.toml') ? '100644' : '100755'} blob ${blob}\t${last}`
          )
        : answer('');
    }
    if (args[0] === 'cat-file') {
      return answer('#!/bin/sh\n');
    }
    if (args[0] === 'rev-parse') {
      if (args.includes('--abbrev-ref')) {
        return answer('main\n');
      }
      if (last.includes(':')) {
        return answer(`${JOB_BLOB}\n`);
      }
      if (last.endsWith('^')) {
        return answer(`${commits[commits.indexOf(last.slice(0, -1)) - 1]}\n`);
      }
      return answer(`${repo.tip}\n`);
    }
    return null;
  }

  /**
   * End a running script with an exit code, the way its supervisor would.
   *
   * @param {ScriptRun} run
   * @param {number} exit_code
   * @param {Record<string, unknown>} [marker]
   */
  function endScript(run, exit_code, marker = {}) {
    processes?.delete(run.pid);
    fs.writeFileSync(
      run.marker_path,
      JSON.stringify({
        exit_code,
        signal: null,
        target_sha: run.target_sha,
        started_at: 5_000,
        finished_at: Date.now(),
        ...marker
      })
    );
  }

  const made = createAttachedForceFixture({
    // Long enough for a cleanup that has no script to run.
    answer_wait_ms: 700,
    git: async (args, git_options) =>
      (await git_override?.(args, git_options)) ?? git(args),
    ...rest,
    options: (workspace, parts) => {
      processes = parts.processes;
      /** @type {any} */
      let starting = null;
      const runner = createRepoOperationRunner({
        processController: parts.processController,
        // The workspace of this fixture is no repository with commits.
        integratedVerification: async () => true,
        spawn: /** @type {any} */ (
          (/** @type {string} */ _node, /** @type {string[]} */ args) => {
            const job = JSON.parse(args[1]);
            const pid = 80_000 + runs.length;
            parts.processes.set(pid, { pid, started_at: 5_000, survives });
            fs.mkdirSync(path.dirname(job.launch_marker_path), {
              recursive: true
            });
            fs.writeFileSync(
              job.launch_marker_path,
              JSON.stringify({
                pid,
                pgid: pid,
                started_at: 5_000,
                log_path: job.log_path,
                target_sha: starting.target_sha,
                cancel: 1
              })
            );
            fs.writeFileSync(job.log_path, 'started\n');
            runs.push({
              kind: starting.kind,
              operation_id: starting.operation_id,
              target_sha: starting.target_sha,
              pid,
              marker_path: job.marker_path
            });
            return { pid, unref() {}, on() {} };
          }
        ),
        kill(pid) {
          const run = runs.find((item) => item.pid === pid);
          if (run && !survives) {
            endScript(run, 143, { cancelled: true });
          }
        }
      });
      const checkout = path.join(path.dirname(workspace), 'checkout');
      fs.mkdirSync(checkout, { recursive: true });
      return {
        ...options?.(workspace, parts),
        repoOperationDeps: {
          runner: {
            ...runner,
            start: (/** @type {any} */ start_input) => {
              starting = start_input;
              return runner.start(start_input);
            }
          },
          manualOperationAllowed: () => true,
          deployLock: async () =>
            repo.lock_held
              ? { ok: false, code: 'deploy_lock_busy' }
              : { ok: true, release: async () => {} },
          transition: {
            materialize: async () => ({ ok: true, path: checkout }),
            reclaim: () => {}
          },
          deployWorktree: {
            bindTarget: async () => ({ ok: true, target_sha: repo.tip }),
            readState: async () => ({ ok: true, head: null, clean: true }),
            ensureAligned: async (
              /** @type {{ target_sha?: string }} */ request
            ) => ({
              ok: true,
              path: checkout,
              target_sha: request.target_sha ?? repo.tip
            }),
            verifyCovered: async () => ({ ok: repo.aligned }),
            verifyAligned: async () => ({ ok: repo.aligned })
          },
          verifyCheckout: {
            materialize: async () => ({
              ok: true,
              path: checkout,
              tree_sha: TREE
            }),
            verify: async () => ({ ok: true }),
            cleanup: async () => {}
          },
          runDeployEffect: async () => ({
            code: 0,
            stdout: `${JSON.stringify({ effect: 1, commit: service_commit })}\n`,
            stderr: ''
          }),
          resolveBase: async () => ({
            ok: true,
            base: 'main',
            base_oid: repo.tip,
            remote: 'origin'
          }),
          sleep: () => new Promise((resolve) => setTimeout(resolve, 2))
        }
      };
    }
  });

  return {
    ...made,
    repo,
    runs,
    /**
     * End the newest running script and let the Worker read its exit.
     *
     * @param {number} exit_code
     */
    async exit(exit_code) {
      endScript(/** @type {ScriptRun} */ (runs.at(-1)), exit_code);
      await made.att.repoOperationCoordinator.reconcile(made.workspace);
    },
    /**
     * End the newest running script and leave its exit for whoever reads it.
     *
     * @param {number} exit_code
     * @param {Record<string, unknown>} [marker]
     */
    leaveExit(exit_code, marker) {
      endScript(/** @type {ScriptRun} */ (runs.at(-1)), exit_code, marker);
    }
  };
}

/**
 * Leave the launch record of a held operation whose supervisor and script
 * group are both gone, which is what shows that its script is over.
 *
 * @param {{ workspace: string, queue: () => import('../queue-store.js').Queue }} made
 * @param {string} operation_id
 */
export function showEnd(made, operation_id) {
  const { attempt_id, started_at, target_sha } =
    made.queue().repo_operations[operation_id];
  const file = repoOperationLaunchMarkerPath(
    made.workspace,
    operation_id,
    attempt_id
  );
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    JSON.stringify({
      pid: 610,
      pgid: 610,
      started_at,
      log_path: `/tmp/${operation_id}.log`,
      target_sha,
      script_identity: { pid: 611, pgid: 611, started_at }
    })
  );
}
