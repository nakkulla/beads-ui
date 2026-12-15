/** Self-contained queue, Git, runner and Bead boundaries for the mobile exercise. */
import { ChildProcess } from 'node:child_process';
import path from 'node:path';
import { createLockManager } from './locks.js';
import { createQueueStore } from './queue-store.js';
import { createRepoOperationCoordinator } from './repo-operation-coordinator.js';

/**
 * @param {string} root
 * @param {ReturnType<typeof createQueueStore>} [provided]
 */
export async function deploymentFixture(root, provided) {
  const file = path.join(root, 'queue.json');
  const script = 'repo-ops/script/deploy';
  const first = 'a'.repeat(40);
  const locks = createLockManager();
  const ids = /** @type {Record<string,string>} */ ({});
  const starts = /** @type {string[]} */ ([]);
  /** @type {Map<string,any>} */
  const markers = new Map();
  const controls = {
    busy: false,
    lost: false,
    read_error: false,
    bad_receipt: false,
    shared: false,
    remote: true,
    tip: 'f'.repeat(40),
    base: 'main',
    state: 'resolved',
    head: first,
    beforeRead: () => {}
  };
  /** @param {string[]} args */
  async function gitRun(args) {
    const [verb] = args;
    if (verb === 'ls-tree') {
      const name = args.at(-1);
      return {
        code: 0,
        stdout:
          (name === script ? '100755' : '100644') +
          ' blob ' +
          'd'.repeat(40) +
          '\t' +
          name +
          '\n',
        stderr: ''
      };
    }
    if (verb === 'show') {
      return {
        code: 0,
        stdout:
          '[deploy]\nscript = "repo-ops/script/deploy"\ntimeout_mode = "progress"',
        stderr: ''
      };
    }
    return {
      code:
        verb === 'merge-base' && (!controls.remote || args[2] > args[3])
          ? 1
          : 0,
      stdout: '',
      stderr: ''
    };
  }
  /** @param {ReturnType<typeof createQueueStore>} [existing] */
  function open(existing) {
    const store = existing ?? createQueueStore({ filePathFor: () => file });
    const coordinator = createRepoOperationCoordinator({
      workspace: root,
      repo: root,
      store,
      locks,
      gitRun,
      resolveBase: async () => ({
        ok: true,
        base: controls.base,
        declared: true,
        remote: 'origin',
        remote_ref: 'refs/remotes/origin/main',
        base_oid: controls.tip,
        local_only: false
      }),
      readDeployIssue: async (/** @type {string} */ id) => {
        controls.beforeRead();
        return {
          id,
          status: controls.state,
          metadata: {
            route: 'quick_fix',
            impl_review:
              'reviewer@' + (controls.bad_receipt ? 'e'.repeat(40) : first),
            ...(controls.shared ? { shared_spec: { version: 1 } } : {})
          }
        };
      },
      policySupported: () => false,
      deployLock: async () => {
        if (controls.busy) {
          return { ok: false, code: 'deploy_lock_busy' };
        }
        const child = new ChildProcess();
        if (controls.lost) {
          Object.defineProperty(child, 'exitCode', { value: 1 });
        }
        return { ok: true, release: async () => {}, child };
      },
      runner: /** @type {never} */ ({
        start: async (/** @type {any} */ input) => {
          starts.push(input.target_sha);
          const identity = {
            pid: starts.length,
            pgid: starts.length,
            started_at: Date.now()
          };
          const launch = {
            ...identity,
            log_path: path.join(root, input.operation_id + '.log'),
            target_sha: input.target_sha
          };
          markers.set(input.operation_id, { launch });
          return {
            ok: true,
            process_identity: identity,
            log_path: launch.log_path
          };
        },
        readLaunchMarker: (
          /** @type {string} */ _ws,
          /** @type {string} */ id,
          /** @type {string} */ _attempt,
          /** @type {boolean} */ strict
        ) => {
          if (strict && controls.read_error) {
            throw new Error('EACCES');
          }
          return markers.get(id)?.launch ?? null;
        },
        readMarker: (/** @type {string} */ _ws, /** @type {string} */ id) =>
          markers.get(id)?.exit ?? null,
        processController: { probe: () => ({ state: 'owned' }) }
      }),
      deployWorktree: /** @type {never} */ ({
        bindTarget: async () => ({ ok: true, target_sha: first }),
        readState: async () => ({ ok: true, head: controls.head, clean: true }),
        ensureAligned: async (/** @type {any} */ input) => ({
          ok: true,
          path: root,
          target_sha: input.target_sha
        }),
        verifyAligned: async () => ({ ok: true })
      })
    });
    const snapshot = () => store.snapshot(root);
    return { store, coordinator, snapshot };
  }
  const worker = open(provided);
  for (const letter of ['a', 'b', 'c']) {
    const bead_id = 'Demo-' + letter;
    const attempt_id = bead_id + '-1';
    const merged_sha = letter.repeat(40);
    const request = {
      target_base: 'main',
      target_sha: merged_sha,
      subjects: [{ bead_id, merged_sha }],
      enqueue_only: true
    };
    const result = await worker.coordinator.ensureDeploy(request);
    const operation_id = result.operation_id;
    if (!operation_id) {
      throw new Error('fixture request failed ' + JSON.stringify(result));
    }
    ids[letter] = operation_id;
    worker.store.place(root, {
      expected_revision: worker.snapshot().revision,
      bead_id
    });
    worker.store.appendAttempt(root, {
      expected_revision: worker.snapshot().revision,
      attempt: {
        attempt_id,
        bead_id,
        repo: root,
        target_base: 'main',
        quickfix_lane: true,
        status: 'waiting',
        cause: 'landing_deploy_wait',
        started_at: Date.now(),
        finished_at: Date.now(),
        quickfix_landing: {
          cursor: 'repo_operations',
          reason: null,
          head_sha: merged_sha,
          deploy_wait: {
            repo: root,
            attempt_id,
            bead_id,
            merged_sha,
            operation_id,
            target_base: 'main',
            state: 'queued',
            started_at: null
          }
        }
      }
    });
    if (letter === 'a') {
      await worker.coordinator.reconcile(root);
    }
  }
  /** @param {string} letter */
  function requestFor(letter) {
    const operation_id = ids[letter];
    const queue = worker.snapshot();
    const operation = queue.repo_operations[operation_id];
    return {
      root_dir: root,
      operation_id,
      attempt_id: operation.attempt_id,
      expected_revision: queue.revision,
      bead_id: 'Demo-' + letter,
      quickfix_attempt_id: 'Demo-' + letter + '-1',
      target_base: 'main',
      merged_sha: letter.repeat(40),
      target_sha: letter.repeat(40),
      confirmed: true,
      request_id: 'test-' + letter
    };
  }
  /** @param {string} letter
   * @param {number} [code] */
  function finish(letter, code = 0) {
    const marker = markers.get(ids[letter]);
    marker.exit = {
      ...marker.launch,
      exit_code: code,
      signal: null,
      finished_at: Date.now()
    };
  }
  return {
    ...worker,
    open,
    file,
    controls,
    ids,
    markers,
    starts,
    finish,
    requestFor
  };
}
