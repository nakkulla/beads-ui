import { execFile, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { removeTempDir } from '../../test/remove-temp-dir.js';
import { createBeadTimeline } from './bead-timeline.js';
import { failureIncidentLines } from './failure-incident-lines.js';
import { writeForeignCandidateOwner } from './foreign-target.js';
import { createLockManager } from './locks.js';
import { createNotifier } from './notify.js';
import { repairHandoffDescription } from './operation-recovery.js';
import { currentPrVerification } from './pr-verification-display.js';
import { __resetQueueEventsForTest, onQueueChanged } from './queue-events.js';
import { createQueueStore } from './queue-store.js';
import { judgeQuickFixHandoff } from './quick-fix-handoff.js';
import {
  createRepoOperationCoordinator,
  failureFingerprint
} from './repo-operation-coordinator.js';
import { formatBoundaryLine } from './repo-operation-log.js';
import { conditionWaitPolicy } from './repo-operation-policy.js';
import {
  __resetRepoOpsDisplayForTest,
  repoOpsDisplayFor
} from './repo-ops-display.js';
import {
  conditionWaitSchedule,
  manualVerifyOperationId,
  scriptIdentity
} from './resolution-ladder.js';
import { createFailureConversationLauncher } from './resolve-session.js';
import { repoOperationLaunchMarkerPath } from './state-paths.js';
import { digest } from './verification-queue.js';
import { readPressure } from './verification-records.js';
import { operationTurn } from './verification-turns.js';
import * as recoveryPolicy from './work-recovery-policy.js';

const TARGET = 'b'.repeat(40);
const APPROVED = 'e'.repeat(40);
const BASE = '1'.repeat(40);
const HEAD = '2'.repeat(40);
const ADVANCED_HEAD = '8'.repeat(40);
const TREE = '3'.repeat(40);
const FINAL = '6'.repeat(40);
const FINAL_TREE = '7'.repeat(40);
const CONFIG = '[deploy]\nscript = "repo-ops/script/deploy"';
const VERIFY_CONFIG = '[verify]\nscript = "repo-ops/script/verify"';

/** @type {string} */
let root;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'repo-operation-coord-'));
  process.env.XDG_STATE_HOME = path.join(root, 'state');
  __resetRepoOpsDisplayForTest();
  __resetQueueEventsForTest();
});

afterEach(() => {
  vi.unstubAllEnvs();
  delete process.env.XDG_STATE_HOME;
  removeTempDir(root);
});

/**
 * Fake git in which only the target tree declares a repo-ops policy.
 *
 * @param {{ config?: string, script_mode?: string, script_blob_sha?: string }} [options]
 */
function gitForTargetPolicy(options = {}) {
  /** @param {string[]} args - Git arguments. */
  return async (args) => {
    if (args[0] === 'merge-base') {
      return { code: 0, stdout: '', stderr: '' };
    }
    if (args[0] === 'show') {
      return String(args[1]).startsWith(TARGET)
        ? { code: 0, stdout: options.config ?? CONFIG, stderr: '' }
        : { code: 128, stdout: '', stderr: 'missing' };
    }
    if (args[0] === 'ls-tree') {
      if (!String(args[1]).startsWith(TARGET)) {
        return { code: 0, stdout: '', stderr: '' };
      }
      const entry =
        args.at(-1) === 'repo-ops/config.toml'
          ? `100644 blob ${'c'.repeat(40)}\trepo-ops/config.toml`
          : `${options.script_mode ?? '100755'} blob ${options.script_blob_sha ?? 'd'.repeat(40)}\t${args.at(-1)}`;
      return { code: 0, stdout: entry, stderr: '' };
    }
    return { code: 1, stdout: '', stderr: 'unexpected' };
  };
}

/**
 * Wrap the target-policy git fake with an explicit ancestry table. A pair absent
 * from the table answers `ancestor`, which is what every existing deploy test
 * already assumes.
 *
 * @param {Record<string, boolean|'error'>} pairs - `'<ancestor>-><descendant>'`.
 * @param {{ config?: string, script_mode?: string, script_blob_sha?: string }} [options]
 */
function gitWithAncestry(pairs, options = {}) {
  const base_git = gitForTargetPolicy(options);
  /**
   * @param {string[]} args
   */
  return async (args) => {
    if (args[0] === 'merge-base' && args[1] === '--is-ancestor') {
      const key = `${args[2]}->${args[3]}`;
      const answer = Object.hasOwn(pairs, key) ? pairs[key] : true;
      if (answer === 'error') {
        return { code: 128, stdout: '', stderr: 'ancestry probe failed' };
      }
      return { code: answer ? 0 : 1, stdout: '', stderr: '' };
    }
    return base_git(args);
  };
}

/**
 * @param {{ gh?: Parameters<typeof createRepoOperationCoordinator>[0]['gh'], readPressure?:()=>Promise<any>, gitRun?: (args: string[], options: object) => Promise<{ code: number, stdout: string, stderr: string }>, runner?: object, transition?: object, verifyCheckout?: object, locks?: ReturnType<typeof createLockManager>, repairHandoff?: import('./repo-operation-coordinator.js').RepairHandoffAdapter, policySupported?: () => boolean, notify?: any, failureConversation?: any, timeline?: any, deployWorktree?: object, deployLock?: (input: any) => Promise<any>, resolveBase?: (options?: { force?: boolean }) => Promise<any>, now?: () => number, storeNow?: () => number, sleep?: (ms: number) => Promise<void>, runDeployEffect?: Parameters<typeof createRepoOperationCoordinator>[0]['runDeployEffect'] }} [overrides]
 */
function coordinatorFor(overrides = {}) {
  const store = createQueueStore({
    filePathFor: (workspace) => path.join(workspace, 'queue.json'),
    now: overrides.storeNow
  });
  const runner = overrides.runner ?? {
    start: () => ({
      ok: true,
      process_identity: { pid: 1, pgid: 1, started_at: 1 },
      log_path: path.join(root, 'operation.log'),
      marker_path: path.join(root, 'operation.marker.json')
    }),
    readMarker: () => null,
    readLaunchMarker: () => null,
    processController: { probe: () => ({ state: 'owned' }) }
  };
  const coordinator = createRepoOperationCoordinator({
    workspace: root,
    repo: root,
    store,
    locks: overrides.locks ?? createLockManager(),
    gh: overrides.gh,
    gitRun: overrides.gitRun ?? gitForTargetPolicy(),
    runner: /** @type {never} */ (runner),
    transition: /** @type {never} */ (
      overrides.transition ?? {
        materialize: async () => ({
          ok: true,
          path: path.join(root, 'script')
        }),
        reclaim: () => {}
      }
    ),
    deployWorktree: /** @type {never} */ (
      overrides.deployWorktree ?? {
        bindTarget: async () => ({ ok: true, target_sha: TARGET }),
        readState: async () => ({ ok: true, head: null, clean: true }),
        ensureAligned: async () => ({
          ok: true,
          path: path.join(root, '.worktrees', '.repo-ops-deploy'),
          target_sha: TARGET
        }),
        verifyCovered: async () => ({ ok: true }),
        verifyAligned: async () => ({ ok: true })
      }
    ),
    deployLock: overrides.deployLock,
    readPressure: overrides.readPressure,
    resolveBase: overrides.resolveBase,
    verifyCheckout: /** @type {never} */ (overrides.verifyCheckout),
    policySupported: overrides.policySupported,
    repairHandoff: overrides.repairHandoff,
    notify: overrides.notify,
    failureConversation: overrides.failureConversation,
    timeline: overrides.timeline,
    now: overrides.now,
    sleep: overrides.sleep,
    runDeployEffect: overrides.runDeployEffect
  });
  return { store, coordinator };
}

/**
 * @param {ReturnType<typeof coordinatorFor>['store']} store
 * @param {string} operation_id
 */
function selection(store, operation_id) {
  const { revision, repo_operations } = store.snapshot(root);
  const op = repo_operations[operation_id];
  return {
    operation_id,
    repo_id: op.repo_id,
    attempt_id: op.attempt_id,
    target_sha: op.target_sha,
    state: op.state,
    execution_hold: op.execution_hold ?? null,
    hold_reason: op.hold_reason ?? null,
    expected_revision: revision
  };
}

describe('repo operation after-ladder recovery', () => {
  /** @param {Record<string, any>} [patch] */
  function adapter(patch = {}) {
    const issue = {
      issue_type: 'bug',
      status: 'open',
      description: repairHandoffDescription({
        operation_id: 'op-1',
        operation: {
          subjects: [{ bead_id: 'UI-source' }],
          script_path: 'repo-ops/script/deploy',
          target_sha: TARGET,
          target_base: 'main',
          effective_base_sha: TARGET,
          script_blob_sha: 'd'.repeat(40),
          script_mode: '100755',
          exit_code: 2,
          failure: { code: 'script_failed', summary: 'Error: same failure' }
        }
      }),
      metadata: /** @type {Record<string, string>} */ ({})
    };
    return {
      readIssue: vi.fn(async () => structuredClone(issue)),
      pinQuickFix: vi.fn(
        async (
          /** @type {string} */ _bead_id,
          /** @type {string} */ receipt
        ) => {
          issue.metadata = { route: 'quick_fix', quick_fix_review: receipt };
        }
      ),
      createIssue: vi.fn(
        /** @type {(input: any) => Promise<string>} */ (
          async (input) => {
            issue.description = input.description;
            issue.metadata = { ...input.metadata };
            return 'UI-repair';
          }
        )
      ),
      addDependency: vi.fn(async () => {}),
      issueStatus: vi.fn(
        /** @type {(bead_id: string) => Promise<string|null>} */ (
          async () => 'open'
        )
      ),
      ...patch
    };
  }

  /**
   * @param {any} store
   * @param {string} [operation_id]
   * @param {'deploy' | 'verify'} [kind]
   * @param {Record<string, any>} [fields]
   */
  function seedRunning(
    store,
    operation_id = 'op-1',
    kind = 'deploy',
    fields = {}
  ) {
    store.ensureRepoOperation(root, {
      operation_id,
      repo_id: root,
      kind,
      subjects: [
        { bead_id: 'UI-source', merged_sha: TARGET },
        { bead_id: 'UI-second', merged_sha: TARGET }
      ],
      effective_base_sha: TARGET,
      target_base: 'main',
      target_sha: TARGET,
      script_path: `repo-ops/script/${kind}`,
      script_mode: '100755',
      script_blob_sha: 'd'.repeat(40),
      ...(kind === 'verify'
        ? { verify_head_sha: TARGET, deploy_worktree: root }
        : {}),
      ...fields
    });
    const attempt_id =
      store.snapshot(root).repo_operations[operation_id].attempt_id;
    store.startRepoOperation(root, {
      operation_id,
      attempt_id,
      process_identity: { pid: 1, pgid: 1, started_at: 1 },
      log_path: path.join(root, 'operation.log')
    });
    return attempt_id;
  }

  /**
   * @param {any} store
   * @param {string} [operation_id]
   * @param {Record<string, any>} [patch]
   * @param {Record<string, any>} [verify]
   * @param {boolean} [alone] - The failed files also failed on their own.
   * @param {{ file: string, error: string }[]|null} [failed_files]
   */
  function seedFailed(
    store,
    operation_id = 'op-1',
    patch = {},
    verify,
    alone = false,
    failed_files = [{ file: 'b.test.js', error: 'b fails: AssertionError: 1' }]
  ) {
    const attempt_id = seedRunning(
      store,
      operation_id,
      verify ? 'verify' : 'deploy',
      verify
    );
    const op = store.snapshot(root).repo_operations[operation_id];
    const failure = {
      code: 'script_failed',
      fingerprint: 'same',
      summary: 'npm ERR! Test failed',
      detail: 'original',
      interrupted: false,
      evidence_confirmed: true,
      ...(alone && failed_files ? { failed_files } : {}),
      ...patch
    };
    if (!alone) {
      store.deferRepoOperationRetry(root, {
        operation_id,
        attempt_id,
        exit_code: 2,
        signal: null,
        failure
      });
      store.consumeRepoOperationRetry(root, {
        operation_id,
        attempt_id,
        consumed_key: [attempt_id, op.target_sha, scriptIdentity(op)]
      });
      store.startRepoOperation(root, {
        operation_id,
        attempt_id,
        process_identity: { pid: 2, pgid: 2, started_at: 2 },
        log_path: path.join(root, 'operation.log')
      });
    }
    store.settleRepoOperation(root, {
      operation_id,
      attempt_id,
      exit_code: 2,
      signal: null,
      failure,
      ...(alone ? { retry_outcome: 'consumed', first_failure: failure } : {})
    });
  }

  /**
   * How `b.test.js` failed in the whole run and on its own. Equal digits stand
   * for the same failure.
   *
   * @param {string} full
   * @param {string} alone
   */
  function runFailures(full, alone) {
    /** @param {string} digit */
    const run = (digit) => ({
      digest: digit.repeat(64),
      files: [{ file: 'b.test.js', error: `b fails: AssertionError: ${digit}` }]
    });
    return { full: run(full), alone: run(alone) };
  }

  /**
   * A running verify whose script already ended with a failure. A new run
   * never ends.
   *
   * @param {Record<string, any>} marker
   * @param {string} [output]
   */
  function endedVerify(marker, output = 'npm ERR! failed\n') {
    fs.writeFileSync(
      path.join(root, 'operation.log'),
      formatBoundaryLine({ event: 'start', attempt_id: 'a', at: 1 }, false) +
        output
    );
    const start = vi.fn(async () => ({
      ok: true,
      process_identity: { pid: 2, pgid: 2, started_at: 2 },
      log_path: path.join(root, 'operation.log')
    }));
    return {
      start,
      repairHandoff: adapter(),
      gitRun: gitForTargetPolicy({ config: VERIFY_CONFIG }),
      verifyCheckout: {
        materialize: async () => ({ ok: true, path: root, tree_sha: TREE }),
        cleanup: async () => {}
      },
      runner: {
        start,
        readMarker: () =>
          start.mock.calls.length
            ? null
            : {
                exit_code: 1,
                signal: null,
                started_at: 1,
                finished_at: 2,
                ...marker
              },
        readLaunchMarker: () => null,
        processController: { probe: () => ({ state: 'owned' }) }
      }
    };
  }

  /**
   * @param {ReturnType<typeof createQueueStore>} store
   * @param {string} id
   * @param {string} head
   * @param {Record<string, any>} [fields]
   * @param {Record<string, any>} [failure]
   * @param {boolean} [alone] - The failed files also failed on their own.
   * @param {{ file: string, error: string }[]|null} [failed_files]
   */
  function seedVerify(
    store,
    id,
    head,
    fields = {},
    failure = {},
    alone = false,
    failed_files
  ) {
    const bead_id = `UI-${id}`;
    const number = head === HEAD ? 1 : 2;
    seedFailed(
      store,
      id,
      { fingerprint: 'a'.repeat(64), ...failure },
      {
        subjects: [{ bead_id, merged_sha: head }],
        effective_base_sha: BASE,
        target_sha: head,
        verify_head_sha: head,
        target_tree: head === HEAD ? TREE : FINAL_TREE,
        verify_stage: 'pre_merge',
        ...(head === BASE
          ? { target: 'base_only' }
          : {
              pr_verification: {
                bead_id,
                binding: {
                  head_sha: head,
                  pr_number: number,
                  pr_url: `https://github.com/o/r/pull/${number}`,
                  at: 1,
                  reason: 'initial',
                  base_changed: false
                }
              }
            }),
        ...fields
      },
      alone,
      failed_files
    );
  }

  test.each([
    { evidence: 'a second whole run', alone: false },
    { evidence: 'runs of the failed files alone', alone: true }
  ])(
    'reuses a repair across PRs once the base also fails after $evidence',
    async ({ alone }) => {
      const repairHandoff = adapter();
      const first = coordinatorFor({ repairHandoff });
      seedVerify(first.store, 'first', HEAD, {}, {}, alone);
      await first.coordinator.reconcile(root);
      seedVerify(first.store, 'base', BASE, {}, {}, alone);
      seedVerify(first.store, 'second', ADVANCED_HEAD, {}, {}, alone);
      const before = first.store.snapshot(root).repo_operations.second;
      const restarted = coordinatorFor({ repairHandoff });

      await restarted.coordinator.reconcile(root);
      await restarted.coordinator.reconcile(root);
      const saved = restarted.store.snapshot(root);
      const original = saved.repo_operations.first.recovery?.handoff;
      const reused = saved.repo_operations.second.recovery?.handoff;

      expect(repairHandoff.createIssue).toHaveBeenCalledTimes(1);
      expect(repairHandoff.addDependency).toHaveBeenCalledExactlyOnceWith(
        'UI-repair',
        'UI-first',
        'discovered-from'
      );
      expect(saved.queue.map((entry) => entry.bead_id)).toEqual(['UI-repair']);
      expect(original).toMatchObject({
        state: 'bead_recorded',
        handoff_bead_id: 'UI-repair'
      });
      expect(reused).toMatchObject({
        state: 'reused',
        handoff_bead_id: 'UI-repair',
        placement: original?.placement
      });
      expect(reused?.key).not.toBe(original?.key);
      expect(saved.repo_operations.second).toMatchObject({
        failure: before.failure,
        retry: before.retry,
        target_sha: ADVANCED_HEAD
      });
      expect(saved.repo_operations.base.recovery?.handoff).toBeNull();
    }
  );

  test.each([
    {
      name: 'never repeats a whole check whose failed files also failed alone',
      final_failure: true,
      state: 'failed',
      retry: {
        outcome: 'consumed',
        consumed_key: null,
        blocked_reason: null
      },
      starts: 0
    },
    {
      name: 'repeats a whole check once when its failure was not judged alone',
      final_failure: undefined,
      state: 'running',
      retry: { outcome: 'consumed', consumed_key: expect.any(Array) },
      starts: 1
    }
  ])('$name', async ({ final_failure, state, retry, starts }) => {
    const { start, ...overrides } = endedVerify({ final_failure });
    const { store, coordinator } = coordinatorFor(overrides);
    seedRunning(store, 'op-1', 'verify', { target_tree: TREE });
    await coordinator.reconcile(root);

    for (let restart = 0; restart < 3; restart += 1) {
      await coordinatorFor(overrides).coordinator.reconcile(root);
    }

    expect(start).toHaveBeenCalledTimes(starts);
    expect(
      coordinatorFor().store.snapshot(root).repo_operations['op-1']
    ).toMatchObject({ state, retry });
  });

  test('records the file that failed alone instead of the first failure in the log', async () => {
    const { coordinator, store } = coordinatorFor(
      endedVerify(
        { final_failure: true, run_failures: runFailures('c', 'c') },
        'FAIL a.test.js > a fails\nFAIL b.test.js > b fails\n'
      )
    );
    seedRunning(store, 'op-1', 'verify', { target_tree: TREE });

    await coordinator.reconcile(root);

    const { failure } =
      coordinatorFor().store.snapshot(root).repo_operations['op-1'];
    expect(failure).toMatchObject({
      summary: expect.stringContaining('b.test.js'),
      failed_files: runFailures('c', 'c').alone.files
    });
    expect(failure?.summary).not.toContain('a.test.js');
  });

  test.each([
    {
      name: 'repairs a failure that both runs reproduced',
      run_failures: runFailures('c', 'c'),
      classification: 'local_code_defect',
      repairs: 1
    },
    {
      name: 'opens no repair when the isolated run failed differently',
      run_failures: runFailures('c', 'd'),
      classification: 'verification_failure',
      repairs: 0
    },
    {
      name: 'opens no repair when neither run left its errors',
      run_failures: null,
      classification: 'verification_failure',
      repairs: 0
    }
  ])('$name', async ({ run_failures, classification, repairs }) => {
    const overrides = endedVerify({ final_failure: true, run_failures });
    const { coordinator, store } = coordinatorFor(overrides);
    seedRunning(store, 'op-1', 'verify', { target_tree: TREE });

    await coordinator.reconcile(root);
    for (let restart = 0; restart < 2; restart += 1) {
      await coordinatorFor(overrides).coordinator.reconcile(root);
    }

    expect(
      coordinatorFor().store.snapshot(root).repo_operations['op-1'].recovery
    ).toMatchObject({ classification });
    expect(overrides.repairHandoff.createIssue).toHaveBeenCalledTimes(repairs);
  });

  test('keeps a repeat that nothing names out of the shared repairs', async () => {
    const repairHandoff = adapter();
    const { coordinator, store } = coordinatorFor({ repairHandoff });
    seedVerify(store, 'first', HEAD);
    await coordinator.reconcile(root);
    seedVerify(store, 'base', BASE);
    seedVerify(store, 'second', ADVANCED_HEAD, {}, {}, true, null);

    await coordinator.reconcile(root);

    expect(store.snapshot(root).repo_operations.second.recovery).toMatchObject({
      classification: 'verification_failure',
      handoff: null
    });
  });

  test('keeps the creating PR reservation across a lost creation response', async () => {
    const repairHandoff = adapter();
    const create = repairHandoff.createIssue.getMockImplementation();
    /** @type {Map<string, string>} */
    const created = new Map();
    repairHandoff.createIssue.mockImplementation(async (input) => {
      const key = input.metadata.repair_key;
      const existing = created.get(key);
      if (existing) {
        return existing;
      }
      created.set(
        key,
        await /** @type {NonNullable<typeof create>} */ (create)(input)
      );
      throw new Error('response lost');
    });
    const first = coordinatorFor({ repairHandoff });
    seedVerify(first.store, 'first', HEAD);
    seedVerify(first.store, 'base', BASE);
    seedVerify(first.store, 'second', ADVANCED_HEAD);

    await first.coordinator.reconcile(root);
    const pending = first.store.snapshot(root).repo_operations;
    const restarted = coordinatorFor({ repairHandoff });
    await restarted.coordinator.reconcile(root);
    await restarted.coordinator.reconcile(root);
    const saved = restarted.store.snapshot(root);

    expect(created.size).toBe(1);
    expect(pending.first.recovery?.handoff?.state).toBe('reserved');
    expect(pending.second.recovery?.handoff).toBeNull();
    expect(saved.repo_operations.second.recovery?.handoff).toMatchObject({
      state: 'reused',
      handoff_bead_id: 'UI-repair'
    });
    expect(saved.queue.map((row) => row.bead_id)).toEqual(['UI-repair']);
  });

  test.each([
    { reason: 'no base run', base: null },
    { reason: 'different branch', base: { target_base: 'release' } },
    { reason: 'different repo', base: { repo_id: '/other' } },
    { reason: 'different commit', base: { effective_base_sha: FINAL } },
    { reason: 'different script', base: { script_blob_sha: FINAL } },
    { reason: 'different path', base: { script_path: 'other' } },
    { reason: 'manual check', base: { source: 'manual' } },
    { reason: 'post-merge check', base: { verify_stage: 'post_merge' } },
    { reason: 'different failure', failure: { fingerprint: 'b'.repeat(64) } },
    { reason: 'unconfirmed failure', failure: { evidence_confirmed: false } },
    { reason: 'unbound PR', second: { pr_verification: undefined } },
    { reason: 'closed issue', closed: true },
    { reason: 'unnamed base repeat', unnamed: true }
  ])(
    'creates separate repairs with $reason',
    async ({ base, failure, second, closed, unnamed }) => {
      const repairHandoff = adapter();
      const { store, coordinator } = coordinatorFor({ repairHandoff });
      seedVerify(store, 'first', HEAD);
      await coordinator.reconcile(root);
      if (base !== null) {
        seedVerify(store, 'base', BASE, base, failure, unnamed, null);
      }
      if (closed) {
        repairHandoff.issueStatus.mockImplementation(async (id) =>
          id === 'UI-repair' ? 'closed' : 'open'
        );
      }
      repairHandoff.createIssue.mockResolvedValue('UI-new');
      seedVerify(store, 'second', ADVANCED_HEAD, second);

      await coordinator.reconcile(root);

      expect(
        store.snapshot(root).repo_operations.second.recovery?.handoff
      ).toMatchObject({
        state: 'bead_recorded',
        handoff_bead_id: 'UI-new'
      });
    }
  );

  test.each([
    ['an ordinary', 1, {}],
    ['a base-only', 0, { target: /** @type {const} */ ('base_only') }]
  ])(
    'opens a repair handoff for %s verify failure %i times',
    async (_label, created, marker) => {
      const repairHandoff = adapter();
      const { coordinator, store } = coordinatorFor({ repairHandoff });
      store.ensureRepoOperation(root, {
        operation_id: 'verify-op',
        repo_id: root,
        kind: 'verify',
        subjects: [{ bead_id: 'UI-source', merged_sha: TARGET }],
        effective_base_sha: TARGET,
        target_base: 'main',
        target_sha: TARGET,
        verify_head_sha: TARGET,
        script_path: 'repo-ops/script/verify',
        script_mode: '100755',
        script_blob_sha: 'd'.repeat(40),
        ...marker
      });
      const attempt_id =
        store.snapshot(root).repo_operations['verify-op'].attempt_id;
      const failure = {
        code: 'script_failed',
        fingerprint: 'same',
        summary: 'npm ERR! Test failed',
        detail: 'original',
        interrupted: false,
        evidence_confirmed: true
      };
      store.startRepoOperation(root, {
        operation_id: 'verify-op',
        attempt_id,
        process_identity: { pid: 1, pgid: 1, started_at: 1 },
        log_path: path.join(root, 'operation.log')
      });
      store.deferRepoOperationRetry(root, {
        operation_id: 'verify-op',
        attempt_id,
        exit_code: 2,
        signal: null,
        failure
      });
      store.consumeRepoOperationRetry(root, {
        operation_id: 'verify-op',
        attempt_id,
        consumed_key: [attempt_id, TARGET, `${'d'.repeat(40)}:100755`]
      });
      store.startRepoOperation(root, {
        operation_id: 'verify-op',
        attempt_id,
        process_identity: { pid: 2, pgid: 2, started_at: 2 },
        log_path: path.join(root, 'operation.log')
      });
      store.settleRepoOperation(root, {
        operation_id: 'verify-op',
        attempt_id,
        exit_code: 2,
        signal: null,
        failure
      });

      await coordinator.reconcile(root);

      expect(repairHandoff.createIssue).toHaveBeenCalledTimes(created);
    }
  );

  test('pins a checked issue and places it exactly once', async () => {
    const repairHandoff = adapter();
    const { coordinator, store } = coordinatorFor({ repairHandoff });
    const place = vi.spyOn(store, 'place');
    seedFailed(store);

    await coordinator.reconcile(root);
    await coordinator.reconcile(root);

    const issue = await repairHandoff.readIssue();
    expect(judgeQuickFixHandoff(issue)).toMatchObject({
      state: 'reviewed',
      missing: []
    });
    expect(issue.metadata.route).toBe('quick_fix');
    expect(repairHandoff.pinQuickFix).toHaveBeenCalledExactlyOnceWith(
      'UI-repair',
      expect.stringMatching(/^worker@[0-9a-f]{12}$/)
    );
    expect(place).toHaveBeenCalledTimes(1);
    expect(
      store
        .snapshot(root)
        .queue.filter((entry) => entry.bead_id === 'UI-repair')
    ).toHaveLength(1);
    expect(
      store.snapshot(root).repo_operations['op-1'].recovery?.handoff?.placement
    ).toMatchObject({
      route: 'quick_fix',
      receipt: issue.metadata.quick_fix_review,
      lane: 'parallel'
    });
  });

  test('keeps an incomplete checker readback visible without pinning or placement', async () => {
    const repairHandoff = adapter({
      readIssue: vi.fn(async () => ({
        issue_type: 'bug',
        description: '',
        metadata: {},
        status: 'open'
      }))
    });
    const { coordinator, store } = coordinatorFor({ repairHandoff });
    const place = vi.spyOn(store, 'place');
    seedFailed(store);

    await coordinator.reconcile(root);

    expect(repairHandoff.pinQuickFix).not.toHaveBeenCalled();
    expect(place).not.toHaveBeenCalled();
    expect(
      store.snapshot(root).repo_operations['op-1'].recovery?.handoff
    ).toMatchObject({
      state: 'bead_recorded',
      error: expect.stringContaining('handoff_unreviewed:section:')
    });
    expect(
      store.snapshot(root).repo_operations['op-1'].recovery?.handoff
    ).not.toHaveProperty('placement');
  });

  test('continues a recorded unplaced handoff after restart', async () => {
    const repairHandoff = adapter();
    repairHandoff.readIssue.mockRejectedValueOnce(
      new Error('read unavailable')
    );
    const first = coordinatorFor({ repairHandoff });
    seedFailed(first.store);
    await first.coordinator.reconcile(root);
    const reserved =
      first.store.snapshot(root).repo_operations['op-1'].recovery?.handoff;
    const restarted = coordinatorFor({ repairHandoff });
    const place = vi.spyOn(restarted.store, 'place');

    await restarted.coordinator.reconcile(root);
    await restarted.coordinator.reconcile(root);

    expect(reserved).toMatchObject({
      state: 'bead_recorded',
      handoff_bead_id: 'UI-repair',
      error: 'read unavailable'
    });
    expect(reserved).not.toHaveProperty('placement');
    expect(repairHandoff.createIssue).toHaveBeenCalledTimes(1);
    expect(repairHandoff.pinQuickFix).toHaveBeenCalledTimes(1);
    expect(place).toHaveBeenCalledTimes(1);
    expect(
      restarted.store.snapshot(root).repo_operations['op-1'].recovery?.handoff
        ?.placement
    ).toMatchObject({ lane: 'parallel' });
  });

  test('reuses a reviewed placed issue without another pin or placement', async () => {
    const repairHandoff = adapter();
    const { coordinator, store } = coordinatorFor({ repairHandoff });
    const place = vi.spyOn(store, 'place');
    seedFailed(store);
    await coordinator.reconcile(root);
    seedFailed(store, 'op-2');

    await coordinator.reconcile(root);

    expect(repairHandoff.pinQuickFix).toHaveBeenCalledTimes(1);
    expect(place).toHaveBeenCalledTimes(1);
    expect(
      store.snapshot(root).repo_operations['op-2'].recovery?.handoff
    ).toMatchObject({
      state: 'reused',
      placement: { route: 'quick_fix', lane: 'parallel' }
    });
  });

  test('withholds placement when the pinned readback changed', async () => {
    const repairHandoff = adapter({ pinQuickFix: vi.fn(async () => {}) });
    const { coordinator, store } = coordinatorFor({ repairHandoff });
    const place = vi.spyOn(store, 'place');
    seedFailed(store);

    await coordinator.reconcile(root);

    expect(place).not.toHaveBeenCalled();
    expect(
      store.snapshot(root).repo_operations['op-1'].recovery?.handoff?.error
    ).toBe('handoff_readback_unreviewed');
  });

  test.each([
    ['Error: ECONNRESET', 'env_or_auth_pattern'],
    ['Error: not authenticated', 'env_or_auth_pattern'],
    ['same failure', 'no_script_failure_line']
  ])(
    'keeps reproduced %s out of the repair handoff with its proof gap',
    async (summary, proof_gap) => {
      const repairHandoff = adapter();
      const { coordinator, store } = coordinatorFor({ repairHandoff });
      seedFailed(store, 'op-1', { summary });

      await coordinator.reconcile(root);

      expect(
        store.snapshot(root).repo_operations['op-1'].recovery
      ).toMatchObject({
        classification: 'verification_failure',
        disposition: 'repair',
        reason: null,
        code_defect: false,
        prover: null,
        proof_gap
      });
      expect(repairHandoff.createIssue).not.toHaveBeenCalled();
    }
  );

  test.each([false, true])(
    'rejudges unsupported policy after restart with interrupted=%s',
    async (interrupted) => {
      const repairHandoff = adapter();
      const first = coordinatorFor({
        repairHandoff,
        policySupported: () => false
      });
      seedFailed(first.store, 'op-1', { interrupted });
      await first.coordinator.reconcile(root);
      expect(
        first.store.snapshot(root).repo_operations['op-1'].recovery
      ).toMatchObject({
        policy_supported: false,
        classification: 'unknown_error'
      });
      const restarted = coordinatorFor({ repairHandoff });

      await restarted.coordinator.reconcile(root);

      expect(
        restarted.store.snapshot(root).repo_operations['op-1'].recovery
      ).toMatchObject({
        policy_supported: true,
        classification: interrupted ? 'unknown_outcome' : 'local_code_defect'
      });
      expect(repairHandoff.createIssue).toHaveBeenCalledTimes(
        interrupted ? 0 : 1
      );
      if (!interrupted) {
        expect(
          restarted.store.snapshot(root).repo_operations['op-1'].recovery
            ?.handoff?.placement
        ).toMatchObject({ lane: 'parallel' });
      }
    }
  );

  const FIRST_AT = 100;
  const SECOND_AT = 200;

  /**
   * One attempt as the runner child writes it: start line, script output, end
   * line. The output must end with a newline.
   *
   * @param {number} at
   * @param {string} output
   * @param {number} [exit_code]
   */
  function framedAttempt(at, output, exit_code = 2) {
    return (
      formatBoundaryLine({ event: 'start', attempt_id: 'op-1:1', at }, false) +
      output +
      formatBoundaryLine(
        {
          event: 'end',
          attempt_id: 'op-1:1',
          at: at + 1,
          exit_code,
          signal: null,
          timed_out: false
        },
        false
      )
    );
  }

  /**
   * A runner that behaves like the child across an automatic retry: the first
   * attempt is already in the log, and launching the retry appends the second
   * attempt's text and swaps in the second run's terminal marker.
   *
   * @param {{ first_output: string, second_text: string, second_marker: { exit_code: number, started_at: number } }} input
   */
  function retryRunner({ first_output, second_text, second_marker }) {
    const log_path = path.join(root, 'operation.log');
    fs.writeFileSync(log_path, framedAttempt(FIRST_AT, first_output));
    /** @type {{ exit_code: number, signal: null, started_at: number, finished_at: number }} */
    let marker = {
      exit_code: 2,
      signal: null,
      started_at: FIRST_AT,
      finished_at: FIRST_AT + 1
    };
    return {
      start: vi.fn(() => {
        fs.appendFileSync(log_path, second_text);
        marker = {
          signal: null,
          finished_at: second_marker.started_at + 1,
          ...second_marker
        };
        return {
          ok: true,
          process_identity: { pid: 2, pgid: 2, started_at: 2 },
          log_path
        };
      }),
      readMarker: () => marker,
      readLaunchMarker: () => null,
      processController: { probe: () => ({ state: 'owned' }) }
    };
  }

  /**
   * Settle the first attempt, launch the retry, settle the second, then let the
   * recovery pass run.
   *
   * @param {{ coordinator: any }} harness
   */
  async function runThroughRetry({ coordinator }) {
    for (let pass = 0; pass < 4; pass += 1) {
      await coordinator.reconcile(root);
    }
  }

  /** @param {string} test_name */
  function coloredVitestOutput(test_name) {
    return [
      '\x1b[32m✓\x1b[39m server/worker/locks.test.js',
      `\x1b[41m\x1b[1m FAIL \x1b[22m\x1b[49m \x1b[30m\x1b[43m node \x1b[49m\x1b[39m repo-ops/script/verify.test.js\x1b[2m > \x1b[22mrepo-ops/script/verify\x1b[2m > \x1b[22m${test_name}`,
      'repo-ops verify: npm test failed',
      ''
    ].join('\n');
  }

  /** @param {string} test_name */
  function coloredVerifyHarness(test_name) {
    const output = coloredVitestOutput(test_name);
    const runner = retryRunner({
      first_output: output,
      second_text: framedAttempt(SECOND_AT, output),
      second_marker: { exit_code: 2, started_at: SECOND_AT }
    });
    const harness = coordinatorFor({
      runner,
      gitRun: gitForTargetPolicy({ config: VERIFY_CONFIG }),
      verifyCheckout: { cleanup: async () => {} }
    });
    seedRunning(harness.store, 'op-1', 'verify');
    return { ...harness, runner };
  }

  test('stores the color-free Vitest failure line when settling verify', async () => {
    const test_name =
      'fails on ADR index drift when a staged ADR path is put back in the working tree';
    const harness = coloredVerifyHarness(test_name);

    await runThroughRetry(harness);

    const operation = harness.store.snapshot(root).repo_operations['op-1'];
    expect(operation.state).toBe('failed');
    expect(operation.failure?.summary).toBe(
      `FAIL   node  repo-ops/script/verify.test.js > repo-ops/script/verify > ${test_name}`
    );
  });

  test.each([
    {
      test_name: 'fails on ADR index drift',
      classification: 'local_code_defect',
      code_defect: true,
      proof_gap: null
    },
    {
      test_name: 'reports login failure',
      classification: 'verification_failure',
      code_defect: false,
      proof_gap: 'env_or_auth_pattern'
    }
  ])(
    'classifies a reproduced colored verify failure as $classification for "$test_name"',
    async ({ test_name, classification, code_defect, proof_gap }) => {
      const harness = coloredVerifyHarness(test_name);

      await runThroughRetry(harness);

      const operation = harness.store.snapshot(root).repo_operations['op-1'];
      expect(harness.runner.start).toHaveBeenCalledTimes(1);
      expect(operation).toMatchObject({
        state: 'failed',
        target_sha: TARGET,
        exit_code: 2,
        signal: null,
        retry: {
          outcome: 'consumed',
          first_failure: { code: 'script_failed', evidence_confirmed: true }
        },
        failure: { code: 'script_failed', evidence_confirmed: true }
      });
      expect(scriptIdentity(operation)).toBe(`${'d'.repeat(40)}:100755`);
      expect(operation.failure?.fingerprint).toEqual(expect.any(String));
      expect(operation.retry?.first_failure?.fingerprint).toBe(
        operation.failure?.fingerprint
      );
      expect(operation.recovery).toMatchObject({
        classification,
        code_defect,
        proof_gap
      });
    }
  );

  test('hands a reproduced script failure to one ordinary repair Bead', async () => {
    const repairHandoff = adapter();
    const runner = retryRunner({
      first_output: 'Error: same failure\n',
      second_text: framedAttempt(SECOND_AT, 'Error: same failure\n'),
      second_marker: { exit_code: 2, started_at: SECOND_AT }
    });
    const { coordinator, store } = coordinatorFor({ runner, repairHandoff });
    seedRunning(store);

    await coordinator.reconcile(root);
    expect(repairHandoff.createIssue).not.toHaveBeenCalled();
    await coordinator.reconcile(root);
    await coordinator.reconcile(root);
    await coordinator.reconcile(root);

    expect(repairHandoff.createIssue).toHaveBeenCalledTimes(1);
    expect(repairHandoff.createIssue.mock.calls[0][0]).toMatchObject({
      type: 'bug',
      priority: 1,
      metadata: { worker_created_from: 'UI-source', repair_of: 'op-1' }
    });
    expect(
      repairHandoff.createIssue.mock.calls[0][0].metadata
    ).not.toHaveProperty('route');
    expect(repairHandoff.addDependency).toHaveBeenCalledWith(
      'UI-repair',
      'UI-source',
      'discovered-from'
    );
    expect(store.snapshot(root).repo_operations['op-1']).toMatchObject({
      state: 'failed',
      recovery: {
        classification: 'local_code_defect',
        prover: 'deterministic_owned_script_failure',
        handoff: { state: 'bead_recorded', handoff_bead_id: 'UI-repair' }
      }
    });
  });

  test('marks a retried failure that reproduced the same error on its operation line', async () => {
    const timeline = { append: vi.fn() };
    const runner = retryRunner({
      first_output: 'Error: same failure\n',
      second_text: framedAttempt(SECOND_AT, 'Error: same failure\n'),
      second_marker: { exit_code: 2, started_at: SECOND_AT }
    });
    const { coordinator, store } = coordinatorFor({
      runner,
      repairHandoff: adapter(),
      timeline
    });
    seedRunning(store);

    await runThroughRetry({ coordinator });

    const failed = timeline.append.mock.calls
      .map(([event]) => event)
      .filter((event) => event.kind === 'operation_failed');
    expect(failed.at(-1).operation).toMatchObject({
      retry_exhausted: true,
      retry_same_error: true
    });
  });

  test('reads the same facts off the settled record as its operation line carries', async () => {
    const timeline = { append: vi.fn() };
    const runner = retryRunner({
      first_output: 'Error: same failure\n',
      second_text: framedAttempt(SECOND_AT, 'Error: same failure\n'),
      second_marker: { exit_code: 2, started_at: SECOND_AT }
    });
    const harness = coordinatorFor({
      runner,
      repairHandoff: adapter(),
      timeline
    });
    seedRunning(harness.store);

    await runThroughRetry(harness);

    const line = timeline.append.mock.calls
      .map(([event]) => event)
      .filter((event) => event.kind === 'operation_failed')
      .at(-1);
    const { failure_operation } = failureIncidentLines(
      [],
      { attempt_id: 'A', quickfix_landing: { deploy_operation_id: 'op-1' } },
      harness.store.snapshot(root).repo_operations
    );
    expect(failure_operation).toEqual(line.operation);
  });

  test('says no same error on the operation line when the first run evidence was not confirmed', async () => {
    const timeline = { append: vi.fn() };
    const runner = retryRunner({
      first_output: 'Error: same failure\n',
      second_text: framedAttempt(SECOND_AT, 'Error: same failure\n'),
      second_marker: { exit_code: 2, started_at: SECOND_AT }
    });
    const harness = coordinatorFor({
      runner,
      repairHandoff: adapter(),
      timeline
    });
    const defer = harness.store.deferRepoOperationRetry.bind(harness.store);
    vi.spyOn(harness.store, 'deferRepoOperationRetry').mockImplementation(
      (workspace, input) => {
        const legacy = { ...input.failure };
        delete legacy.evidence_confirmed;
        return defer(workspace, { ...input, failure: legacy });
      }
    );
    seedRunning(harness.store);

    await runThroughRetry(harness);

    const failed = timeline.append.mock.calls
      .map(([event]) => event)
      .filter((event) => event.kind === 'operation_failed');
    expect(failed.at(-1).operation).toMatchObject({ retry_exhausted: true });
    expect(failed.at(-1).operation).not.toHaveProperty('retry_same_error');
  });

  test('writes no bare failure code as the summary of the operation line', async () => {
    const timeline = { append: vi.fn() };
    const runner = retryRunner({
      first_output: 'script_failed\n',
      second_text: framedAttempt(SECOND_AT, 'script_failed\n'),
      second_marker: { exit_code: 2, started_at: SECOND_AT }
    });
    const harness = coordinatorFor({
      runner,
      repairHandoff: adapter(),
      timeline
    });
    seedRunning(harness.store);

    await runThroughRetry(harness);

    const line = timeline.append.mock.calls
      .map(([event]) => event)
      .filter((event) => event.kind === 'operation_failed')
      .at(-1);
    expect(line.summary).not.toContain('script_failed');
    expect(line.operation).not.toHaveProperty('summary');
  });

  test('matches the two fingerprints from each attempt output alone', async () => {
    const repairHandoff = adapter();
    const runner = retryRunner({
      first_output: 'Error: same failure\n',
      second_text: framedAttempt(SECOND_AT, 'Error: same failure\n'),
      second_marker: { exit_code: 2, started_at: SECOND_AT }
    });
    const harness = coordinatorFor({ runner, repairHandoff });
    seedRunning(harness.store);

    await runThroughRetry(harness);

    const operation = harness.store.snapshot(root).repo_operations['op-1'];
    expect(operation.failure?.fingerprint).toBe(
      operation.retry?.first_fingerprint
    );
    expect(operation.failure).toMatchObject({ evidence_confirmed: true });
    expect(operation.retry?.first_failure).toMatchObject({
      evidence_confirmed: true
    });
  });

  test('keeps different second-attempt output out of the repair handoff', async () => {
    const repairHandoff = adapter();
    const runner = retryRunner({
      first_output: 'Error: first failure\n',
      second_text: framedAttempt(SECOND_AT, 'Error: another failure\n'),
      second_marker: { exit_code: 2, started_at: SECOND_AT }
    });
    const harness = coordinatorFor({ runner, repairHandoff });
    seedRunning(harness.store);

    await runThroughRetry(harness);

    const operation = harness.store.snapshot(root).repo_operations['op-1'];
    expect(operation.failure?.fingerprint).not.toBe(
      operation.retry?.first_fingerprint
    );
    expect(operation.recovery).toMatchObject({
      classification: 'verification_failure'
    });
    expect(repairHandoff.createIssue).not.toHaveBeenCalled();
  });

  test('summarizes the second attempt, not the first one', async () => {
    const runner = retryRunner({
      first_output: 'Error: first run only\n',
      second_text: framedAttempt(
        SECOND_AT,
        'warming up\nError: second run only\n'
      ),
      second_marker: { exit_code: 2, started_at: SECOND_AT }
    });
    const harness = coordinatorFor({ runner, repairHandoff: adapter() });
    seedRunning(harness.store);

    await runThroughRetry(harness);

    expect(
      harness.store.snapshot(root).repo_operations['op-1'].failure?.summary
    ).toBe('Error: second run only');
  });

  test('digests only the second output when the retry succeeds', async () => {
    const runner = retryRunner({
      first_output: 'Error: flaky\n',
      second_text: framedAttempt(SECOND_AT, 'recovered\n', 0),
      second_marker: { exit_code: 0, started_at: SECOND_AT }
    });
    const harness = coordinatorFor({ runner, repairHandoff: adapter() });
    seedRunning(harness.store);

    await runThroughRetry(harness);

    const operation = harness.store.snapshot(root).repo_operations['op-1'];
    expect(operation.state).toBe('succeeded');
    expect(operation.retry?.outcome).toBe('absorbed');
    expect(operation.log_digest).toBe(
      crypto.createHash('sha256').update('recovered\n').digest('hex')
    );
  });

  test('refuses a handoff when the second start line is missing and the retry prints nothing', async () => {
    const repairHandoff = adapter();
    const runner = retryRunner({
      first_output: 'Error: same failure\n',
      second_text: '',
      second_marker: { exit_code: 2, started_at: SECOND_AT }
    });
    const harness = coordinatorFor({ runner, repairHandoff });
    seedRunning(harness.store);

    await runThroughRetry(harness);

    const operation = harness.store.snapshot(root).repo_operations['op-1'];
    expect(operation.failure?.fingerprint).toBe(
      operation.retry?.first_fingerprint
    );
    expect(operation.failure).not.toHaveProperty('evidence_confirmed');
    expect(operation.recovery).toMatchObject({
      classification: 'verification_failure'
    });
    expect(repairHandoff.createIssue).not.toHaveBeenCalled();
  });

  test('refuses a handoff when the marker started_at differs from the last start line', async () => {
    const repairHandoff = adapter();
    const runner = retryRunner({
      first_output: 'Error: same failure\n',
      second_text: framedAttempt(SECOND_AT, 'Error: same failure\n'),
      second_marker: { exit_code: 2, started_at: SECOND_AT + 50 }
    });
    const harness = coordinatorFor({ runner, repairHandoff });
    seedRunning(harness.store);

    await runThroughRetry(harness);

    const operation = harness.store.snapshot(root).repo_operations['op-1'];
    expect(operation.failure).not.toHaveProperty('evidence_confirmed');
    expect(operation.recovery).toMatchObject({
      classification: 'verification_failure'
    });
    expect(repairHandoff.createIssue).not.toHaveBeenCalled();
  });

  test('refuses a handoff when the first failure carries no confirmation flag', async () => {
    const repairHandoff = adapter();
    const runner = retryRunner({
      first_output: 'Error: same failure\n',
      second_text: framedAttempt(SECOND_AT, 'Error: same failure\n'),
      second_marker: { exit_code: 2, started_at: SECOND_AT }
    });
    const harness = coordinatorFor({ runner, repairHandoff });
    const defer = harness.store.deferRepoOperationRetry.bind(harness.store);
    vi.spyOn(harness.store, 'deferRepoOperationRetry').mockImplementation(
      (workspace, input) => {
        const legacy = { ...input.failure };
        delete legacy.evidence_confirmed;
        return defer(workspace, { ...input, failure: legacy });
      }
    );
    seedRunning(harness.store);

    await runThroughRetry(harness);

    const operation = harness.store.snapshot(root).repo_operations['op-1'];
    expect(operation.failure).toMatchObject({ evidence_confirmed: true });
    expect(operation.retry?.first_failure).not.toHaveProperty(
      'evidence_confirmed'
    );
    expect(operation.recovery).toMatchObject({
      classification: 'verification_failure'
    });
    expect(repairHandoff.createIssue).not.toHaveBeenCalled();
  });

  test('retries a persisted reservation after a failed creation and restart', async () => {
    const repairHandoff = adapter();
    repairHandoff.createIssue.mockRejectedValueOnce(
      new Error('bd unavailable')
    );
    const first = coordinatorFor({ repairHandoff });
    seedFailed(first.store);

    await first.coordinator.reconcile(root);
    const reserved =
      first.store.snapshot(root).repo_operations['op-1'].recovery?.handoff;
    const restarted = coordinatorFor({ repairHandoff });
    await restarted.coordinator.reconcile(root);
    await restarted.coordinator.reconcile(root);

    expect(reserved).toMatchObject({
      state: 'reserved',
      handoff_bead_id: null,
      error: 'bd unavailable'
    });
    expect(repairHandoff.createIssue).toHaveBeenCalledTimes(2);
    expect(
      restarted.store.snapshot(root).repo_operations['op-1'].recovery?.handoff
    ).toMatchObject({
      handoff_bead_id: 'UI-repair',
      error: null,
      reserved_at: reserved?.reserved_at
    });
  });

  test('retains the returned Bead id when dependency creation fails', async () => {
    const repairHandoff = adapter();
    repairHandoff.addDependency.mockRejectedValueOnce(
      new Error('dep unavailable')
    );
    const first = coordinatorFor({ repairHandoff });
    seedFailed(first.store);

    await first.coordinator.reconcile(root);
    const restarted = coordinatorFor({ repairHandoff });
    await restarted.coordinator.reconcile(root);

    expect(repairHandoff.createIssue).toHaveBeenCalledTimes(1);
    expect(repairHandoff.addDependency).toHaveBeenCalledTimes(2);
    expect(
      restarted.store.snapshot(root).repo_operations['op-1'].recovery?.handoff
    ).toMatchObject({ handoff_bead_id: 'UI-repair', error: null });
  });

  test('reuses an open same-cause repair for another operation', async () => {
    const repairHandoff = adapter();
    const { coordinator, store } = coordinatorFor({ repairHandoff });
    seedFailed(store);
    await coordinator.reconcile(root);
    seedFailed(store, 'op-2');

    await coordinator.reconcile(root);

    expect(repairHandoff.createIssue).toHaveBeenCalledTimes(1);
    expect(
      store.snapshot(root).repo_operations['op-2'].recovery?.handoff
    ).toMatchObject({ handoff_bead_id: 'UI-repair', state: 'reused' });
  });

  test('creates a new repair for another operation after the old repair closes', async () => {
    const repairHandoff = adapter();
    const { coordinator, store } = coordinatorFor({ repairHandoff });
    seedFailed(store);
    await coordinator.reconcile(root);
    repairHandoff.issueStatus.mockImplementation(async (bead_id) =>
      bead_id === 'UI-repair' ? 'closed' : 'open'
    );
    repairHandoff.createIssue.mockResolvedValue('UI-new');
    seedFailed(store, 'op-2');

    await coordinator.reconcile(root);

    expect(repairHandoff.createIssue).toHaveBeenCalledTimes(2);
    expect(
      store.snapshot(root).repo_operations['op-2'].recovery?.handoff
    ).toMatchObject({ handoff_bead_id: 'UI-new', state: 'bead_recorded' });
  });

  test.each([
    [{ code: 'repo_ops_worktree_unowned' }, 'ownership_uncertain', 'reconcile'],
    [{ interrupted: true }, 'unknown_outcome', 'reconcile'],
    [{ fetch_failure: 'timeout' }, 'unknown_error', 'wait'],
    [{ code: 'timeout' }, 'unknown_error', 'wait'],
    [{ code: 'credential_missing' }, 'credential_missing', 'wait']
  ])(
    'preserves unsafe evidence %j without a repair Bead',
    async (failure, classification, disposition) => {
      const repairHandoff = adapter();
      const { coordinator, store } = coordinatorFor({ repairHandoff });
      seedFailed(store, 'op-1', /** @type {Record<string, any>} */ (failure));

      await coordinator.reconcile(root);

      expect(
        store.snapshot(root).repo_operations['op-1'].recovery
      ).toMatchObject({
        classification,
        disposition,
        code_defect: false,
        handoff: null
      });
      expect(repairHandoff.createIssue).not.toHaveBeenCalled();
    }
  );

  test('classifies unsupported policy as unknown without creating a repair', async () => {
    const repairHandoff = adapter();
    const { coordinator, store } = coordinatorFor({
      repairHandoff,
      policySupported: () => false
    });
    seedFailed(store);

    await coordinator.reconcile(root);

    expect(store.snapshot(root).repo_operations['op-1'].recovery).toMatchObject(
      { classification: 'unknown_error', code_defect: false }
    );
    expect(repairHandoff.createIssue).not.toHaveBeenCalled();
  });

  test('requires the work-recovery policy as well as the operation policy', async () => {
    const repairHandoff = adapter();
    const { coordinator, store } = coordinatorFor({ repairHandoff });
    seedFailed(store);
    const support = vi
      .spyOn(recoveryPolicy, 'workRecoveryReady')
      .mockReturnValue(false);

    try {
      await coordinator.reconcile(root);

      expect(
        store.snapshot(root).repo_operations['op-1'].recovery?.classification
      ).toBe('unknown_error');
      expect(repairHandoff.createIssue).not.toHaveBeenCalled();
    } finally {
      support.mockRestore();
    }
  });

  test('keeps raw failed fields byte-identical across recovery and handoff', async () => {
    const { coordinator, store } = coordinatorFor({ repairHandoff: adapter() });
    seedFailed(store);
    const before = store.snapshot(root).repo_operations['op-1'];

    await coordinator.reconcile(root);
    const { recovery, ...after } = store.snapshot(root).repo_operations['op-1'];

    expect(recovery).toBeDefined();
    expect(JSON.stringify(after)).toBe(JSON.stringify(before));
  });

  test('appends recovery and handoff events once for every subject', async () => {
    const timeline = { append: vi.fn() };
    const { coordinator, store } = coordinatorFor({
      repairHandoff: adapter(),
      timeline
    });
    seedFailed(store);

    await coordinator.reconcile(root);
    const first = timeline.append.mock.calls.map(([event]) => event);
    timeline.append.mockClear();
    await coordinator.reconcile(root);

    expect(first.map((event) => [event.bead_id, event.kind])).toEqual([
      ['UI-source', 'operation_recovery'],
      ['UI-second', 'operation_recovery'],
      ['UI-source', 'repair_handoff'],
      ['UI-second', 'repair_handoff']
    ]);
    // Reconcile re-enters every failed operation each pass; the timeline file
    // is append-only, so an unchanged classification writes no second line.
    expect(timeline.append).not.toHaveBeenCalled();
  });

  test('says the recovery classification in words and keeps the codes apart', async () => {
    const timeline = { append: vi.fn() };
    const { coordinator, store } = coordinatorFor({
      repairHandoff: adapter(),
      timeline
    });
    seedFailed(store);

    await coordinator.reconcile(root);

    const line = timeline.append.mock.calls
      .map(([event]) => event)
      .find((event) => event.kind === 'operation_recovery');
    expect(line.summary).toMatch(/^복구 분류 — /);
    expect(line.summary).not.toMatch(/[a-z]+_[a-z]+/);
    expect(line.code).toMatch(/^[a-z_]+:[a-z_]+ · [a-z_]+$/);
    expect(line.incident).toBe('op-1');
  });

  test('appends a recovery event again when the classification changes', async () => {
    const timeline = { append: vi.fn() };
    const { coordinator, store } = coordinatorFor({
      repairHandoff: adapter(),
      timeline
    });
    seedFailed(store);
    const support = vi
      .spyOn(recoveryPolicy, 'workRecoveryReady')
      .mockReturnValue(false);

    try {
      await coordinator.reconcile(root);
      const unsupported = timeline.append.mock.calls.map(([event]) => event);
      timeline.append.mockClear();
      support.mockReturnValue(true);
      await coordinator.reconcile(root);
      const supported = timeline.append.mock.calls.map(([event]) => event);

      expect(unsupported.map((event) => event.kind)).toEqual([
        'operation_recovery',
        'operation_recovery'
      ]);
      expect(
        supported
          .filter((event) => event.kind === 'operation_recovery')
          .map((event) => event.bead_id)
      ).toEqual(['UI-source', 'UI-second']);
      expect(supported[0].summary).not.toBe(unsupported[0].summary);
    } finally {
      support.mockRestore();
    }
  });

  test('persists recovery events once in the real bead timeline', async () => {
    const timeline = createBeadTimeline({ workspace_root: root });
    const { coordinator, store } = coordinatorFor({
      repairHandoff: adapter(),
      timeline
    });
    seedFailed(store);

    await coordinator.reconcile(root);
    await coordinator.reconcile(root);

    expect(
      timeline.readTimeline('UI-source').map((event) => event.kind)
    ).toEqual(['operation_recovery', 'repair_handoff']);
  });

  test.each([true, false])(
    'preserves unknown retry outcome through a crash with policy supported=%s',
    async (supported) => {
      const repairHandoff = adapter();
      const first = coordinatorFor({
        repairHandoff,
        runner: {
          readMarker: () => null,
          readLaunchMarker: () => null,
          processController: { probe: () => ({ state: 'gone' }) }
        }
      });
      seedFailed(first.store);
      const persisted = JSON.parse(
        fs.readFileSync(path.join(root, 'queue.json'), 'utf8')
      );
      persisted.repo_operations['op-1'].state = 'running';
      persisted.repo_operations['op-1'].failure = null;
      fs.writeFileSync(
        path.join(root, 'queue.json'),
        JSON.stringify(persisted)
      );
      const restarted = coordinatorFor({
        repairHandoff,
        policySupported: () => supported,
        runner: {
          readMarker: () => null,
          readLaunchMarker: () => null,
          processController: { probe: () => ({ state: 'gone' }) }
        }
      });

      const settle = restarted.store.settleConsumedRepoOperationRetry.bind(
        restarted.store
      );
      vi.spyOn(
        restarted.store,
        'settleConsumedRepoOperationRetry'
      ).mockImplementation((workspace, input) => {
        const result = settle(workspace, input);
        if (result.ok) {
          throw new Error('crash_after_terminal_write');
        }
        return result;
      });

      await expect(restarted.coordinator.reconcile(root)).rejects.toThrow(
        'crash_after_terminal_write'
      );
      await coordinatorFor({ repairHandoff }).coordinator.reconcile(root);

      expect(
        createQueueStore({
          filePathFor: () => path.join(root, 'queue.json')
        }).snapshot(root).repo_operations['op-1'].recovery?.classification
      ).toBe('unknown_outcome');
      expect(repairHandoff.createIssue).not.toHaveBeenCalled();
    }
  );

  test('does not revive an operation whose original subjects are closed', async () => {
    const repairHandoff = adapter();
    repairHandoff.issueStatus.mockResolvedValue('closed');
    const { coordinator, store } = coordinatorFor({ repairHandoff });
    seedFailed(store);

    await coordinator.reconcile(root);

    expect(repairHandoff.createIssue).not.toHaveBeenCalled();
    expect(
      store.snapshot(root).repo_operations['op-1'].recovery?.handoff
    ).toBeNull();
  });
});

/**
 * @param {{ verify?: boolean }} [options]
 */
function gitForVerify(options = {}) {
  return vi.fn(async (args) => {
    if (args[0] === 'show') {
      return options.verify
        ? { code: 0, stdout: VERIFY_CONFIG, stderr: '' }
        : { code: 128, stdout: '', stderr: 'missing' };
    }
    if (args[0] === 'ls-tree') {
      const requested_path = args.at(-1);
      if (requested_path === 'repo-ops/config.toml') {
        return options.verify
          ? {
              code: 0,
              stdout: `100644 blob ${'4'.repeat(40)}\trepo-ops/config.toml`,
              stderr: ''
            }
          : { code: 0, stdout: '', stderr: '' };
      }
      return {
        code: 0,
        stdout: `100755 blob ${'5'.repeat(40)}\trepo-ops/script/verify`,
        stderr: ''
      };
    }
    return { code: 0, stdout: '', stderr: '' };
  });
}

/**
 * @param {object} [overrides]
 */
function verifyCandidate(overrides = {}) {
  return {
    repo: root,
    origin: 'origin',
    target_base: 'main',
    base_sha: BASE,
    head_sha: HEAD,
    bead_id: 'UI-1',
    pr_number: 7,
    script_path: 'repo-ops/script/verify',
    ...overrides
  };
}

describe('verify candidate pinned commits', () => {
  test.each([
    {
      name: 'base changes',
      head_sha: HEAD,
      base_sha: TARGET,
      updated: false,
      reason: 'base_changed',
      base_changed: true
    },
    {
      name: 'head changes',
      head_sha: TARGET,
      base_sha: BASE,
      updated: false,
      reason: 'head_changed',
      base_changed: false
    },
    {
      name: 'both move independently',
      head_sha: '9'.repeat(40),
      base_sha: TARGET,
      updated: false,
      reason: 'head_changed',
      base_changed: true
    },
    {
      name: 'server applies the new base',
      head_sha: '9'.repeat(40),
      base_sha: TARGET,
      updated: true,
      reason: 'base_changed',
      base_changed: true
    }
  ])(
    'records the reason when $name',
    async ({ head_sha, base_sha, updated, reason, base_changed }) => {
      let now = 100;
      const { store, coordinator } = coordinatorFor({
        now: () => now,
        gitRun: gitForVerify({ verify: true }),
        verifyCheckout: {
          materialize: async (
            /** @type {{ head_sha: string }} */ candidate
          ) => ({
            ok: true,
            path: root,
            tree_sha: candidate.head_sha === HEAD ? TREE : '8'.repeat(40)
          }),
          cleanup: async () => {}
        }
      });
      const pr_url = 'https://github.com/example/repo/pull/7';
      await coordinator.ensureVerify(verifyCandidate({ pr_url }));
      now = 200;

      const result = await coordinator.ensureVerify(
        verifyCandidate({
          pr_url,
          head_sha,
          base_sha,
          ...(updated ? { base_update_head_sha: head_sha } : {})
        })
      );

      expect(
        store.snapshot(root).repo_operations[String(result.operation_id)]
          ?.pr_verifications?.['UI-1']
      ).toMatchObject({ reason, base_changed, head_sha });
    }
  );

  test.each([
    { present: true, fetched: true, expected: true },
    { present: false, fetched: true, expected: true },
    { present: false, fetched: false, expected: false }
  ])(
    'checks the pinned head with commit availability $present/$fetched',
    async ({ present, fetched, expected }) => {
      const policyGit = gitForVerify({ verify: true });
      let head_present = present;
      const gitRun = vi.fn(async (args) => {
        if (args[0] === 'fetch') {
          head_present = fetched;
          return { code: 0, stdout: '', stderr: '' };
        }
        if (args[0] === 'cat-file' && args.at(-1) === `${HEAD}^{commit}`) {
          return { code: head_present ? 0 : 1, stdout: '', stderr: '' };
        }
        if (args[0] === 'rev-parse') {
          // A concurrent base fetch overwrote FETCH_HEAD without changing the PR.
          return { code: 0, stdout: BASE, stderr: '' };
        }
        if (args[0] === 'write-tree') {
          return { code: 0, stdout: TREE, stderr: '' };
        }
        return policyGit(args);
      });
      const { coordinator } = coordinatorFor({ gitRun });

      const result = await coordinator.ensureVerify(verifyCandidate());

      expect(result.ok).toBe(expected);
      expect(
        gitRun.mock.calls.filter(([args]) => args[0] === 'fetch')
      ).toHaveLength(present ? 0 : 1);
      expect(
        gitRun.mock.calls.some(([args]) => args.includes('FETCH_HEAD^{commit}'))
      ).toBe(false);
    }
  );

  test('answers the connection wait when the PR head fetch cannot reach GitHub (UI-aui8 §3.1)', async () => {
    const policyGit = gitForVerify({ verify: true });
    const gitRun = vi.fn(async (args) => {
      if (args[0] === 'fetch') {
        return {
          code: 128,
          stdout: '',
          stderr:
            'fatal: unable to access https://github.com/o/r/: Could not resolve host: github.com'
        };
      }
      if (args[0] === 'cat-file') {
        return { code: 1, stdout: '', stderr: '' };
      }
      return policyGit(args);
    });
    const { coordinator } = coordinatorFor({ gitRun });

    const result = await coordinator.ensureVerify(verifyCandidate());

    expect(result).toEqual({
      ok: false,
      code: 'github_unreachable',
      failure_class: 'network'
    });
  });
});

const FIRST_DEPLOY = {
  target_base: 'main',
  subjects: [{ bead_id: 'UI-x', merged_sha: TARGET }]
};

describe('RepoOperation coordinator', () => {
  test('waits for a running deploy to reconcile terminal marker evidence', async () => {
    let now_ms = 0;
    /** @type {{ exit_code: number, signal: null }|null} */
    let marker = null;
    const sleep = vi.fn(async (ms) => {
      now_ms += ms;
      marker = { exit_code: 0, signal: null };
    });
    const { coordinator } = coordinatorFor({
      now: () => now_ms,
      sleep,
      runner: {
        start: vi.fn(async () => ({
          ok: true,
          process_identity: { pid: 1, pgid: 1, started_at: 1 },
          log_path: path.join(root, 'deploy.log')
        })),
        readMarker: () => marker,
        readLaunchMarker: () => null,
        processController: { probe: () => ({ state: 'owned' }) }
      }
    });
    const started = await coordinator.ensureDeploy({
      target_base: 'main',
      target_sha: TARGET,
      subjects: [{ bead_id: 'UI-1', merged_sha: HEAD }]
    });

    const evidence = await coordinator.waitForDeployTerminal(
      started.operation_id,
      {
        target_base: 'main',
        merged_sha: HEAD,
        timeout_ms: 100,
        poll_ms: 1
      }
    );

    expect(evidence).toMatchObject({
      state: 'succeeded',
      operation_id: started.operation_id
    });
    expect(sleep).toHaveBeenCalledOnce();
  });

  test('returns the last nonterminal deploy evidence at the bounded deadline', async () => {
    let now_ms = 0;
    const sleep = vi.fn(async (ms) => {
      now_ms += ms;
    });
    const { coordinator } = coordinatorFor({
      now: () => now_ms,
      sleep,
      runner: {
        start: vi.fn(async () => ({
          ok: true,
          process_identity: { pid: 1, pgid: 1, started_at: 1 },
          log_path: path.join(root, 'deploy.log')
        })),
        readMarker: () => null,
        readLaunchMarker: () => null,
        processController: { probe: () => ({ state: 'owned' }) }
      }
    });
    const started = await coordinator.ensureDeploy({
      target_base: 'main',
      target_sha: TARGET,
      subjects: [{ bead_id: 'UI-1', merged_sha: HEAD }]
    });

    const evidence = await coordinator.waitForDeployTerminal(
      started.operation_id,
      {
        target_base: 'main',
        merged_sha: HEAD,
        timeout_ms: 1,
        poll_ms: 10_000
      }
    );

    expect(evidence).toEqual({
      state: 'running',
      operation_id: started.operation_id
    });
    expect(sleep).toHaveBeenCalledWith(5001);
  });

  test.each(['deploy', 'verify'])(
    'waits on a %s while its output grows and stops once it falls silent',
    async (kind) => {
      const log_path = path.join(root, `${kind}.log`);
      let now_ms = 0;
      const sleep = vi.fn(async (ms) => {
        now_ms += ms;
        // Output keeps arriving well past the limit, then stops at 20 seconds.
        if (now_ms <= 20_000) {
          fs.appendFileSync(log_path, 'working\n');
        }
      });
      const { coordinator } = coordinatorFor({
        now: () => now_ms,
        sleep,
        gitRun: kind === 'verify' ? gitForVerify({ verify: true }) : undefined,
        verifyCheckout: {
          materialize: async () => ({ ok: true, path: root, tree_sha: TREE }),
          cleanup: async () => {}
        },
        runner: {
          start: vi.fn(async () => ({
            ok: true,
            process_identity: { pid: 1, pgid: 1, started_at: 1 },
            log_path
          })),
          readMarker: () => null,
          readLaunchMarker: () => null,
          processController: { probe: () => ({ state: 'owned' }) }
        }
      });
      const limit = { timeout_ms: 1000, poll_ms: 1000 };
      if (kind === 'verify') {
        const started = await coordinator.ensureVerify(verifyCandidate());

        await coordinator.waitForTerminal(String(started.operation_id), {
          head_sha: HEAD,
          ...limit
        });
      } else {
        const started = await coordinator.ensureDeploy({
          target_base: 'main',
          target_sha: TARGET,
          subjects: [{ bead_id: 'UI-1', merged_sha: HEAD }]
        });

        await coordinator.waitForDeployTerminal(started.operation_id, {
          target_base: 'main',
          merged_sha: HEAD,
          ...limit
        });
      }

      expect(now_ms).toBeGreaterThanOrEqual(26_000);
      expect(now_ms).toBeLessThanOrEqual(28_000);
    }
  );

  /**
   * Observe a check that reports nothing while the host records its seat.
   *
   * @param {string} kind
   * @param {{ timeout_ms: number, poll_ms: number }} limit
   * @param {(at_ms: number) => { state: string, since_ms: number }} seat
   * @returns {Promise<number>} when the observer gave up.
   */
  async function observeSeat(kind, limit, seat) {
    vi.stubEnv('HOME', root);
    const runs = path.join(root, '.local/state/verification-resources/v1/runs');
    fs.mkdirSync(runs, { recursive: true, mode: 0o700 });
    let now_ms = 1000;
    /** @type {{ attempt_id: string, target_sha: string, repo: string }|null} */
    let launched = null;
    const sleep = vi.fn(async (ms) => {
      now_ms += ms;
      if (!launched) {
        return;
      }
      const run_id = `${launched.attempt_id}/test`;
      const workspace = path.basename(launched.repo);
      const name = crypto
        .createHash('sha256')
        .update(`${workspace}\n${run_id}`)
        .digest('hex');
      fs.writeFileSync(
        path.join(runs, `${name}.json`),
        JSON.stringify({
          version: 1,
          at_ms: now_ms,
          workspace,
          run_id,
          target_sha: launched.target_sha,
          ...seat(now_ms)
        }),
        { mode: 0o600 }
      );
    });
    const { coordinator } = coordinatorFor({
      now: () => now_ms,
      sleep,
      gitRun: kind === 'verify' ? gitForVerify({ verify: true }) : undefined,
      verifyCheckout: {
        materialize: async () => ({ ok: true, path: root, tree_sha: TREE }),
        cleanup: async () => {}
      },
      runner: {
        start: vi.fn(async (input) => {
          launched = input;
          return {
            ok: true,
            process_identity: { pid: 1, pgid: 1, started_at: 1 },
            log_path: path.join(root, `${kind}.log`)
          };
        }),
        readMarker: () => null,
        readLaunchMarker: () => null,
        processController: { probe: () => ({ state: 'owned' }) }
      }
    });
    if (kind === 'verify') {
      const started = await coordinator.ensureVerify(verifyCandidate());

      await coordinator.waitForTerminal(String(started.operation_id), {
        head_sha: HEAD,
        ...limit
      });
    } else {
      const started = await coordinator.ensureDeploy({
        target_base: 'main',
        target_sha: TARGET,
        subjects: [{ bead_id: 'UI-1', merged_sha: HEAD }]
      });

      await coordinator.waitForDeployTerminal(started.operation_id, {
        target_base: 'main',
        merged_sha: HEAD,
        ...limit
      });
    }

    return now_ms;
  }

  test.each(['deploy', 'verify'])(
    'waits on a %s while it waits for a seat and counts silence from its start',
    async (kind) => {
      const limit = { timeout_ms: 1000, poll_ms: 1000 };

      // The check gets its seat at 20 seconds and then never reports back.
      const ended_ms = await observeSeat(kind, limit, (at_ms) =>
        at_ms < 20_000
          ? { state: 'waiting', since_ms: 1000 }
          : { state: 'running', since_ms: 20_000 }
      );

      expect(ended_ms).toBeGreaterThanOrEqual(26_000);
      expect(ended_ms).toBeLessThanOrEqual(28_000);
    }
  );

  test.each(['deploy', 'verify'])(
    'keeps observing a %s that waited past the limit and then ran briefly',
    async (kind) => {
      const limit = { timeout_ms: 2000, poll_ms: 500 };

      // The supervisor saw the wait at its limit. The check has ended before
      // the grace of the observer runs out.
      const ended_ms = await observeSeat(kind, limit, (at_ms) =>
        at_ms < 4000
          ? { state: 'waiting', since_ms: 1000 }
          : at_ms < 5000
            ? { state: 'running', since_ms: 4000 }
            : { state: 'finished', since_ms: 5000 }
      );

      expect(ended_ms).toBeGreaterThanOrEqual(10_000);
    }
  );

  test('finds only the earliest exact deploy subject and restores its pinned timeout', async () => {
    let requested_at = 0;
    const { store, coordinator } = coordinatorFor({
      storeNow: () => requested_at,
      gitRun: gitForTargetPolicy({
        config: `${CONFIG}\ntimeout_ms = 4321`
      })
    });
    const candidates = [
      {
        operation_id: 'foreign-repo',
        repo_id: path.join(root, 'foreign'),
        bead_id: 'UI-1',
        merged_sha: HEAD
      },
      {
        operation_id: 'other-bead',
        repo_id: root,
        bead_id: 'UI-2',
        merged_sha: HEAD
      },
      {
        operation_id: 'other-merge',
        repo_id: root,
        bead_id: 'UI-1',
        merged_sha: FINAL
      },
      {
        operation_id: 'exact-origin',
        repo_id: root,
        bead_id: 'UI-1',
        merged_sha: HEAD
      },
      {
        operation_id: 'exact-later',
        repo_id: root,
        bead_id: 'UI-1',
        merged_sha: HEAD
      }
    ];
    for (const candidate of candidates) {
      requested_at += 1;
      store.ensureRepoOperation(root, {
        operation_id: candidate.operation_id,
        repo_id: candidate.repo_id,
        kind: 'deploy',
        subjects: [
          {
            bead_id: candidate.bead_id,
            merged_sha: candidate.merged_sha
          }
        ],
        effective_base_sha: TARGET,
        target_base: 'main',
        script_path: 'repo-ops/script/deploy',
        script_mode: '100755',
        script_blob_sha: 'd'.repeat(40)
      });
    }

    const found = await coordinator.findExactDeployOperation({
      target_base: 'main',
      bead_id: 'UI-1',
      merged_sha: HEAD
    });

    expect(found).toEqual({
      operation_id: 'exact-origin',
      timeout_ms: 4321
    });
  });

  test('keeps a superseded exact origin for descendant success evidence', async () => {
    let requested_at = 0;
    const { store, coordinator } = coordinatorFor({
      storeNow: () => requested_at,
      gitRun: gitForTargetPolicy({
        config: `${CONFIG}\ntimeout_ms = 4321`
      })
    });
    for (const operation_id of ['origin', 'successor']) {
      requested_at += 1;
      store.ensureRepoOperation(root, {
        operation_id,
        repo_id: root,
        kind: 'deploy',
        subjects: [{ bead_id: 'UI-1', merged_sha: HEAD }],
        effective_base_sha: TARGET,
        target_base: 'main',
        script_path: 'repo-ops/script/deploy',
        script_mode: '100755',
        script_blob_sha: 'd'.repeat(40)
      });
    }
    const origin = store.snapshot(root).repo_operations.origin;
    store.settleRepoOperation(root, {
      operation_id: 'origin',
      attempt_id: origin.attempt_id,
      exit_code: 1,
      signal: null
    });
    const successor = store.snapshot(root).repo_operations.successor;
    store.startRepoOperation(root, {
      operation_id: 'successor',
      attempt_id: successor.attempt_id,
      process_identity: { pid: 2, pgid: 2, started_at: 1 },
      log_path: path.join(root, 'successor.log'),
      target_sha: TARGET
    });
    store.settleRepoOperation(root, {
      operation_id: 'successor',
      attempt_id: successor.attempt_id,
      exit_code: 0,
      signal: null
    });
    store.supersedeRepoOperation(root, {
      operation_id: 'origin',
      successor_id: 'successor'
    });

    const found = await coordinator.findExactDeployOperation({
      target_base: 'main',
      bead_id: 'UI-1',
      merged_sha: HEAD
    });
    const evidence = await coordinator.deploymentEvidence(
      /** @type {any} */ (found).operation_id,
      { target_base: 'main', merged_sha: HEAD }
    );

    expect(found).toEqual({ operation_id: 'origin', timeout_ms: 4321 });
    expect(evidence).toEqual({
      state: 'succeeded',
      operation_id: 'successor',
      covered_operation_id: 'origin'
    });
  });

  test.each([
    [
      'missing pinned config',
      async (/** @type {string[]} */ args) =>
        args[0] === 'ls-tree'
          ? { code: 0, stdout: '', stderr: '' }
          : { code: 128, stdout: '', stderr: 'missing' }
    ],
    [
      'mismatched script identity',
      gitForTargetPolicy({ script_blob_sha: 'e'.repeat(40) })
    ],
    [
      'invalid pinned timeout',
      gitForTargetPolicy({ config: `${CONFIG}\ntimeout_ms = 0` })
    ]
  ])(
    'fails closed for %s during exact deploy lookup',
    async (_label, gitRun) => {
      const { store, coordinator } = coordinatorFor({ gitRun });
      store.ensureRepoOperation(root, {
        operation_id: 'origin',
        repo_id: root,
        kind: 'deploy',
        subjects: [{ bead_id: 'UI-1', merged_sha: HEAD }],
        effective_base_sha: TARGET,
        target_base: 'main',
        script_path: 'repo-ops/script/deploy',
        script_mode: '100755',
        script_blob_sha: 'd'.repeat(40)
      });

      const found = await coordinator.findExactDeployOperation({
        target_base: 'main',
        bead_id: 'UI-1',
        merged_sha: HEAD
      });

      expect(found).toEqual({
        operation_id: 'origin',
        code: 'repo_operation_timeout_unresolved'
      });
    }
  );

  // The deploy-only declaration every caller must be able to tell apart from a
  // declared `[verify]`: `null` here is what lets the cleanup skip the verify
  // stage instead of demanding a verify candidate it can never build.
  test('reports a deploy-only base as present with no verify script', async () => {
    const { coordinator } = coordinatorFor({ gitRun: gitForTargetPolicy() });

    const result = await coordinator.hasConfig(TARGET);

    expect(result).toEqual({
      ok: true,
      present: true,
      verify_script_path: null,
      verify_timeout_ms: null,
      verify_opted_out: false,
      deploy_opted_out: false
    });
  });

  test('keeps the latest-started hasConfig display after out-of-order completion', async () => {
    /** @type {(value?: void) => void} */
    let release = () => {};
    const blocked = new Promise((resolve) => {
      release = resolve;
    });
    const baseGit = gitForVerify({ verify: true });
    let first_call = true;
    const gitRun = vi.fn(async (args) => {
      if (first_call) {
        first_call = false;
        await blocked;
      }
      return baseGit(args);
    });
    const { coordinator } = coordinatorFor({ gitRun });
    /** @type {string[]} */
    const seen = [];
    onQueueChanged((workspace) => seen.push(workspace));

    const older = coordinator.hasConfig(BASE, { current_target_base: true });
    const newer = coordinator.hasConfig(HEAD, { current_target_base: true });
    await newer;
    release();
    await older;

    expect(repoOpsDisplayFor(root).base_sha).toBe(HEAD);
    expect(seen).toEqual([root]);
  });

  test('keeps an invalid current-base display through historical and effective lookups', async () => {
    const gitRun = vi.fn(async (args) => {
      const revision = String(args[1]).split(':')[0];
      if (args[0] === 'show' && revision === HEAD) {
        return { code: 0, stdout: '[verify', stderr: '' };
      }
      return { code: args[0] === 'ls-tree' ? 0 : 128, stdout: '', stderr: '' };
    });
    const { coordinator } = coordinatorFor({
      gitRun,
      verifyCheckout: { materialize: vi.fn() }
    });

    await coordinator.hasConfig(HEAD, { current_target_base: true });
    await coordinator.hasConfig(BASE);
    await coordinator.ensureVerify(verifyCandidate());

    expect(repoOpsDisplayFor(root)).toMatchObject({
      status: 'error',
      base_sha: HEAD,
      error_code: 'repo_ops_config_invalid'
    });
  });

  test('creates no operation when verify is absent', async () => {
    const start = vi.fn();
    const { store, coordinator } = coordinatorFor({
      gitRun: gitForVerify(),
      runner: {
        start,
        readMarker: () => null,
        readLaunchMarker: () => null,
        processController: { probe: () => ({ state: 'owned' }) }
      },
      verifyCheckout: { materialize: vi.fn() }
    });

    const result = await coordinator.ensureVerify(verifyCandidate());

    expect(result).toEqual({ ok: true, inert: true });
    expect(start).not.toHaveBeenCalled();
    expect(store.snapshot(root).repo_operations).toEqual({});
  });

  test('rejects a verify candidate bound to another repository', async () => {
    const materialize = vi.fn();
    const { store, coordinator } = coordinatorFor({
      gitRun: gitForVerify({ verify: true }),
      verifyCheckout: { materialize }
    });

    const result = await coordinator.ensureVerify(
      verifyCandidate({ repo: path.join(root, 'foreign') })
    );

    expect(result).toMatchObject({
      ok: false,
      code: 'verify_candidate_mismatch'
    });
    expect(materialize).not.toHaveBeenCalled();
    expect(store.snapshot(root).repo_operations).toEqual({});
  });

  test.each([
    ['origin', { origin: 'upstream' }],
    ['target base', { target_base: 'develop' }],
    ['base SHA', { base_sha: 'not-a-sha' }],
    ['head SHA', { head_sha: 'not-a-sha' }],
    ['script path', { script_path: 'repo-ops/script/other' }]
  ])('rejects a verify candidate with mismatched %s', async (_axis, patch) => {
    const materialize = vi.fn();
    const { store, coordinator } = coordinatorFor({
      gitRun: gitForVerify({ verify: true }),
      verifyCheckout: { materialize }
    });

    const result = await coordinator.ensureVerify(verifyCandidate(patch));

    expect(result).toMatchObject({
      ok: false,
      code: 'verify_candidate_mismatch'
    });
    expect(materialize).not.toHaveBeenCalled();
    expect(store.snapshot(root).repo_operations).toEqual({});
  });

  test('prerecords candidate tree and script identity before one spawn', async () => {
    /** @type {string[]} */
    const calls = [];
    const runner = {
      start: vi.fn(async () => {
        calls.push('spawn');
        return {
          ok: true,
          process_identity: { pid: 1, pgid: 1, started_at: 1 },
          log_path: path.join(root, 'verify.log')
        };
      }),
      readMarker: () => null,
      readLaunchMarker: () => null,
      processController: { probe: () => ({ state: 'owned' }) }
    };
    const { store, coordinator } = coordinatorFor({
      gitRun: gitForVerify({ verify: true }),
      runner,
      verifyCheckout: {
        materialize: vi.fn(async () => {
          const operations = Object.values(
            store.snapshot(root).repo_operations
          );
          calls.push(operations.length === 0 ? 'materialize' : 'bad-prerecord');
          return { ok: true, path: root, tree_sha: TREE };
        }),
        verify: vi.fn(async () => ({ ok: true })),
        cleanup: vi.fn(async () => {})
      }
    });

    const result = await coordinator.ensureVerify(verifyCandidate());

    expect(result).toMatchObject({
      ok: true,
      operation_id: expect.any(String)
    });
    expect(calls).toEqual(['materialize', 'spawn']);
    expect(runner.start).toHaveBeenCalledTimes(1);
    expect(
      store.snapshot(root).repo_operations[result.operation_id]
    ).toMatchObject({
      kind: 'verify',
      effective_base_sha: BASE,
      target_tree: TREE,
      script_mode: '100755',
      script_blob_sha: '5'.repeat(40),
      state: 'running'
    });
  });

  test('adopts one deterministic verify operation across concurrent callers', async () => {
    const runner = {
      start: vi.fn(async () => ({
        ok: true,
        process_identity: { pid: 1, pgid: 1, started_at: 1 },
        log_path: path.join(root, 'verify.log')
      })),
      readMarker: () => null,
      readLaunchMarker: () => null,
      processController: { probe: () => ({ state: 'owned' }) }
    };
    const { coordinator } = coordinatorFor({
      gitRun: gitForVerify({ verify: true }),
      runner,
      verifyCheckout: {
        materialize: vi.fn(async () => ({
          ok: true,
          path: root,
          tree_sha: TREE
        })),
        verify: vi.fn(async () => ({ ok: true })),
        cleanup: vi.fn(async () => {})
      }
    });

    const [poller_result, click_result] = await Promise.all([
      coordinator.ensureVerify(verifyCandidate()),
      coordinator.ensureVerify(verifyCandidate())
    ]);

    expect(poller_result).toMatchObject({ ok: true });
    expect(click_result).toMatchObject({ ok: true });
    expect(poller_result.operation_id).toBe(click_result.operation_id);
    expect(runner.start).toHaveBeenCalledTimes(1);
  });

  test('binds a same-tree head advance to an adopted verify operation', async () => {
    /** @type {{ exit_code: number, signal: null }|null} */
    let marker = null;
    const runner = {
      start: vi.fn(async () => ({
        ok: true,
        process_identity: { pid: 1, pgid: 1, started_at: 1 },
        log_path: path.join(root, 'verify.log')
      })),
      readMarker: () => marker,
      readLaunchMarker: () => null,
      processController: { probe: () => ({ state: 'owned' }) }
    };
    const { store, coordinator } = coordinatorFor({
      gitRun: gitForVerify({ verify: true }),
      runner,
      verifyCheckout: {
        materialize: vi.fn(async () => ({
          ok: true,
          path: root,
          tree_sha: TREE
        })),
        verify: vi.fn(async () => ({ ok: true })),
        cleanup: vi.fn(async () => {})
      }
    });
    const initial = await coordinator.ensureVerify(verifyCandidate());

    const adopted = await coordinator.ensureVerify(
      verifyCandidate({ head_sha: ADVANCED_HEAD })
    );
    marker = { exit_code: 0, signal: null };
    await coordinator.reconcile(root);

    expect(adopted).toMatchObject({
      ok: true,
      adopted: true,
      operation_id: initial.operation_id
    });
    expect(
      store.snapshot(root).repo_operations[initial.operation_id]
        .verify_head_shas
    ).toEqual([HEAD, ADVANCED_HEAD]);
    expect(coordinator.verifyReceipt(initial.operation_id, HEAD)).toMatchObject(
      { state: 'succeeded', head_sha: HEAD }
    );
    expect(
      await coordinator.waitForTerminal(initial.operation_id, {
        head_sha: ADVANCED_HEAD,
        timeout_ms: 0
      })
    ).toMatchObject({ state: 'succeeded', head_sha: ADVANCED_HEAD });
    expect(
      coordinator.verifyReceipt(initial.operation_id, '9'.repeat(40))
    ).toBeNull();
    expect(
      await coordinator.waitForTerminal(initial.operation_id, {
        head_sha: '9'.repeat(40),
        timeout_ms: 0
      })
    ).toBeNull();
    expect(runner.start).toHaveBeenCalledTimes(1);
  });

  test('inherits an exact candidate receipt and runs a different final tree once', async () => {
    /** @type {{ exit_code: number, signal: null }|null} */
    let marker = null;
    let tree_sha = TREE;
    const runner = {
      start: vi.fn(async () => ({
        ok: true,
        process_identity: { pid: 1, pgid: 1, started_at: 1 },
        log_path: path.join(root, 'verify.log')
      })),
      readMarker: () => marker,
      readLaunchMarker: () => null,
      processController: { probe: () => ({ state: 'owned' }) }
    };
    const verifyCheckout = {
      materialize: vi.fn(async () => ({
        ok: true,
        path: root,
        tree_sha
      })),
      verify: vi.fn(async () => ({ ok: true })),
      cleanup: vi.fn(async () => {})
    };
    const { coordinator } = coordinatorFor({
      gitRun: gitForVerify({ verify: true }),
      runner,
      verifyCheckout
    });
    const initial = await coordinator.ensureVerify(verifyCandidate());
    marker = { exit_code: 0, signal: null };
    await coordinator.reconcile(root);
    marker = null;

    const inherited = await coordinator.ensureVerify(
      verifyCandidate({
        final_sha: FINAL,
        receipt_operation_id: initial.operation_id
      })
    );
    tree_sha = FINAL_TREE;
    const rerun = await coordinator.ensureVerify(
      verifyCandidate({
        final_sha: FINAL,
        receipt_operation_id: initial.operation_id
      })
    );

    expect(inherited).toMatchObject({
      ok: true,
      inherited: true,
      operation_id: initial.operation_id
    });
    expect(rerun).toMatchObject({
      ok: true,
      operation_id: expect.not.stringMatching(initial.operation_id)
    });
    expect(runner.start).toHaveBeenCalledTimes(2);
  });

  test('observes cancellation during a descendant deployment evidence check', async () => {
    const { store, coordinator } = coordinatorFor({
      gitRun: async () => {
        await coordinator.cancel('waiting', store.snapshot(root).revision);
        return { code: 0, stdout: '', stderr: '' };
      }
    });
    for (const operation_id of ['waiting', 'later']) {
      store.ensureRepoOperation(root, {
        operation_id,
        repo_id: root,
        kind: 'deploy',
        subjects: [{ bead_id: 'UI-1', merged_sha: HEAD }],
        effective_base_sha: BASE,
        target_base: 'main',
        script_mode: '100755',
        script_blob_sha: '5'.repeat(40)
      });
    }
    store.settleRepoOperation(root, {
      operation_id: 'later',
      attempt_id: store.snapshot(root).repo_operations.later.attempt_id,
      exit_code: 0,
      signal: null,
      target_sha: TARGET
    });

    const evidence = await coordinator.deploymentEvidence('waiting', {
      target_base: 'main',
      merged_sha: HEAD
    });

    expect(evidence).toMatchObject({
      state: 'failed',
      code: 'repo_operation_cancelled'
    });
  });

  test('lets a successful descendant cover an earlier failed deploy', async () => {
    const { store, coordinator } = coordinatorFor({
      gitRun: vi.fn(async (args) => ({
        code: args[0] === 'merge-base' ? 0 : 1,
        stdout: '',
        stderr: ''
      }))
    });
    for (const operation_id of ['failed-deploy', 'later-deploy']) {
      store.ensureRepoOperation(root, {
        operation_id,
        repo_id: root,
        kind: 'deploy',
        subjects: [{ bead_id: 'UI-1', merged_sha: HEAD }],
        effective_base_sha: BASE,
        target_base: 'main',
        script_mode: '100755',
        script_blob_sha: '5'.repeat(40)
      });
    }
    const failed = store.snapshot(root).repo_operations['failed-deploy'];
    store.settleRepoOperation(root, {
      operation_id: 'failed-deploy',
      attempt_id: failed.attempt_id,
      exit_code: 1,
      signal: null
    });
    const later = store.snapshot(root).repo_operations['later-deploy'];
    store.startRepoOperation(root, {
      operation_id: 'later-deploy',
      attempt_id: later.attempt_id,
      process_identity: { pid: 1, pgid: 1, started_at: 1 },
      log_path: path.join(root, 'later.log'),
      target_sha: TARGET
    });
    store.settleRepoOperation(root, {
      operation_id: 'later-deploy',
      attempt_id: later.attempt_id,
      exit_code: 0,
      signal: null
    });

    const evidence = await coordinator.deploymentEvidence('failed-deploy', {
      target_base: 'main',
      merged_sha: HEAD
    });

    expect(evidence).toEqual({
      state: 'succeeded',
      operation_id: 'later-deploy',
      covered_operation_id: 'failed-deploy'
    });
  });

  /** @param {Record<string,boolean|'error'>} [ancestry] */
  function linkedDeploys(ancestry = {}) {
    const made = coordinatorFor({ gitRun: gitWithAncestry(ancestry) });
    const { store } = made;
    const subject = {
      bead_id: 'UI-1',
      merged_sha: HEAD,
      target_base: 'main',
      covering_operation_id: 'linked',
      proven_only: true
    };
    for (const [operation_id, target_sha, exit_code] of /** @type {const} */ ([
      ['first', ADVANCED_HEAD, 0],
      ['failure', HEAD, 1],
      ['tip', HEAD, 1],
      ['linked', TARGET, 0]
    ])) {
      const { queue } = store.ensureRepoOperation(root, {
        operation_id,
        repo_id: root,
        kind: 'deploy',
        target_sha,
        subjects: [{ bead_id: 'UI-1', merged_sha: HEAD }],
        effective_base_sha: BASE,
        target_base: 'main',
        script_mode: '100755',
        script_blob_sha: '5'.repeat(40),
        ...(operation_id === 'tip' ? { retry_of: 'failure' } : {})
      });
      store.settleRepoOperation(root, {
        operation_id,
        attempt_id: queue.repo_operations[operation_id].attempt_id,
        exit_code,
        signal: null
      });
    }
    store.supersedeRepoOperation(root, {
      operation_id: 'failure',
      successor_id: 'tip'
    });
    store.supersedeRepoOperation(root, {
      operation_id: 'tip',
      successor_id: 'linked'
    });
    return { ...made, subject };
  }

  test('reads only the linked success at the failed retry tip', async () => {
    const { coordinator, subject } = linkedDeploys();

    const evidence = await coordinator.deploymentEvidence('failure', subject);

    expect(evidence).toMatchObject({
      state: 'succeeded',
      operation_id: 'linked',
      covered_operation_id: 'tip'
    });
  });

  test.each([
    [
      'wrong commit',
      'failure',
      { subjects: [{ bead_id: 'UI-1', merged_sha: BASE }] }
    ],
    ['wrong branch', 'linked', { target_base: 'release' }],
    ['different repo', 'linked', { repo_id: 'other' }],
    [
      'partial PR only',
      'tip',
      {
        superseded_by: null,
        subject_coverage: { 'UI-1': { operation_id: 'linked' } }
      }
    ],
    ['patched success', 'linked', { patched: { request_id: 'forced', at: 1 } }],
    ['forced skip', 'linked', { forced: { action: 'skip' } }],
    ['cancelled', 'linked', { state: 'cancelled' }],
    ['held', 'linked', { execution_hold: 'deployment_unconfirmed' }],
    ['dismissed', 'tip', { dismissed: { at: 1, by: 'person' } }],
    ['cycle', 'failure', { retry_of: 'tip' }],
    ['fork', 'first', { retry_of: 'failure' }],
    ['broken link', 'tip', { superseded_by: 'absent' }],
    ['own retry', 'linked', { retry_of: 'tip' }]
  ])('rejects a linked deployment with %s', async (_label, id, patch) => {
    const { coordinator, subject, store } = linkedDeploys();
    const snapshot = structuredClone(store.snapshot(root));
    Object.assign(snapshot.repo_operations[String(id)], patch);
    vi.spyOn(store, 'snapshot').mockReturnValue(snapshot);

    const evidence = await coordinator.deploymentEvidence('failure', subject);

    expect(evidence.state).not.toBe('succeeded');
  });

  test('keeps an unreadable linked ancestry unknown despite an earlier success', async () => {
    const { coordinator, subject } = linkedDeploys({
      [`${HEAD}->${TARGET}`]: 'error'
    });

    const reading = coordinator.deploymentEvidence('failure', subject);

    await expect(reading).rejects.toThrow(
      'repo_operation_ancestry_unobservable'
    );
  });

  test('uses a real manual execution when it covers the whole failure', async () => {
    const { coordinator, subject, store } = linkedDeploys();
    const snapshot = structuredClone(store.snapshot(root));
    Object.assign(snapshot.repo_operations.linked, {
      source: 'manual',
      manual_request: 'requested',
      log_path: 'deploy.log',
      started_at: 100,
      finished_at: 200,
      exit_code: 0
    });
    vi.spyOn(store, 'snapshot').mockReturnValue(snapshot);

    const evidence = await coordinator.deploymentEvidence('failure', subject);

    expect(evidence).toMatchObject({
      state: 'succeeded',
      operation_id: 'linked'
    });
  });

  test('returns the terminal deploy failure log path', async () => {
    const { store, coordinator } = coordinatorFor({
      gitRun: vi.fn(async () => ({ code: 1, stdout: '', stderr: '' }))
    });
    store.ensureRepoOperation(root, {
      operation_id: 'failed-deploy',
      repo_id: root,
      kind: 'deploy',
      subjects: [{ bead_id: 'UI-1', merged_sha: HEAD }],
      effective_base_sha: BASE,
      target_base: 'main',
      script_path: 'repo-ops/script/deploy',
      script_mode: '100755',
      script_blob_sha: '5'.repeat(40)
    });
    const operation = store.snapshot(root).repo_operations['failed-deploy'];
    store.startRepoOperation(root, {
      operation_id: 'failed-deploy',
      attempt_id: operation.attempt_id,
      process_identity: { pid: 1, pgid: 1, started_at: 1 },
      log_path: path.join(root, 'failed.log'),
      target_sha: TARGET
    });
    store.settleRepoOperation(root, {
      operation_id: 'failed-deploy',
      attempt_id: operation.attempt_id,
      exit_code: 2,
      signal: null
    });

    const evidence = await coordinator.deploymentEvidence('failed-deploy', {
      target_base: 'main',
      merged_sha: HEAD
    });

    expect(evidence).toMatchObject({
      state: 'failed',
      code: 'runner_failed',
      log_path: path.join(root, 'failed.log')
    });
  });

  test('proves a coalesced subject from its own request when the retry names only the other subject', async () => {
    const { store, coordinator } = coordinatorFor({
      gitRun: gitWithAncestry({ [`${HEAD}->${TARGET}`]: true })
    });
    const subject = { bead_id: 'UI-1', merged_sha: HEAD };
    const other = { bead_id: 'UI-2', merged_sha: TARGET };
    for (const operation_id of ['request', 'successor']) {
      const retry = operation_id === 'successor';
      store.ensureRepoOperation(root, {
        operation_id,
        kind: 'deploy',
        repo_id: root,
        target_base: 'main',
        target_sha: TARGET,
        effective_base_sha: TARGET,
        script_mode: '100755',
        script_blob_sha: 'd'.repeat(40),
        subjects: retry ? [other] : [subject, other],
        ...(retry ? { retry_of: 'request' } : {})
      });
      const operation = store.snapshot(root).repo_operations[operation_id];
      store.settleRepoOperation(root, {
        operation_id,
        attempt_id: operation.attempt_id,
        exit_code: retry ? 0 : 1,
        signal: null
      });
    }

    const binding = { ...subject, target_base: 'main' };
    const operation_id = coordinator.findDeployForSubject(binding, true);

    expect(operation_id).toBe('request');
    expect(
      await coordinator.deploymentEvidence(operation_id ?? '', binding)
    ).toMatchObject({
      state: 'succeeded',
      operation_id: 'successor'
    });
  });

  test('supersedes an ancestor failed deploy when a descendant succeeds', async () => {
    const runner = {
      start: () => ({ ok: false, code: 'unused' }),
      readMarker: () => ({ exit_code: 0, signal: null }),
      readLaunchMarker: () => null,
      processController: { probe: () => ({ state: 'owned' }) }
    };
    const { store, coordinator } = coordinatorFor({
      runner,
      gitRun: vi.fn(async (args) => ({
        code: args[0] === 'merge-base' ? 0 : 1,
        stdout: '',
        stderr: ''
      }))
    });
    for (const operation_id of ['failed-deploy', 'descendant-deploy']) {
      store.ensureRepoOperation(root, {
        operation_id,
        repo_id: root,
        kind: 'deploy',
        subjects: [{ bead_id: 'UI-1', merged_sha: HEAD }],
        effective_base_sha: BASE,
        target_base: 'main',
        script_mode: '100755',
        script_blob_sha: '5'.repeat(40)
      });
    }
    const failed = store.snapshot(root).repo_operations['failed-deploy'];
    store.startRepoOperation(root, {
      operation_id: 'failed-deploy',
      attempt_id: failed.attempt_id,
      process_identity: { pid: 1, pgid: 1, started_at: 1 },
      log_path: path.join(root, 'failed.log'),
      target_sha: HEAD
    });
    store.settleRepoOperation(root, {
      operation_id: 'failed-deploy',
      attempt_id: failed.attempt_id,
      exit_code: 1,
      signal: null
    });
    const descendant =
      store.snapshot(root).repo_operations['descendant-deploy'];
    store.startRepoOperation(root, {
      operation_id: 'descendant-deploy',
      attempt_id: descendant.attempt_id,
      process_identity: { pid: 2, pgid: 2, started_at: 1 },
      log_path: path.join(root, 'descendant.log'),
      target_sha: TARGET
    });

    await coordinator.reconcile(root);

    expect(
      store.snapshot(root).repo_operations['failed-deploy'].superseded_by
    ).toBe('descendant-deploy');
  });

  /**
   * Two stored verify rows for one PR line: `failed-verify` on HEAD and a
   * second row on ADVANCED_HEAD. The fake git answers ancestry only for
   * HEAD → ADVANCED_HEAD.
   *
   * @param {ReturnType<typeof coordinatorFor>['store']} store
   */
  function seedVerifyRows(store) {
    for (const [operation_id, head_sha] of [
      ['failed-verify', HEAD],
      ['descendant-verify', ADVANCED_HEAD]
    ]) {
      store.ensureRepoOperation(root, {
        operation_id,
        repo_id: root,
        kind: 'verify',
        subjects: [{ bead_id: 'UI-1', merged_sha: head_sha }],
        effective_base_sha: BASE,
        target_base: 'main',
        target_tree: operation_id === 'failed-verify' ? TREE : FINAL_TREE,
        verify_head_sha: head_sha,
        deploy_worktree: path.join(root, operation_id),
        script_path: 'repo-ops/script/verify',
        script_mode: '100755',
        script_blob_sha: '5'.repeat(40)
      });
    }
    const failed = store.snapshot(root).repo_operations['failed-verify'];
    store.startRepoOperation(root, {
      operation_id: 'failed-verify',
      attempt_id: failed.attempt_id,
      process_identity: { pid: 1, pgid: 1, started_at: 1 },
      log_path: path.join(root, 'failed.log')
    });
    store.settleRepoOperation(root, {
      operation_id: 'failed-verify',
      attempt_id: failed.attempt_id,
      exit_code: 1,
      signal: null
    });
  }

  /** @param {string[]} ancestors - Head SHAs the fake git treats as ancestors of ADVANCED_HEAD. */
  function gitForVerifyAncestry(ancestors) {
    return vi.fn(async (/** @type {string[]} */ args) => ({
      code:
        args[0] === 'merge-base' &&
        ancestors.includes(String(args[2])) &&
        args[3] === ADVANCED_HEAD
          ? 0
          : 1,
      stdout: '',
      stderr: ''
    }));
  }

  test('supersedes an ancestor failed verify when a descendant head verifies green', async () => {
    const runner = {
      start: () => ({ ok: false, code: 'unused' }),
      readMarker: () => ({ exit_code: 0, signal: null }),
      readLaunchMarker: () => null,
      processController: { probe: () => ({ state: 'owned' }) }
    };
    const { store, coordinator } = coordinatorFor({
      runner,
      gitRun: gitForVerifyAncestry([HEAD]),
      verifyCheckout: {
        materialize: vi.fn(async () => ({
          ok: true,
          path: root,
          tree_sha: TREE
        })),
        verify: vi.fn(async () => ({ ok: true })),
        cleanup: vi.fn(async () => {})
      }
    });
    seedVerifyRows(store);
    const descendant =
      store.snapshot(root).repo_operations['descendant-verify'];
    store.startRepoOperation(root, {
      operation_id: 'descendant-verify',
      attempt_id: descendant.attempt_id,
      process_identity: { pid: 2, pgid: 2, started_at: 1 },
      log_path: path.join(root, 'descendant.log')
    });

    await coordinator.reconcile(root);

    const operations = store.snapshot(root).repo_operations;
    expect(operations['descendant-verify'].state).toBe('succeeded');
    expect(operations['failed-verify'].superseded_by).toBe('descendant-verify');
  });

  test('covers a stored failed verify against an existing success on first reconcile', async () => {
    const { store, coordinator } = coordinatorFor({
      gitRun: gitForVerifyAncestry([HEAD])
    });
    seedVerifyRows(store);
    const descendant =
      store.snapshot(root).repo_operations['descendant-verify'];
    store.startRepoOperation(root, {
      operation_id: 'descendant-verify',
      attempt_id: descendant.attempt_id,
      process_identity: { pid: 2, pgid: 2, started_at: 1 },
      log_path: path.join(root, 'descendant.log')
    });
    store.settleRepoOperation(root, {
      operation_id: 'descendant-verify',
      attempt_id: descendant.attempt_id,
      exit_code: 0,
      signal: null
    });
    expect(
      store.snapshot(root).repo_operations['failed-verify'].superseded_by
    ).toBeNull();

    await coordinator.reconcile(root);

    expect(
      store.snapshot(root).repo_operations['failed-verify'].superseded_by
    ).toBe('descendant-verify');
  });

  test('keeps a failed verify whose head is not an ancestor of the green head', async () => {
    const git = gitForVerifyAncestry([]);
    const { store, coordinator } = coordinatorFor({ gitRun: git });
    seedVerifyRows(store);
    const descendant =
      store.snapshot(root).repo_operations['descendant-verify'];
    store.startRepoOperation(root, {
      operation_id: 'descendant-verify',
      attempt_id: descendant.attempt_id,
      process_identity: { pid: 2, pgid: 2, started_at: 1 },
      log_path: path.join(root, 'descendant.log')
    });
    store.settleRepoOperation(root, {
      operation_id: 'descendant-verify',
      attempt_id: descendant.attempt_id,
      exit_code: 0,
      signal: null
    });

    await coordinator.reconcile(root);
    await coordinator.reconcile(root);

    expect(
      store.snapshot(root).repo_operations['failed-verify'].superseded_by
    ).toBeNull();
    expect(
      git.mock.calls.filter((call) => call[0][0] === 'merge-base')
    ).toHaveLength(1);
  });

  test('supersedes a failed deploy without a target sha when its subjects are carried', async () => {
    const runner = {
      start: () => ({ ok: false, code: 'unused' }),
      readMarker: () => ({ exit_code: 0, signal: null }),
      readLaunchMarker: () => null,
      processController: { probe: () => ({ state: 'owned' }) }
    };
    const { store, coordinator } = coordinatorFor({
      runner,
      gitRun: vi.fn(async (args) => ({
        code: args[0] === 'merge-base' ? 0 : 1,
        stdout: '',
        stderr: ''
      }))
    });
    for (const operation_id of ['failed-deploy', 'descendant-deploy']) {
      store.ensureRepoOperation(root, {
        operation_id,
        repo_id: root,
        kind: 'deploy',
        subjects: [{ bead_id: 'UI-1', merged_sha: HEAD }],
        effective_base_sha: operation_id === 'failed-deploy' ? HEAD : BASE,
        target_base: 'main',
        script_mode: '100755',
        script_blob_sha: '5'.repeat(40)
      });
    }
    const failed = store.snapshot(root).repo_operations['failed-deploy'];
    store.settleRepoOperation(root, {
      operation_id: 'failed-deploy',
      attempt_id: failed.attempt_id,
      exit_code: 1,
      signal: null
    });
    const descendant =
      store.snapshot(root).repo_operations['descendant-deploy'];
    store.startRepoOperation(root, {
      operation_id: 'descendant-deploy',
      attempt_id: descendant.attempt_id,
      process_identity: { pid: 2, pgid: 2, started_at: 1 },
      log_path: path.join(root, 'descendant.log'),
      target_sha: TARGET
    });

    await coordinator.reconcile(root);

    expect(
      store.snapshot(root).repo_operations['failed-deploy'].superseded_by
    ).toBe('descendant-deploy');
  });

  test('refuses to supersede a pre-bind failure a success only precedes', async () => {
    const runner = {
      start: () => ({ ok: false, code: 'unused' }),
      readMarker: () => ({ exit_code: 0, signal: null }),
      readLaunchMarker: () => null,
      processController: { probe: () => ({ state: 'owned' }) }
    };
    const { store, coordinator } = coordinatorFor({
      runner,
      gitRun: vi.fn(async (/** @type {string[]} */ args) => ({
        // Only a commit contains itself: the deployed base does not carry the
        // merge the failed record existed to deploy.
        code: args[0] === 'merge-base' && args[2] === args[3] ? 0 : 1,
        stdout: '',
        stderr: ''
      }))
    });
    for (const operation_id of ['failed-deploy', 'base-deploy']) {
      store.ensureRepoOperation(root, {
        operation_id,
        repo_id: root,
        kind: 'deploy',
        subjects: [
          {
            bead_id: 'UI-1',
            merged_sha: operation_id === 'failed-deploy' ? FINAL : HEAD
          }
        ],
        effective_base_sha: HEAD,
        target_base: 'main',
        script_mode: '100755',
        script_blob_sha: '5'.repeat(40)
      });
    }
    const failed = store.snapshot(root).repo_operations['failed-deploy'];
    store.settleRepoOperation(root, {
      operation_id: 'failed-deploy',
      attempt_id: failed.attempt_id,
      exit_code: 1,
      signal: null
    });
    const base = store.snapshot(root).repo_operations['base-deploy'];
    store.startRepoOperation(root, {
      operation_id: 'base-deploy',
      attempt_id: base.attempt_id,
      process_identity: { pid: 2, pgid: 2, started_at: 1 },
      log_path: path.join(root, 'base.log'),
      target_sha: HEAD
    });

    await coordinator.reconcile(root);

    expect(
      store.snapshot(root).repo_operations['failed-deploy'].superseded_by
    ).toBe(null);
  });

  test('keeps a late runner failure pending without changing covered rows', async () => {
    const runner = {
      start: () => ({ ok: false, code: 'unused' }),
      readMarker: () => ({ exit_code: 2, signal: null }),
      readLaunchMarker: () => null,
      processController: { probe: () => ({ state: 'owned' }) }
    };
    const { store, coordinator } = coordinatorFor({
      runner,
      gitRun: vi.fn(async (args) => ({
        code: args[0] === 'merge-base' ? 0 : 1,
        stdout: '',
        stderr: ''
      }))
    });
    for (const operation_id of [
      'descendant-deploy',
      'late-failed',
      'covered-deploy'
    ]) {
      store.ensureRepoOperation(root, {
        operation_id,
        repo_id: root,
        kind: 'deploy',
        subjects: [{ bead_id: 'UI-1', merged_sha: HEAD }],
        effective_base_sha: BASE,
        target_base: 'main',
        script_mode: '100755',
        script_blob_sha: '5'.repeat(40)
      });
      const operation = store.snapshot(root).repo_operations[operation_id];
      store.startRepoOperation(root, {
        operation_id,
        attempt_id: operation.attempt_id,
        process_identity: { pid: 1, pgid: 1, started_at: 1 },
        log_path: path.join(root, `${operation_id}.log`),
        target_sha: operation_id === 'descendant-deploy' ? TARGET : HEAD
      });
    }
    const descendant =
      store.snapshot(root).repo_operations['descendant-deploy'];
    store.settleRepoOperation(root, {
      operation_id: 'descendant-deploy',
      attempt_id: descendant.attempt_id,
      exit_code: 0,
      signal: null
    });
    for (const operation_id of ['covered-deploy']) {
      const operation = store.snapshot(root).repo_operations[operation_id];
      store.settleRepoOperation(root, {
        operation_id,
        attempt_id: operation.attempt_id,
        exit_code: 1,
        signal: null
      });
    }
    store.supersedeRepoOperation(root, {
      operation_id: 'covered-deploy',
      successor_id: 'original-successor'
    });

    await coordinator.reconcile(root);

    const operations = store.snapshot(root).repo_operations;
    expect(operations['late-failed']).toMatchObject({
      state: 'retry_pending',
      superseded_by: null
    });
    expect(operations['covered-deploy'].superseded_by).toBe(
      'original-successor'
    );
  });

  test('coalesces uncovered subjects into one queued deploy target', async () => {
    const gitRun = vi.fn(async (args) => {
      if (args[0] === 'merge-base') {
        return { code: 0, stdout: '', stderr: '' };
      }
      if (args[0] === 'show') {
        return { code: 0, stdout: CONFIG, stderr: '' };
      }
      if (args[0] === 'ls-tree') {
        const entry =
          args.at(-1) === 'repo-ops/config.toml'
            ? `100644 blob ${'c'.repeat(40)}\trepo-ops/config.toml`
            : `100755 blob ${'d'.repeat(40)}\trepo-ops/script/deploy`;
        return { code: 0, stdout: entry, stderr: '' };
      }
      return { code: 1, stdout: '', stderr: 'unexpected' };
    });
    const { store, coordinator } = coordinatorFor({ gitRun });
    store.ensureRepoOperation(root, {
      operation_id: 'previous',
      repo_id: root,
      kind: 'deploy',
      subjects: [{ bead_id: 'UI-old', merged_sha: APPROVED }],
      effective_base_sha: APPROVED,
      target_base: 'main',
      script_mode: '100755',
      script_blob_sha: 'd'.repeat(40)
    });
    const previous = store.snapshot(root).repo_operations.previous;
    store.startRepoOperation(root, {
      operation_id: 'previous',
      attempt_id: previous.attempt_id,
      process_identity: { pid: 1, pgid: 1, started_at: 1 },
      log_path: path.join(root, 'previous.log'),
      target_sha: APPROVED
    });
    store.settleRepoOperation(root, {
      operation_id: 'previous',
      attempt_id: previous.attempt_id,
      exit_code: 0,
      signal: null
    });
    store.ensureRepoOperation(root, {
      operation_id: 'blocker',
      repo_id: root,
      kind: 'deploy',
      subjects: [{ bead_id: 'UI-blocker', merged_sha: APPROVED }],
      effective_base_sha: APPROVED,
      target_base: 'other',
      script_mode: '100755',
      script_blob_sha: 'd'.repeat(40)
    });
    const blocker = store.snapshot(root).repo_operations.blocker;
    store.startRepoOperation(root, {
      operation_id: 'blocker',
      attempt_id: blocker.attempt_id,
      process_identity: { pid: 2, pgid: 2, started_at: 1 },
      log_path: path.join(root, 'blocker.log'),
      target_sha: APPROVED
    });

    const first = await coordinator.ensureDeploy({
      target_base: 'main',
      subjects: [{ bead_id: 'UI-1', merged_sha: HEAD }]
    });
    const second = await coordinator.ensureDeploy({
      target_base: 'main',
      subjects: [{ bead_id: 'UI-2', merged_sha: FINAL }]
    });

    expect(first).toMatchObject({ queued: true, timeout_ms: 600_000 });
    expect(second).toMatchObject({ queued: true, timeout_ms: 600_000 });
    expect(second.operation_id).toBe(first.operation_id);
    expect(
      store.snapshot(root).repo_operations[first.operation_id].subjects
    ).toEqual([
      { bead_id: 'UI-1', merged_sha: HEAD },
      { bead_id: 'UI-2', merged_sha: FINAL }
    ]);
  });

  test.each([/** @type {const} */ ('verify'), /** @type {const} */ ('deploy')])(
    'reserves the complete deploy execution window behind a long %s',
    async (kind) => {
      let clock = 1000;
      let first_finished = false;
      let deploy_finished = false;
      const start = vi.fn(() => ({
        ok: true,
        process_identity: { pid: 2, pgid: 2, started_at: clock },
        log_path: path.join(root, 'deploy.log')
      }));
      const { store, coordinator } = coordinatorFor({
        now: () => clock,
        storeNow: () => clock,
        deployLock: async () => ({ ok: true, release: () => {} }),
        verifyCheckout: {
          verify: async () => ({ ok: true }),
          cleanup: async () => {}
        },
        runner: {
          start,
          readLaunchMarker: () => null,
          readMarker: (
            /** @type {string} */ _workspace,
            /** @type {string} */ operation_id
          ) =>
            (operation_id === 'first' ? first_finished : deploy_finished)
              ? {
                  attempt_id:
                    store.snapshot(root).repo_operations[operation_id]
                      .attempt_id,
                  exit_code: 0,
                  signal: null,
                  started_at:
                    operation_id === 'first' ? 1000 : 21 * 60_000 + 1000,
                  finished_at: clock
                }
              : null,
          processController: { probe: () => ({ state: 'owned' }) }
        }
      });
      store.ensureRepoOperation(root, {
        operation_id: 'first',
        kind,
        repo_id: root,
        target_base: 'other',
        target_sha: APPROVED,
        effective_base_sha: APPROVED,
        script_mode: '100755',
        script_blob_sha: 'd'.repeat(40),
        subjects: [{ bead_id: 'UI-first', merged_sha: APPROVED }]
      });
      const first = store.snapshot(root).repo_operations.first;
      store.startRepoOperation(root, {
        operation_id: 'first',
        attempt_id: first.attempt_id,
        log_path: path.join(root, 'first.log'),
        process_identity: { pid: 1, pgid: 1, started_at: clock }
      });
      const subject = {
        target_base: 'main',
        bead_id: 'UI-second',
        merged_sha: TARGET
      };
      const admitted = await coordinator.ensureDeploy({
        target_base: 'main',
        target_sha: TARGET,
        subjects: [subject],
        enqueue_only: true
      });
      clock += 21 * 60_000;

      await coordinator.reconcile(root);
      expect(start).not.toHaveBeenCalled();
      expect(
        await coordinator.deploymentEvidence(admitted.operation_id, subject)
      ).toMatchObject({ state: 'queued', started_at: null });
      first_finished = true;
      await coordinator.reconcile(root);
      clock += 6 * 60_000;
      deploy_finished = true;
      await coordinator.reconcile(root);

      expect(start).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ timeout_ms: 600_000 })
      );
      expect(
        await coordinator.deploymentEvidence(admitted.operation_id, subject)
      ).toMatchObject({ state: 'succeeded' });
    }
  );

  test('adopts a running deploy for the same synced target without another bind or spawn', async () => {
    const bindTarget = vi.fn(async () => ({ ok: true, target_sha: TARGET }));
    const start = vi.fn(() => ({
      ok: true,
      process_identity: { pid: 1, pgid: 1, started_at: 1 },
      log_path: path.join(root, 'operation.log')
    }));
    const gitRun = vi.fn(async (args) => {
      if (args[0] === 'merge-base') {
        if (args[2] === FINAL && args[3] === APPROVED) {
          return { code: 1, stdout: '', stderr: '' };
        }
        return { code: 0, stdout: '', stderr: '' };
      }
      if (args[0] === 'show') {
        return { code: 0, stdout: CONFIG, stderr: '' };
      }
      if (args[0] === 'ls-tree') {
        const entry =
          args.at(-1) === 'repo-ops/config.toml'
            ? `100644 blob ${'c'.repeat(40)}\trepo-ops/config.toml`
            : `100755 blob ${'d'.repeat(40)}\trepo-ops/script/deploy`;
        return { code: 0, stdout: entry, stderr: '' };
      }
      return { code: 1, stdout: '', stderr: 'unexpected' };
    });
    const { store, coordinator } = coordinatorFor({
      gitRun,
      runner: {
        start,
        readMarker: () => null,
        readLaunchMarker: () => null,
        processController: { probe: () => ({ state: 'owned' }) }
      },
      deployWorktree: {
        bindTarget,
        readState: async () => ({ ok: true, head: null, clean: true }),
        ensureAligned: async () => ({
          ok: true,
          path: path.join(root, '.worktrees', '.repo-ops-deploy'),
          target_sha: TARGET
        }),
        verifyCovered: async () => ({ ok: true })
      }
    });
    store.ensureRepoOperation(root, {
      operation_id: 'previous',
      repo_id: root,
      kind: 'deploy',
      subjects: [{ bead_id: 'UI-old', merged_sha: APPROVED }],
      effective_base_sha: APPROVED,
      target_base: 'main',
      script_mode: '100755',
      script_blob_sha: 'd'.repeat(40)
    });
    const previous = store.snapshot(root).repo_operations.previous;
    store.startRepoOperation(root, {
      operation_id: 'previous',
      attempt_id: previous.attempt_id,
      process_identity: { pid: 9, pgid: 9, started_at: 1 },
      log_path: path.join(root, 'previous.log'),
      target_sha: APPROVED
    });
    store.settleRepoOperation(root, {
      operation_id: 'previous',
      attempt_id: previous.attempt_id,
      exit_code: 0,
      signal: null
    });

    const first = await coordinator.ensureDeploy({
      target_base: 'main',
      target_sha: TARGET,
      subjects: [{ bead_id: 'UI-1', merged_sha: HEAD }]
    });
    const second = await coordinator.ensureDeploy({
      target_base: 'main',
      target_sha: TARGET,
      subjects: [{ bead_id: 'UI-2', merged_sha: FINAL }]
    });
    const waiting = await coordinator.deploymentEvidence(second.operation_id, {
      target_base: 'main',
      merged_sha: FINAL
    });

    expect(second).toMatchObject({
      ok: true,
      operation_id: first.operation_id,
      adopted: true,
      timeout_ms: 600_000
    });
    expect(waiting).toMatchObject({ state: 'running' });
    expect(bindTarget).toHaveBeenCalledOnce();
    expect(start).toHaveBeenCalledOnce();

    const operation = store.snapshot(root).repo_operations[first.operation_id];
    store.settleRepoOperation(root, {
      operation_id: first.operation_id,
      attempt_id: operation.attempt_id,
      exit_code: 0,
      signal: null
    });

    await expect(
      coordinator.deploymentEvidence(second.operation_id, {
        target_base: 'main',
        merged_sha: FINAL
      })
    ).resolves.toMatchObject({ state: 'succeeded' });
    expect(start).toHaveBeenCalledOnce();
  });

  test('returns fetch diagnostics from the initial bind', async () => {
    const { coordinator } = coordinatorFor({
      deployWorktree: {
        bindTarget: async () => ({
          ok: false,
          code: 'repo_ops_fetch_failed',
          fetch_failure: 'timeout',
          elapsed_ms: 60_001
        })
      }
    });

    const result = await coordinator.ensureDeploy({
      target_base: 'main',
      subjects: [{ bead_id: 'UI-1', merged_sha: HEAD }]
    });

    expect(result).toMatchObject({
      ok: false,
      code: 'repo_ops_fetch_failed',
      fetch_failure: 'timeout',
      elapsed_ms: 60_001
    });
  });

  test('settles final rebind fetch diagnostics and returns them as deployment evidence', async () => {
    const gitRun = vi.fn(async (args) => {
      if (args[0] === 'merge-base') {
        return { code: 0, stdout: '', stderr: '' };
      }
      if (args[0] === 'show') {
        return { code: 0, stdout: CONFIG, stderr: '' };
      }
      if (args[0] === 'ls-tree') {
        const entry =
          args.at(-1) === 'repo-ops/config.toml'
            ? `100644 blob ${'c'.repeat(40)}\trepo-ops/config.toml`
            : `100755 blob ${'d'.repeat(40)}\trepo-ops/script/deploy`;
        return { code: 0, stdout: entry, stderr: '' };
      }
      return { code: 1, stdout: '', stderr: 'unexpected' };
    });
    const { store, coordinator } = coordinatorFor({
      gitRun,
      deployWorktree: {
        bindTarget: async () => ({
          ok: false,
          code: 'repo_ops_fetch_failed',
          fetch_failure: 'nonzero',
          elapsed_ms: 28
        })
      }
    });

    const result = await coordinator.ensureDeploy({
      target_base: 'main',
      target_sha: TARGET,
      subjects: [{ bead_id: 'UI-1', merged_sha: HEAD }]
    });
    const operation = store.snapshot(root).repo_operations[result.operation_id];

    expect(result).toMatchObject({
      ok: false,
      code: 'repo_ops_fetch_failed',
      fetch_failure: 'nonzero',
      elapsed_ms: 28
    });
    expect(operation.failure).toMatchObject({
      code: 'repo_ops_fetch_failed',
      fetch_failure: 'nonzero',
      elapsed_ms: 28
    });
    await expect(
      coordinator.deploymentEvidence(result.operation_id, {
        target_base: 'main',
        merged_sha: HEAD
      })
    ).resolves.toMatchObject({
      state: 'failed',
      fetch_failure: 'nonzero',
      elapsed_ms: 28
    });
  });

  test('launches a first attempt on a local pinned target without re-fetching', async () => {
    const bindTarget = vi.fn(async () => ({
      ok: false,
      code: 'repo_ops_fetch_failed',
      fetch_failure: /** @type {const} */ ('nonzero'),
      elapsed_ms: 57_774
    }));
    const resolvable = gitForTargetPolicy();
    const gitRun = vi.fn(async (/** @type {string[]} */ args) =>
      args[0] === 'rev-parse'
        ? { code: 0, stdout: TARGET, stderr: '' }
        : resolvable(args)
    );
    const { store, coordinator } = coordinatorFor({
      gitRun,
      deployWorktree: {
        bindTarget,
        readState: async () => ({ ok: true, head: null, clean: true }),
        ensureAligned: async () => ({
          ok: true,
          path: path.join(root, '.worktrees', '.repo-ops-deploy'),
          target_sha: TARGET
        })
      }
    });

    const result = await coordinator.ensureDeploy({
      target_base: 'main',
      target_sha: TARGET,
      subjects: [{ bead_id: 'UI-1', merged_sha: HEAD }]
    });

    expect(bindTarget).not.toHaveBeenCalled();
    expect(result).toMatchObject({ ok: true });
    expect(
      store.snapshot(root).repo_operations[result.operation_id]
    ).toMatchObject({ state: 'running', target_sha: TARGET });
  });

  test('releases the shared deploy lock before spawning the script', async () => {
    /** @type {string[]} */
    const order = [];
    const { coordinator } = coordinatorFor({
      deployLock: async () => {
        order.push('lock');
        return {
          ok: true,
          release: () => order.push('unlock')
        };
      },
      deployWorktree: {
        bindTarget: async () => {
          order.push('bind');
          return { ok: true, target_sha: TARGET };
        },
        readState: async () => ({ ok: true, head: null, clean: true }),
        ensureAligned: async () => ({
          ok: true,
          path: path.join(root, '.worktrees', '.repo-ops-deploy'),
          target_sha: TARGET
        }),
        verifyCovered: async () => ({ ok: true })
      },
      runner: {
        start: () => {
          order.push('spawn');
          return {
            ok: true,
            process_identity: { pid: 1, pgid: 1, started_at: 1 },
            log_path: path.join(root, 'operation.log')
          };
        },
        readMarker: () => null,
        readLaunchMarker: () => null,
        processController: { probe: () => ({ state: 'owned' }) }
      }
    });

    await coordinator.ensureDeploy(FIRST_DEPLOY);

    expect(order).toEqual(['bind', 'lock', 'bind', 'unlock', 'spawn']);
  });

  test('settles a shared deploy lock timeout as a durable terminal failure', async () => {
    const { store, coordinator } = coordinatorFor({
      deployLock: async () => ({ ok: false, code: 'deploy_lock_timeout' })
    });

    await coordinator.ensureDeploy(FIRST_DEPLOY);

    const [operation] = Object.values(store.snapshot(root).repo_operations);
    expect(operation).toMatchObject({
      state: 'failed',
      failure: { code: 'deploy_lock_timeout' }
    });
  });

  test('settles unowned deploy state without realigning it', async () => {
    const ensureAligned = vi.fn(async () => ({
      ok: true,
      path: path.join(root, '.worktrees', '.repo-ops-deploy')
    }));
    const start = vi.fn();
    const { store, coordinator } = coordinatorFor({
      deployWorktree: {
        bindTarget: async () => ({ ok: true, target_sha: TARGET }),
        readState: async () => ({
          ok: false,
          code: 'repo_ops_worktree_unowned'
        }),
        ensureAligned,
        verifyCovered: async () => ({ ok: true })
      },
      runner: {
        start,
        readMarker: () => null,
        readLaunchMarker: () => null,
        processController: { probe: () => ({ state: 'owned' }) }
      }
    });

    await coordinator.ensureDeploy(FIRST_DEPLOY);

    const [operation] = Object.values(store.snapshot(root).repo_operations);
    expect(operation).toMatchObject({
      state: 'failed',
      failure: { code: 'repo_ops_worktree_unowned' }
    });
    expect(ensureAligned).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
  });

  test('settles a sibling deploy target without realigning it', async () => {
    const base_git = gitForTargetPolicy();
    const gitRun = vi.fn(async (args) => {
      const left = args[2];
      const right = args[3];
      if (
        args[0] === 'merge-base' &&
        ((left === TARGET && right === APPROVED) ||
          (left === APPROVED && right === TARGET))
      ) {
        return { code: 1, stdout: '', stderr: '' };
      }
      return base_git(args);
    });
    const ensureAligned = vi.fn(async () => ({
      ok: true,
      path: path.join(root, '.worktrees', '.repo-ops-deploy')
    }));
    const start = vi.fn();
    const { store, coordinator } = coordinatorFor({
      gitRun,
      deployWorktree: {
        bindTarget: async () => ({ ok: true, target_sha: TARGET }),
        readState: async () => ({
          ok: true,
          head: APPROVED,
          clean: true,
          path: path.join(root, '.worktrees', '.repo-ops-deploy')
        }),
        ensureAligned,
        verifyCovered: async () => ({ ok: true })
      },
      runner: {
        start,
        readMarker: () => null,
        readLaunchMarker: () => null,
        processController: { probe: () => ({ state: 'owned' }) }
      }
    });

    await coordinator.ensureDeploy(FIRST_DEPLOY);

    const [operation] = Object.values(store.snapshot(root).repo_operations);
    expect(operation).toMatchObject({
      state: 'failed',
      failure: { code: 'remote_history_not_monotonic' }
    });
    expect(ensureAligned).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
  });

  test('settles a pinned target behind the last successful deploy as superseded', async () => {
    const base_git = gitForTargetPolicy();
    const gitRun = vi.fn(async (args) => {
      if (args[0] === 'rev-parse') {
        return { code: 0, stdout: `${TARGET}\n`, stderr: '' };
      }
      if (args[0] === 'merge-base') {
        // TARGET is an ancestor of APPROVED, never the other way round.
        return args[2] === APPROVED && args[3] === TARGET
          ? { code: 1, stdout: '', stderr: '' }
          : { code: 0, stdout: '', stderr: '' };
      }
      return base_git(args);
    });
    const ensureAligned = vi.fn();
    const start = vi.fn();
    const { store, coordinator } = coordinatorFor({
      gitRun,
      deployWorktree: {
        bindTarget: async () => ({ ok: true, target_sha: TARGET }),
        readState: async () => ({
          ok: true,
          head: APPROVED,
          clean: true,
          path: path.join(root, '.worktrees', '.repo-ops-deploy')
        }),
        ensureAligned,
        verifyCovered: async () => ({ ok: true })
      },
      runner: {
        start,
        readMarker: () => null,
        readLaunchMarker: () => null,
        processController: { probe: () => ({ state: 'owned' }) }
      }
    });
    store.ensureRepoOperation(root, {
      operation_id: 'newer-deploy',
      repo_id: root,
      kind: 'deploy',
      subjects: [{ bead_id: 'UI-newer', merged_sha: APPROVED }],
      effective_base_sha: BASE,
      target_base: 'main',
      script_mode: '100755',
      script_blob_sha: '5'.repeat(40)
    });
    const newer = store.snapshot(root).repo_operations['newer-deploy'];
    store.startRepoOperation(root, {
      operation_id: 'newer-deploy',
      attempt_id: newer.attempt_id,
      process_identity: { pid: 1, pgid: 1, started_at: 1 },
      log_path: path.join(root, 'newer.log'),
      target_sha: APPROVED
    });
    store.settleRepoOperation(root, {
      operation_id: 'newer-deploy',
      attempt_id: newer.attempt_id,
      exit_code: 0,
      signal: null
    });

    // A zero-commit quick_fix landing pins the head it observed, which by now
    // sits behind what the newer deploy already shipped.
    const result = await coordinator.ensureDeploy({
      target_base: 'main',
      target_sha: TARGET,
      subjects: [{ bead_id: 'UI-1', merged_sha: TARGET }]
    });

    expect(result).toMatchObject({ ok: true });
    expect(result.code).toBeUndefined();
    expect(ensureAligned).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
  });

  test('settles a session-predeployed target as covered without spawning', async () => {
    const start = vi.fn();
    const ensureAligned = vi.fn();
    const { store, coordinator } = coordinatorFor({
      deployLock: async () => ({ ok: true, release: vi.fn() }),
      deployWorktree: {
        bindTarget: async () => ({ ok: true, target_sha: TARGET }),
        readState: async () => ({
          ok: true,
          head: TARGET,
          clean: true,
          path: path.join(root, '.worktrees', '.repo-ops-deploy')
        }),
        ensureAligned,
        verifyCovered: async () => ({ ok: true })
      },
      runner: {
        start,
        readMarker: () => null,
        readLaunchMarker: () => null,
        processController: { probe: () => ({ state: 'owned' }) }
      }
    });

    await coordinator.ensureDeploy(FIRST_DEPLOY);

    const [operation] = Object.values(store.snapshot(root).repo_operations);
    expect(operation.state).toBe('succeeded');
    expect(ensureAligned).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
  });

  test('records the on-disk head on a covered settle', async () => {
    const { store, coordinator } = coordinatorFor({
      deployLock: async () => ({ ok: true, release: vi.fn() }),
      deployWorktree: {
        bindTarget: async () => ({ ok: true, target_sha: TARGET }),
        readState: async () => ({
          ok: true,
          head: TARGET,
          clean: true,
          path: path.join(root, '.worktrees', '.repo-ops-deploy')
        }),
        ensureAligned: vi.fn(),
        verifyCovered: async () => ({ ok: true })
      }
    });

    await coordinator.ensureDeploy(FIRST_DEPLOY);

    const [operation] = Object.values(store.snapshot(root).repo_operations);
    expect([operation.target_sha, operation.deploy_worktree]).toEqual([
      TARGET,
      path.join(root, '.worktrees', '.repo-ops-deploy')
    ]);
  });

  test('covers an older failed deploy from a session-predeployed descendant', async () => {
    const { store, coordinator } = coordinatorFor({
      gitRun: gitWithAncestry({}),
      deployLock: async () => ({ ok: true, release: vi.fn() }),
      deployWorktree: {
        bindTarget: async () => ({ ok: true, target_sha: TARGET }),
        readState: async () => ({
          ok: true,
          head: ADVANCED_HEAD,
          clean: true
        }),
        ensureAligned: vi.fn(),
        verifyCovered: async () => ({ ok: true })
      }
    });
    store.ensureRepoOperation(root, {
      operation_id: 'failed-deploy',
      repo_id: root,
      kind: 'deploy',
      subjects: [{ bead_id: 'UI-1', merged_sha: HEAD }],
      effective_base_sha: BASE,
      target_base: 'main',
      script_mode: '100755',
      script_blob_sha: '5'.repeat(40)
    });
    const failed = store.snapshot(root).repo_operations['failed-deploy'];
    store.startRepoOperation(root, {
      operation_id: 'failed-deploy',
      attempt_id: failed.attempt_id,
      process_identity: { pid: 1, pgid: 1, started_at: 1 },
      log_path: path.join(root, 'failed.log'),
      target_sha: HEAD
    });
    store.settleRepoOperation(root, {
      operation_id: 'failed-deploy',
      attempt_id: failed.attempt_id,
      exit_code: 1,
      signal: null
    });

    await coordinator.ensureDeploy(FIRST_DEPLOY);

    const operations = store.snapshot(root).repo_operations;
    const [covered_id, covered] = /** @type {[string, any]} */ (
      Object.entries(operations).find(([id]) => id !== 'failed-deploy')
    );
    expect([
      covered.state,
      covered.target_sha,
      operations['failed-deploy'].superseded_by
    ]).toEqual(['succeeded', ADVANCED_HEAD, covered_id]);
  });

  test('confirms the evidence of a cleanup retry run that shares the old log', async () => {
    const log_path = path.join(root, 'operation.log');
    const boundary = (
      /** @type {'start'|'end'} */ event,
      /** @type {number} */ at,
      /** @type {Record<string, unknown>} */ extra = {}
    ) =>
      formatBoundaryLine({ event, attempt_id: 'earlier', at, ...extra }, false);
    fs.writeFileSync(
      log_path,
      `${boundary('start', 100)}Error: old run\n${boundary('end', 101, { exit_code: 1 })}`
    );
    /** @type {{ exit_code: number, signal: null, started_at: number, finished_at: number }|null} */
    let marker = null;
    const { store, coordinator } = coordinatorFor({
      runner: {
        start: vi.fn(() => {
          fs.appendFileSync(
            log_path,
            `${boundary('start', 300)}Error: new run\n${boundary('end', 301, { exit_code: 2 })}`
          );
          marker = {
            exit_code: 2,
            signal: null,
            started_at: 300,
            finished_at: 301
          };
          return {
            ok: true,
            process_identity: { pid: 3, pgid: 3, started_at: 3 },
            log_path
          };
        }),
        readMarker: () => marker,
        readLaunchMarker: () => null,
        processController: { probe: () => ({ state: 'owned' }) }
      }
    });
    await coordinator.ensureDeploy(FIRST_DEPLOY);
    const [operation_id] = Object.keys(store.snapshot(root).repo_operations);
    store.settleRepoOperation(root, {
      operation_id,
      attempt_id: store.snapshot(root).repo_operations[operation_id].attempt_id,
      exit_code: 1,
      signal: null,
      failure: {
        code: 'script_failed',
        fingerprint: 'old',
        detail: '',
        interrupted: false
      }
    });
    marker = null;

    const retried = await coordinator.ensureDeploy({
      ...FIRST_DEPLOY,
      retry_authorized: true
    });
    await coordinator.reconcile(root);

    const operation =
      store.snapshot(root).repo_operations[String(retried.operation_id)];
    const settled = operation.retry?.first_failure ?? operation.failure;
    expect(settled).toMatchObject({ evidence_confirmed: true });
    expect(settled?.fingerprint).toBe(
      failureFingerprint({
        code: 'script_failed',
        exit_code: 2,
        signal: null,
        log_digest: crypto
          .createHash('sha256')
          .update('Error: new run\n')
          .digest('hex')
      })
    );
  });

  test('settles a running operation from its terminal marker with digest evidence', async () => {
    const log_path = path.join(root, 'operation.log');
    fs.writeFileSync(log_path, 'deploy output\n');
    const { store, coordinator } = coordinatorFor({
      runner: {
        start: () => ({ ok: false, code: 'unused' }),
        readMarker: () => ({
          exit_code: 0,
          signal: null,
          started_at: 1,
          finished_at: 2
        }),
        readLaunchMarker: () => null,
        processController: { probe: () => ({ state: 'owned' }) }
      }
    });
    store.ensureRepoOperation(root, {
      operation_id: 'op-1',
      repo_id: root,
      kind: 'deploy',
      subjects: [{ bead_id: 'UI-x', merged_sha: TARGET }],
      effective_base_sha: TARGET,
      target_base: 'main',
      script_mode: '100755',
      script_blob_sha: 'd'.repeat(40)
    });
    const attempt_id = store.snapshot(root).repo_operations['op-1'].attempt_id;
    store.startRepoOperation(root, {
      operation_id: 'op-1',
      attempt_id,
      process_identity: { pid: 1, pgid: 1, started_at: 1 },
      log_path,
      target_sha: TARGET
    });

    await coordinator.reconcile(root);

    const settled = store.snapshot(root).repo_operations['op-1'];
    expect(settled).toMatchObject({ state: 'succeeded', exit_code: 0 });
    expect(settled.log_digest).toMatch(/^[0-9a-f]{64}$/);
  });

  test.each([
    {
      name: 'fails a zero-exit deploy whose worktree readback is not aligned',
      verification: { ok: false },
      expected_code: 'deploy_worktree_residue'
    },
    {
      name: 'surfaces unowned coverage evidence after a zero-exit deploy',
      verification: { ok: false, code: 'repo_ops_worktree_unowned' },
      expected_code: 'repo_ops_worktree_unowned'
    }
  ])('$name', async ({ verification, expected_code }) => {
    const { store, coordinator } = coordinatorFor({
      runner: {
        start: () => ({ ok: false, code: 'unused' }),
        readMarker: () => ({
          exit_code: 0,
          signal: null,
          started_at: 1,
          finished_at: 2
        }),
        readLaunchMarker: () => null,
        processController: { probe: () => ({ state: 'owned' }) }
      }
    });
    const misaligned = createRepoOperationCoordinator({
      workspace: root,
      repo: root,
      store,
      locks: createLockManager(),
      gitRun: gitForTargetPolicy(),
      runner: /** @type {never} */ ({
        start: () => ({ ok: false, code: 'unused' }),
        readMarker: () => ({
          exit_code: 0,
          signal: null,
          started_at: 1,
          finished_at: 2
        }),
        readLaunchMarker: () => null,
        processController: { probe: () => ({ state: 'owned' }) }
      }),
      deployWorktree: /** @type {never} */ ({
        bindTarget: async () => ({ ok: true, target_sha: TARGET }),
        ensureAligned: async () => ({ ok: true, path: root }),
        verifyCovered: async () => verification,
        verifyAligned: async () => ({ ok: false })
      })
    });
    void coordinator;
    store.ensureRepoOperation(root, {
      operation_id: 'op-1',
      repo_id: root,
      kind: 'deploy',
      subjects: [{ bead_id: 'UI-x', merged_sha: TARGET }],
      effective_base_sha: TARGET,
      target_base: 'main',
      script_mode: '100755',
      script_blob_sha: 'd'.repeat(40)
    });
    const attempt_id = store.snapshot(root).repo_operations['op-1'].attempt_id;
    store.startRepoOperation(root, {
      operation_id: 'op-1',
      attempt_id,
      process_identity: { pid: 1, pgid: 1, started_at: 1 },
      log_path: path.join(root, 'operation.log'),
      target_sha: TARGET
    });

    await misaligned.reconcile(root);

    expect(store.snapshot(root).repo_operations['op-1']).toMatchObject({
      state: 'retry_pending',
      retry: { first_failure: { code: expected_code } }
    });
  });

  test('records a marker-less dead process for one script retry before respawning', async () => {
    /** @type {object[]} */
    const start_calls = [];
    const { store, coordinator } = coordinatorFor({
      runner: {
        start: (/** @type {object} */ input) => {
          start_calls.push(input);
          return { ok: false, code: 'unused' };
        },
        readMarker: () => null,
        readLaunchMarker: () => null,
        processController: { probe: () => ({ state: 'gone' }) }
      }
    });
    store.ensureRepoOperation(root, {
      operation_id: 'op-1',
      repo_id: root,
      kind: 'deploy',
      subjects: [{ bead_id: 'UI-x', merged_sha: TARGET }],
      effective_base_sha: TARGET,
      target_base: 'main',
      script_mode: '100755',
      script_blob_sha: 'd'.repeat(40)
    });
    const attempt_id = store.snapshot(root).repo_operations['op-1'].attempt_id;
    store.startRepoOperation(root, {
      operation_id: 'op-1',
      attempt_id,
      process_identity: { pid: 1, pgid: 1, started_at: 1 },
      log_path: path.join(root, 'operation.log')
    });

    await coordinator.reconcile(root);

    const settled = store.snapshot(root).repo_operations['op-1'];
    expect(settled).toMatchObject({
      state: 'retry_pending',
      retry: { first_failure: { code: 'interrupted', interrupted: true } }
    });
    expect(settled.retry?.first_fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(start_calls).toHaveLength(0);
  });

  test('adopts a queued record whose launch handshake process is still alive', async () => {
    /** @type {object[]} */
    const start_calls = [];
    const { store, coordinator } = coordinatorFor({
      now: () => 50_000,
      runner: {
        start: (/** @type {object} */ input) => {
          start_calls.push(input);
          return { ok: false, code: 'unused' };
        },
        readMarker: () => null,
        readLaunchMarker: () => ({
          pid: 42,
          pgid: 42,
          started_at: 1,
          target_sha: TARGET,
          log_path: path.join(root, 'deploy.log')
        }),
        processController: { probe: () => ({ state: 'owned' }) }
      }
    });
    store.ensureRepoOperation(root, {
      operation_id: 'op-1',
      repo_id: root,
      kind: 'deploy',
      subjects: [{ bead_id: 'UI-x', merged_sha: TARGET }],
      effective_base_sha: TARGET,
      target_base: 'main',
      target_sha: TARGET,
      script_mode: '100755',
      script_blob_sha: 'd'.repeat(40)
    });

    await coordinator.reconcile(root);

    const adopted = store.snapshot(root).repo_operations['op-1'];
    expect(adopted).toMatchObject({
      state: 'running',
      started_at: 1,
      process_identity: { pid: 42, pgid: 42 }
    });
    expect(
      await coordinator.deploymentEvidence('op-1', {
        target_base: 'main',
        merged_sha: TARGET,
        bead_id: 'UI-x'
      })
    ).toMatchObject({ state: 'running', started_at: 1 });
    expect(start_calls).toHaveLength(0);
  });

  test('relaunches a stuck queued record and settles a pre-spawn failure durably', async () => {
    const { store, coordinator } = coordinatorFor({
      runner: {
        start: () => ({ ok: false, code: 'repo_operation_spawn_failed' }),
        readMarker: () => null,
        readLaunchMarker: () => null,
        processController: { probe: () => ({ state: 'owned' }) }
      }
    });
    store.ensureRepoOperation(root, {
      operation_id: 'op-1',
      repo_id: root,
      kind: 'deploy',
      subjects: [{ bead_id: 'UI-x', merged_sha: TARGET }],
      effective_base_sha: TARGET,
      target_base: 'main',
      script_mode: '100755',
      script_blob_sha: 'd'.repeat(40)
    });

    await coordinator.reconcile(root);

    const settled = store.snapshot(root).repo_operations['op-1'];
    expect(settled).toMatchObject({
      state: 'failed',
      failure: { code: 'repo_operation_spawn_failed' }
    });
    expect(settled.failure?.fingerprint).toMatch(/^[0-9a-f]{64}$/);
  });

  test('preserves failure after retrying a deploy at the same worktree head', async () => {
    const runner = {
      start: vi.fn(() => ({
        ok: true,
        process_identity: { pid: 2, pgid: 2, started_at: 2 },
        log_path: path.join(root, 'operation.log')
      })),
      readMarker: () => ({ exit_code: 2, signal: null }),
      readLaunchMarker: () => null,
      processController: { probe: () => ({ state: 'owned' }) }
    };
    const { store, coordinator } = coordinatorFor({
      runner,
      deployWorktree: {
        bindTarget: async () => ({ ok: true, target_sha: TARGET }),
        readState: async () => ({ ok: true, head: TARGET, clean: true }),
        ensureAligned: async () => ({
          ok: true,
          path: path.join(root, '.worktrees', '.repo-ops-deploy'),
          target_sha: TARGET
        }),
        verifyCovered: async () => ({ ok: true })
      }
    });
    store.ensureRepoOperation(root, {
      operation_id: 'op-1',
      repo_id: root,
      kind: 'deploy',
      subjects: [{ bead_id: 'UI-x', merged_sha: TARGET }],
      effective_base_sha: TARGET,
      target_base: 'main',
      script_mode: '100755',
      script_blob_sha: 'd'.repeat(40)
    });
    const attempt_id = store.snapshot(root).repo_operations['op-1'].attempt_id;
    store.startRepoOperation(root, {
      operation_id: 'op-1',
      attempt_id,
      process_identity: { pid: 1, pgid: 1, started_at: 1 },
      log_path: path.join(root, 'operation.log'),
      target_sha: TARGET
    });

    // The queue carries no `auto_repair` key at all — the one automatic step
    // is the pinned contract's, not a workspace setting.
    expect(Object.hasOwn(store.snapshot(root), 'auto_repair')).toBe(false);

    await coordinator.reconcile(root);

    const pending = store.snapshot(root).repo_operations['op-1'];
    expect(pending).toMatchObject({
      state: 'retry_pending',
      retry: { consumed_key: null, blocked_reason: null }
    });
    expect(Object.hasOwn(pending, 'repair')).toBe(false);

    // Respawn (consumes the retry), then let the retry fail terminally too.
    await coordinator.reconcile(root);
    await coordinator.reconcile(root);

    const settled = store.snapshot(root).repo_operations['op-1'];
    expect(settled).toMatchObject({
      state: 'failed',
      exit_code: 2,
      failure: { code: 'script_failed' },
      retry: { outcome: 'consumed' }
    });
    expect(settled.retry?.consumed_key).not.toBeNull();
    expect(runner.start).toHaveBeenCalledTimes(1);
  });

  test('respawns a failed deploy at the same worktree head after consuming its retry', async () => {
    /** @type {string[]} */
    const order = [];
    const runner = {
      start: vi.fn(() => {
        order.push('spawn');
        return {
          ok: true,
          process_identity: { pid: 2, pgid: 2, started_at: 2 },
          log_path: path.join(root, 'operation.log')
        };
      }),
      readMarker: () => ({ exit_code: 2, signal: null }),
      readLaunchMarker: () => null,
      processController: { probe: () => ({ state: 'owned' }) }
    };
    const { store, coordinator } = coordinatorFor({
      runner,
      deployWorktree: {
        bindTarget: async () => ({ ok: true, target_sha: TARGET }),
        readState: async () => ({ ok: true, head: TARGET, clean: true }),
        ensureAligned: async () => ({
          ok: true,
          path: path.join(root, '.worktrees', '.repo-ops-deploy'),
          target_sha: TARGET
        }),
        verifyCovered: async () => ({ ok: true })
      }
    });
    store.ensureRepoOperation(root, {
      operation_id: 'op-1',
      repo_id: root,
      kind: 'deploy',
      subjects: [{ bead_id: 'UI-x', merged_sha: TARGET }],
      effective_base_sha: TARGET,
      target_base: 'main',
      script_mode: '100755',
      script_blob_sha: 'd'.repeat(40)
    });
    const attempt_id = store.snapshot(root).repo_operations['op-1'].attempt_id;
    store.startRepoOperation(root, {
      operation_id: 'op-1',
      attempt_id,
      process_identity: { pid: 1, pgid: 1, started_at: 1 },
      log_path: path.join(root, 'operation.log'),
      target_sha: TARGET
    });

    await coordinator.reconcile(root);

    expect(store.snapshot(root).repo_operations['op-1']).toMatchObject({
      state: 'retry_pending',
      retry: { consumed_key: null }
    });

    const consume = store.consumeRepoOperationRetry.bind(store);
    store.consumeRepoOperationRetry = (workspace, input) => {
      order.push('consume');
      return consume(workspace, input);
    };
    runner.readMarker = /** @type {any} */ (() => null);
    await coordinator.reconcile(root);

    expect(order).toEqual(['consume', 'spawn']);
    expect(store.snapshot(root).repo_operations['op-1'].state).toBe('running');
  });

  test('retries after restart between retry-pending and consumption', async () => {
    const runner = {
      start: vi.fn(() => ({
        ok: true,
        process_identity: { pid: 2, pgid: 2, started_at: 2 },
        log_path: path.join(root, 'operation.log')
      })),
      readMarker: () => ({ exit_code: 2, signal: null }),
      readLaunchMarker: () => null,
      processController: { probe: () => ({ state: 'owned' }) }
    };
    const { store, coordinator } = coordinatorFor({ runner });
    store.ensureRepoOperation(root, {
      operation_id: 'op-1',
      repo_id: root,
      kind: 'deploy',
      subjects: [{ bead_id: 'UI-x', merged_sha: TARGET }],
      effective_base_sha: TARGET,
      target_base: 'main',
      script_mode: '100755',
      script_blob_sha: 'd'.repeat(40)
    });
    const attempt_id = store.snapshot(root).repo_operations['op-1'].attempt_id;
    store.startRepoOperation(root, {
      operation_id: 'op-1',
      attempt_id,
      process_identity: { pid: 1, pgid: 1, started_at: 1 },
      log_path: path.join(root, 'operation.log'),
      target_sha: TARGET
    });
    await coordinator.reconcile(root);
    runner.readMarker = /** @type {any} */ (() => null);

    await coordinator.reconcile(root);

    expect(runner.start).toHaveBeenCalledTimes(1);
    expect(store.snapshot(root).repo_operations['op-1'].state).toBe('running');
  });

  test('fresh-rebinds a retry and supersedes an older target without realigning it', async () => {
    const bindTarget = vi.fn(async () => ({ ok: true, target_sha: TARGET }));
    const ensureAligned = vi.fn();
    const start = vi.fn();
    const gitRun = vi.fn(async (args) => {
      if (args[0] === 'show') {
        return { code: 0, stdout: CONFIG, stderr: '' };
      }
      if (args[0] === 'ls-tree') {
        const entry =
          args.at(-1) === 'repo-ops/config.toml'
            ? `100644 blob ${'c'.repeat(40)}\trepo-ops/config.toml`
            : `100755 blob ${'d'.repeat(40)}\trepo-ops/script/deploy`;
        return { code: 0, stdout: entry, stderr: '' };
      }
      if (args[0] === 'merge-base') {
        return { code: 0, stdout: '', stderr: '' };
      }
      return { code: 0, stdout: '', stderr: '' };
    });
    const { store, coordinator } = coordinatorFor({
      gitRun,
      deployLock: async () => ({ ok: true, release: vi.fn() }),
      deployWorktree: {
        bindTarget,
        readState: async () => ({
          ok: true,
          head: TARGET,
          clean: true,
          path: path.join(root, '.worktrees', '.repo-ops-deploy')
        }),
        ensureAligned,
        verifyCovered: async () => ({ ok: true })
      },
      runner: {
        start,
        readMarker: () => null,
        readLaunchMarker: () => null,
        processController: { probe: () => ({ state: 'owned' }) }
      }
    });
    store.ensureRepoOperation(root, {
      operation_id: 'old-target',
      repo_id: root,
      kind: 'deploy',
      subjects: [{ bead_id: 'UI-old', merged_sha: APPROVED }],
      effective_base_sha: APPROVED,
      target_base: 'main',
      script_path: 'repo-ops/script/deploy',
      script_mode: '100755',
      script_blob_sha: 'd'.repeat(40)
    });
    const operation = store.snapshot(root).repo_operations['old-target'];
    store.startRepoOperation(root, {
      operation_id: 'old-target',
      attempt_id: operation.attempt_id,
      process_identity: { pid: 1, pgid: 1, started_at: 1 },
      log_path: path.join(root, 'old.log'),
      target_sha: APPROVED
    });
    store.deferRepoOperationRetry(root, {
      operation_id: 'old-target',
      attempt_id: operation.attempt_id,
      exit_code: 2,
      signal: null,
      failure: {
        code: 'script_failed',
        fingerprint: 'f'.repeat(64),
        detail: '',
        interrupted: false
      }
    });

    await coordinator.reconcile(root);

    expect(bindTarget).toHaveBeenCalledOnce();
    expect(store.snapshot(root).repo_operations['old-target'].state).toBe(
      'succeeded'
    );
    expect(ensureAligned).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
  });

  test('keeps the first failure when retry final rebind fetch fails', async () => {
    const bindTarget = vi.fn(async () => ({
      ok: false,
      code: 'repo_ops_fetch_failed',
      fetch_failure: 'timeout',
      elapsed_ms: 60_004
    }));
    const gitRun = vi.fn(async (args) => {
      if (args[0] === 'show') {
        return { code: 0, stdout: CONFIG, stderr: '' };
      }
      if (args[0] === 'ls-tree') {
        const entry =
          args.at(-1) === 'repo-ops/config.toml'
            ? `100644 blob ${'c'.repeat(40)}\trepo-ops/config.toml`
            : `100755 blob ${'d'.repeat(40)}\trepo-ops/script/deploy`;
        return { code: 0, stdout: entry, stderr: '' };
      }
      return { code: 0, stdout: '', stderr: '' };
    });
    const { store, coordinator } = coordinatorFor({
      gitRun,
      deployLock: async () => ({ ok: true, release: vi.fn() }),
      deployWorktree: {
        bindTarget,
        readState: async () => ({ ok: true, head: null, clean: true }),
        ensureAligned: vi.fn(),
        verifyCovered: async () => ({ ok: true })
      },
      runner: {
        start: vi.fn(),
        readMarker: () => null,
        readLaunchMarker: () => null,
        processController: { probe: () => ({ state: 'owned' }) }
      }
    });
    store.ensureRepoOperation(root, {
      operation_id: 'retry-fetch',
      repo_id: root,
      kind: 'deploy',
      subjects: [{ bead_id: 'UI-old', merged_sha: APPROVED }],
      effective_base_sha: APPROVED,
      target_base: 'main',
      script_path: 'repo-ops/script/deploy',
      script_mode: '100755',
      script_blob_sha: 'd'.repeat(40)
    });
    const operation = store.snapshot(root).repo_operations['retry-fetch'];
    store.startRepoOperation(root, {
      operation_id: 'retry-fetch',
      attempt_id: operation.attempt_id,
      process_identity: { pid: 1, pgid: 1, started_at: 1 },
      log_path: path.join(root, 'retry-fetch.log'),
      target_sha: APPROVED
    });
    store.deferRepoOperationRetry(root, {
      operation_id: 'retry-fetch',
      attempt_id: operation.attempt_id,
      exit_code: 2,
      signal: null,
      failure: {
        code: 'script_failed',
        fingerprint: 'f'.repeat(64),
        detail: 'original failure',
        interrupted: false
      }
    });

    await coordinator.reconcile(root);

    expect(bindTarget).toHaveBeenCalledOnce();
    expect(store.snapshot(root).repo_operations['retry-fetch']).toMatchObject({
      state: 'failed',
      failure: {
        code: 'script_failed',
        detail: 'original failure'
      },
      retry: {
        blocked_reason: 'repo_ops_fetch_failed'
      }
    });
  });

  test.each([false, true])(
    'restores a consumed retry without granting another execution (launch recorded: %s)',
    async (launched) => {
      const runner = {
        start: vi.fn(),
        readMarker: () => null,
        readLaunchMarker: () =>
          launched
            ? {
                pid: 2,
                pgid: 2,
                started_at: 10_001,
                target_sha: TARGET,
                log_path: path.join(root, 'operation.log')
              }
            : null,
        processController: {
          probe: () => ({ state: launched ? 'owned' : 'gone' })
        }
      };
      const { store } = coordinatorFor({ runner, storeNow: () => 10_000 });
      store.ensureRepoOperation(root, {
        operation_id: 'op-1',
        repo_id: root,
        kind: 'deploy',
        subjects: [{ bead_id: 'UI-x', merged_sha: TARGET }],
        effective_base_sha: TARGET,
        target_base: 'main',
        script_mode: '100755',
        script_blob_sha: 'd'.repeat(40)
      });
      const attempt_id =
        store.snapshot(root).repo_operations['op-1'].attempt_id;
      store.startRepoOperation(root, {
        operation_id: 'op-1',
        attempt_id,
        process_identity: { pid: 1, pgid: 1, started_at: 1 },
        log_path: path.join(root, 'operation.log'),
        target_sha: TARGET
      });
      store.deferRepoOperationRetry(root, {
        operation_id: 'op-1',
        attempt_id,
        exit_code: 2,
        signal: null,
        failure: {
          code: 'script_failed',
          fingerprint: 'f'.repeat(64),
          detail: '',
          interrupted: false
        }
      });
      store.consumeRepoOperationRetry(root, {
        operation_id: 'op-1',
        attempt_id,
        consumed_key: [attempt_id, TARGET, `${'d'.repeat(40)}:100755`]
      });

      const restored = coordinatorFor({ runner, storeNow: () => 50_000 });
      await restored.coordinator.reconcile(root);
      await restored.coordinator.reconcile(root);

      expect(
        restored.store.snapshot(root).repo_operations['op-1']
      ).toMatchObject({
        ...(launched
          ? { state: 'running', started_at: 10_001 }
          : { state: 'failed', failure: { code: 'script_failed' } }),
        retry: {
          consumed_key: [attempt_id, TARGET, `${'d'.repeat(40)}:100755`]
        }
      });
      expect(runner.start).not.toHaveBeenCalled();
    }
  );

  test('settles after restart between retry spawn and its terminal marker', async () => {
    const runner = {
      start: vi.fn(),
      readMarker: () => null,
      readLaunchMarker: () => null,
      processController: { probe: () => ({ state: 'gone' }) }
    };
    const { store, coordinator } = coordinatorFor({ runner });
    store.ensureRepoOperation(root, {
      operation_id: 'op-1',
      repo_id: root,
      kind: 'deploy',
      subjects: [{ bead_id: 'UI-x', merged_sha: TARGET }],
      effective_base_sha: TARGET,
      target_base: 'main',
      script_mode: '100755',
      script_blob_sha: 'd'.repeat(40)
    });
    const attempt_id = store.snapshot(root).repo_operations['op-1'].attempt_id;
    store.startRepoOperation(root, {
      operation_id: 'op-1',
      attempt_id,
      process_identity: { pid: 1, pgid: 1, started_at: 1 },
      log_path: path.join(root, 'operation.log'),
      target_sha: TARGET
    });
    store.deferRepoOperationRetry(root, {
      operation_id: 'op-1',
      attempt_id,
      exit_code: 2,
      signal: null,
      failure: {
        code: 'script_failed',
        fingerprint: 'f'.repeat(64),
        detail: '',
        interrupted: false
      }
    });
    store.consumeRepoOperationRetry(root, {
      operation_id: 'op-1',
      attempt_id,
      consumed_key: [attempt_id, TARGET, `${'d'.repeat(40)}:100755`]
    });
    store.startRepoOperation(root, {
      operation_id: 'op-1',
      attempt_id,
      process_identity: { pid: 2, pgid: 2, started_at: 2 },
      log_path: path.join(root, 'operation.log'),
      target_sha: TARGET
    });

    await coordinator.reconcile(root);

    expect(store.snapshot(root).repo_operations['op-1'].state).toBe('failed');
    expect(runner.start).not.toHaveBeenCalled();
  });

  test('settles into a terminal failure when schema_unsupported blocks the retry', async () => {
    const runner = {
      start: vi.fn(),
      readMarker: () => ({ exit_code: 2, signal: null }),
      readLaunchMarker: () => null,
      processController: { probe: () => ({ state: 'owned' }) }
    };
    const { store, coordinator } = coordinatorFor({
      runner,
      policySupported: () => false
    });
    store.ensureRepoOperation(root, {
      operation_id: 'op-1',
      repo_id: root,
      kind: 'deploy',
      subjects: [{ bead_id: 'UI-x', merged_sha: TARGET }],
      effective_base_sha: TARGET,
      target_base: 'main',
      script_mode: '100755',
      script_blob_sha: 'd'.repeat(40)
    });
    const attempt_id = store.snapshot(root).repo_operations['op-1'].attempt_id;
    store.startRepoOperation(root, {
      operation_id: 'op-1',
      attempt_id,
      process_identity: { pid: 1, pgid: 1, started_at: 1 },
      log_path: path.join(root, 'operation.log'),
      target_sha: TARGET
    });

    await coordinator.reconcile(root);

    expect(store.snapshot(root).repo_operations['op-1']).toMatchObject({
      state: 'failed',
      retry: { blocked_reason: 'schema_unsupported' }
    });
  });

  /**
   * Settle `op-1` from a nonzero marker over a run log holding `output`
   * (UI-8wpb §6 row 2), and answer with the failure record that was persisted.
   *
   * @param {string|null} output - Run log contents, or null to leave no file.
   */
  async function failedOperationOver(output) {
    const log_path = path.join(root, 'operation.log');
    if (output !== null) {
      fs.writeFileSync(log_path, output);
    }
    const runner = {
      start: vi.fn(),
      readMarker: () => ({ exit_code: 1, signal: null }),
      readLaunchMarker: () => null,
      processController: { probe: () => ({ state: 'owned' }) }
    };
    const { store, coordinator } = coordinatorFor({
      runner,
      policySupported: () => false
    });
    store.ensureRepoOperation(root, {
      operation_id: 'op-1',
      repo_id: root,
      kind: 'deploy',
      subjects: [{ bead_id: 'UI-x', merged_sha: TARGET }],
      effective_base_sha: TARGET,
      target_base: 'main',
      script_mode: '100755',
      script_blob_sha: 'd'.repeat(40)
    });
    const attempt_id = store.snapshot(root).repo_operations['op-1'].attempt_id;
    store.startRepoOperation(root, {
      operation_id: 'op-1',
      attempt_id,
      process_identity: { pid: 1, pgid: 1, started_at: 1 },
      log_path,
      target_sha: TARGET
    });

    await coordinator.reconcile(root);

    return store.snapshot(root).repo_operations['op-1'].failure;
  }

  test('records the failing line of the deploy script output', async () => {
    const failure = await failedOperationOver(
      ['+ npm ci', 'npm ERR! code ELIFECYCLE', 'exiting'].join('\n')
    );

    expect(failure?.summary).toEqual('npm ERR! code ELIFECYCLE');
  });

  test('records the last output line when nothing announces a failure', async () => {
    const failure = await failedOperationOver(
      ['+ npm ci', 'deploy interrupted', ''].join('\n')
    );

    expect(failure?.summary).toEqual('deploy interrupted');
  });

  test('records a failing line that fell outside the log tail', async () => {
    // §6 asks for the FIRST announcing line. A script that dies early and keeps
    // printing pushes it far past any tail window.
    const failure = await failedOperationOver(
      [
        '+ npm ci',
        'npm ERR! code ENOENT',
        ...Array.from(
          { length: 4000 },
          (_, i) => `progress line ${i} ${'x'.repeat(40)}`
        )
      ].join('\n')
    );

    expect(failure?.summary).toEqual('npm ERR! code ENOENT');
  });

  test('records no summary when the run log is empty', async () => {
    const failure = await failedOperationOver('   \n');

    expect(failure).not.toHaveProperty('summary');
  });

  test('records no summary when the run left no log at all', async () => {
    const failure = await failedOperationOver(null);

    expect(failure).not.toHaveProperty('summary');
  });
});

describe('RepoOperation acknowledgement and display cache (UI-q0uy §4.6)', () => {
  test('acknowledges one failed row through the coordinator', async () => {
    const { store, coordinator } = coordinatorFor();
    await coordinator.ensureDeploy(FIRST_DEPLOY);
    const [operation_id] = Object.keys(store.snapshot(root).repo_operations);
    const attempt_id =
      store.snapshot(root).repo_operations[operation_id].attempt_id;
    store.settleRepoOperation(root, {
      operation_id,
      attempt_id,
      exit_code: 1,
      signal: null,
      failure: {
        code: 'repo_ops_worktree_unowned',
        fingerprint: 'f'.repeat(64),
        detail: '',
        interrupted: false
      }
    });

    const result = await coordinator.dismiss(operation_id);

    expect([
      result.ok,
      store.snapshot(root).repo_operations[operation_id].state
    ]).toEqual([true, 'failed']);
  });

  test('refuses to acknowledge a row that is not failed', async () => {
    const { store, coordinator } = coordinatorFor();
    await coordinator.ensureDeploy(FIRST_DEPLOY);
    const [operation_id] = Object.keys(store.snapshot(root).repo_operations);

    const result = await coordinator.dismiss(operation_id);

    expect(result).toMatchObject({
      ok: false,
      code: 'repo_operation_not_failed'
    });
  });

  test('refuses to acknowledge an operation it does not have', async () => {
    const { coordinator } = coordinatorFor();

    const result = await coordinator.dismiss('nope');

    expect(result).toMatchObject({
      ok: false,
      code: 'repo_operation_missing'
    });
  });

  test('does not publish a deploy operation lookup as current-base policy', async () => {
    const { coordinator } = coordinatorFor();

    await coordinator.ensureDeploy(FIRST_DEPLOY);

    expect(repoOpsDisplayFor(root)).toMatchObject({
      status: 'pending',
      base_sha: null
    });
  });

  test('fills the cache at attach time from the resolved base tip', async () => {
    const { coordinator } = coordinatorFor();

    await coordinator.refreshDisplay({ base: 'main', sha: TARGET });

    expect(repoOpsDisplayFor(root)).toMatchObject({
      status: 'resolved',
      base_sha: TARGET
    });
  });

  test('never records a PR head as the declaration base (verify lane)', async () => {
    const { coordinator } = coordinatorFor({
      gitRun: gitForVerify({ verify: true }),
      verifyCheckout: { materialize: vi.fn(async () => ({ ok: false })) }
    });

    await coordinator.ensureVerify(verifyCandidate());

    // `target_sha` on this lane is the PR head/final SHA. Recording it would let
    // an unmerged PR define what the settings surface claims this repo declares.
    expect(repoOpsDisplayFor(root).base_sha).not.toBe(HEAD);
  });

  test('does not publish a historical previous-base lookup', async () => {
    const { coordinator } = coordinatorFor({
      gitRun: gitForVerify({ verify: true }),
      verifyCheckout: { materialize: vi.fn(async () => ({ ok: false })) }
    });

    await coordinator.ensureVerify(verifyCandidate());

    expect(repoOpsDisplayFor(root)).toMatchObject({
      status: 'pending',
      base_sha: null
    });
  });

  test('does not publish a failed effective lookup', async () => {
    const { coordinator } = coordinatorFor({
      gitRun: async () => ({ code: 128, stdout: '', stderr: 'boom' }),
      verifyCheckout: { materialize: vi.fn(async () => ({ ok: false })) }
    });

    await coordinator.ensureVerify(verifyCandidate());

    expect(repoOpsDisplayFor(root)).toMatchObject({
      status: 'pending',
      base_sha: null
    });
  });

  test('records an unresolvable base as an error, not an absence', async () => {
    const { coordinator } = coordinatorFor();

    await coordinator.refreshDisplay({ base: 'main', sha: null });

    expect(repoOpsDisplayFor(root)).toMatchObject({
      status: 'error',
      error_code: 'repo_ops_base_unresolved'
    });
  });
});

describe('repo-operation-coordinator workspace opt-out (UI-lsti §2)', () => {
  /**
   * @param {'verify'|'deploy'} kind
   * @param {any} store
   */
  function optOut(kind, store) {
    store.setRepoOpsOptOut(root, {
      expected_revision: store.snapshot(root).revision,
      kind,
      opted_out: true
    });
  }

  const pr_url = 'https://github.com/o/r/pull/7';

  /** @param {ReturnType<typeof coordinatorFor>['store']} store */
  function resumeFollowup(store) {
    const root_bead_id = 'UI-1';
    const old_base = '9'.repeat(40);
    const at = Date.now();
    store.appendAttempt(root, {
      expected_revision: 0,
      attempt: {
        bead_id: root_bead_id,
        attempt_id: 'att',
        target_base: 'main',
        base_oid: old_base
      }
    });
    store.moveToPrWait(root, {
      bead_id: root_bead_id,
      attempt_id: 'att',
      patch: { status: 'done', finished_at: 1 }
    });
    store.toggleAutoMerge(root, {
      expected_revision: store.snapshot(root).revision,
      on: true
    });
    store.enqueueCompletionIntent(root, {
      root_bead_id,
      source_attempt_id: 'att',
      target_base: 'main',
      subject: {
        role: 'root',
        bead_id: root_bead_id,
        pr_url,
        head_sha: HEAD,
        base_sha: old_base,
        merged_sha: null
      }
    });
    store.beginCompletionFollowupWait(root, {
      root_bead_id,
      wait: {
        head_sha: HEAD,
        base_sha: old_base,
        links: ['UI-fix'],
        base_op_id: 'base',
        at,
        deadline_at: at + 60000,
        stage: 'waiting',
        outcome: null
      },
      resolution: {
        class: 'base_red_followup',
        origin_reason: 'script_failed',
        origin_stage: 'verify',
        return_phase: 'gating',
        attempts: 0,
        next_at: null,
        last_error: null,
        op: {
          completion_op_id: null,
          failure_key: null,
          continuation: null,
          continuation_mismatch: null,
          operation_id: 'old',
          head_sha: HEAD,
          base_sha: old_base,
          merged_sha: null,
          cleanup_cursor: null
        }
      }
    });
    const returned = store.finishCompletionFollowupWait(root, {
      root_bead_id,
      head_sha: HEAD,
      base_sha: BASE,
      expect: store.snapshot(root).completion_intents[root_bead_id],
      repo_id: root,
      pr_number: 7,
      checked_at: at,
      script_path: 'repo-ops/script/verify',
      script_blob_sha: '5'.repeat(40)
    });
    expect(returned.ok).toBe(true);
    return at;
  }

  test('leaves a returned candidate unclaimed when the poller asks before its merge turn', async () => {
    const materialize = vi.fn(async () => ({ ok: false }));
    const { store, coordinator } = coordinatorFor({
      gitRun: gitForVerify({ verify: true }),
      verifyCheckout: { materialize }
    });
    resumeFollowup(store);

    await coordinator.ensureVerify(verifyCandidate({ pr_url }));

    expect(materialize).not.toHaveBeenCalled();
    expect(
      store.snapshot(root).completion_intents['UI-1'].followup_wait?.recheck
        ?.operation_id
    ).toBeNull();
  });

  test.each(['opt-out', 'authority', 'input', 'launch reservation'])(
    'stops a returned wait before launch after a change of %s',
    async (change) => {
      const start = vi.fn(async () => ({ ok: false, code: 'unexpected' }));
      const { store, coordinator } = coordinatorFor({
        gitRun: gitForVerify({ verify: true }),
        resolveBase: async () => ({ ok: true, base: 'main', base_oid: BASE }),
        gh: {
          prDetail: async () => ({
            state: 'ok',
            data: {
              state: 'OPEN',
              url: pr_url,
              number: 7,
              head_sha: HEAD,
              base_ref: 'main',
              is_cross_repository: false
            }
          })
        },
        runner: { start },
        verifyCheckout: {
          materialize: async () => ({ ok: true, path: root, tree_sha: TREE }),
          cleanup: vi.fn()
        },
        transition: {
          reclaim: vi.fn(),
          materialize: async () => {
            if (change === 'opt-out') {
              optOut('verify', store);
            } else if (change === 'launch reservation') {
              store.laneLaunches(root).set('launch', {
                bead_id: 'UI-1',
                lineage_id: 'UI-1',
                serial_lane_id: null
              });
            } else if (change === 'authority') {
              store.toggleAutoMerge(root, {
                expected_revision: store.snapshot(root).revision,
                on: false
              });
            }
            return { ok: true, path: path.join(root, 'script') };
          }
        }
      });
      const retry_requested_at = resumeFollowup(store);

      await coordinator.ensureVerify(
        verifyCandidate({
          pr_url,
          retry_requested_at,
          head_sha: change === 'input' ? ADVANCED_HEAD : HEAD
        })
      );

      expect(start).not.toHaveBeenCalled();
    }
  );

  test('adopts an unacknowledged running recheck across restart and retains its launch limit', async () => {
    const start = vi.fn(() => ({
      ok: true,
      process_identity: { pid: 1, pgid: 1, started_at: Date.now() },
      log_path: path.join(root, 'recheck.log')
    }));
    const dependencies = {
      gitRun: gitForVerify({ verify: true }),
      resolveBase: async () => ({ ok: true, base: 'main', base_oid: BASE }),
      gh: {
        prDetail: async () => ({
          state: 'ok',
          data: {
            url: pr_url,
            number: 7,
            head_sha: HEAD,
            base_ref: 'main',
            state: 'OPEN',
            is_cross_repository: false
          }
        })
      },
      runner: {
        start,
        readLaunchMarker: () => null,
        readMarker: () => null,
        processController: { probe: () => ({ state: 'owned' }) }
      },
      verifyCheckout: {
        materialize: async () => ({ ok: true, path: root, tree_sha: TREE }),
        cleanup: vi.fn()
      }
    };
    const first = coordinatorFor(dependencies);
    const retry_requested_at = resumeFollowup(first.store);
    const candidate = verifyCandidate({ pr_url, retry_requested_at });

    const launched = await first.coordinator.ensureVerify(candidate);
    const resumed = coordinatorFor(dependencies);
    const replay = await resumed.coordinator.ensureVerify(candidate);

    expect(launched.ok).toBe(true);
    expect(replay).toMatchObject({
      ok: true,
      operation_id: launched.operation_id,
      adopted: true
    });
    expect(start).toHaveBeenCalledTimes(1);
  });

  test('reports an opted-out verify lane as declared but with no script', async () => {
    const { store, coordinator } = coordinatorFor({
      gitRun: gitForVerify({ verify: true })
    });
    optOut('verify', store);

    const result = await coordinator.hasConfig(BASE);

    expect(result).toEqual({
      ok: true,
      present: true,
      verify_script_path: null,
      verify_timeout_ms: null,
      verify_opted_out: true,
      deploy_opted_out: false
    });
  });

  test('reports an opted-out deploy lane without hiding the verify script', async () => {
    const { store, coordinator } = coordinatorFor({
      gitRun: gitForVerify({ verify: true })
    });
    optOut('deploy', store);

    const result = await coordinator.hasConfig(BASE);

    expect(result).toMatchObject({
      present: true,
      verify_script_path: 'repo-ops/script/verify',
      verify_opted_out: false,
      deploy_opted_out: true
    });
  });

  test('makes ensureVerify inert without materializing a candidate', async () => {
    const materialize = vi.fn();
    const { store, coordinator } = coordinatorFor({
      gitRun: gitForVerify({ verify: true }),
      verifyCheckout: { materialize }
    });
    optOut('verify', store);

    const result = await coordinator.ensureVerify(verifyCandidate());

    expect(result).toEqual({ ok: true, inert: true, opted_out: true });
    expect(materialize).not.toHaveBeenCalled();
    expect(store.snapshot(root).repo_operations).toEqual({});
  });

  test('creates the verify operation again once the workspace opts back in', async () => {
    const materialize = vi.fn(async () => ({
      ok: true,
      path: root,
      tree_sha: TREE
    }));
    const { store, coordinator } = coordinatorFor({
      gitRun: gitForVerify({ verify: true }),
      verifyCheckout: { materialize, cleanup: vi.fn() }
    });
    optOut('verify', store);
    store.setRepoOpsOptOut(root, {
      expected_revision: store.snapshot(root).revision,
      kind: 'verify',
      opted_out: false
    });

    const result = await coordinator.ensureVerify(verifyCandidate());

    expect(result.inert).toBeUndefined();
    expect(materialize).toHaveBeenCalled();
  });

  test('stops a verify candidate opted out while the checkout materializes', async () => {
    const cleanup = vi.fn(async () => ({ ok: true }));
    /** @type {any} */
    let opened_store = null;
    const materialize = vi.fn(async () => {
      optOut('verify', opened_store);
      return { ok: true, path: root, tree_sha: TREE };
    });
    const { store, coordinator } = coordinatorFor({
      gitRun: gitForVerify({ verify: true }),
      verifyCheckout: { materialize, cleanup }
    });
    opened_store = store;

    const result = await coordinator.ensureVerify(verifyCandidate());

    expect(result).toEqual({ ok: true, inert: true, opted_out: true });
    expect(cleanup).toHaveBeenCalledWith({ repo: root, path: root });
    expect(store.snapshot(root).repo_operations).toEqual({});
  });

  test('stops a deploy operation opted out while subjects are checked', async () => {
    const start = vi.fn();
    /** @type {any} */
    let opened_store = null;
    const target_git = gitForTargetPolicy();
    const { store, coordinator } = coordinatorFor({
      gitRun: vi.fn(async (/** @type {string[]} */ args) => {
        if (args[0] === 'merge-base') {
          optOut('deploy', opened_store);
        }
        return target_git(args);
      }),
      runner: {
        start,
        readMarker: () => null,
        readLaunchMarker: () => null,
        processController: { probe: () => ({ state: 'owned' }) }
      }
    });
    opened_store = store;

    const result = await coordinator.ensureDeploy({
      target_base: 'main',
      target_sha: TARGET,
      subjects: [{ bead_id: 'UI-1', merged_sha: HEAD }]
    });

    expect(result).toEqual({ ok: true, inert: true, opted_out: true });
    expect(start).not.toHaveBeenCalled();
    expect(store.snapshot(root).repo_operations).toEqual({});
  });

  test('makes ensureDeploy inert without asking the runner to spawn', async () => {
    const start = vi.fn();
    const { store, coordinator } = coordinatorFor({
      runner: {
        start,
        readMarker: () => null,
        readLaunchMarker: () => null,
        processController: { probe: () => ({ state: 'owned' }) }
      }
    });
    optOut('deploy', store);

    const result = await coordinator.ensureDeploy({
      target_base: 'main',
      target_sha: TARGET,
      subjects: [{ bead_id: 'UI-1', merged_sha: HEAD }]
    });

    expect(result).toEqual({ ok: true, inert: true, opted_out: true });
    expect(start).not.toHaveBeenCalled();
    expect(store.snapshot(root).repo_operations).toEqual({});
  });

  test('leaves the deploy lane running when only verify is opted out', async () => {
    const { store, coordinator } = coordinatorFor();
    optOut('verify', store);

    const result = await coordinator.ensureDeploy({
      target_base: 'main',
      target_sha: TARGET,
      subjects: [{ bead_id: 'UI-1', merged_sha: HEAD }]
    });

    expect(result.inert).toBeUndefined();
    expect(typeof result.operation_id).toBe('string');
  });
});

describe('deploy runs the merged commit declaration (UI-ymcx)', () => {
  const OLD_BLOB = '5'.repeat(40);
  const NEW_BLOB = 'f'.repeat(40);
  const WORKTREE = path.join('.worktrees', '.repo-ops-deploy');

  /**
   * Fake git keyed per commit, so a merge can change what its tree declares.
   *
   * @param {Record<string, { blob_sha: string, timeout_ms?: number }>} trees
   */
  function gitForTrees(trees) {
    /** @param {string[]} args - Git arguments. */
    return async (args) => {
      if (args[0] === 'merge-base' || args[0] === 'rev-parse') {
        return { code: 0, stdout: '', stderr: '' };
      }
      const tree = trees[String(args[1]).split(':')[0]];
      if (args[0] === 'show') {
        return tree
          ? {
              code: 0,
              stdout:
                tree.timeout_ms === undefined
                  ? CONFIG
                  : `${CONFIG}\ntimeout_ms = ${tree.timeout_ms}`,
              stderr: ''
            }
          : { code: 128, stdout: '', stderr: 'missing' };
      }
      if (args[0] === 'ls-tree') {
        if (!tree) {
          return { code: 0, stdout: '', stderr: '' };
        }
        const entry =
          args.at(-1) === 'repo-ops/config.toml'
            ? `100644 blob ${'c'.repeat(40)}\trepo-ops/config.toml`
            : `100755 blob ${tree.blob_sha}\trepo-ops/script/deploy`;
        return { code: 0, stdout: entry, stderr: '' };
      }
      return { code: 1, stdout: '', stderr: 'unexpected' };
    };
  }

  /**
   * A runner that records what it was asked to spawn.
   *
   * @param {{ probe?: string }} [options]
   */
  function spawnRecorder(options = {}) {
    return {
      start: vi.fn(() => ({
        ok: true,
        process_identity: { pid: 1, pgid: 1, started_at: 1 },
        log_path: path.join(root, 'operation.log')
      })),
      readMarker: () => null,
      readLaunchMarker: () => null,
      processController: { probe: () => ({ state: options.probe ?? 'owned' }) }
    };
  }

  /**
   * Seed one deploy record the way the previous-base rule wrote it: its policy
   * SHA is the previous base and its blob is that base's script.
   *
   * @param {any} store
   */
  function seedOldRuleRecord(store) {
    store.ensureRepoOperation(root, {
      operation_id: 'old-rule',
      repo_id: root,
      kind: 'deploy',
      subjects: [{ bead_id: 'UI-x', merged_sha: TARGET }],
      effective_base_sha: BASE,
      target_base: 'main',
      script_path: 'repo-ops/script/deploy',
      script_mode: '100755',
      script_blob_sha: OLD_BLOB
    });
  }

  /** @param {any} store */
  function startOldRuleRecord(store) {
    store.startRepoOperation(root, {
      operation_id: 'old-rule',
      attempt_id: store.snapshot(root).repo_operations['old-rule'].attempt_id,
      process_identity: { pid: 1, pgid: 1, started_at: 1 },
      log_path: path.join(root, 'operation.log'),
      target_sha: TARGET
    });
  }

  test('spawns the deploy worktree target script on a merge that changes it', async () => {
    const runner = spawnRecorder();
    const materialize = vi.fn();
    const { coordinator } = coordinatorFor({
      runner,
      transition: { materialize, reclaim: () => {} },
      gitRun: gitForTrees({
        [BASE]: { blob_sha: OLD_BLOB },
        [TARGET]: { blob_sha: NEW_BLOB }
      })
    });

    await coordinator.ensureDeploy({ ...FIRST_DEPLOY, target_sha: TARGET });

    expect(materialize).not.toHaveBeenCalled();
    expect(runner.start).toHaveBeenCalledWith(
      expect.objectContaining({
        script_path: path.join(root, WORKTREE, 'repo-ops/script/deploy'),
        target_sha: TARGET
      })
    );
  });

  test('spawns without approval when only the target declares deploy', async () => {
    const runner = spawnRecorder();
    const { store, coordinator } = coordinatorFor({
      runner,
      gitRun: gitForTrees({ [TARGET]: { blob_sha: NEW_BLOB } })
    });

    const result = await coordinator.ensureDeploy({
      ...FIRST_DEPLOY,
      target_sha: TARGET
    });

    expect(runner.start).toHaveBeenCalledOnce();
    expect(
      store.snapshot(root).repo_operations[String(result.operation_id)]
    ).toMatchObject({ state: 'running', script_blob_sha: NEW_BLOB });
  });

  test('stays inert when the target removed the deploy declaration', async () => {
    const runner = spawnRecorder();
    const { store, coordinator } = coordinatorFor({
      runner,
      gitRun: gitForTrees({ [BASE]: { blob_sha: OLD_BLOB } })
    });

    const result = await coordinator.ensureDeploy({
      ...FIRST_DEPLOY,
      target_sha: TARGET
    });

    expect(result).toEqual({ ok: true, inert: true });
    expect(runner.start).not.toHaveBeenCalled();
    expect(store.snapshot(root).repo_operations).toEqual({});
  });

  test('records the target SHA as the policy SHA of a new deploy', async () => {
    const { store, coordinator } = coordinatorFor({
      runner: spawnRecorder(),
      gitRun: gitForTrees({ [TARGET]: { blob_sha: NEW_BLOB } })
    });

    const result = await coordinator.ensureDeploy({
      ...FIRST_DEPLOY,
      target_sha: TARGET
    });

    expect(
      store.snapshot(root).repo_operations[String(result.operation_id)]
        .effective_base_sha
    ).toBe(TARGET);
  });

  test('launches a waiting record at its recorded target after the remote moved', async () => {
    const runner = spawnRecorder();
    const bindTarget = vi.fn(async () => ({
      ok: true,
      target_sha: ADVANCED_HEAD
    }));
    const { store, coordinator } = coordinatorFor({
      runner,
      deployWorktree: {
        bindTarget,
        readState: async () => ({ ok: true, head: null, clean: true }),
        ensureAligned: async () => ({
          ok: true,
          path: path.join(root, WORKTREE),
          target_sha: TARGET
        }),
        verifyCovered: async () => ({ ok: true }),
        verifyAligned: async () => ({ ok: true })
      },
      gitRun: gitForTrees({
        [TARGET]: { blob_sha: OLD_BLOB },
        [ADVANCED_HEAD]: { blob_sha: NEW_BLOB }
      })
    });
    store.ensureRepoOperation(root, {
      operation_id: 'running-deploy',
      repo_id: root,
      kind: 'deploy',
      subjects: [{ bead_id: 'UI-0', merged_sha: BASE }],
      effective_base_sha: BASE,
      target_base: 'main',
      script_mode: '100755',
      script_blob_sha: OLD_BLOB
    });
    store.startRepoOperation(root, {
      operation_id: 'running-deploy',
      attempt_id:
        store.snapshot(root).repo_operations['running-deploy'].attempt_id,
      process_identity: { pid: 7, pgid: 7, started_at: 1 },
      log_path: path.join(root, 'running.log'),
      target_sha: BASE
    });
    const queued = await coordinator.ensureDeploy({
      ...FIRST_DEPLOY,
      target_sha: TARGET
    });
    store.settleRepoOperation(root, {
      operation_id: 'running-deploy',
      attempt_id:
        store.snapshot(root).repo_operations['running-deploy'].attempt_id,
      exit_code: 0,
      signal: null
    });

    await coordinator.reconcile(root);

    expect(bindTarget).not.toHaveBeenCalled();
    expect(
      store.snapshot(root).repo_operations[String(queued.operation_id)]
    ).toMatchObject({
      state: 'running',
      target_sha: TARGET,
      script_blob_sha: OLD_BLOB
    });
  });

  test('re-adopts a merge that changed script and timeout after a restart', async () => {
    const gitRun = gitForTrees({
      [BASE]: { blob_sha: OLD_BLOB, timeout_ms: 1000 },
      [TARGET]: { blob_sha: NEW_BLOB, timeout_ms: 4321 }
    });
    const { coordinator } = coordinatorFor({
      runner: spawnRecorder(),
      gitRun
    });
    const started = await coordinator.ensureDeploy({
      ...FIRST_DEPLOY,
      target_sha: TARGET
    });
    const restarted = createRepoOperationCoordinator({
      workspace: root,
      repo: root,
      store: createQueueStore({
        filePathFor: (workspace) => path.join(workspace, 'queue.json')
      }),
      locks: createLockManager(),
      gitRun,
      runner: /** @type {never} */ (spawnRecorder())
    });

    const found = await restarted.findExactDeployOperation({
      target_base: 'main',
      bead_id: 'UI-x',
      merged_sha: TARGET
    });

    expect(found).toEqual({
      operation_id: started.operation_id,
      timeout_ms: 4321
    });
  });

  test('adopts an old-rule record after a restart through its recorded base', async () => {
    const { store, coordinator } = coordinatorFor({
      runner: spawnRecorder(),
      gitRun: gitForTrees({
        [BASE]: { blob_sha: OLD_BLOB, timeout_ms: 1000 },
        [TARGET]: { blob_sha: NEW_BLOB, timeout_ms: 4321 }
      })
    });
    seedOldRuleRecord(store);
    startOldRuleRecord(store);

    const found = await coordinator.findExactDeployOperation({
      target_base: 'main',
      bead_id: 'UI-x',
      merged_sha: TARGET
    });

    expect(found).toEqual({ operation_id: 'old-rule', timeout_ms: 1000 });
  });

  test('ends the retry of an old-rule record as repo_ops_policy_drift', async () => {
    const runner = spawnRecorder({ probe: 'gone' });
    const { store, coordinator } = coordinatorFor({
      runner,
      gitRun: gitForTrees({
        [BASE]: { blob_sha: OLD_BLOB },
        [TARGET]: { blob_sha: NEW_BLOB }
      })
    });
    seedOldRuleRecord(store);
    startOldRuleRecord(store);
    await coordinator.reconcile(root);
    expect(store.snapshot(root).repo_operations['old-rule'].state).toBe(
      'retry_pending'
    );

    await coordinator.reconcile(root);

    expect(runner.start).not.toHaveBeenCalled();
    expect(store.snapshot(root).repo_operations['old-rule']).toMatchObject({
      state: 'failed',
      retry: { blocked_reason: 'repo_ops_policy_drift' }
    });
  });

  test('ends an unpinned queued old-rule record as repo_ops_policy_drift', async () => {
    const runner = spawnRecorder();
    const { store, coordinator } = coordinatorFor({
      runner,
      gitRun: gitForTrees({
        [BASE]: { blob_sha: OLD_BLOB },
        [TARGET]: { blob_sha: NEW_BLOB }
      })
    });
    seedOldRuleRecord(store);

    await coordinator.reconcile(root);

    expect(runner.start).not.toHaveBeenCalled();
    expect(store.snapshot(root).repo_operations['old-rule']).toMatchObject({
      state: 'failed',
      failure: { code: 'repo_ops_policy_drift' }
    });
  });

  /**
   * Leave the seeded old-rule record terminally failed at TARGET.
   *
   * @param {any} store
   */
  function failOldRuleRecord(store) {
    startOldRuleRecord(store);
    store.settleRepoOperation(root, {
      operation_id: 'old-rule',
      attempt_id: store.snapshot(root).repo_operations['old-rule'].attempt_id,
      exit_code: 1,
      signal: null,
      failure: {
        code: 'script_failed',
        fingerprint: 'old',
        detail: '',
        interrupted: false
      }
    });
  }

  test('adopts an old-rule failure when no person authorized a retry', async () => {
    const runner = spawnRecorder();
    const { store, coordinator } = coordinatorFor({
      runner,
      gitRun: gitForTrees({ [TARGET]: { blob_sha: NEW_BLOB } })
    });
    seedOldRuleRecord(store);
    failOldRuleRecord(store);

    const ensured = await coordinator.ensureDeploy({
      target_base: 'main',
      subjects: [{ bead_id: 'UI-x', merged_sha: TARGET }],
      target_sha: TARGET
    });

    expect(ensured).toMatchObject({ operation_id: 'old-rule', adopted: true });
    expect(runner.start).not.toHaveBeenCalled();
  });

  test('records a cleanup retry of an old-rule failure as its successor', async () => {
    const runner = spawnRecorder();
    const { store, coordinator } = coordinatorFor({
      runner,
      gitRun: gitForTrees({ [TARGET]: { blob_sha: NEW_BLOB } })
    });
    seedOldRuleRecord(store);
    failOldRuleRecord(store);

    const retried = await coordinator.ensureDeploy({
      target_base: 'main',
      subjects: [{ bead_id: 'UI-x', merged_sha: TARGET }],
      target_sha: TARGET,
      retry_authorized: true
    });

    expect(
      store.snapshot(root).repo_operations[String(retried.operation_id)]
    ).toMatchObject({
      retry_of: 'old-rule',
      effective_base_sha: TARGET,
      script_blob_sha: NEW_BLOB
    });
  });

  test('finds the successor of an old-rule failure after a restart', async () => {
    const runner = spawnRecorder();
    const { store, coordinator } = coordinatorFor({
      runner,
      gitRun: gitForTrees({ [TARGET]: { blob_sha: NEW_BLOB } })
    });
    seedOldRuleRecord(store);
    failOldRuleRecord(store);
    const retried = await coordinator.ensureDeploy({
      target_base: 'main',
      subjects: [{ bead_id: 'UI-x', merged_sha: TARGET }],
      target_sha: TARGET,
      retry_authorized: true
    });

    const found = await coordinator.findExactDeployOperation({
      target_base: 'main',
      bead_id: 'UI-x',
      merged_sha: TARGET
    });

    expect(found?.operation_id).toBe(retried.operation_id);
  });

  test('deploys another merge at the tip an old-rule failure names', async () => {
    const runner = spawnRecorder();
    const { store, coordinator } = coordinatorFor({
      runner,
      gitRun: gitForTrees({ [TARGET]: { blob_sha: NEW_BLOB } })
    });
    seedOldRuleRecord(store);
    failOldRuleRecord(store);

    const ensured = await coordinator.ensureDeploy({
      target_base: 'main',
      subjects: [{ bead_id: 'UI-y', merged_sha: TARGET }],
      target_sha: TARGET
    });

    expect(ensured.operation_id).not.toBe('old-rule');
    expect(
      store.snapshot(root).repo_operations[String(ensured.operation_id)]
    ).toMatchObject({ effective_base_sha: TARGET, script_blob_sha: NEW_BLOB });
  });

  test('runs a cleanup retry successor from the target commit', async () => {
    const runner = spawnRecorder();
    const { store, coordinator } = coordinatorFor({
      runner,
      gitRun: gitForTrees({ [TARGET]: { blob_sha: NEW_BLOB } })
    });
    const first = await coordinator.ensureDeploy({
      ...FIRST_DEPLOY,
      target_sha: TARGET
    });
    store.settleRepoOperation(root, {
      operation_id: String(first.operation_id),
      attempt_id:
        store.snapshot(root).repo_operations[String(first.operation_id)]
          .attempt_id,
      exit_code: 1,
      signal: null,
      failure: {
        code: 'script_failed',
        fingerprint: 'old',
        detail: '',
        interrupted: false
      }
    });

    const retried = await coordinator.ensureDeploy({
      ...FIRST_DEPLOY,
      target_sha: TARGET,
      retry_authorized: true
    });

    expect(
      store.snapshot(root).repo_operations[String(retried.operation_id)]
    ).toMatchObject({
      retry_of: first.operation_id,
      effective_base_sha: TARGET,
      target_sha: TARGET,
      script_blob_sha: NEW_BLOB
    });
  });
});

describe('manual deploy run', () => {
  const RESOLVED_BASE = {
    ok: true,
    base: 'main',
    declared: true,
    remote: 'upstream',
    remote_ref: 'refs/remotes/upstream/main',
    base_oid: TARGET,
    local_only: false
  };

  /**
   * @param {any} [overrides]
   */
  function manualCoordinatorFor(overrides = {}) {
    return coordinatorFor({
      resolveBase: async () => RESOLVED_BASE,
      ...overrides
    });
  }

  /**
   * Seed one terminal deploy record whose target is deliberately NOT the tip:
   * the git fake only declares `[deploy]` at the tip, so a policy read that used
   * this SHA would find no declaration.
   *
   * @param {any} store
   */
  function seedPreviousSuccess(store) {
    store.ensureRepoOperation(root, {
      operation_id: 'previous-deploy',
      repo_id: root,
      kind: 'deploy',
      subjects: [{ bead_id: 'UI-1', merged_sha: HEAD }],
      effective_base_sha: BASE,
      target_base: 'main',
      script_mode: '100755',
      script_blob_sha: '5'.repeat(40)
    });
    const seeded = store.snapshot(root).repo_operations['previous-deploy'];
    store.startRepoOperation(root, {
      operation_id: 'previous-deploy',
      attempt_id: seeded.attempt_id,
      process_identity: { pid: 9, pgid: 9, started_at: 1 },
      log_path: path.join(root, 'previous.log'),
      target_sha: HEAD
    });
    store.settleRepoOperation(root, {
      operation_id: 'previous-deploy',
      attempt_id: seeded.attempt_id,
      exit_code: 0,
      signal: null
    });
  }

  /** @param {Record<string, any>} [options] */
  function manualQueue(options = {}) {
    const starts = /** @type {any[]} */ ([]);
    const launches = new Map();
    const markers = new Map();
    const state = {
      busy: false,
      tip: TARGET,
      alive: true,
      // A script group whose supervisor or leader is already gone.
      leftover_pid: /** @type {number|null} */ (null),
      head: /** @type {string|null} */ (null)
    };
    const runner = {
      start(/** @type {any} */ input) {
        starts.push(input);
        const identity = {
          pid: 100 + starts.length,
          pgid: 100 + starts.length,
          started_at: options.now?.() ?? Date.now()
        };
        const log_path = path.join(root, 'deploy.log');
        launches.set(input.operation_id, {
          ...identity,
          log_path,
          target_sha: input.target_sha,
          script_identity: identity
        });
        return { ok: true, process_identity: identity, log_path };
      },
      readLaunchMarker: (/** @type {string} */ _ws, /** @type {string} */ id) =>
        launches.get(id) ?? null,
      readMarker: (/** @type {string} */ _ws, /** @type {string} */ id) =>
        markers.get(id) ?? null,
      processController: {
        probe: (/** @type {{ pid: number }} */ identity) => {
          if (state.alive) {
            return { state: 'owned' };
          }
          return {
            state: identity.pid === state.leftover_pid ? 'unknown' : 'gone'
          };
        }
      }
    };
    const git = gitWithAncestry(options.ancestry || {}, {
      config: CONFIG + '\ntimeout_mode = "progress"'
    });
    const restart = () =>
      manualCoordinatorFor({
        runner,
        resolveBase: async () => ({ ...RESOLVED_BASE, base_oid: state.tip }),
        gitRun: async (/** @type {string[]} */ args) => {
          if (
            options.deploy_script &&
            args[0] === 'show' &&
            args[1].endsWith(':repo-ops/script/deploy')
          ) {
            return { code: 0, stdout: options.deploy_script, stderr: '' };
          }
          if (
            ['ls-tree', 'show'].includes(args[0]) &&
            args[1].startsWith(ADVANCED_HEAD)
          ) {
            const response = await git([
              args[0],
              args[1].replace(ADVANCED_HEAD, TARGET),
              ...args.slice(2)
            ]);
            return {
              ...response,
              stdout: response.stdout.replace('d'.repeat(40), 'a'.repeat(40))
            };
          }
          return git(args);
        },
        deployLock: async () =>
          state.busy
            ? { ok: false, code: 'deploy_lock_busy' }
            : { ok: true, release: async () => {} },
        deployWorktree: {
          bindTarget: async () => ({ ok: true, target_sha: state.tip }),
          readState: async () => ({ ok: true, clean: true, head: state.head }),
          ensureAligned: async () => ({ ok: true, path: root }),
          verifyAligned: async () => ({ ok: true })
        },
        ...options
      });
    /**
     * @param {string} id
     * @param {number} [exit_code]
     */
    function finish(id, exit_code = 0) {
      const launch = launches.get(id);
      markers.set(id, {
        exit_code,
        signal: null,
        started_at: launch.started_at,
        finished_at: launch.started_at + 1,
        target_sha: launch.target_sha
      });
    }
    return { ...restart(), restart, starts, state, launches, markers, finish };
  }

  /** @param {ReturnType<typeof createQueueStore>} store
   * @param {string} operation_id
   * @param {Record<string, any>} [patch] */
  function queueAutomatic(store, operation_id, patch = {}) {
    const result = store.ensureRepoOperation(root, {
      operation_id,
      repo_id: root,
      kind: 'deploy',
      subjects: [{ bead_id: 'UI-' + operation_id, merged_sha: HEAD }],
      effective_base_sha: TARGET,
      target_base: 'main',
      target_sha: TARGET,
      script_mode: '100755',
      script_blob_sha: 'd'.repeat(40),
      timeout_mode: 'progress',
      timeout_ms: 600000,
      ...patch
    });
    return result.queue.repo_operations[operation_id].attempt_id;
  }

  test('두 수동 요청의 결과를 확인해야 뒤의 자동 배포가 순번을 받는다', async () => {
    const { coordinator, store, starts, finish, restart } = manualQueue();
    for (const request_id of ['first', 'second']) {
      await coordinator.requestManualDeploy({
        request_id,
        placement: 'normal'
      });
      await coordinator.reconcile(root);
      finish(starts.at(-1).operation_id, 124);
      await coordinator.reconcile(root);
    }
    queueAutomatic(store, 'next');
    const { coordinator: restored, store: journal } = restart();
    const receipts = journal.snapshot(root).manual_deploy_requests;
    const position = () =>
      restored.operationWaits(journal.snapshot(root)).get('next')?.position;
    const positions = [position()];
    const before = starts.length;

    for (const receipt of receipts) {
      const id = String(receipt.execution_id);
      const target = selection(journal, id);
      expect(target.execution_hold).toBe('deployment_unconfirmed');
      const result = await restored.confirmDeployment({
        ...target,
        target_sha: TARGET,
        confirmed: true,
        service_checked: true
      });
      expect(result.ok).toBe(true);
      positions.push(position());
    }

    expect(positions).toEqual([null, null, 1]);
    expect(starts).toHaveLength(before);
    expect(before).toBe(2);
    for (const receipt of receipts) {
      expect(restored.observe(String(receipt.execution_id))).toMatchObject({
        source: 'manual',
        manual_request: receipt.operation_id,
        state: 'failed',
        failure: { code: 'timeout' },
        log_path: path.join(root, 'deploy.log')
      });
    }
  });

  test('두 보류를 개별 확인한 뒤 후속 대기를 재판정한다', async () => {
    const { coordinator, store, starts, launches, finish } = manualQueue();
    for (const id of ['first', 'second']) {
      const attempt_id = queueAutomatic(store, id, { timeout_mode: 'total' });
      const identity = {
        pid: id === 'first' ? 501 : 502,
        pgid: id === 'first' ? 501 : 502,
        started_at: Date.now()
      };
      const log_path = path.join(root, id + '.log');
      launches.set(id, { ...identity, target_sha: TARGET, log_path });
      store.startRepoOperation(root, {
        operation_id: id,
        attempt_id,
        process_identity: identity,
        log_path
      });
      if (id === 'second') {
        store.requestRepoOperationCancel(root, {
          operation_id: id,
          attempt_id,
          repo_id: root,
          ...identity
        });
      }
      finish(id, 124);
      store.holdRepoOperation(root, {
        operation_id: id,
        attempt_id,
        hold: 'deployment_unconfirmed',
        reason: id === 'first' ? 'timeout:aligned' : 'cancelled:aligned',
        exit_code: 124
      });
    }
    queueAutomatic(store, 'next');
    const position = () =>
      coordinator.operationWaits(store.snapshot(root)).get('next')?.position;
    /** @param {string} id */
    const check = (id) =>
      coordinator.confirmDeployment({
        ...selection(store, id),
        target_sha: TARGET,
        confirmed: true,
        service_checked: true
      });

    const before = position();
    const first = await check('first');
    const remaining = position();
    const second = await check('second');

    expect([before, first.ok, remaining, second.ok, position()]).toEqual([
      null,
      true,
      null,
      true,
      1
    ]);
    expect(coordinator.observe('first')).toMatchObject({
      state: 'failed',
      log_path: path.join(root, 'first.log')
    });
    expect(coordinator.observe('second')).toMatchObject({
      state: 'cancelled',
      log_path: path.join(root, 'second.log')
    });
    expect(starts).toHaveLength(0);
  });

  test.each([
    'busy',
    'target',
    'unchecked',
    'exit',
    'success',
    'changed',
    'timeout_reason',
    'different_exit',
    'raw_exit',
    'group_unknown',
    'legacy'
  ])('진행 신호가 없는 자동 배포를 개별 확인한다 · %s', async (scenario) => {
    const { coordinator, store, state, launches, starts, finish, markers } =
      manualQueue();
    const operation_id = 'auto';
    const attempt_id = queueAutomatic(store, operation_id, {
      timeout_mode: 'total'
    });
    const process_identity = { pid: 555, pgid: 555, started_at: Date.now() };
    const log_path = path.join(root, 'deploy.log');
    store.startRepoOperation(root, {
      operation_id,
      attempt_id,
      process_identity,
      log_path
    });
    launches.set(operation_id, {
      ...process_identity,
      log_path,
      target_sha: TARGET
    });
    if (scenario !== 'exit') {
      finish(operation_id, 0);
    }
    if (scenario === 'raw_exit') {
      markers.get(operation_id).raw_exit_code = 2;
    }
    if (scenario === 'group_unknown') {
      markers.get(operation_id).cleanup_unconfirmed = true;
    }
    store.holdRepoOperation(root, {
      operation_id,
      attempt_id,
      hold: 'deployment_unconfirmed',
      reason:
        scenario === 'timeout_reason'
          ? 'timeout:aligned'
          : 'deployment_readback_failed',
      exit_code: scenario === 'different_exit' ? 124 : 0
    });
    state.busy = scenario === 'busy';
    const observed = selection(store, operation_id);
    const before = store.snapshot(root);

    const result = await coordinator.confirmDeployment({
      ...(scenario === 'legacy'
        ? {}
        : {
            ...observed,
            service_checked: scenario !== 'unchecked',
            hold_reason:
              scenario === 'changed'
                ? 'interrupted:aligned'
                : observed.hold_reason
          }),
      repo_id: root,
      operation_id,
      attempt_id,
      confirmed: true,
      target_sha: scenario === 'target' ? HEAD : TARGET
    });

    if (scenario === 'success') {
      expect(result.ok).toBe(true);
      expect(coordinator.observe(operation_id)?.state).toBe('succeeded');
    } else {
      expect(result.ok).toBe(false);
      expect(store.snapshot(root)).toEqual(before);
    }
    expect(starts).toHaveLength(0);
  });

  test('announces one manual request through restart and duplicate delivery', async () => {
    /** @type {string[]} */
    const messages = [];
    const notify = createNotifier({
      getConfig: () => ({ worker_notify: { enabled: true, cmd: ['push'] } }),
      spawnImpl: (_, args) => {
        messages.push(args.join(' '));
      }
    });
    const { coordinator, restart, starts, finish } = manualQueue({ notify });
    const request = { request_id: 'once' };

    await Promise.all([
      coordinator.requestManualDeploy(request),
      coordinator.requestManualDeploy(request)
    ]);
    await coordinator.reconcile(root);
    const restored = restart().coordinator;
    await restored.requestManualDeploy(request);
    finish(starts[0].operation_id);
    await restored.reconcile(root);
    await restored.reconcile(root);

    expect(messages).toEqual([
      expect.stringMatching(/접수[\s\S]*1번째/),
      expect.stringMatching(/시작[\s\S]*bbbbbbb/),
      expect.stringMatching(/성공[\s\S]*소요/)
    ]);
    expect(
      messages.every((message) => message.includes(path.basename(root)))
    ).toBe(true);
    expect(starts).toHaveLength(1);
  });

  test('edits the original start after restart with only a structured step and elapsed time', async () => {
    let time = 1000;
    const message = { channel: '111111111111111111', id: '222222222222222222' };
    const manualDeploy = vi.fn(
      /** @type {import('./manual-deploy-notifications.js').SendNotice} */ (
        async (text) => (text.includes('시작') ? message : null)
      )
    );
    const { coordinator, store, starts, restart } = manualQueue({
      notify: { manualDeploy },
      now: () => time,
      storeNow: () => time
    });
    await coordinator.requestManualDeploy();
    await coordinator.reconcile(root);
    const run = store.snapshot(root).repo_operations[starts[0].operation_id];
    fs.writeFileSync(
      String(run.log_path),
      formatBoundaryLine(
        { event: 'start', attempt_id: run.attempt_id, at: time },
        false
      ) + 'repo-ops deploy: step 2/4: 번들 생성\nraw-secret-output\n'
    );

    time += 31000;
    const restored = restart().coordinator;
    await restored.reconcile(root);
    await restored.reconcile(root);

    const edits = manualDeploy.mock.calls.filter(([, edit]) => edit);
    expect(edits).toEqual([
      [expect.stringMatching(/2\/4.*번들 생성.*31초/), message]
    ]);
    expect(JSON.stringify(manualDeploy.mock.calls)).not.toContain(
      'raw-secret-output'
    );
  });

  test('posts and edits manual progress in a repository with issue threads', async () => {
    let time = 1000;
    const message = { channel: '111111111111111111', id: '222222222222222222' };
    /** @type {Array<{ text: string, edit: any }>} */
    const posts = [];
    const { coordinator, starts } = manualQueue({
      notify: createNotifier({
        getConfig: () => ({
          worker_notify: {
            enabled: true,
            cmd: ['discord', '--channel', 'worker']
          }
        }),
        discordOnly: () => true,
        discordProgress: async (text, edit) => {
          posts.push({ text, edit });
          return message;
        }
      }),
      now: () => time,
      storeNow: () => time
    });

    await coordinator.requestManualDeploy();
    await coordinator.reconcile(root);
    time += 31000;
    await coordinator.reconcile(root);

    expect(starts).toHaveLength(1);
    expect(posts).toEqual([
      { text: expect.stringContaining('접수'), edit: null },
      { text: expect.stringContaining('시작'), edit: null },
      { text: expect.stringContaining('경과 31초'), edit: message }
    ]);
  });

  test('announces each five-minute delay once across restored queues even without step data', async () => {
    let time = 1000;
    const manualDeploy = vi.fn(
      /** @type {import('./manual-deploy-notifications.js').SendNotice} */ (
        async (text) =>
          text.includes('시작')
            ? { channel: '111111111111111111', id: '222222222222222222' }
            : null
      )
    );
    const { coordinator, state, restart } = manualQueue({
      notify: { manualDeploy },
      now: () => time,
      storeNow: () => time
    });
    state.busy = true;
    await coordinator.requestManualDeploy();

    time += 300000;
    await coordinator.reconcile(root);
    expect(manualDeploy).toHaveBeenCalledTimes(1);
    time += 1;
    await coordinator.reconcile(root);
    const next = restart().coordinator;
    await next.reconcile(root);
    state.busy = false;
    await next.reconcile(root);
    time += 300001;
    await next.reconcile(root);
    await restart().coordinator.reconcile(root);

    expect(
      manualDeploy.mock.calls.filter(([, edit]) => !edit).map(([text]) => text)
    ).toEqual([
      expect.stringContaining('접수'),
      expect.stringContaining('대기 지연'),
      expect.stringContaining('시작'),
      expect.stringContaining('실행 지연')
    ]);
    expect(
      manualDeploy.mock.calls.some(
        ([text, edit]) => edit && /실행 중.*300초/.test(text)
      )
    ).toBe(true);
  });

  test('keeps one failure conversation and reports the failed step without raw output after retry', async () => {
    /** @type {string[]} */
    const messages = [];
    const notify = createNotifier({
      getConfig: () => ({ worker_notify: { enabled: true, cmd: ['push'] } }),
      spawnImpl: (_, args) => {
        messages.push(args.join(' '));
      }
    });
    const launchForRepoOperation = vi.fn(async () => ({
      session: 'launched',
      tmux_session: 'work',
      tmux_window: 'diagnose'
    }));
    const { coordinator, store, finish, starts, restart, launches } =
      manualQueue({
        notify,
        failureConversation: { launchForRepoOperation }
      });
    await coordinator.requestManualDeploy({ request_id: 'failed' });
    await coordinator.reconcile(root);
    const id = starts[0].operation_id;
    finish(id, 1);
    await coordinator.reconcile(root);

    const next = restart();
    await next.coordinator.reconcile(root);
    const run = next.store.snapshot(root).repo_operations[id];
    const at = launches.get(id).started_at;
    fs.writeFileSync(
      String(run.log_path),
      formatBoundaryLine(
        { event: 'start', attempt_id: run.attempt_id, at },
        false
      ) +
        'repo-ops deploy: step 3/6: 설치\nraw-sensitive-failure\n' +
        formatBoundaryLine(
          { event: 'end', attempt_id: run.attempt_id, at: at + 1 },
          false
        )
    );
    finish(id, 1);
    await next.coordinator.reconcile(root);
    await next.coordinator.reconcile(root);

    expect(store.snapshot(root).manual_deploy_requests).toHaveLength(1);
    expect(next.store.snapshot(root).repo_operations[id].state).toBe('failed');
    expect(starts).toHaveLength(2);
    expect(launchForRepoOperation).toHaveBeenCalledTimes(1);
    expect(messages).toEqual([
      expect.stringContaining('접수'),
      expect.stringContaining('시작'),
      expect.stringContaining('재시도'),
      expect.stringMatching(/실패.*3\/6.*설치.*사유.*다음.*work:diagnose/s)
    ]);
    expect(messages.join(' ')).not.toContain('raw-sensitive-failure');
  });

  test('distinguishes withdrawal from an unconfirmed outcome and its later resolution', async () => {
    const manualDeploy = vi.fn(
      /** @type {import('./manual-deploy-notifications.js').SendNotice} */ (
        async () => null
      )
    );
    const { coordinator, store, starts, finish, restart } = manualQueue({
      notify: { manualDeploy },
      readPressure: async () => ({ state: 'inactive' })
    });
    const first = await coordinator.requestManualDeploy();
    await coordinator.cancel(
      String(first.operation_id),
      store.snapshot(root).revision
    );
    await coordinator.requestManualDeploy();
    await coordinator.reconcile(root);
    const id = starts[0].operation_id;

    finish(id, 124);
    await coordinator.reconcile(root);
    const next = restart();
    await next.coordinator.reconcile(root);
    await next.coordinator.confirmDeployment({
      operation_id: id,
      attempt_id: next.store.snapshot(root).repo_operations[id].attempt_id,
      repo_id: root,
      target_sha: TARGET,
      confirmed: true
    });
    await next.coordinator.reconcile(root);

    expect(manualDeploy.mock.calls.map(([text]) => text)).toEqual([
      expect.stringContaining('접수'),
      expect.stringContaining('취소'),
      expect.stringContaining('접수'),
      expect.stringContaining('시작'),
      expect.stringContaining('결과 미확인'),
      expect.stringContaining('실패')
    ]);
    expect(starts).toHaveLength(1);
  });

  test('recovers unsent events after an uncertain push without replaying that push or running again', async () => {
    /** @type {string[]} */
    const events = [];
    const manualDeploy = async (/** @type {string} */ text) => {
      events.push(text);
      if (text.includes('접수')) {
        return new Promise(() => {});
      }
      throw new Error('delivery unknown');
    };
    const { coordinator, finish, starts, restart } = manualQueue({
      notify: { manualDeploy }
    });
    await coordinator.requestManualDeploy({ request_id: 'slow' });
    await coordinator.reconcile(root);
    finish(starts[0].operation_id);
    await coordinator.reconcile(root);

    const restored = restart();
    await restored.coordinator.requestManualDeploy({ request_id: 'slow' });
    await restored.coordinator.reconcile(root);
    await restored.coordinator.reconcile(root);
    await new Promise((resolve) => setImmediate(resolve));

    expect(
      restored.store.snapshot(root).repo_operations[starts[0].operation_id]
        .state
    ).toBe('succeeded');
    expect(starts).toHaveLength(1);
    expect(events).toEqual([
      expect.stringContaining('접수'),
      expect.stringContaining('시작'),
      expect.stringContaining('성공')
    ]);
  });

  test('does not deliver a disabled start later when an earlier send completes', async () => {
    const config = { enabled: true, cmd: ['discord', '--channel', 'worker'] };
    let resume = () => {};
    const pending = new Promise((resolve) => {
      resume = () => resolve(null);
    });
    const discordProgress = vi.fn(async (/** @type {string} */ text) => {
      if (text.includes('접수')) {
        await pending;
      }
      return null;
    });
    const notify = createNotifier({
      getConfig: () => ({ worker_notify: config }),
      discordProgress
    });
    const { coordinator, starts, finish } = manualQueue({ notify });
    await coordinator.requestManualDeploy();

    config.enabled = false;
    await coordinator.reconcile(root);
    config.enabled = true;
    resume();
    await new Promise((resolve) => setImmediate(resolve));
    finish(starts[0].operation_id);
    await coordinator.reconcile(root);
    await new Promise((resolve) => setImmediate(resolve));

    expect(discordProgress.mock.calls.map(([text]) => text)).toEqual([
      expect.stringContaining('접수'),
      expect.stringContaining('성공')
    ]);
  });

  test.each([
    ['deploy', 'automatic'],
    ['verify', 'manual']
  ])('ignores an unrelated %s %s on recovery', async (kind, source) => {
    const manualDeploy = vi.fn(async () => null);
    const { coordinator, starts, restart } = manualQueue({
      notify: { manualDeploy }
    });
    await coordinator.requestManualDeploy();
    await coordinator.reconcile(root);
    const file = path.join(root, 'queue.json');
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    const run = data.repo_operations[starts[0].operation_id];
    Object.assign(run, {
      kind,
      source,
      manual_run_id: source === 'automatic' ? null : 1
    });
    data.manual_deploy_requests[0].notices = { sent: [] };
    fs.writeFileSync(file, JSON.stringify(data));
    manualDeploy.mockClear();

    const next = restart();
    next.coordinator.refreshNotices();

    expect(
      next.store.snapshot(root).repo_operations[starts[0].operation_id]
    ).toMatchObject({ kind, source });
    expect(manualDeploy).not.toHaveBeenCalled();
  });

  test('reports a lost deploy target without inventing a start or leaking transport failures', async () => {
    const manualDeploy = vi.fn(async (/** @type {string} */ text) => {
      if (text.includes('접수')) {
        throw new Error('private transport details');
      }
      return null;
    });
    const { coordinator, starts } = manualQueue({
      notify: { manualDeploy },
      resolveBase: async (/** @type {{force?:boolean}} */ options) =>
        options.force ? { ok: false } : RESOLVED_BASE
    });

    await coordinator.requestManualDeploy();
    await coordinator.reconcile(root);
    await coordinator.reconcile(root);

    expect(starts).toHaveLength(0);
    expect(manualDeploy.mock.calls.map(([text]) => text)).toEqual([
      expect.stringContaining('접수'),
      expect.stringMatching(/실패.*배포 준비.*대상 커밋.*다음/)
    ]);
  });

  test('observes delays crossed between polling and a transition', async () => {
    let time = 1000;
    const manualDeploy = vi.fn(
      /** @type {import('./manual-deploy-notifications.js').SendNotice} */ (
        async () => null
      )
    );
    const { coordinator, starts, finish, markers } = manualQueue({
      notify: { manualDeploy },
      now: () => time,
      storeNow: () => time
    });
    await coordinator.requestManualDeploy();

    time += 300001;
    await coordinator.reconcile(root);
    time += 300001;
    const id = starts[0].operation_id;
    finish(id);
    markers.get(id).finished_at = time;
    await coordinator.reconcile(root);
    await new Promise((resolve) => setImmediate(resolve));

    expect(manualDeploy.mock.calls.map(([text]) => text)).toEqual([
      expect.stringContaining('접수'),
      expect.stringContaining('대기 지연'),
      expect.stringContaining('시작'),
      expect.stringContaining('실행 지연'),
      expect.stringContaining('성공')
    ]);
  });

  test('reports a held manual deploy only once when early diagnosis is unavailable', async () => {
    const manualDeploy = vi.fn(async () => null);
    const needsHuman = vi.fn();
    const { coordinator, starts, finish } = manualQueue({
      notify: { manualDeploy, needsHuman },
      failureConversation: {
        autoLaunchEnabled: () => true,
        launchForRepoOperation: async () => ({ session: 'not_launched' })
      }
    });
    await coordinator.requestManualDeploy();
    await coordinator.reconcile(root);

    finish(starts[0].operation_id, 124);
    await coordinator.reconcile(root);
    await coordinator.reconcile(root);

    expect(manualDeploy).toHaveBeenCalledTimes(3);
    expect(needsHuman).not.toHaveBeenCalled();
  });

  test('cancels an unbound manual deploy and starts only the next receipt after restart', async () => {
    const { coordinator, store, restart, starts } = manualQueue({
      readPressure: async () => ({ state: 'inactive' })
    });
    const request = { request_id: 'withdraw' };
    const first = await coordinator.requestManualDeploy(request);
    await coordinator.requestManualDeploy({ request_id: 'keep' });
    const revision = store.snapshot(root).revision;

    const result = await coordinator.cancel(
      String(first.operation_id),
      revision
    );
    const restored = restart();
    await restored.coordinator.requestManualDeploy(request);
    await restored.coordinator.reconcile(root);

    expect(result.ok).toBe(true);
    expect(
      restored.store.snapshot(root).manual_deploy_requests[0]
    ).toMatchObject({
      execution_id: null,
      cancelled_at: expect.any(Number)
    });
    expect(starts.map((row) => row.deploy_request_id)).toEqual(['keep']);
  });

  test('defers a ready deployment without taking the lock and resumes once after restart', async () => {
    let now = 10000;
    const deployLock = vi.fn(async () => ({
      ok: true,
      release: async () => {}
    }));
    const pressure = { state: 'overloaded', reason: 'cpu_delay' };
    const read = vi.fn(async () => ({ ...pressure, at_ms: now }));
    const { coordinator, store, restart, starts } = manualQueue({
      deployLock,
      readPressure: read,
      now: () => now
    });

    const request = await coordinator.ensureDeploy(FIRST_DEPLOY);
    const id = String(request.operation_id);
    const queued = store.snapshot(root);
    await coordinator.ensureDeploy(FIRST_DEPLOY);
    expect(starts).toHaveLength(0);
    expect(deployLock).not.toHaveBeenCalled();
    expect(read).toHaveBeenCalledTimes(1);
    expect(coordinator.operationWaits(queued).get(id)).toMatchObject({
      position: 1,
      reason: 'resource_wait',
      wait_started_ms: 10000,
      wait_deadline_ms: 130000,
      next_check_ms: 15000,
      wait_reason: 'cpu_delay'
    });
    const restored = restart();
    now += 5000;
    pressure.state = 'intermediate';
    pressure.reason = 'sampling';
    await restored.coordinator.reconcile(root);
    expect(starts).toHaveLength(0);
    now += 5000;
    pressure.state = 'recovered';
    pressure.reason = 'recovery';
    await Promise.all([
      restored.coordinator.reconcile(root),
      restored.coordinator.wakeDeploy(id)
    ]);

    expect(starts).toHaveLength(1);
    expect(starts[0]).toMatchObject({
      operation_id: id,
      deploy_request_id: id,
      attempt_id: queued.repo_operations[id].attempt_id
    });
    expect(deployLock).toHaveBeenCalledTimes(1);
    expect(restored.store.snapshot(root).repo_operations[id]).toMatchObject({
      state: 'running',
      retry: null
    });
  });

  test('keeps an explicit request unbound until its original pressure deadline', async () => {
    let now = 10000;
    const readPressure = async () => ({
      state: 'overloaded',
      reason: 'critical_memory',
      at_ms: now
    });
    const { coordinator, store, restart, state, starts } = manualQueue({
      readPressure,
      now: () => now
    });
    const request = { request_id: 'manual-receipt' };

    await coordinator.requestManualDeploy(request);
    await coordinator.reconcile(root);
    expect(store.snapshot(root).manual_deploy_requests[0]).toMatchObject({
      execution_id: null,
      resource_wait: { wait_deadline_ms: 130000 }
    });
    const restored = restart();
    state.tip = ADVANCED_HEAD;
    now = 129000;
    await restored.coordinator.requestManualDeploy(request);
    await restored.coordinator.reconcile(root);
    expect(starts).toHaveLength(0);
    now = 130000;
    await restored.coordinator.reconcile(root);

    expect(starts).toHaveLength(1);
    expect(starts[0]).toMatchObject({
      target_sha: ADVANCED_HEAD,
      deploy_request_id: 'manual-receipt'
    });
  });

  test.each(['cancel', 'opt-out'])(
    'stops a deferred deployment after %s',
    async (action) => {
      let now = 10000;
      const readPressure = async () => ({
        state: 'overloaded',
        reason: 'cpu_delay',
        at_ms: now
      });
      const { coordinator, store, starts } = manualQueue({
        readPressure,
        now: () => now
      });
      const request = await coordinator.ensureDeploy(FIRST_DEPLOY);
      const revision = store.snapshot(root).revision;

      if (action === 'cancel') {
        await coordinator.cancel(String(request.operation_id), revision);
      } else {
        store.setRepoOpsOptOut(root, {
          kind: 'deploy',
          expected_revision: revision,
          opted_out: true
        });
      }
      now += 120000;
      await coordinator.reconcile(root);

      expect(starts).toEqual([]);
    }
  );

  test('releases a pressure wait when the diagnostic command fails', async () => {
    let now = 10000;
    const readPressure = vi
      .fn()
      .mockResolvedValueOnce({
        state: 'overloaded',
        reason: 'cpu_delay',
        at_ms: now
      })
      .mockRejectedValue(new Error('timeout'));
    const { coordinator, starts } = manualQueue({
      readPressure,
      now: () => now
    });

    await coordinator.ensureDeploy(FIRST_DEPLOY);
    expect(starts).toHaveLength(0);
    now += 5000;
    await coordinator.reconcile(root);

    expect(starts).toHaveLength(1);
  });

  const host = path.join(os.homedir(), 'bin', 'verification-resources');
  test.runIf(process.platform === 'darwin' && fs.existsSync(host))(
    'shares the installed pressure decision with an isolated verification and releases both once',
    async () => {
      const dir = path.join(
        root,
        '.local',
        'state',
        'verification-resources',
        'v1'
      );
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const limits = { 'beads-ui': 6, dotfiles: 4, 'hermes-ops': 2 };
      const at_ms = Date.now();
      const policy = {
        version: 1,
        at_ms,
        mode: 'auto',
        limits,
        recommended: limits,
        target: 10,
        compared_ms: at_ms,
        reason: 'criteria',
        comparison_id: 'a'.repeat(64),
        revision: { 'beads-ui': TARGET, dotfiles: TARGET, 'hermes-ops': TARGET }
      };
      fs.writeFileSync(path.join(dir, 'policy.json'), JSON.stringify(policy), {
        mode: 0o600
      });
      /** @param {string} memory_pressure */
      function sample(memory_pressure) {
        const at = Date.now();
        const history = Array.from({ length: 6 }, (_, seq) => ({
          seq,
          at_ms: at - (5 - seq) * 5000,
          instance_id: 'server-1',
          cpu_idle_pct: 55,
          loop_delay_ms: 20,
          memory_pressure
        }));
        fs.writeFileSync(
          path.join(dir, 'pressure.json'),
          JSON.stringify({
            version: 1,
            cores: 8,
            ...history.at(-1),
            ...(memory_pressure === 'legacy'
              ? { memory_pressure: 'normal' }
              : { history })
          }),
          { mode: 0o600 }
        );
      }
      const command = promisify(execFile);
      const checked = path.join(root, 'checked');
      const run = 'test-verification';
      const record = path.join(
        dir,
        'runs',
        crypto
          .createHash('sha256')
          .update('beads-ui\n' + run)
          .digest('hex') + '.json'
      );
      let now = Date.now();
      const { coordinator, starts } = manualQueue({
        readPressure: () => readPressure(root),
        now: () => now
      });
      sample('critical');
      const child = command(
        host,
        [
          'run',
          '--workspace',
          'beads-ui',
          '--kind',
          'test',
          '--run-id',
          run,
          '--requested',
          '1',
          '--',
          '/bin/sh',
          '-c',
          'echo yes >> "$HOME/checked"'
        ],
        { env: { HOME: root, PATH: process.env.PATH }, timeout: 15000 }
      );
      try {
        await vi.waitFor(
          () =>
            expect(JSON.parse(fs.readFileSync(record, 'utf8'))).toMatchObject({
              wait_kind: 'resource_wait',
              granted: 0
            }),
          { timeout: 4000 }
        );
        await coordinator.ensureDeploy(FIRST_DEPLOY);
        expect(starts).toHaveLength(0);
        expect(fs.existsSync(checked)).toBe(false);
        now += 5000;
        sample('normal');
        await coordinator.reconcile(root);
      } finally {
        sample('normal');
        await child;
      }
      sample('critical');
      const digest = crypto
        .createHash('sha256')
        .update(['beads-ui', 'request', TARGET].join('\n'))
        .digest('hex');
      await command(
        host,
        [
          'run',
          '--workspace',
          'beads-ui',
          '--kind',
          'build',
          '--run-id',
          'nested',
          '--requested',
          '1',
          '--wait-seconds',
          '3',
          '--',
          '/bin/echo',
          'nested'
        ],
        {
          env: {
            HOME: root,
            PATH: process.env.PATH,
            REPO_OPS_DEPLOY_REQUEST_ID: 'request',
            REPO_OPS_TARGET_SHA: TARGET,
            REPO_OPS_PRESSURE_CHECKED: digest
          },
          timeout: 5000
        }
      );
      const records = fs
        .readdirSync(path.join(dir, 'executions'))
        .map((name) =>
          JSON.parse(
            fs.readFileSync(path.join(dir, 'executions', name), 'utf8')
          )
        );
      sample('legacy');

      expect(starts).toHaveLength(1);
      expect(fs.readFileSync(checked, 'utf8')).toBe('yes\n');
      expect(records.find((row) => row.stage === 'build')).toMatchObject({
        pressure_wait_ms: 0,
        reason: 'deploy_checked',
        outcome: 'success'
      });
      expect(await readPressure(root)).toMatchObject({ state: 'unknown' });
    },
    20000
  );

  test('T2 coalesces concurrent keys and keeps legacy clicks independent', async () => {
    const { coordinator, store } = manualQueue();
    const request = {
      request_id: 'same',
      placement: /** @type {const} */ ('front')
    };

    const [one, two] = await Promise.all([
      coordinator.requestManualDeploy(request),
      coordinator.requestManualDeploy(request)
    ]);
    const conflict = await coordinator.requestManualDeploy({
      ...request,
      placement: 'normal'
    });
    const legacy = await Promise.all([
      coordinator.requestManualDeploy(),
      coordinator.requestManualDeploy()
    ]);

    expect(one).toMatchObject({ ok: true, operation_id: expect.any(String) });
    expect(two).toEqual(one);
    expect(conflict.ok).toBe(false);
    expect(legacy[0]).not.toEqual(legacy[1]);
    expect(
      store.snapshot(root).manual_deploy_requests.map((row) => row.placement)
    ).toEqual(['front', 'normal', 'normal']);
    expect(store.snapshot(root).manual_deploy_seq).toBe(0);
  });

  test.each([
    { placement: 'other' },
    { placement: 'front' },
    { request_id: '' },
    { request_id: 'bad key' },
    { request_id: null }
  ])('T2 refuses malformed requests %j before admission', async (input) => {
    const { coordinator, store } = manualQueue();

    const result = await coordinator.requestManualDeploy(
      /** @type {any} */ (input)
    );

    expect(result.ok).toBe(false);
    expect(store.snapshot(root).manual_deploy_requests).toEqual([]);
  });

  test('T2 refuses a failed admission write', async () => {
    const { coordinator, store, starts } = manualQueue();
    store.snapshot(root);
    fs.mkdirSync(path.join(root, 'queue.json'));

    const refused = await coordinator.requestManualDeploy({
      request_id: 'unsaved'
    });
    fs.rmdirSync(path.join(root, 'queue.json'));

    expect(refused).toMatchObject({
      ok: false,
      reason: 'deploy_request_save_failed'
    });
    expect(starts).toEqual([]);
  });

  test('runs an explicit deployment once while automatic deployment stays off', async () => {
    const { coordinator, store, starts } = manualQueue();
    store.setRepoOpsOptOut(root, {
      expected_revision: store.snapshot(root).revision,
      kind: 'deploy',
      opted_out: true
    });

    const request = { request_id: 'explicit' };
    const receipt = await coordinator.requestManualDeploy(request);
    await coordinator.reconcile(root);
    await coordinator.requestManualDeploy(request);
    await coordinator.reconcile(root);

    expect(receipt.ok).toBe(true);
    expect(starts).toHaveLength(1);
    expect(store.snapshot(root).repo_ops_opt_out.deploy).toBe(true);
  });

  test.each(['front', 'normal'])(
    'T3 serializes %s admission against active, queued and retrying deployments',
    async (placement) => {
      const { coordinator, store, starts, finish } = manualQueue();
      const active = await coordinator.ensureDeploy(FIRST_DEPLOY);
      queueAutomatic(store, 'B');
      const attempt_id = queueAutomatic(store, 'C');
      store.startRepoOperation(root, {
        operation_id: 'C',
        attempt_id,
        process_identity: { pid: 44, pgid: 44, started_at: 2 },
        log_path: path.join(root, 'C.log')
      });
      store.deferRepoOperationRetry(root, {
        operation_id: 'C',
        attempt_id,
        exit_code: 1,
        signal: null,
        failure: {
          code: 'script_failed',
          fingerprint: 'first',
          detail: '',
          interrupted: false
        }
      });

      const receipt = await coordinator.requestManualDeploy({
        request_id: 'clicked',
        placement: /** @type {'front'|'normal'} */ (placement)
      });
      await coordinator.reconcile(root);
      expect(receipt.ok).toBe(true);
      expect(store.snapshot(root).manual_deploy_requests[0]).toMatchObject({
        placement,
        execution_id: null
      });
      expect(starts.map((row) => row.operation_id)).toEqual([
        active.operation_id
      ]);
      finish(starts[0].operation_id);
      await Promise.all([
        coordinator.wakeDeploy('B'),
        coordinator.reconcile(root),
        coordinator.reconcile(root)
      ]);
      if (placement === 'normal') {
        expect(starts[1].operation_id).toBe('C');
        finish('C');
        await coordinator.reconcile(root);
        expect(starts[2].operation_id).toBe('B');
        finish('B');
        await coordinator.reconcile(root);
      }

      const request = store.snapshot(root).manual_deploy_requests[0];
      expect(starts.at(-1).operation_id).toBe(request.execution_id);
      expect(starts).toHaveLength(placement === 'front' ? 2 : 4);
    }
  );

  test('distinguishes uncertain deployment results from blocked automatic turns and manual admissions', async () => {
    const { coordinator, store } = manualQueue();
    queueAutomatic(store, 'unconfirmed');
    queueAutomatic(store, 'automatic');
    queueAutomatic(store, 'other', { repo_id: '/other' });
    queueAutomatic(store, 'old');
    await coordinator.requestManualDeploy({ request_id: 'new' });
    const queue = structuredClone(store.snapshot(root));
    queue.repo_operations.unconfirmed.execution_hold = 'deployment_unconfirmed';
    queue.repo_operations.unconfirmed.hold_reason = 'deployment_exit_missing';
    queue.repo_operations.old.superseded_by = 'automatic';

    const waits = coordinator.operationWaits(queue);

    expect(Object.fromEntries(waits)).toEqual({
      unconfirmed: { position: null, reason: 'deployment_exit_missing' },
      automatic: { position: null, reason: 'deployment_unconfirmed' },
      [queue.manual_deploy_requests[0].operation_id]: {
        position: 1,
        reason: 'ready'
      }
    });
  });

  test('ranks verify retries before waiting runs and leaves shelved PRs unnumbered', async () => {
    const { coordinator, store } = manualQueue();
    await coordinator.ensureDeploy(FIRST_DEPLOY);
    for (const id of ['manual', 'auto', 'retry', 'held']) {
      queueAutomatic(store, id, {
        kind: 'verify',
        verify_head_sha: TARGET,
        verify_wait_timeout_ms: 5000,
        source: id === 'manual' ? 'manual' : 'automatic'
      });
    }
    const queue = structuredClone(store.snapshot(root));
    const ops = queue.repo_operations;
    ops.auto.requested_at = ops.manual.requested_at;
    ops.retry.state = 'retry_pending';
    ops.held.pr_verifications = {
      'UI-held': {
        pr_number: 7,
        pr_url: 'https://github.com/o/r/pull/7',
        head_sha: TARGET,
        at: 1,
        base_changed: false,
        reason: 'initial'
      }
    };
    queue.merge_shelved['UI-held'] = { at: 1 };

    const waits = coordinator.operationWaits(queue);

    expect(Object.fromEntries(waits)).toEqual({
      retry: { position: 1, reason: 'deploy_running' },
      auto: { position: 2, reason: 'previous_verify' },
      manual: { position: 3, reason: 'previous_verify' },
      held: { position: null, reason: 'shelved' }
    });
  });

  test('reports the same deploy turns for front requests, retries and ordinary admissions', async () => {
    const { coordinator, store } = manualQueue();
    await coordinator.ensureDeploy(FIRST_DEPLOY);
    queueAutomatic(store, 'ordinary');
    queueAutomatic(store, 'retry');
    await coordinator.requestManualDeploy({ request_id: 'normal' });
    await coordinator.requestManualDeploy({
      request_id: 'first',
      placement: 'front'
    });
    await coordinator.requestManualDeploy({
      request_id: 'last',
      placement: 'front'
    });
    const queue = structuredClone(store.snapshot(root));
    queue.repo_operations.retry.state = 'retry_pending';
    const [last, first, normal] = queue.manual_deploy_requests;

    const waits = coordinator.operationWaits(queue);

    expect([...waits.entries()]).toEqual([
      [last.operation_id, { position: 1, reason: 'deploy_running' }],
      [first.operation_id, { position: 2, reason: 'previous_deploy' }],
      ['retry', { position: 3, reason: 'previous_deploy' }],
      ['ordinary', { position: 4, reason: 'previous_deploy' }],
      [normal.operation_id, { position: 5, reason: 'previous_deploy' }]
    ]);
  });

  test('T3 puts the latest insertion first and keeps later automatic admissions behind normal requests', async () => {
    const { store, coordinator, finish, starts } = manualQueue();
    await coordinator.requestManualDeploy({ request_id: 'ordinary' });
    await coordinator.requestManualDeploy({
      request_id: 'first',
      placement: 'front'
    });
    await coordinator.requestManualDeploy({
      request_id: 'last',
      placement: 'front'
    });

    await coordinator.ensureDeploy(FIRST_DEPLOY);
    for (const request_id of ['last', 'first', 'ordinary']) {
      await coordinator.reconcile(root);
      expect(
        store
          .snapshot(root)
          .manual_deploy_requests.find((row) => row.request_id === request_id)
          ?.execution_id
      ).toEqual(starts.at(-1).operation_id);
      finish(starts.at(-1).operation_id);
    }

    expect(starts).toHaveLength(3);
  });

  test('T4 resolves a new tip and its script after lock contention, keeping an internal rerun out', async () => {
    const { state, starts, store, coordinator } = manualQueue();
    state.busy = true;
    await coordinator.requestManualDeploy({ request_id: 'waiting' });
    await coordinator.reconcile(root);
    const internal = await coordinator.runManualDeploy({
      expected_target_sha: TARGET
    });
    expect(starts).toEqual([]);

    state.tip = ADVANCED_HEAD;
    state.busy = false;
    await coordinator.reconcile(root);

    expect(internal).toEqual({ ok: false, reason: 'deploy_in_flight' });
    expect(starts[0].target_sha).toBe(ADVANCED_HEAD);
    expect(
      store.snapshot(root).repo_operations[starts[0].operation_id]
        .script_blob_sha
    ).toBe('a'.repeat(40));
  });

  test.each(['queued', 'retry_pending'])(
    'T4 starts a %s automatic deploy in the same pass when the front request loses its target',
    async (state) => {
      const { coordinator, store, starts, finish } = manualQueue({
        resolveBase: async (/** @type {{force?:boolean}} */ options) =>
          options.force ? { ok: false } : RESOLVED_BASE
      });
      const retry = state === 'retry_pending';
      const run = await coordinator.ensureDeploy({
        ...FIRST_DEPLOY,
        enqueue_only: !retry
      });
      const id = String(run.operation_id);
      if (retry) {
        finish(id, 1);
        await coordinator.reconcile(root);
      }
      expect(store.snapshot(root).repo_operations[id].state).toBe(state);
      await coordinator.requestManualDeploy({
        request_id: 'missing-tip',
        placement: 'front'
      });

      await coordinator.reconcile(root);

      expect(store.snapshot(root).manual_deploy_requests[0].failure).toBe(
        'target_unresolved'
      );
      expect(starts.map((entry) => entry.operation_id)).toEqual(
        retry ? [id, id] : [id]
      );
    }
  );

  test('T4 stops a divergent request and continues with the next eligible click', async () => {
    const { coordinator, state, starts, store } = manualQueue({
      ancestry: { [`${TARGET}->${HEAD}`]: false, [`${HEAD}->${TARGET}`]: false }
    });
    state.head = HEAD;
    await coordinator.requestManualDeploy();

    await coordinator.reconcile(root);
    state.head = TARGET;
    await coordinator.requestManualDeploy();
    await coordinator.reconcile(root);

    expect(store.snapshot(root).manual_deploy_requests[0].failure).toBe(
      'remote_history_not_monotonic'
    );
    expect(starts).toHaveLength(1);
  });

  test('T5 waits for both processes to exit after losing the terminal marker', async () => {
    const { coordinator, starts, state } = manualQueue();
    await coordinator.ensureDeploy(FIRST_DEPLOY);
    await coordinator.requestManualDeploy({
      placement: 'front',
      request_id: 'after-exit'
    });
    await coordinator.reconcile(root);
    expect(starts).toHaveLength(1);

    state.alive = false;
    await coordinator.reconcile(root);

    expect(starts).toHaveLength(2);
  });

  test('T6 restores pending, reserved and started clicks and replays the receipt after success', async () => {
    const { coordinator, restart, starts, finish } = manualQueue();
    const input = { request_id: 'persist' };
    const admission = await coordinator.requestManualDeploy(input);
    const pending = restart();
    const rename = fs.renameSync;
    const interrupt = vi
      .spyOn(fs, 'renameSync')
      .mockImplementation((source, destination) => {
        if (destination === path.join(root, 'queue.json')) {
          const saved = JSON.parse(fs.readFileSync(source, 'utf8'));
          const row = saved.manual_deploy_requests[0];
          if (
            saved.repo_operations[row.execution_id]
              ?.deploy_launch_requested_at !== undefined
          ) {
            throw new Error('interrupted before the launch claim');
          }
        }
        rename(source, destination);
      });
    try {
      await pending.coordinator.reconcile(root);
    } finally {
      interrupt.mockRestore();
    }
    const reserved =
      pending.store.snapshot(root).manual_deploy_requests[0].execution_id;
    expect(reserved).toBeTruthy();
    expect(starts).toEqual([]);

    pending.store.setRepoOpsOptOut(root, {
      expected_revision: pending.store.snapshot(root).revision,
      kind: 'deploy',
      opted_out: true
    });
    await restart().coordinator.reconcile(root);
    expect(starts[0].operation_id).toBe(reserved);
    const next = restart();
    await next.coordinator.reconcile(root);
    finish(starts[0].operation_id);
    await next.coordinator.reconcile(root);
    const recovered = restart();
    expect(await recovered.coordinator.requestManualDeploy(input)).toEqual(
      admission
    );
    await recovered.coordinator.requestManualDeploy({ request_id: 'explicit' });
    await recovered.coordinator.reconcile(root);

    expect(starts).toHaveLength(2);
    expect(starts[0].operation_id).not.toBe(starts[1].operation_id);
  });

  test('T6 never repeats a claimed start without a handshake after restart', async () => {
    const { coordinator, restart, starts, launches } = manualQueue();
    await coordinator.requestManualDeploy({ request_id: 'unknown' });
    await coordinator.reconcile(root);
    const file = path.join(root, 'queue.json');
    const queue = JSON.parse(fs.readFileSync(file, 'utf8'));
    const row = queue.repo_operations[starts[0].operation_id];
    Object.assign(row, {
      state: 'queued',
      started_at: null,
      deploy_launch_requested_at: Date.now() - 10000,
      process_identity: null,
      log_path: null
    });
    launches.clear();
    fs.writeFileSync(file, JSON.stringify(queue));

    const recovered = restart();
    await recovered.coordinator.reconcile(root);
    await recovered.coordinator.reconcile(root);

    expect(starts).toHaveLength(1);
    expect(
      recovered.store.snapshot(root).repo_operations[starts[0].operation_id]
        .execution_hold
    ).toBe('cleanup_unconfirmed');
  });

  test('T7 restores only fully covered held subjects from a saved successful run', async () => {
    const { coordinator, store, restart, state, starts } = manualQueue({
      ancestry: { [`${APPROVED}->${TARGET}`]: false }
    });
    state.head = TARGET;
    for (const [id, patch] of Object.entries({
      A: {},
      partial: {
        subjects: [
          { bead_id: 'UI-partial', merged_sha: HEAD },
          { bead_id: 'UI-missing', merged_sha: APPROVED }
        ]
      },
      other: { repo_id: path.join(root, 'other') },
      branch: { target_base: 'release' }
    })) {
      const attempt_id = queueAutomatic(store, id, patch);
      store.holdRepoOperation(root, {
        operation_id: id,
        attempt_id,
        hold: 'deployment_unconfirmed',
        reason: 'deployment_exit_missing'
      });
    }
    await coordinator.requestManualDeploy({
      request_id: 'cover',
      placement: 'front'
    });
    await coordinator.reconcile(root);
    const operation_id = starts[0].operation_id;
    const attempt_id =
      store.snapshot(root).repo_operations[operation_id].attempt_id;
    store.settleRepoOperation(root, {
      operation_id,
      attempt_id,
      exit_code: 0,
      signal: null
    });

    const next = restart();
    await next.coordinator.reconcile(root);
    const evidence = await next.coordinator.deploymentEvidence('A', {
      target_base: 'main',
      merged_sha: HEAD,
      bead_id: 'UI-A'
    });
    const rows = next.store.snapshot(root).repo_operations;

    expect(evidence).toMatchObject({
      state: 'succeeded',
      operation_id,
      covered_operation_id: 'A'
    });
    expect(next.store.claimCoverageResume(root, 'A', 'UI-A').ok).toBe(true);
    expect(next.store.claimCoverageResume(root, 'A', 'UI-A').ok).toBe(false);
    expect(rows.A.superseded_by).toBe(operation_id);
    for (const id of ['partial', 'other', 'branch']) {
      expect(rows[id]).toMatchObject({
        superseded_by: null,
        execution_hold: 'deployment_unconfirmed'
      });
    }
    expect(starts).toHaveLength(1);
  });

  test('T7 preserves the prior hold and the retry budget across repeated manual failures', async () => {
    const { coordinator, store, finish, starts, restart } = manualQueue();
    const attempt_id = queueAutomatic(store, 'held');
    store.holdRepoOperation(root, {
      operation_id: 'held',
      attempt_id,
      hold: 'deployment_unconfirmed',
      reason: 'deployment_exit_missing'
    });
    const input = { request_id: 'fails' };
    await coordinator.requestManualDeploy(input);
    await coordinator.reconcile(root);
    const id = starts[0].operation_id;
    finish(id, 1);
    await coordinator.reconcile(root);

    const recovered = restart();
    await recovered.coordinator.requestManualDeploy(input);
    await recovered.coordinator.reconcile(root);
    finish(id, 1);
    await recovered.coordinator.reconcile(root);
    await recovered.coordinator.reconcile(root);
    const checked = await recovered.coordinator.confirmDeployment({
      repo_id: root,
      operation_id: 'held',
      attempt_id,
      target_sha: TARGET,
      confirmed: true
    });

    expect(checked.ok).toBe(true);
    expect(
      recovered.store.snapshot(root).repo_operations[id].retry?.consumed_key
    ).toBeTruthy();
    expect(starts).toHaveLength(2);
  });

  test('refuses when the fetched tip declares no deploy', async () => {
    const { coordinator } = manualCoordinatorFor({
      gitRun: gitForTargetPolicy({ config: 'base = "main"' })
    });

    expect(await coordinator.runManualDeploy()).toEqual({
      ok: false,
      reason: 'deploy_not_declared'
    });
  });

  test('refuses when this workspace opted out of deploy', async () => {
    const { store, coordinator } = manualCoordinatorFor();
    store.setRepoOpsOptOut(root, {
      expected_revision: store.snapshot(root).revision,
      kind: 'deploy',
      opted_out: true
    });

    expect(await coordinator.runManualDeploy()).toEqual({
      ok: false,
      reason: 'deploy_opted_out'
    });
  });

  test('refuses while a deploy for this repo is still in flight', async () => {
    const { store, coordinator } = manualCoordinatorFor();
    store.ensureRepoOperation(root, {
      operation_id: 'running-deploy',
      repo_id: root,
      kind: 'deploy',
      subjects: [{ bead_id: 'UI-1', merged_sha: HEAD }],
      effective_base_sha: BASE,
      target_base: 'main',
      script_mode: '100755',
      script_blob_sha: '5'.repeat(40)
    });
    const seeded = store.snapshot(root).repo_operations['running-deploy'];
    store.startRepoOperation(root, {
      operation_id: 'running-deploy',
      attempt_id: seeded.attempt_id,
      process_identity: { pid: 7, pgid: 7, started_at: 1 },
      log_path: path.join(root, 'running.log'),
      target_sha: TARGET
    });

    expect(await coordinator.runManualDeploy()).toEqual({
      ok: false,
      reason: 'deploy_in_flight'
    });
  });

  test('refuses when the base resolver cannot pin a tip', async () => {
    const { coordinator } = manualCoordinatorFor({
      resolveBase: async () => ({
        ok: false,
        step: 'fetch',
        base: 'main',
        detail: 'network'
      })
    });

    expect(await coordinator.runManualDeploy()).toEqual({
      ok: false,
      reason: 'target_unresolved'
    });
  });

  test('refuses a pinned rerun when the fetched tip is another commit', async () => {
    const { store, coordinator } = manualCoordinatorFor();
    const before = store.snapshot(root).repo_operations;

    const result = await coordinator.runManualDeploy({
      expected_target_sha: 'e'.repeat(40)
    });

    expect(result).toEqual({ ok: false, reason: 'target_moved' });
    expect(store.snapshot(root).repo_operations).toEqual(before);
  });

  test('runs a pinned rerun while the fetched tip is its commit', async () => {
    const { coordinator } = manualCoordinatorFor();

    const result = await coordinator.runManualDeploy({
      expected_target_sha: TARGET
    });

    expect(result.ok).toBe(true);
  });

  test('marks a pinned rerun record as an automatic proceed', async () => {
    const { store, coordinator } = manualCoordinatorFor();

    const result = /** @type {any} */ (
      await coordinator.runManualDeploy({ expected_target_sha: TARGET })
    );

    const operation =
      store.snapshot(root).repo_operations[String(result.operation_id)];
    expect([operation.source, operation.auto_proceed]).toEqual([
      'manual',
      true
    ]);
  });

  test('refuses a pinned rerun when the tip moves before the locked launch', async () => {
    let calls = 0;
    const { store, coordinator } = manualCoordinatorFor({
      resolveBase: async () => {
        calls += 1;
        return calls === 1
          ? RESOLVED_BASE
          : { ...RESOLVED_BASE, base_oid: 'e'.repeat(40) };
      }
    });
    const before = Object.keys(store.snapshot(root).repo_operations);

    const result = await coordinator.runManualDeploy({
      expected_target_sha: TARGET
    });

    expect(result).toEqual({ ok: false, reason: 'target_moved' });
    expect(Object.keys(store.snapshot(root).repo_operations)).toEqual(before);
  });

  test('refuses a pinned rerun while another repo operation runs', async () => {
    const { store, coordinator } = manualCoordinatorFor();
    store.ensureRepoOperation(root, {
      operation_id: 'running-verify',
      repo_id: root,
      kind: 'verify',
      subjects: [{ bead_id: 'UI-1', merged_sha: TARGET }],
      effective_base_sha: TARGET,
      target_base: 'main',
      target_sha: TARGET,
      verify_head_sha: TARGET,
      script_path: 'repo-ops/script/verify',
      script_mode: '100755',
      script_blob_sha: '5'.repeat(40)
    });
    const seeded = store.snapshot(root).repo_operations['running-verify'];
    store.startRepoOperation(root, {
      operation_id: 'running-verify',
      attempt_id: seeded.attempt_id,
      process_identity: { pid: 7, pgid: 7, started_at: 1 },
      log_path: path.join(root, 'running.log'),
      target_sha: TARGET
    });

    const result = await coordinator.runManualDeploy({
      expected_target_sha: TARGET
    });

    expect(result).toEqual({ ok: false, reason: 'repo_operation_busy' });
  });

  test('leaves a person-run manual deploy record unmarked', async () => {
    const { store, coordinator } = manualCoordinatorFor();

    const result = /** @type {any} */ (await coordinator.runManualDeploy());

    const operation =
      store.snapshot(root).repo_operations[String(result.operation_id)];
    expect(operation.auto_proceed).toBeUndefined();
  });

  test('reads policy and script from the fetched tip, not the previous base', async () => {
    const { store, coordinator } = manualCoordinatorFor();
    seedPreviousSuccess(store);

    const result = /** @type {any} */ (await coordinator.runManualDeploy());

    expect(result.ok).toBe(true);
    const operation =
      store.snapshot(root).repo_operations[String(result.operation_id)];
    expect([
      operation.state,
      operation.script_blob_sha,
      operation.effective_base_sha,
      operation.target_sha
    ]).toEqual(['running', 'd'.repeat(40), TARGET, TARGET]);
  });

  test('records the run as manual with its issued run id', async () => {
    const { store, coordinator } = manualCoordinatorFor();

    const result = /** @type {any} */ (await coordinator.runManualDeploy());

    const operation =
      store.snapshot(root).repo_operations[String(result.operation_id)];
    expect([operation.source, operation.manual_run_id]).toEqual(['manual', 1]);
  });

  test('runs when the deploy worktree already sits exactly at the tip', async () => {
    const { store, coordinator } = manualCoordinatorFor({
      deployWorktree: {
        bindTarget: async () => ({ ok: true, target_sha: TARGET }),
        readState: async () => ({ ok: true, head: TARGET, clean: true }),
        ensureAligned: async () => ({
          ok: true,
          path: path.join(root, '.worktrees', '.repo-ops-deploy'),
          target_sha: TARGET
        }),
        verifyCovered: async () => ({ ok: true }),
        verifyAligned: async () => ({ ok: true })
      }
    });

    const result = /** @type {any} */ (await coordinator.runManualDeploy());

    expect(result.ok).toBe(true);
    expect(
      store.snapshot(root).repo_operations[String(result.operation_id)].state
    ).toBe('running');
  });

  test('runs when the worktree head already contains the tip', async () => {
    const { store, coordinator } = manualCoordinatorFor({
      gitRun: gitWithAncestry({ [`${TARGET}->${ADVANCED_HEAD}`]: true }),
      deployWorktree: {
        bindTarget: async () => ({ ok: true, target_sha: TARGET }),
        readState: async () => ({
          ok: true,
          head: ADVANCED_HEAD,
          clean: true
        }),
        ensureAligned: async () => ({
          ok: true,
          path: path.join(root, '.worktrees', '.repo-ops-deploy'),
          target_sha: TARGET
        }),
        verifyCovered: async () => ({ ok: true }),
        verifyAligned: async () => ({ ok: true })
      }
    });

    const result = /** @type {any} */ (await coordinator.runManualDeploy());

    expect(result.ok).toBe(true);
    expect(
      store.snapshot(root).repo_operations[String(result.operation_id)].state
    ).toBe('running');
  });

  test('runs when the worktree head is behind the tip', async () => {
    const { store, coordinator } = manualCoordinatorFor({
      gitRun: gitWithAncestry({
        [`${TARGET}->${BASE}`]: false,
        [`${BASE}->${TARGET}`]: true
      }),
      deployWorktree: {
        bindTarget: async () => ({ ok: true, target_sha: TARGET }),
        readState: async () => ({ ok: true, head: BASE, clean: true }),
        ensureAligned: async () => ({
          ok: true,
          path: path.join(root, '.worktrees', '.repo-ops-deploy'),
          target_sha: TARGET
        }),
        verifyCovered: async () => ({ ok: true }),
        verifyAligned: async () => ({ ok: true })
      }
    });

    const result = /** @type {any} */ (await coordinator.runManualDeploy());

    expect(result.ok).toBe(true);
    expect(
      store.snapshot(root).repo_operations[String(result.operation_id)].state
    ).toBe('running');
  });

  test('refuses when the worktree head and the tip have diverged', async () => {
    const { store, coordinator } = manualCoordinatorFor({
      gitRun: gitWithAncestry({
        [`${TARGET}->${ADVANCED_HEAD}`]: false,
        [`${ADVANCED_HEAD}->${TARGET}`]: false
      }),
      deployWorktree: {
        bindTarget: async () => ({ ok: true, target_sha: TARGET }),
        readState: async () => ({
          ok: true,
          head: ADVANCED_HEAD,
          clean: true
        }),
        ensureAligned: async () => ({ ok: true, path: root }),
        verifyCovered: async () => ({ ok: true }),
        verifyAligned: async () => ({ ok: true })
      }
    });

    const result = await coordinator.runManualDeploy();

    expect(result).toEqual({
      ok: false,
      reason: 'remote_history_not_monotonic'
    });
    expect(Object.keys(store.snapshot(root).repo_operations)).toEqual([]);
  });

  test('fails closed on the target when the ancestry probe errors', async () => {
    const { store, coordinator } = manualCoordinatorFor({
      gitRun: gitWithAncestry({ [`${TARGET}->${ADVANCED_HEAD}`]: 'error' }),
      deployWorktree: {
        bindTarget: async () => ({ ok: true, target_sha: TARGET }),
        readState: async () => ({
          ok: true,
          head: ADVANCED_HEAD,
          clean: true
        }),
        ensureAligned: async () => ({ ok: true, path: root }),
        verifyCovered: async () => ({ ok: true }),
        verifyAligned: async () => ({ ok: true })
      }
    });

    const result = await coordinator.runManualDeploy();

    expect(result).toEqual({ ok: false, reason: 'target_unresolved' });
    expect(Object.keys(store.snapshot(root).repo_operations)).toEqual([]);
  });

  test('makes every click at the same tip its own operation', async () => {
    const { store, coordinator } = manualCoordinatorFor();

    const first = /** @type {any} */ (await coordinator.runManualDeploy());
    const while_running = await coordinator.runManualDeploy();
    const settled =
      store.snapshot(root).repo_operations[String(first.operation_id)];
    store.settleRepoOperation(root, {
      operation_id: String(first.operation_id),
      attempt_id: settled.attempt_id,
      exit_code: 0,
      signal: null
    });
    const second = /** @type {any} */ (await coordinator.runManualDeploy());

    expect(while_running).toEqual({ ok: false, reason: 'deploy_in_flight' });
    expect(second.ok).toBe(true);
    expect(second.operation_id).not.toBe(first.operation_id);
    const operations = store.snapshot(root).repo_operations;
    expect([
      operations[String(first.operation_id)].manual_run_id,
      operations[String(second.operation_id)].manual_run_id,
      operations[String(first.operation_id)].superseded_by,
      operations[String(second.operation_id)].state
    ]).toEqual([1, 2, second.operation_id, 'running']);
  });

  test('launches a queued manual run at its pinned tip after the remote moved', async () => {
    const start = vi.fn(async () => ({
      ok: true,
      process_identity: { pid: 3, pgid: 3, started_at: 1 },
      log_path: path.join(root, 'manual.log')
    }));
    const { store, coordinator } = manualCoordinatorFor({
      runner: {
        start,
        readMarker: () => null,
        readLaunchMarker: () => null,
        processController: { probe: () => ({ state: 'owned' }) }
      },
      deployWorktree: {
        // The remote tip has MOVED by the time the queued record launches.
        bindTarget: async () => ({ ok: true, target_sha: ADVANCED_HEAD }),
        readState: async () => ({ ok: true, head: null, clean: true }),
        ensureAligned: async () => ({
          ok: true,
          path: path.join(root, '.worktrees', '.repo-ops-deploy'),
          target_sha: TARGET
        }),
        verifyCovered: async () => ({ ok: true }),
        verifyAligned: async () => ({ ok: true })
      }
    });
    // A running VERIFY holds the repo serial lane, so the manual record is
    // prerecorded as queued instead of launching inside the click.
    store.ensureRepoOperation(root, {
      operation_id: 'running-verify',
      repo_id: root,
      kind: 'verify',
      subjects: [{ bead_id: 'UI-1', merged_sha: HEAD }],
      effective_base_sha: BASE,
      target_base: 'main',
      script_mode: '100755',
      script_blob_sha: '5'.repeat(40)
    });
    const holding = store.snapshot(root).repo_operations['running-verify'];
    store.startRepoOperation(root, {
      operation_id: 'running-verify',
      attempt_id: holding.attempt_id,
      process_identity: { pid: 8, pgid: 8, started_at: 1 },
      log_path: path.join(root, 'verify.log'),
      target_sha: HEAD
    });

    const result = /** @type {any} */ (await coordinator.runManualDeploy());
    const queued =
      store.snapshot(root).repo_operations[String(result.operation_id)];
    store.settleRepoOperation(root, {
      operation_id: 'running-verify',
      attempt_id: holding.attempt_id,
      exit_code: 0,
      signal: null
    });
    await coordinator.reconcile(root);

    expect([queued.state, queued.target_sha]).toEqual(['queued', TARGET]);
    expect(start).toHaveBeenCalledWith(
      expect.objectContaining({ target_sha: TARGET })
    );
    expect(
      store.snapshot(root).repo_operations[String(result.operation_id)]
        .target_sha
    ).toBe(TARGET);
  });

  test('fails a manual record closed when its pinned tip is gone', async () => {
    const start = vi.fn();
    const { store, coordinator } = manualCoordinatorFor({
      runner: {
        start,
        readMarker: () => null,
        readLaunchMarker: () => null,
        processController: { probe: () => ({ state: 'owned' }) }
      }
    });
    store.ensureRepoOperation(root, {
      operation_id: 'manual-unpinned',
      repo_id: root,
      kind: 'deploy',
      subjects: [{ bead_id: 'manual', merged_sha: TARGET }],
      effective_base_sha: BASE,
      target_base: 'main',
      script_mode: '100755',
      script_blob_sha: 'd'.repeat(40),
      source: 'manual',
      manual_run_id: 1
    });

    await coordinator.reconcile(root);

    const operation = store.snapshot(root).repo_operations['manual-unpinned'];
    expect([operation.state, operation.failure?.code]).toEqual([
      'failed',
      'manual_target_missing'
    ]);
    expect(start).not.toHaveBeenCalled();
  });

  // UI-jw27 §2: a `[배포 실행]` click that ends terminally is the one deploy
  // failure `terminalize` does NOT own, because no completion intent tracks it.
  test('announces a manual run that settles terminally failed', async () => {
    /** @type {any[]} */
    const sent = [];
    const { store, coordinator } = manualCoordinatorFor({
      notify: {
        needsHuman: vi.fn(async (/** @type {any} */ input) => {
          sent.push(input);
        })
      },
      runner: {
        start: vi.fn(),
        readMarker: () => null,
        readLaunchMarker: () => null,
        processController: { probe: () => ({ state: 'owned' }) }
      }
    });
    store.ensureRepoOperation(root, {
      operation_id: 'manual-unpinned',
      repo_id: root,
      kind: 'deploy',
      subjects: [{ bead_id: 'manual', merged_sha: TARGET }],
      effective_base_sha: BASE,
      target_base: 'main',
      script_mode: '100755',
      script_blob_sha: 'd'.repeat(40),
      source: 'manual',
      manual_run_id: 1
    });

    await coordinator.reconcile(root);

    expect(sent).toEqual([
      expect.objectContaining({
        bead_id: 'manual',
        failure_class: '수동 배포 실패',
        next_action: '[배포 실행] 재클릭',
        reason: 'manual_target_missing',
        repo: root
      })
    ]);
  });

  test('does not announce the same manual failure on a later reconcile', async () => {
    /** @type {any[]} */
    const sent = [];
    const { store, coordinator } = manualCoordinatorFor({
      notify: {
        needsHuman: vi.fn(async (/** @type {any} */ input) => {
          sent.push(input);
        })
      },
      runner: {
        start: vi.fn(),
        readMarker: () => null,
        readLaunchMarker: () => null,
        processController: { probe: () => ({ state: 'owned' }) }
      }
    });
    store.ensureRepoOperation(root, {
      operation_id: 'manual-unpinned',
      repo_id: root,
      kind: 'deploy',
      subjects: [{ bead_id: 'manual', merged_sha: TARGET }],
      effective_base_sha: BASE,
      target_base: 'main',
      script_mode: '100755',
      script_blob_sha: 'd'.repeat(40),
      source: 'manual',
      manual_run_id: 1
    });

    await coordinator.reconcile(root);
    await coordinator.reconcile(root);

    expect(sent).toHaveLength(1);
  });

  test('settles the manual failure normally when the notifier throws', async () => {
    const { store, coordinator } = manualCoordinatorFor({
      notify: {
        needsHuman: vi.fn(() => {
          throw new Error('notifier broken');
        })
      },
      runner: {
        start: vi.fn(),
        readMarker: () => null,
        readLaunchMarker: () => null,
        processController: { probe: () => ({ state: 'owned' }) }
      }
    });
    store.ensureRepoOperation(root, {
      operation_id: 'manual-unpinned',
      repo_id: root,
      kind: 'deploy',
      subjects: [{ bead_id: 'manual', merged_sha: TARGET }],
      effective_base_sha: BASE,
      target_base: 'main',
      script_mode: '100755',
      script_blob_sha: 'd'.repeat(40),
      source: 'manual',
      manual_run_id: 1
    });

    await coordinator.reconcile(root);

    expect(store.snapshot(root).repo_operations['manual-unpinned'].state).toBe(
      'failed'
    );
  });

  test('says opted out when the opt-out lands mid-flight', async () => {
    /** @type {any} */
    let store_ref = null;
    const base_git = gitForTargetPolicy();
    const { store, coordinator } = manualCoordinatorFor({
      // The subject-containment probe is the last await before the coordinator
      // re-reads the opt-out, so flipping it there reproduces a workspace that
      // turned the deploy lane off while the click was still resolving.
      gitRun: /** @type {any} */ (
        async (/** @type {string[]} */ args) => {
          if (args[0] === 'merge-base' && store_ref) {
            store_ref.setRepoOpsOptOut(root, {
              expected_revision: store_ref.snapshot(root).revision,
              kind: 'deploy',
              opted_out: true
            });
          }
          return base_git(args);
        }
      )
    });
    store_ref = store;

    expect(await coordinator.runManualDeploy()).toEqual({
      ok: false,
      reason: 'deploy_opted_out'
    });
  });

  describe('deploy effect query', () => {
    const QUERYABLE_SCRIPT = '#!/bin/sh\n# repo-ops-deploy-effect-v1\nexit 0\n';

    /**
     * A queue whose deploy script answers the effect query with fixed output
     * and whose earlier deploy processes are gone.
     *
     * @param {{ commit?: string|null, rows?: any[], code?: number, stdout?: string }} [answer]
     * @param {Record<string, any>} [options]
     */
    function effectQueue(answer = {}, options = {}) {
      const { commit = TARGET, rows = [], code = 0 } = answer;
      const stdout =
        answer.stdout ??
        [{ effect: 1, commit, source: 'runtime_health' }, ...rows]
          .map((row) => JSON.stringify(row) + '\n')
          .join('');
      const queries = /** @type {any[]} */ ([]);
      const queue = manualQueue({
        deploy_script: QUERYABLE_SCRIPT,
        runDeployEffect: async (
          /** @type {string} */ bin,
          /** @type {string[]} */ args
        ) => {
          queries.push([bin, ...args]);
          return { code, stdout, stderr: '' };
        },
        ...options
      });
      queue.state.alive = false;
      return { ...queue, queries };
    }

    /**
     * Record one automatic deployment that already ran, optionally held.
     *
     * @param {ReturnType<typeof effectQueue>} queue
     * @param {{ mode?: 'progress'|'total', exit?: Record<string, any>|null, hold?: string }} [options]
     */
    function endDeploy(queue, options = {}) {
      const { mode = 'progress', exit = {}, hold } = options;
      const { store, launches, markers } = queue;
      const attempt_id = queueAutomatic(store, 'deploy', {
        timeout_mode: mode
      });
      // An exit is only evidence for a failure recorded after it.
      const identity = { pid: 501, pgid: 501, started_at: Date.now() - 1000 };
      const log_path = path.join(root, 'deploy.log');
      launches.set('deploy', {
        ...identity,
        target_sha: TARGET,
        log_path,
        script_identity: { ...identity, pid: 502, pgid: 502 }
      });
      store.startRepoOperation(root, {
        operation_id: 'deploy',
        attempt_id,
        process_identity: identity,
        log_path
      });
      const marker = exit && {
        exit_code: 124,
        signal: null,
        started_at: identity.started_at,
        finished_at: identity.started_at + 1,
        target_sha: TARGET,
        ...exit
      };
      if (marker) {
        markers.set('deploy', marker);
      }
      if (hold) {
        store.holdRepoOperation(root, {
          operation_id: 'deploy',
          attempt_id,
          hold: 'deployment_unconfirmed',
          reason: hold,
          exit_code: marker?.exit_code,
          signal: marker?.signal
        });
      }
    }

    /** @param {ReturnType<typeof effectQueue>} queue */
    function recheck(queue) {
      return queue.coordinator.removeOperation({
        ...selection(queue.store, 'deploy'),
        action: 'recheck'
      });
    }

    test.each(/** @type {const} */ (['progress', 'total']))(
      'completes a held %s deployment the service already runs without deploying again',
      async (mode) => {
        const queue = effectQueue();
        endDeploy(queue, { mode, hold: 'timeout:aligned' });

        await queue.coordinator.reconcile(root);

        expect(queue.coordinator.observe('deploy')).toMatchObject({
          state: 'succeeded',
          exit_code: 0,
          effect_evidence: {
            effect_confirmed: true,
            effect_commit: TARGET,
            source: 'runtime_health',
            exit_code: 124
          }
        });
        expect(queue.starts).toHaveLength(0);
      }
    );

    test('completes a held deployment when a person rechecks it', async () => {
      const queue = effectQueue();
      endDeploy(queue, { hold: 'timeout:aligned' });

      const result = await recheck(queue);

      expect(result).toEqual({ ok: true, applied: true });
      expect(queue.coordinator.observe('deploy')?.state).toBe('succeeded');
    });

    test('completes a held deployment whose exit was never recorded', async () => {
      const queue = effectQueue();
      endDeploy(queue, { exit: null, hold: 'marker_missing:aligned' });

      await queue.coordinator.reconcile(root);

      expect(queue.coordinator.observe('deploy')?.state).toBe('succeeded');
    });

    test('completes a running deployment a person rechecks after its time limit', async () => {
      const queue = effectQueue();
      endDeploy(queue);

      const result = await recheck(queue);

      expect(result).toEqual({ ok: true, applied: true });
      expect(queue.coordinator.observe('deploy')?.state).toBe('succeeded');
    });

    test('completes a manual deployment that reached its time limit', async () => {
      const queue = effectQueue();
      await queue.coordinator.requestManualDeploy({ request_id: 'manual' });
      await queue.coordinator.reconcile(root);
      const id = queue.starts[0].operation_id;
      queue.finish(id, 124);

      await queue.coordinator.reconcile(root);

      expect(queue.coordinator.observe(id)?.state).toBe('succeeded');
      expect(queue.starts).toHaveLength(1);
    });

    test.each(
      /** @type {const} */ ([
        ['total', 'a time limit', { exit_code: 124 }],
        ['total', 'a killed group', { exit_code: null, timed_out: true }],
        ['total', 'a signal', { exit_code: null, signal: 'SIGTERM' }],
        ['progress', 'a time limit', { exit_code: 124 }],
        ['progress', 'a signal', { exit_code: null, signal: 'SIGTERM' }]
      ])
    )(
      'completes a %s deployment ended by %s and reserves no retry',
      async (mode, _name, exit) => {
        const queue = effectQueue();
        endDeploy(queue, { mode, exit });

        await queue.coordinator.reconcile(root);

        const settled = queue.coordinator.observe('deploy');
        expect(settled?.state).toBe('succeeded');
        expect(settled?.retry?.first_failure ?? null).toBeNull();
        expect(queue.starts).toHaveLength(0);
      }
    );

    test('keeps later steps the query did not find as warnings of a completed deployment', async () => {
      const rows = [
        { step: 'health_watch', state: 'missing', detail: 'not installed' },
        { step: 'authoring_compat', state: 'unconfirmed' }
      ];
      const queue = effectQueue({ rows });
      endDeploy(queue, { hold: 'timeout:aligned' });

      await queue.coordinator.reconcile(root);

      expect(queue.coordinator.observe('deploy')).toMatchObject({
        state: 'succeeded',
        effect_evidence: {
          warnings: [
            {
              step: 'deploy-run',
              state: 'unconfirmed',
              detail: 'timeout:aligned'
            },
            ...rows
          ]
        }
      });
    });

    test('keeps the confirmation and its warnings across a Worker restart', async () => {
      const queue = effectQueue();
      endDeploy(queue, { hold: 'timeout:aligned' });
      await queue.coordinator.reconcile(root);

      const { store } = queue.restart();

      expect(
        store.snapshot(root).repo_operations.deploy.effect_evidence
      ).toMatchObject({
        effect_confirmed: true,
        effect_commit: TARGET,
        warnings: [{ step: 'deploy-run' }]
      });
    });

    test('records the confirmation and its warnings on the Bead timeline', async () => {
      const append = vi.fn();
      const queue = effectQueue(
        { rows: [{ step: 'health_watch', state: 'missing' }] },
        { timeline: { append } }
      );
      endDeploy(queue, { hold: 'timeout:aligned' });

      await queue.coordinator.reconcile(root);

      expect(append).toHaveBeenCalledWith(
        expect.objectContaining({
          bead_id: 'UI-deploy',
          kind: 'operation_recovery',
          code: 'effect_confirmed',
          summary: expect.stringContaining('health_watch')
        })
      );
    });

    const UNPROVEN = /** @type {const} */ ([
      ['reports another commit', { commit: HEAD }],
      ['reports no commit', { commit: null }],
      ['fails', { code: 1, stdout: '' }],
      ['runs out of time without a commit', { code: 124, stdout: '' }],
      ['prints something else', { stdout: 'deployed\n' }]
    ]);

    test.each(UNPROVEN)(
      'keeps the hold when the query %s',
      async (_name, answer) => {
        const queue = effectQueue(answer, {
          ancestry: { [`${TARGET}->${HEAD}`]: false }
        });
        endDeploy(queue, { hold: 'timeout:aligned' });

        await queue.coordinator.reconcile(root);

        expect(queue.queries).toHaveLength(1);
        expect(queue.coordinator.observe('deploy')).toMatchObject({
          state: 'running',
          execution_hold: 'deployment_unconfirmed',
          hold_reason: 'timeout:aligned'
        });
        expect(queue.starts).toHaveLength(0);
      }
    );

    test.each(UNPROVEN)(
      'keeps the one existing retry of a time limit when the query %s',
      async (_name, answer) => {
        const queue = effectQueue(answer, {
          ancestry: { [`${TARGET}->${HEAD}`]: false }
        });
        endDeploy(queue, { mode: 'total' });

        await queue.coordinator.reconcile(root);

        expect(queue.queries).toHaveLength(1);
        expect(queue.coordinator.observe('deploy')).toMatchObject({
          state: 'retry_pending',
          retry: { outcome: 'pending', first_failure: { code: 'timeout' } }
        });
      }
    );

    test('never calls a deploy script that does not declare the query', async () => {
      const queue = effectQueue({}, { deploy_script: '#!/bin/sh\nexit 0\n' });
      endDeploy(queue, { hold: 'timeout:aligned' });

      await queue.coordinator.reconcile(root);

      expect(queue.queries).toHaveLength(0);
      expect(queue.coordinator.observe('deploy')?.hold_reason).toBe(
        'timeout:aligned'
      );
    });

    test('completes a deployment that a newer deployed commit of the same base contains', async () => {
      const queue = effectQueue({ commit: ADVANCED_HEAD });
      queue.state.tip = ADVANCED_HEAD;
      endDeploy(queue, { hold: 'timeout:aligned' });

      await queue.coordinator.reconcile(root);

      expect(queue.coordinator.observe('deploy')).toMatchObject({
        state: 'succeeded',
        target_sha: TARGET,
        effect_evidence: { effect_commit: ADVANCED_HEAD }
      });
    });

    test('keeps the hold when the newer deployed commit is not on the remote base', async () => {
      const queue = effectQueue(
        { commit: ADVANCED_HEAD },
        { ancestry: { [`${ADVANCED_HEAD}->${TARGET}`]: false } }
      );
      endDeploy(queue, { hold: 'timeout:aligned' });

      await queue.coordinator.reconcile(root);

      expect(queue.queries).toHaveLength(1);
      expect(queue.coordinator.observe('deploy')?.hold_reason).toBe(
        'timeout:aligned'
      );
    });

    test.each([
      ['fails', 1],
      ['exceeds its limit', 124]
    ])(
      'keeps the confirmation when the query %s after its first line',
      async (_name, code) => {
        const queue = effectQueue({ code });
        endDeploy(queue, { hold: 'timeout:aligned' });

        await queue.coordinator.reconcile(root);

        expect(queue.coordinator.observe('deploy')).toMatchObject({
          state: 'succeeded',
          effect_evidence: {
            warnings: [
              { step: 'deploy-run' },
              { step: 'effect-query', state: 'unconfirmed' }
            ]
          }
        });
      }
    );

    test.each([
      ['no exit was recorded', null],
      ['its process group is still running', { cleanup_unconfirmed: true }]
    ])('asks nothing about a live deployment when %s', async (_name, exit) => {
      const queue = effectQueue();
      endDeploy(queue, { exit, hold: 'marker_missing:aligned' });
      queue.state.alive = true;

      await queue.coordinator.reconcile(root);
      await recheck(queue);

      expect(queue.queries).toHaveLength(0);
      expect(queue.coordinator.observe('deploy')?.state).toBe('running');
    });

    test('leaves a deployment a person stopped for that person to check', async () => {
      const queue = effectQueue();
      endDeploy(queue, {
        exit: { exit_code: null, signal: 'SIGTERM', cancelled: true },
        hold: 'cancelled:aligned'
      });

      await queue.coordinator.reconcile(root);

      expect(queue.queries).toHaveLength(0);
      expect(queue.coordinator.observe('deploy')?.hold_reason).toBe(
        'cancelled:aligned'
      );
    });

    test('leaves a script failure to the existing failure handling', async () => {
      const queue = effectQueue();
      endDeploy(queue, { mode: 'total', exit: { exit_code: 1 } });

      await queue.coordinator.reconcile(root);

      expect(queue.queries).toHaveLength(0);
      expect(
        queue.coordinator.observe('deploy')?.retry?.first_failure?.code
      ).toBe('script_failed');
    });

    test('keeps the hold when the deployment folder no longer holds the target', async () => {
      const queue = effectQueue(
        {},
        {
          deployWorktree: {
            bindTarget: async () => ({ ok: true, target_sha: TARGET }),
            readState: async () => ({ ok: true, clean: true, head: null }),
            ensureAligned: async () => ({ ok: true, path: root }),
            verifyAligned: async () => ({ ok: false }),
            verifyCovered: async () => ({ ok: false })
          }
        }
      );
      endDeploy(queue, { hold: 'timeout:aligned' });

      await queue.coordinator.reconcile(root);

      expect(queue.coordinator.observe('deploy')?.hold_reason).toBe(
        'timeout:aligned'
      );
    });

    test('waits for a deployment that holds the deploy lock before asking', async () => {
      const queue = effectQueue();
      endDeploy(queue, { hold: 'timeout:aligned' });
      queue.state.busy = true;
      await queue.coordinator.reconcile(root);
      const while_busy = queue.queries.length;
      queue.state.busy = false;

      await queue.coordinator.reconcile(root);

      expect(while_busy).toBe(0);
      expect(queue.coordinator.observe('deploy')?.state).toBe('succeeded');
    });

    test('spaces out automatic queries about the same held deployment', async () => {
      let clock = Date.now();
      const queue = effectQueue({ commit: null }, { now: () => clock });
      endDeploy(queue, { hold: 'timeout:aligned' });
      const counts = [];
      for (const elapsed of [0, 60_000, 10 * 60_000]) {
        clock += elapsed;

        await queue.coordinator.reconcile(root);

        counts.push(queue.queries.length);
      }

      expect(counts).toEqual([1, 1, 2]);
    });

    test('spaces out automatic checks while the deployment folder lacks the target', async () => {
      const verifyCovered = vi.fn(async () => ({ ok: false }));
      const queue = effectQueue(
        {},
        {
          deployWorktree: {
            bindTarget: async () => ({ ok: true, target_sha: TARGET }),
            readState: async () => ({ ok: true, clean: true, head: null }),
            ensureAligned: async () => ({ ok: true, path: root }),
            verifyAligned: async () => ({ ok: false }),
            verifyCovered
          }
        }
      );
      endDeploy(queue, { hold: 'timeout:aligned' });

      await queue.coordinator.reconcile(root);
      await queue.coordinator.reconcile(root);

      expect(verifyCovered).toHaveBeenCalledOnce();
    });

    test('asks right away when a person rechecks between automatic queries', async () => {
      const queue = effectQueue({ commit: null });
      endDeploy(queue, { hold: 'timeout:aligned' });
      await queue.coordinator.reconcile(root);

      const result = await recheck(queue);

      expect(queue.queries).toHaveLength(2);
      expect(result).toEqual({ ok: false, code: 'selection_changed' });
    });

    const HELD_BEFORE_RUN = /** @type {const} */ ([
      ['queued deployment', 'queued', 'deployment_exit_missing'],
      ['pending retry', 'retry_pending', 'deployment_exit_missing'],
      ['rechecked pending retry', 'retry_pending', 'timeout:retry_pending']
    ]);

    /**
     * Hold one deployment before the run it was waiting for ever started.
     *
     * @param {ReturnType<typeof effectQueue>} queue
     * @param {'queued'|'retry_pending'} state
     * @param {string} reason
     * @param {number} [exit_code] - How the first run of a pending retry ended.
     */
    async function holdBeforeRun(queue, state, reason, exit_code = 124) {
      const { store, coordinator } = queue;
      if (state === 'queued') {
        queueAutomatic(store, 'deploy');
        queue.state.head = TARGET;
        await coordinator.reconcile(root);
      } else {
        endDeploy(queue, { exit: { exit_code } });
        const { attempt_id } = store.snapshot(root).repo_operations.deploy;
        store.deferRepoOperationRetry(root, {
          operation_id: 'deploy',
          attempt_id,
          exit_code,
          signal: null,
          failure: {
            code: exit_code === 124 ? 'timeout' : 'script_failed',
            fingerprint: 'first',
            detail: '',
            interrupted: false
          }
        });
        store.holdRepoOperation(root, {
          operation_id: 'deploy',
          attempt_id,
          hold: 'deployment_unconfirmed',
          reason
        });
      }
      expect(coordinator.observe('deploy')).toMatchObject({
        state,
        execution_hold: 'deployment_unconfirmed',
        hold_reason: reason
      });
    }

    test.each(HELD_BEFORE_RUN)(
      'completes a held %s (%s, %s) the service already runs',
      async (_name, state, reason) => {
        const queue = effectQueue();
        await holdBeforeRun(queue, state, reason);

        await queue.coordinator.reconcile(root);

        expect(queue.coordinator.observe('deploy')).toMatchObject({
          state: 'succeeded',
          effect_evidence: { effect_confirmed: true, effect_commit: TARGET }
        });
        expect(queue.starts).toHaveLength(0);
      }
    );

    test.each(HELD_BEFORE_RUN)(
      'completes a held %s (%s, %s) when a person rechecks it',
      async (_name, state, reason) => {
        const queue = effectQueue();
        await holdBeforeRun(queue, state, reason);

        const result = await recheck(queue);

        expect(result).toEqual({ ok: true, applied: true });
        expect(queue.coordinator.observe('deploy')?.state).toBe('succeeded');
        expect(queue.starts).toHaveLength(0);
      }
    );

    test.each(HELD_BEFORE_RUN)(
      'keeps a held %s (%s, %s) when the service runs another commit',
      async (_name, state, reason) => {
        const queue = effectQueue(
          { commit: HEAD },
          { ancestry: { [`${TARGET}->${HEAD}`]: false } }
        );
        await holdBeforeRun(queue, state, reason);

        await queue.coordinator.reconcile(root);

        expect(queue.queries).toHaveLength(1);
        expect(queue.coordinator.observe('deploy')).toMatchObject({
          state,
          execution_hold: 'deployment_unconfirmed',
          hold_reason: reason
        });
        expect(queue.starts).toHaveLength(0);
      }
    );

    test('asks nothing about a held retry whose first run reported its own failure', async () => {
      const queue = effectQueue();
      await holdBeforeRun(queue, 'retry_pending', 'deployment_exit_missing', 1);

      await queue.coordinator.reconcile(root);
      await recheck(queue);

      expect(queue.queries).toHaveLength(0);
      expect(queue.coordinator.observe('deploy')?.state).toBe('retry_pending');
    });

    /**
     * Reserve the retry of a time limit whose first observation could not read
     * the service. From then on the service answers with `commit`.
     *
     * @param {'busy'|'failed'} cause - The deploy lock was busy or the query failed.
     * @param {string} [commit]
     */
    async function reserveRetry(cause, commit = TARGET) {
      let readable = false;
      const answer =
        JSON.stringify({ effect: 1, commit, source: 'runtime_health' }) + '\n';
      const queue = effectQueue(
        {},
        {
          ancestry: { [`${TARGET}->${HEAD}`]: false },
          runDeployEffect: async () =>
            readable
              ? { code: 0, stdout: answer, stderr: '' }
              : { code: 1, stdout: '', stderr: '' }
        }
      );
      endDeploy(queue, { mode: 'total' });
      queue.state.busy = cause === 'busy';
      await queue.coordinator.reconcile(root);
      expect(queue.coordinator.observe('deploy')?.state).toBe('retry_pending');
      queue.state.busy = false;
      readable = true;
      return queue;
    }

    test.each(
      /** @type {const} */ ([
        ['busy', 'the next pass'],
        ['busy', 'a restarted Worker'],
        ['failed', 'the next pass'],
        ['failed', 'a restarted Worker']
      ])
    )(
      'completes a reserved retry (%s) on %s when the service already runs its target',
      async (cause, observer) => {
        const queue = await reserveRetry(cause);
        const { coordinator } =
          observer === 'the next pass' ? queue : queue.restart();

        await coordinator.reconcile(root);

        expect(coordinator.observe('deploy')).toMatchObject({
          state: 'succeeded',
          effect_evidence: { effect_confirmed: true, effect_commit: TARGET }
        });
        expect(queue.starts).toHaveLength(0);
      }
    );

    test('runs a reserved retry once across restarts when the service runs another commit', async () => {
      const queue = await reserveRetry('failed', HEAD);
      await queue.coordinator.reconcile(root);
      queue.finish('deploy', 124);

      const restored = queue.restart().coordinator;
      await restored.reconcile(root);
      await restored.reconcile(root);

      expect(restored.observe('deploy')).toMatchObject({
        state: 'failed',
        retry: { outcome: 'consumed' }
      });
      expect(queue.starts).toHaveLength(1);
    });

    test('runs the retry of a script failure without asking', async () => {
      const queue = effectQueue();
      endDeploy(queue, { mode: 'total', exit: { exit_code: 1 } });
      await queue.coordinator.reconcile(root);

      await queue.coordinator.reconcile(root);

      expect(queue.starts).toHaveLength(1);
      expect(queue.queries).toHaveLength(0);
    });

    /**
     * A fixed-limit deployment whose script ended early and left part of its
     * process group running.
     *
     * @param {Record<string, any>|null} exit
     */
    function leaveScriptGroup(exit) {
      const queue = effectQueue();
      queue.state.leftover_pid = 502;
      endDeploy(queue, {
        mode: 'total',
        exit: exit && { ...exit, cleanup_unconfirmed: true }
      });
      return queue;
    }

    test.each(
      /** @type {const} */ ([
        ['a time limit', { exit_code: 124 }],
        ['a killed group', { exit_code: 124, timed_out: true }],
        ['a signal', { exit_code: null, signal: 'SIGTERM' }]
      ])
    )(
      'holds a deployment ended by %s while part of its script still runs',
      async (_name, exit) => {
        const queue = leaveScriptGroup(exit);

        await queue.coordinator.reconcile(root);

        expect(queue.coordinator.observe('deploy')).toMatchObject({
          state: 'running',
          execution_hold: 'cleanup_unconfirmed',
          hold_reason: 'group_exit_unconfirmed'
        });
        expect(queue.queries).toHaveLength(0);
      }
    );

    test('completes a deployment without a retry once the rest of its script ends', async () => {
      const queue = leaveScriptGroup({ exit_code: 124 });
      await queue.coordinator.reconcile(root);
      queue.state.leftover_pid = null;

      await queue.coordinator.reconcile(root);

      const settled = queue.coordinator.observe('deploy');
      expect(settled).toMatchObject({
        state: 'succeeded',
        effect_evidence: { effect_confirmed: true, effect_commit: TARGET }
      });
      expect(settled?.retry?.first_failure ?? null).toBeNull();
    });

    test.each(/** @type {const} */ (['progress', 'total']))(
      'asks nothing about an early end of a %s deployment whose launch named no script group',
      async (mode) => {
        const queue = effectQueue();
        endDeploy(queue, { mode, hold: 'timeout:aligned' });
        queue.launches.set('deploy', {
          ...queue.launches.get('deploy'),
          script_identity: null
        });

        await queue.coordinator.reconcile(root);

        expect(queue.queries).toHaveLength(0);
        expect(queue.coordinator.observe('deploy')?.hold_reason).toBe(
          'timeout:aligned'
        );
      }
    );

    test('holds a running deployment that lost its supervisor while its script still runs', async () => {
      const queue = leaveScriptGroup(null);

      await queue.coordinator.reconcile(root);

      expect(queue.coordinator.observe('deploy')).toMatchObject({
        state: 'running',
        execution_hold: 'cleanup_unconfirmed',
        hold_reason: 'supervisor_lost'
      });
    });

    test('holds an unrecorded launch that lost its supervisor while its script still runs', async () => {
      const queue = effectQueue();
      const identity = { pid: 501, pgid: 501, started_at: Date.now() - 1000 };
      queueAutomatic(queue.store, 'deploy', { timeout_mode: 'total' });
      queue.launches.set('deploy', {
        ...identity,
        target_sha: TARGET,
        log_path: path.join(root, 'deploy.log'),
        script_identity: { ...identity, pid: 502, pgid: 502 }
      });
      queue.state.leftover_pid = 502;

      await queue.coordinator.reconcile(root);

      expect(queue.coordinator.observe('deploy')).toMatchObject({
        state: 'queued',
        execution_hold: 'cleanup_unconfirmed',
        hold_reason: 'supervisor_lost'
      });
    });
  });
});

describe('repo-operation bead timeline (record-timeline-retention §5)', () => {
  /**
   * A timeline that records what it was asked to append, standing in for the
   * one instance `attach.js` injects.
   */
  function recorder() {
    /** @type {any[]} */
    const events = [];
    return {
      events,
      /** @param {any} input */
      append: (input) => {
        events.push(input);
        return { ok: true };
      }
    };
  }

  /**
   * Seed one running deploy over `subjects` and let the runner report it dead
   * with a nonzero exit, which is the coordinator's terminal failure path.
   *
   * @param {{ bead_id: string, merged_sha: string }[]} subjects
   * @param {any} [timeline]
   */
  async function failOneDeploy(subjects, timeline) {
    const { store, coordinator } = coordinatorFor({
      timeline,
      policySupported: () => false,
      runner: {
        start: () => ({ ok: false, code: 'unused' }),
        readMarker: () => ({ exit_code: 2, signal: null }),
        readLaunchMarker: () => null,
        processController: { probe: () => ({ state: 'owned' }) }
      }
    });
    store.ensureRepoOperation(root, {
      operation_id: 'deploy-1',
      repo_id: root,
      kind: 'deploy',
      subjects,
      effective_base_sha: BASE,
      target_base: 'main',
      script_mode: '100755',
      script_blob_sha: '5'.repeat(40)
    });
    const operation = store.snapshot(root).repo_operations['deploy-1'];
    store.startRepoOperation(root, {
      operation_id: 'deploy-1',
      attempt_id: operation.attempt_id,
      process_identity: { pid: 1, pgid: 1, started_at: 1 },
      log_path: path.join(root, 'deploy-1.log'),
      target_sha: HEAD
    });

    await coordinator.reconcile(root);

    return store;
  }

  test('records the failure on the timeline of the bead it deployed', async () => {
    const timeline = recorder();

    const store = await failOneDeploy(
      [{ bead_id: 'UI-1', merged_sha: HEAD }],
      timeline
    );

    expect(store.snapshot(root).repo_operations['deploy-1'].state).toBe(
      'failed'
    );
    expect(
      timeline.events.filter((event) => event.kind === 'operation_failed')
    ).toMatchObject([
      {
        bead_id: 'UI-1',
        kind: 'operation_failed',
        seq: 'deploy-1'
      }
    ]);
    expect(timeline.events[0].summary).toContain('배포 실패 —');
  });

  test('says the operation failure in words and carries its code, incident and facts', async () => {
    const timeline = recorder();

    await failOneDeploy([{ bead_id: 'UI-1', merged_sha: HEAD }], timeline);

    const line = timeline.events.find(
      (event) => event.kind === 'operation_failed'
    );
    expect(line).toMatchObject({
      code: 'script_failed',
      incident: 'deploy-1',
      operation: { kind: 'deploy', exit_code: 2 }
    });
    expect(line.summary).toBe(
      '배포 실패 — 스크립트가 0이 아닌 코드로 끝났습니다 · exit 2'
    );
    expect(line.operation).not.toHaveProperty('retry_exhausted');
  });

  test('records the failure once per bead a coalesced deploy carried', async () => {
    const timeline = recorder();

    await failOneDeploy(
      [
        { bead_id: 'UI-1', merged_sha: HEAD },
        { bead_id: 'UI-2', merged_sha: HEAD }
      ],
      timeline
    );

    expect(
      timeline.events
        .filter((event) => event.kind === 'operation_failed')
        .map((event) => event.bead_id)
    ).toEqual(['UI-1', 'UI-2']);
  });

  test('settles the failure when no timeline is injected', async () => {
    const store = await failOneDeploy([{ bead_id: 'UI-1', merged_sha: HEAD }]);

    expect(store.snapshot(root).repo_operations['deploy-1'].state).toBe(
      'failed'
    );
  });

  test('settles the failure when the timeline append fails', async () => {
    const store = await failOneDeploy([{ bead_id: 'UI-1', merged_sha: HEAD }], {
      append: () => ({ ok: false, reason: 'write_failed', detail: 'nope' })
    });

    expect(store.snapshot(root).repo_operations['deploy-1'].state).toBe(
      'failed'
    );
  });
});

describe('post-merge job operations (UI-i60a §2)', () => {
  const JOB_BLOB = '9'.repeat(40);
  const JOB_PATH = 'repo-ops/post-merge.d/10-reindex';
  const WORKTREE = path.join('/tmp', 'repo-ops-deploy');

  /**
   * The job the cleanup step hands the coordinator: the merged commit as the
   * target, and the file's own blob identity as the script.
   *
   * @param {object} [overrides]
   */
  function jobRequest(overrides = {}) {
    return {
      target_base: 'main',
      target_sha: TARGET,
      bead_id: 'UI-1',
      script_path: JOB_PATH,
      script_mode: '100755',
      script_blob_sha: JOB_BLOB,
      ...overrides
    };
  }

  /**
   * A deploy worktree whose readback answers can be steered per test.
   *
   * @param {{ head?: string|null, clean?: boolean, aligned?: boolean }} [state]
   */
  function worktreeAt(state = {}) {
    return {
      bindTarget: vi.fn(async () => ({ ok: true, target_sha: TARGET })),
      readState: vi.fn(async () => ({
        ok: true,
        head: state.head ?? null,
        clean: state.clean ?? true,
        path: WORKTREE
      })),
      ensureAligned: vi.fn(async () => ({
        ok: true,
        path: WORKTREE,
        target_sha: TARGET
      })),
      verifyCovered: vi.fn(async () => ({ ok: true })),
      verifyAligned: vi.fn(async () => ({ ok: state.aligned ?? true }))
    };
  }

  test('prerecords a queued job operation at the merged commit', async () => {
    const { store, coordinator } = coordinatorFor({
      deployWorktree: worktreeAt()
    });

    /** @type {any} */
    const prepared = await coordinator.prepareJob(jobRequest());

    expect(
      store.snapshot(root).repo_operations[prepared.operation_id]
    ).toMatchObject({
      kind: 'job',
      state: 'queued',
      target_sha: TARGET,
      script_path: JOB_PATH,
      script_blob_sha: JOB_BLOB
    });
  });

  test('resolves the job timeout from the deploy declaration', async () => {
    const { coordinator } = coordinatorFor({
      gitRun: gitForTargetPolicy({ config: `${CONFIG}\ntimeout_ms = 4321` }),
      deployWorktree: worktreeAt()
    });

    /** @type {any} */
    const prepared = await coordinator.prepareJob(jobRequest());

    expect(prepared.timeout_ms).toBe(4321);
  });

  test('falls back to the default timeout when no deploy is declared', async () => {
    const { coordinator } = coordinatorFor({
      gitRun: gitForVerify({ verify: true }),
      deployWorktree: worktreeAt()
    });

    /** @type {any} */
    const prepared = await coordinator.prepareJob(jobRequest());

    expect(prepared.timeout_ms).toBe(600_000);
  });

  test('aligns a worktree that is behind the merged commit', async () => {
    const worktree = worktreeAt({ head: BASE });
    const { coordinator } = coordinatorFor({
      gitRun: gitWithAncestry({
        [`${TARGET}->${BASE}`]: false,
        [`${BASE}->${TARGET}`]: true
      }),
      deployWorktree: worktree
    });

    /** @type {any} */
    const prepared = await coordinator.prepareJob(jobRequest());

    expect(prepared.ok).toBe(true);
    expect(worktree.ensureAligned).toHaveBeenCalledOnce();
  });

  test('refuses a job whose worktree already contains a newer commit', async () => {
    const worktree = worktreeAt({ head: ADVANCED_HEAD });
    const { coordinator } = coordinatorFor({
      gitRun: gitWithAncestry({ [`${TARGET}->${ADVANCED_HEAD}`]: true }),
      deployWorktree: worktree
    });

    /** @type {any} */
    const prepared = await coordinator.prepareJob(jobRequest());

    expect(prepared).toMatchObject({
      ok: false,
      code: 'post_merge_job_target_moved'
    });
    expect(worktree.ensureAligned).not.toHaveBeenCalled();
  });

  test('records no operation when the job target moved', async () => {
    const { store, coordinator } = coordinatorFor({
      gitRun: gitWithAncestry({ [`${TARGET}->${ADVANCED_HEAD}`]: true }),
      deployWorktree: worktreeAt({ head: ADVANCED_HEAD })
    });

    await coordinator.prepareJob(jobRequest());

    expect(store.snapshot(root).repo_operations).toEqual({});
  });

  test('refuses a job whose post-align readback is not the exact target', async () => {
    const { coordinator } = coordinatorFor({
      deployWorktree: worktreeAt({ aligned: false })
    });

    /** @type {any} */
    const prepared = await coordinator.prepareJob(jobRequest());

    expect(prepared).toMatchObject({
      ok: false,
      code: 'post_merge_job_target_moved'
    });
  });

  test('spawns the job script from the aligned worktree', async () => {
    const start = vi.fn(async () => ({
      ok: true,
      process_identity: { pid: 1, pgid: 1, started_at: 1 },
      log_path: path.join(root, 'job.log')
    }));
    const { coordinator } = coordinatorFor({
      deployWorktree: worktreeAt(),
      runner: {
        start,
        readMarker: () => null,
        readLaunchMarker: () => null,
        processController: { probe: () => ({ state: 'owned' }) }
      }
    });
    /** @type {any} */
    const prepared = await coordinator.prepareJob(jobRequest());

    await coordinator.launchJob({ operation_id: prepared.operation_id });

    expect(start).toHaveBeenCalledWith(
      expect.objectContaining({
        script_path: path.join(WORKTREE, JOB_PATH),
        cwd: WORKTREE,
        target_sha: TARGET
      })
    );
  });

  test('spawns the job script while the deploy lock is still held', async () => {
    let held = false;
    /** @type {boolean|null} */
    let held_at_spawn = null;
    const { coordinator } = coordinatorFor({
      deployWorktree: worktreeAt(),
      deployLock: async () => {
        held = true;
        return {
          ok: true,
          release: async () => {
            held = false;
          }
        };
      },
      runner: {
        start: async () => {
          held_at_spawn = held;
          return {
            ok: true,
            process_identity: { pid: 1, pgid: 1, started_at: 1 },
            log_path: path.join(root, 'job.log')
          };
        },
        readMarker: () => null,
        readLaunchMarker: () => null,
        processController: { probe: () => ({ state: 'owned' }) }
      }
    });
    /** @type {any} */
    const prepared = await coordinator.prepareJob(jobRequest());

    await coordinator.launchJob({ operation_id: prepared.operation_id });

    expect(held_at_spawn).toBe(true);
  });

  test('terminalizes a queued job instead of launching it', async () => {
    const start = vi.fn();
    const { store, coordinator } = coordinatorFor({
      deployWorktree: worktreeAt(),
      runner: {
        start,
        readMarker: () => null,
        readLaunchMarker: () => null,
        processController: { probe: () => ({ state: 'owned' }) }
      }
    });
    /** @type {any} */
    const prepared = await coordinator.prepareJob(jobRequest());

    await coordinator.reconcile(root);

    expect(start).not.toHaveBeenCalled();
    expect(
      store.snapshot(root).repo_operations[prepared.operation_id]
    ).toMatchObject({
      state: 'failed',
      failure: { code: 'interrupted', detail: 'post_merge_job_launch_missing' }
    });
  });

  test('re-adopts queued job success with validated launch and marker times', async () => {
    const log_path = path.join(root, 'job-recovered.log');
    const { store, coordinator } = coordinatorFor({
      deployWorktree: worktreeAt(),
      runner: {
        start: vi.fn(),
        readLaunchMarker: () => ({
          pid: 7,
          pgid: 7,
          started_at: 11,
          log_path,
          target_sha: TARGET
        }),
        readMarker: () => ({
          exit_code: 0,
          signal: null,
          started_at: 11,
          finished_at: 22
        }),
        processController: { probe: () => ({ state: 'gone' }) }
      }
    });
    /** @type {any} */
    const prepared = await coordinator.prepareJob(jobRequest());

    await coordinator.reconcile(root);

    expect(
      store.snapshot(root).repo_operations[prepared.operation_id]
    ).toMatchObject({
      state: 'succeeded',
      started_at: 11,
      finished_at: 22,
      log_path,
      target_sha: TARGET,
      exit_code: 0
    });
  });

  test('re-adopts queued automatic deploy success and binds its launch target', async () => {
    const log_path = path.join(root, 'deploy-recovered.log');
    const { store, coordinator } = coordinatorFor({
      deployWorktree: {
        ...worktreeAt(),
        verifyCovered: vi.fn(async () => ({ ok: true }))
      },
      runner: {
        start: vi.fn(),
        readLaunchMarker: () => ({
          pid: 8,
          pgid: 8,
          started_at: 31,
          log_path,
          target_sha: TARGET
        }),
        readMarker: () => ({
          exit_code: 0,
          signal: null,
          started_at: 31,
          finished_at: 42
        }),
        processController: { probe: () => ({ state: 'gone' }) }
      }
    });
    store.ensureRepoOperation(root, {
      operation_id: 'deploy-crash-window',
      repo_id: root,
      kind: 'deploy',
      subjects: [{ bead_id: 'UI-1', merged_sha: TARGET }],
      effective_base_sha: BASE,
      target_base: 'main',
      script_mode: '100755',
      script_blob_sha: 'd'.repeat(40)
    });

    await coordinator.reconcile(root);

    expect(
      store.snapshot(root).repo_operations['deploy-crash-window']
    ).toMatchObject({
      state: 'succeeded',
      target_sha: TARGET,
      started_at: 31,
      finished_at: 42,
      log_path,
      exit_code: 0
    });
  });

  test('keeps a queued job with a mismatched launch target unadopted', async () => {
    const { store, coordinator } = coordinatorFor({
      deployWorktree: worktreeAt(),
      runner: {
        start: vi.fn(),
        readLaunchMarker: () => ({
          pid: 7,
          pgid: 7,
          started_at: 11,
          log_path: path.join(root, 'job-mismatch.log'),
          target_sha: ADVANCED_HEAD
        }),
        readMarker: () => ({
          exit_code: 0,
          signal: null,
          started_at: 11,
          finished_at: 22
        }),
        processController: { probe: () => ({ state: 'gone' }) }
      }
    });
    /** @type {any} */
    const prepared = await coordinator.prepareJob(jobRequest());

    await coordinator.reconcile(root);

    expect(
      store.snapshot(root).repo_operations[prepared.operation_id]
    ).toMatchObject({ state: 'queued', target_sha: TARGET });
  });

  test('keeps unknown queued launch evidence from authorizing a corrective reservation', async () => {
    const start = vi.fn();
    const { store, coordinator } = coordinatorFor({
      deployWorktree: worktreeAt(),
      runner: {
        start,
        readLaunchMarker: () => ({
          pid: 7,
          pgid: 7,
          started_at: 11,
          log_path: path.join(root, 'job-unknown.log'),
          target_sha: TARGET
        }),
        readMarker: () => null,
        processController: { probe: () => ({ state: 'unknown' }) }
      }
    });
    /** @type {any} */
    const predecessor = await coordinator.prepareJob(jobRequest());
    const predecessor_key = `10-reindex@${JOB_BLOB}`;
    store.recordPostMergeJobIntent(root, {
      key: predecessor_key,
      operation_id: predecessor.operation_id,
      repo_id: root
    });

    await coordinator.reconcile(root);
    /** @type {any} */
    const corrective = await coordinator.prepareJob(
      jobRequest({ script_blob_sha: 'e'.repeat(40) })
    );
    const reserved = store.recordPostMergeJobIntent(root, {
      key: `10-reindex@${'e'.repeat(40)}`,
      operation_id: corrective.operation_id,
      repo_id: root,
      replaces: {
        key: predecessor_key,
        operation_id: predecessor.operation_id
      }
    });

    expect(reserved.ok).toBe(false);
    expect(start).not.toHaveBeenCalled();
    expect(
      store.snapshot(root).repo_operations[predecessor.operation_id]
    ).toMatchObject({ state: 'queued', failure: null });
  });

  test('names a job failure 잡 on the subject timeline', async () => {
    /** @type {any[]} */
    const appended = [];
    const { coordinator } = coordinatorFor({
      deployWorktree: worktreeAt(),
      timeline: { append: (/** @type {any} */ line) => appended.push(line) }
    });
    await coordinator.prepareJob(jobRequest());

    await coordinator.reconcile(root);

    expect(appended[0]).toMatchObject({
      bead_id: 'UI-1',
      kind: 'operation_failed',
      summary: expect.stringContaining('잡 실패')
    });
  });

  test('fails a job whose worktree is not tracked-clean after exit', async () => {
    const worktree = worktreeAt();
    worktree.verifyAligned = vi
      .fn()
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValue({ ok: false });
    const { store, coordinator } = coordinatorFor({
      deployWorktree: worktree,
      runner: {
        start: async () => ({
          ok: true,
          process_identity: { pid: 1, pgid: 1, started_at: 1 },
          log_path: path.join(root, 'job.log')
        }),
        readMarker: () => ({ exit_code: 0, signal: null }),
        readLaunchMarker: () => null,
        processController: { probe: () => ({ state: 'owned' }) }
      }
    });
    /** @type {any} */
    const prepared = await coordinator.prepareJob(jobRequest());
    await coordinator.launchJob({ operation_id: prepared.operation_id });

    await coordinator.reconcile(root);

    expect(
      store.snapshot(root).repo_operations[prepared.operation_id]
    ).toMatchObject({ state: 'failed' });
  });

  test('judges a job readback by exact alignment, never by coverage', async () => {
    const worktree = worktreeAt();
    const { coordinator } = coordinatorFor({
      deployWorktree: worktree,
      runner: {
        start: async () => ({
          ok: true,
          process_identity: { pid: 1, pgid: 1, started_at: 1 },
          log_path: path.join(root, 'job.log')
        }),
        readMarker: () => ({ exit_code: 0, signal: null }),
        readLaunchMarker: () => null,
        processController: { probe: () => ({ state: 'owned' }) }
      }
    });
    /** @type {any} */
    const prepared = await coordinator.prepareJob(jobRequest());
    await coordinator.launchJob({ operation_id: prepared.operation_id });

    await coordinator.reconcile(root);

    expect(worktree.verifyCovered).not.toHaveBeenCalled();
  });

  test('leaves a failed deploy unsuperseded by a job success', async () => {
    const { store, coordinator } = coordinatorFor({
      deployWorktree: worktreeAt(),
      runner: {
        start: async () => ({
          ok: true,
          process_identity: { pid: 1, pgid: 1, started_at: 1 },
          log_path: path.join(root, 'job.log')
        }),
        readMarker: () => ({ exit_code: 0, signal: null }),
        readLaunchMarker: () => null,
        processController: { probe: () => ({ state: 'owned' }) }
      }
    });
    store.ensureRepoOperation(root, {
      operation_id: 'deploy-old',
      repo_id: root,
      kind: 'deploy',
      subjects: [{ bead_id: 'UI-0', merged_sha: HEAD }],
      effective_base_sha: BASE,
      target_base: 'main',
      script_mode: '100755',
      script_blob_sha: 'd'.repeat(40)
    });
    store.settleRepoOperation(root, {
      operation_id: 'deploy-old',
      attempt_id: store.snapshot(root).repo_operations['deploy-old'].attempt_id,
      exit_code: 1,
      signal: null,
      failure: {
        code: 'script_failed',
        fingerprint: 'f'.repeat(64),
        detail: '',
        interrupted: false
      }
    });
    /** @type {any} */
    const prepared = await coordinator.prepareJob(jobRequest());
    await coordinator.launchJob({ operation_id: prepared.operation_id });

    await coordinator.reconcile(root);

    expect(
      store.snapshot(root).repo_operations['deploy-old'].superseded_by
    ).toBe(null);
  });

  test('grants a failing job one script retry before terminal failure', async () => {
    /** @type {{ exit_code: number, signal: null }|null} */
    let marker = null;
    const start = vi.fn(async () => ({
      ok: true,
      process_identity: { pid: 1, pgid: 1, started_at: 1 },
      log_path: path.join(root, 'job.log')
    }));
    const { store, coordinator } = coordinatorFor({
      deployWorktree: worktreeAt(),
      runner: {
        start,
        readMarker: () => marker,
        readLaunchMarker: () => null,
        processController: { probe: () => ({ state: 'owned' }) }
      }
    });
    /** @type {any} */
    const prepared = await coordinator.prepareJob(jobRequest());
    await coordinator.launchJob({ operation_id: prepared.operation_id });
    marker = { exit_code: 1, signal: null };

    await coordinator.reconcile(root);
    const after_first =
      store.snapshot(root).repo_operations[prepared.operation_id].state;
    await coordinator.reconcile(root);
    await coordinator.reconcile(root);

    expect(after_first).toBe('retry_pending');
    expect(start).toHaveBeenCalledTimes(2);
    expect(
      store.snapshot(root).repo_operations[prepared.operation_id].state
    ).toBe('failed');
  });

  test('reports a job with no record as unknown evidence', async () => {
    const { coordinator } = coordinatorFor({ deployWorktree: worktreeAt() });

    const evidence = await coordinator.reconcileJob('job-missing');

    expect(evidence).toMatchObject({ state: 'unknown' });
  });

  test('reports a succeeded job as terminal success evidence', async () => {
    const { coordinator } = coordinatorFor({
      deployWorktree: worktreeAt(),
      runner: {
        start: async () => ({
          ok: true,
          process_identity: { pid: 1, pgid: 1, started_at: 1 },
          log_path: path.join(root, 'job.log')
        }),
        readMarker: () => ({ exit_code: 0, signal: null }),
        readLaunchMarker: () => null,
        processController: { probe: () => ({ state: 'owned' }) }
      }
    });
    /** @type {any} */
    const prepared = await coordinator.prepareJob(jobRequest());
    await coordinator.launchJob({ operation_id: prepared.operation_id });

    const evidence = await coordinator.waitForJobTerminal(
      prepared.operation_id,
      { timeout_ms: 10, poll_ms: 1 }
    );

    expect(evidence).toMatchObject({
      state: 'succeeded',
      operation_id: prepared.operation_id
    });
  });

  test('issues a fresh operation id for a re-recorded run of the same job', async () => {
    const { coordinator } = coordinatorFor({ deployWorktree: worktreeAt() });
    /** @type {any} */
    const first = await coordinator.prepareJob(jobRequest());

    /** @type {any} */
    const second = await coordinator.prepareJob(
      jobRequest({ supersedes: first.operation_id })
    );

    expect(second.operation_id).not.toBe(first.operation_id);
  });

  // The supersede lineage itself is no longer written here: it belongs to the
  // one ledger mutation that also swaps the pointer, so a re-record cannot
  // leave a lineage naming an operation the ledger never adopted
  // (`queue-store.js recordPostMergeJobIntent`).
  test('prerecords a distinct operation for a re-recorded run', async () => {
    const { store, coordinator } = coordinatorFor({
      deployWorktree: worktreeAt()
    });
    /** @type {any} */
    const first = await coordinator.prepareJob(jobRequest());

    /** @type {any} */
    const second = await coordinator.prepareJob(jobRequest());

    expect(second.operation_id).not.toBe(first.operation_id);
    expect(
      store.snapshot(root).repo_operations[second.operation_id]
    ).toMatchObject({ kind: 'job', state: 'queued' });
  });

  test('aligns a job at the observed advanced HEAD without moving the worktree', async () => {
    const worktree = worktreeAt({ head: ADVANCED_HEAD });
    const { store, coordinator } = coordinatorFor({ deployWorktree: worktree });

    /** @type {any} */
    const prepared = await coordinator.prepareJob(
      jobRequest({ target_sha: ADVANCED_HEAD })
    );

    expect(worktree.ensureAligned).toHaveBeenCalledWith(
      expect.objectContaining({ target_sha: ADVANCED_HEAD })
    );
    expect(
      store.snapshot(root).repo_operations[prepared.operation_id]
    ).toMatchObject({
      target_sha: ADVANCED_HEAD,
      subjects: [{ bead_id: 'UI-1', merged_sha: ADVANCED_HEAD }]
    });
  });
});

describe('post-merge job deploy HEAD observation (UI-1eag §3.2)', () => {
  const FORK = '9'.repeat(40);

  /**
   * A deploy worktree at `head` whose fresh base fetch answers `tip`.
   *
   * @param {{ head?: string|null, tip?: string, readable?: boolean }} [state]
   */
  function deployAt(state = {}) {
    return {
      bindTarget: vi.fn(async () => ({
        ok: true,
        target_sha: state.tip ?? FINAL
      })),
      readState: vi.fn(async () =>
        state.readable === false
          ? { ok: false, head: null, clean: false }
          : { ok: true, head: state.head ?? null, clean: true }
      ),
      ensureAligned: vi.fn(),
      verifyAligned: vi.fn(),
      verifyCovered: vi.fn()
    };
  }

  /**
   * @param {ReturnType<typeof deployAt>} worktree
   * @param {Record<string, boolean|'error'>} [pairs]
   */
  function observerFor(worktree, pairs = {}) {
    return coordinatorFor({
      gitRun: gitWithAncestry(pairs),
      deployWorktree: worktree
    }).coordinator;
  }

  test('keeps the merged commit when no deploy worktree exists yet', async () => {
    const coordinator = observerFor(deployAt({ head: null }));

    const head = await coordinator.eligibleJobHead({
      target_base: 'main',
      merge_sha: TARGET
    });

    expect(head).toBeNull();
  });

  test('keeps the merged commit when the deploy HEAD is the merged commit', async () => {
    const coordinator = observerFor(deployAt({ head: TARGET }));

    const head = await coordinator.eligibleJobHead({
      target_base: 'main',
      merge_sha: TARGET
    });

    expect(head).toBeNull();
  });

  test('keeps the merged commit when the deploy HEAD is its ancestor', async () => {
    const coordinator = observerFor(deployAt({ head: BASE }), {
      [`${TARGET}->${BASE}`]: false,
      [`${BASE}->${TARGET}`]: true
    });

    const head = await coordinator.eligibleJobHead({
      target_base: 'main',
      merge_sha: TARGET
    });

    expect(head).toBeNull();
  });

  test('answers a strictly descending deploy HEAD the fetched base contains', async () => {
    const coordinator = observerFor(deployAt({ head: ADVANCED_HEAD }), {
      [`${TARGET}->${ADVANCED_HEAD}`]: true,
      [`${ADVANCED_HEAD}->${FINAL}`]: true
    });

    const head = await coordinator.eligibleJobHead({
      target_base: 'main',
      merge_sha: TARGET
    });

    expect(head).toBe(ADVANCED_HEAD);
  });

  test('answers a descending deploy HEAD that is the fetched base tip itself', async () => {
    const coordinator = observerFor(
      deployAt({ head: ADVANCED_HEAD, tip: ADVANCED_HEAD }),
      { [`${TARGET}->${ADVANCED_HEAD}`]: true }
    );

    const head = await coordinator.eligibleJobHead({
      target_base: 'main',
      merge_sha: TARGET
    });

    expect(head).toBe(ADVANCED_HEAD);
  });

  test('fetches the target base the job names before answering', async () => {
    const worktree = deployAt({ head: ADVANCED_HEAD });
    const coordinator = observerFor(worktree, {
      [`${TARGET}->${ADVANCED_HEAD}`]: true
    });

    await coordinator.eligibleJobHead({
      target_base: 'release',
      merge_sha: TARGET
    });

    expect(worktree.bindTarget).toHaveBeenCalledWith({
      repo: root,
      base: 'release'
    });
  });

  test('keeps the merged commit when the deploy HEAD is unrelated to it', async () => {
    const coordinator = observerFor(deployAt({ head: HEAD }), {
      [`${TARGET}->${HEAD}`]: false,
      [`${HEAD}->${TARGET}`]: false
    });

    const head = await coordinator.eligibleJobHead({
      target_base: 'main',
      merge_sha: TARGET
    });

    expect(head).toBeNull();
  });

  test('keeps the merged commit when the fetched base does not contain the deploy HEAD', async () => {
    const coordinator = observerFor(deployAt({ head: FORK }), {
      [`${TARGET}->${FORK}`]: true,
      [`${FORK}->${FINAL}`]: false
    });

    const head = await coordinator.eligibleJobHead({
      target_base: 'main',
      merge_sha: TARGET
    });

    expect(head).toBeNull();
  });

  test('keeps the merged commit when the ancestry probe cannot decide', async () => {
    const coordinator = observerFor(deployAt({ head: ADVANCED_HEAD }), {
      [`${TARGET}->${ADVANCED_HEAD}`]: 'error'
    });

    const head = await coordinator.eligibleJobHead({
      target_base: 'main',
      merge_sha: TARGET
    });

    expect(head).toBeNull();
  });

  test('keeps the merged commit when the deploy worktree is unreadable', async () => {
    const coordinator = observerFor(deployAt({ readable: false }));

    const head = await coordinator.eligibleJobHead({
      target_base: 'main',
      merge_sha: TARGET
    });

    expect(head).toBeNull();
  });

  test('moves no worktree while observing the deploy HEAD', async () => {
    const worktree = deployAt({ head: ADVANCED_HEAD });
    const coordinator = observerFor(worktree, {
      [`${TARGET}->${ADVANCED_HEAD}`]: true
    });

    await coordinator.eligibleJobHead({
      target_base: 'main',
      merge_sha: TARGET
    });

    expect(worktree.ensureAligned).not.toHaveBeenCalled();
  });
});

describe('automatic run failures stay unannounced here (UI-jw27 §2)', () => {
  test('announces nothing when an automatic run exhausts its script retry', async () => {
    /** @type {any[]} */
    const sent = [];
    const runner = {
      start: vi.fn(() => ({
        ok: true,
        process_identity: { pid: 2, pgid: 2, started_at: 2 },
        log_path: path.join(root, 'operation.log')
      })),
      readMarker: () => ({ exit_code: 2, signal: null }),
      readLaunchMarker: () => null,
      processController: { probe: () => ({ state: 'owned' }) }
    };
    const { store, coordinator } = coordinatorFor({
      runner,
      notify: {
        needsHuman: vi.fn(async (/** @type {any} */ input) => {
          sent.push(input);
        })
      }
    });
    store.ensureRepoOperation(root, {
      operation_id: 'op-auto',
      repo_id: root,
      kind: 'deploy',
      subjects: [{ bead_id: 'UI-x', merged_sha: TARGET }],
      effective_base_sha: TARGET,
      target_base: 'main',
      script_mode: '100755',
      script_blob_sha: 'd'.repeat(40)
    });
    const attempt_id =
      store.snapshot(root).repo_operations['op-auto'].attempt_id;
    store.startRepoOperation(root, {
      operation_id: 'op-auto',
      attempt_id,
      process_identity: { pid: 1, pgid: 1, started_at: 1 },
      log_path: path.join(root, 'operation.log'),
      target_sha: TARGET
    });

    await coordinator.reconcile(root);
    await coordinator.reconcile(root);
    await coordinator.reconcile(root);

    expect(store.snapshot(root).repo_operations['op-auto'].state).toBe(
      'failed'
    );
    expect(sent).toEqual([]);
  });
});

describe('failure evidence ignores attempt boundary lines (UI-i8cy §5.2)', () => {
  /**
   * Settle one failed run whose log holds `bytes`, and return the evidence the
   * settlement recorded.
   *
   * @param {Buffer} bytes
   */
  async function settledEvidence(bytes) {
    const log_path = path.join(root, 'operation.log');
    fs.writeFileSync(log_path, bytes);
    const { store, coordinator } = coordinatorWithFailedMarker(log_path);
    store.ensureRepoOperation(root, {
      operation_id: 'op-1',
      repo_id: root,
      kind: 'deploy',
      subjects: [{ bead_id: 'UI-x', merged_sha: TARGET }],
      effective_base_sha: TARGET,
      target_base: 'main',
      target_sha: TARGET,
      script_path: 'repo-ops/script/deploy',
      script_mode: '100755',
      script_blob_sha: 'd'.repeat(40)
    });
    const attempt_id = store.snapshot(root).repo_operations['op-1'].attempt_id;
    store.startRepoOperation(root, {
      operation_id: 'op-1',
      attempt_id,
      process_identity: { pid: 1, pgid: 1, started_at: 1 },
      log_path
    });

    await coordinator.reconcile(root);

    const operation = store.snapshot(root).repo_operations['op-1'];
    fs.rmSync(path.join(root, 'queue.json'), { force: true });
    // A first script failure parks its evidence for the one automatic retry.
    const failure = operation.failure || operation.retry?.first_failure;
    return {
      log_digest: operation.log_digest,
      fingerprint: failure?.fingerprint,
      summary: failure?.summary
    };
  }

  /**
   * @param {string} log_path
   */
  function coordinatorWithFailedMarker(log_path) {
    return coordinatorFor({
      runner: {
        start: () => ({ ok: true, log_path }),
        readMarker: () => ({
          exit_code: 1,
          signal: null,
          started_at: 1,
          finished_at: 2
        }),
        readLaunchMarker: () => null,
        processController: { probe: () => ({ state: 'owned' }) }
      }
    });
  }

  /**
   * The same script output framed by the runner's boundary lines.
   *
   * @param {Buffer} output
   */
  function framed(output) {
    const sep = output.length > 0 && output[output.length - 1] !== 0x0a;
    return Buffer.concat([
      Buffer.from(
        `##repo-ops## ${JSON.stringify({ event: 'start', attempt_id: 'op-1:9', at: 1791268149831 })}\n`
      ),
      output,
      Buffer.from(
        `${sep ? '\n' : ''}##repo-ops## ${JSON.stringify({
          event: 'end',
          attempt_id: 'op-1:9',
          at: 1791268150000,
          exit_code: 1,
          signal: null,
          timed_out: false,
          ...(sep ? { sep: true } : {})
        })}\n`
      )
    ]);
  }

  test.each(
    /** @type {Array<[string, Buffer]>} */ ([
      ['output ending with a newline', Buffer.from('step\nError: boom\n')],
      ['output without a trailing newline', Buffer.from('step\nlast words')],
      ['CRLF output', Buffer.from('one\r\nnpm ERR! failed\r\ntail')],
      [
        'invalid UTF-8 output',
        Buffer.concat([
          Buffer.from('bytes '),
          Buffer.from([0xff, 0xc3]),
          Buffer.from('\nfinal')
        ])
      ]
    ])
  )(
    'records the same digest, fingerprint and summary for %s',
    async (_name, output) => {
      const plain = await settledEvidence(output);

      const with_boundaries = await settledEvidence(framed(output));

      expect(plain).toMatchObject({
        log_digest: expect.stringMatching(/^[0-9a-f]{64}$/),
        fingerprint: expect.any(String),
        summary: expect.any(String)
      });
      expect(with_boundaries).toEqual(plain);
    }
  );
});

describe('manual deploy failure conversation (UI-jbl1 §3.1)', () => {
  /** A runner whose every launch is refused, so nothing is spawned. */
  const IDLE_RUNNER = {
    start: vi.fn(),
    readMarker: () => null,
    readLaunchMarker: () => null,
    processController: { probe: () => ({ state: 'owned' }) }
  };

  /**
   * Fakes for the two outward effects: what was launched and what was sent.
   */
  function effects() {
    /** @type {any[]} */
    const sent = [];
    const launchForRepoOperation = vi.fn(async () => ({
      session: 'launched',
      reason: null,
      tmux_session: 'bdui-inquiry',
      tmux_window: 'resolve-repo-op-manual-unp'
    }));
    return {
      sent,
      launchForRepoOperation,
      notify: {
        needsHuman: vi.fn(async (/** @type {any} */ input) => {
          sent.push(input);
        })
      },
      failureConversation: { launchForRepoOperation }
    };
  }

  /**
   * Seed one manual deploy that the next reconcile settles terminally failed
   * (`manual_target_missing`), through `settleFailure`.
   *
   * @param {any} store
   * @param {string} [operation_id]
   */
  function seedManualRun(store, operation_id = 'manual-unpinned') {
    store.ensureRepoOperation(root, {
      operation_id,
      repo_id: root,
      kind: 'deploy',
      subjects: [{ bead_id: 'manual', merged_sha: TARGET }],
      effective_base_sha: BASE,
      target_base: 'main',
      script_mode: '100755',
      script_blob_sha: 'd'.repeat(40),
      source: 'manual',
      manual_run_id: 1
    });
  }

  /** Let the fire-and-forget launch-then-notify chain run to its end. */
  async function settleAnnouncements() {
    for (let i = 0; i < 5; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  }

  test('launches once in the inquiry path and notifies once on a new terminal failure', async () => {
    const fx = effects();
    const { store, coordinator } = coordinatorFor({
      notify: fx.notify,
      failureConversation: fx.failureConversation,
      runner: IDLE_RUNNER
    });
    seedManualRun(store);

    await coordinator.reconcile(root);
    await settleAnnouncements();

    expect(fx.launchForRepoOperation).toHaveBeenCalledTimes(1);
    expect(fx.launchForRepoOperation).toHaveBeenCalledWith({
      workspace: root,
      repo: root,
      operation_id: 'manual-unpinned'
    });
    expect(fx.sent).toEqual([
      expect.objectContaining({
        failure_class: '수동 배포 실패',
        reason: 'manual_target_missing',
        conversation: expect.objectContaining({ session: 'launched' })
      })
    ]);
  });

  test('consumes the mark before the launch so a reconcile launches nothing again', async () => {
    const fx = effects();
    const { store, coordinator } = coordinatorFor({
      notify: fx.notify,
      failureConversation: fx.failureConversation,
      runner: IDLE_RUNNER
    });
    seedManualRun(store);

    await coordinator.reconcile(root);
    await settleAnnouncements();
    await coordinator.reconcile(root);
    await settleAnnouncements();

    expect(
      store.snapshot(root).repo_operations['manual-unpinned'].failure_notice
    ).toMatchObject({ consumed_at: expect.any(Number) });
    expect(fx.launchForRepoOperation).toHaveBeenCalledTimes(1);
    expect(fx.sent).toHaveLength(1);
  });

  test('launches nothing again after a restart', async () => {
    const first = effects();
    const before = coordinatorFor({
      notify: first.notify,
      failureConversation: first.failureConversation,
      runner: IDLE_RUNNER
    });
    seedManualRun(before.store);
    await before.coordinator.reconcile(root);
    await settleAnnouncements();
    const second = effects();

    const after = coordinatorFor({
      notify: second.notify,
      failureConversation: second.failureConversation,
      runner: IDLE_RUNNER
    });
    await after.coordinator.reconcile(root);
    await settleAnnouncements();

    expect(
      after.store.snapshot(root).repo_operations['manual-unpinned'].state
    ).toBe('failed');
    expect(second.launchForRepoOperation).not.toHaveBeenCalled();
    expect(second.sent).toEqual([]);
  });

  test('sends only the notification with the fallback line while the switch is off', async () => {
    /** @type {string[]} */
    const messages = [];
    const resolveRepoOperation = vi.fn();
    const { store, coordinator } = coordinatorFor({
      notify: createNotifier({
        getConfig: () => ({
          worker_notify: { enabled: true, cmd: ['discord'] }
        }),
        spawnImpl: (
          /** @type {string} */ _cmd,
          /** @type {string[]} */ args
        ) => {
          messages.push(String(args.at(-1)));
          return { on() {}, unref() {} };
        }
      }),
      failureConversation: createFailureConversationLauncher({
        resolveSession: /** @type {any} */ ({ resolveRepoOperation }),
        snapshot: (workspace) => store.snapshot(workspace),
        getConfig: () => ({ worker_direction_inquiry: { enabled: true } }),
        autoLaunchEnabled: () => false,
        log: () => {}
      }),
      runner: IDLE_RUNNER
    });
    seedManualRun(store);

    await coordinator.reconcile(root);
    await settleAnnouncements();

    expect(resolveRepoOperation).not.toHaveBeenCalled();
    expect(messages).toHaveLength(1);
    expect(messages[0].split('\n')[0]).toBe(
      '🤖 🙋 확인 필요 · 수동 배포 실패 — manual'
    );
    expect(messages[0]).toContain('대화를 열지 못함 — [세션에서 해결]');
  });

  test('launches and notifies for a terminal reached through a consumed retry', async () => {
    const fx = effects();
    const { store, coordinator } = coordinatorFor({
      notify: fx.notify,
      failureConversation: fx.failureConversation,
      runner: IDLE_RUNNER,
      policySupported: () => false
    });
    seedManualRun(store, 'manual-retry');
    const attempt_id =
      store.snapshot(root).repo_operations['manual-retry'].attempt_id;
    store.startRepoOperation(root, {
      operation_id: 'manual-retry',
      attempt_id,
      process_identity: { pid: 1, pgid: 1, started_at: 1 },
      log_path: path.join(root, 'operation.log'),
      target_sha: TARGET
    });
    store.deferRepoOperationRetry(root, {
      operation_id: 'manual-retry',
      attempt_id,
      exit_code: 2,
      signal: null,
      log_digest: null,
      failure: {
        code: 'script_failed',
        fingerprint: 'f'.repeat(64),
        detail: '',
        interrupted: false
      }
    });

    await coordinator.reconcile(root);
    await settleAnnouncements();

    expect(store.snapshot(root).repo_operations['manual-retry'].state).toBe(
      'failed'
    );
    expect(fx.launchForRepoOperation).toHaveBeenCalledTimes(1);
    expect(fx.sent).toEqual([
      expect.objectContaining({ reason: 'script_failed' })
    ]);
  });

  test('stays silent for a failed manual record stored without the mark', async () => {
    const fx = effects();
    const { store, coordinator } = coordinatorFor({
      notify: fx.notify,
      failureConversation: fx.failureConversation,
      runner: IDLE_RUNNER
    });
    seedManualRun(store, 'manual-legacy');
    const attempt_id =
      store.snapshot(root).repo_operations['manual-legacy'].attempt_id;
    store.settleRepoOperation(root, {
      operation_id: 'manual-legacy',
      attempt_id,
      exit_code: 2,
      signal: null,
      failure: {
        code: 'script_failed',
        fingerprint: 'f'.repeat(64),
        detail: '',
        interrupted: false
      }
    });

    await coordinator.reconcile(root);
    await settleAnnouncements();

    expect(fx.launchForRepoOperation).not.toHaveBeenCalled();
    expect(fx.sent).toEqual([]);
  });
});

describe('foreign verify candidate location (UI-k467 §3.5)', () => {
  const FIXED_ENV = {
    GIT_AUTHOR_NAME: 't',
    GIT_AUTHOR_EMAIL: 't@example.com',
    GIT_COMMITTER_NAME: 't',
    GIT_COMMITTER_EMAIL: 't@example.com',
    GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z',
    GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z'
  };

  /**
   * @param {string} cwd
   * @param {string[]} args
   */
  function git(cwd, args) {
    return execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      env: { ...process.env, ...FIXED_ENV }
    }).trim();
  }

  /** @type {(args: string[], options: { cwd?: string }) => Promise<{ code: number, stdout: string, stderr: string }>} */
  async function realGit(args, options) {
    try {
      const stdout = execFileSync('git', args, {
        cwd: options.cwd,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, ...FIXED_ENV }
      });
      return { code: 0, stdout, stderr: '' };
    } catch (err) {
      const error = /** @type {any} */ (err);
      return {
        code: typeof error.status === 'number' ? error.status : 1,
        stdout: String(error.stdout || ''),
        stderr: String(error.stderr || '')
      };
    }
  }

  /**
   * A checkout whose base declares `[verify]`, pushed to a bare remote, with
   * a PR head commit on `UI-1`. Fixed dates make two such repos byte-equal.
   *
   * @param {string} dir
   * @param {string} remote_name
   * @param {string} [config]
   */
  function makeRepo(dir, remote_name, config = VERIFY_CONFIG) {
    const remote = `${dir}.remote.git`;
    git(root, ['init', '-q', '--bare', '-b', 'main', remote]);
    git(root, ['init', '-q', '-b', 'main', dir]);
    fs.mkdirSync(path.join(dir, 'repo-ops', 'script'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'repo-ops', 'config.toml'), config);
    fs.writeFileSync(
      path.join(dir, 'repo-ops', 'script', 'verify'),
      '#!/bin/sh\nexit 0\n',
      { mode: 0o755 }
    );
    git(dir, ['add', '.']);
    git(dir, ['commit', '-q', '-m', 'base']);
    git(dir, ['remote', 'add', remote_name, remote]);
    git(dir, ['push', '-q', remote_name, 'main']);
    git(dir, ['fetch', '-q', remote_name]);
    const base_sha = git(dir, ['rev-parse', 'HEAD']);
    git(dir, ['checkout', '-q', '-b', 'UI-1']);
    fs.writeFileSync(path.join(dir, 'b.txt'), 'b\n');
    git(dir, ['add', '.']);
    git(dir, ['commit', '-q', '-m', 'work']);
    const head_sha = git(dir, ['rev-parse', 'HEAD']);
    git(dir, ['checkout', '-q', 'main']);
    return { base_sha, head_sha };
  }

  /**
   * @param {string} repo
   * @param {{ readMarker?: (workspace: string, operation_id: string) => any, workspace?: string }} [options]
   */
  function realCoordinator(repo, options = {}) {
    const store = createQueueStore({
      filePathFor: (workspace) => path.join(workspace, 'queue.json')
    });
    const coordinator = createRepoOperationCoordinator({
      workspace: options.workspace ?? root,
      repo,
      store,
      locks: createLockManager(),
      gitRun: realGit,
      runner: /** @type {never} */ ({
        start: () => ({
          ok: true,
          process_identity: { pid: 1, pgid: 1, started_at: 1 },
          log_path: path.join(root, 'operation.log'),
          marker_path: path.join(root, 'operation.marker.json')
        }),
        readMarker: (
          /** @type {string} */ workspace,
          /** @type {string} */ operation_id
        ) => options.readMarker?.(workspace, operation_id) ?? null,
        readLaunchMarker: () => null,
        processController: { probe: () => ({ state: 'owned' }) }
      }),
      transition: /** @type {never} */ ({
        materialize: async () => ({
          ok: true,
          path: path.join(root, 'script')
        }),
        reclaim: () => {}
      })
    });
    return { store, coordinator };
  }

  /**
   * @param {string} target
   * @param {{ base_sha: string, head_sha: string }} shas
   */
  function foreignCandidate(target, shas) {
    return {
      repo: target,
      origin: 'upstream',
      target_base: 'main',
      base_sha: shas.base_sha,
      head_sha: shas.head_sha,
      bead_id: 'UI-1',
      pr_number: 4,
      script_path: 'repo-ops/script/verify',
      foreign: { slug: 'acme/target', path: target, remote: 'upstream' }
    };
  }

  test('creates the candidate under the target common git dir, named by the operation id', async () => {
    const workspace_repo = path.join(root, 'workspace');
    const target = path.join(root, 'target');
    makeRepo(workspace_repo, 'origin');
    const shas = makeRepo(target, 'upstream');
    const { store, coordinator } = realCoordinator(workspace_repo);

    const result = await coordinator.ensureVerify(
      foreignCandidate(target, shas)
    );

    expect(result.ok).toBe(true);
    const operation = /** @type {any} */ (
      store.snapshot(root).repo_operations[String(result.operation_id)]
    );
    expect(operation.deploy_worktree).toBe(
      path.join(target, '.git', 'bdui-verify', String(result.operation_id))
    );
    expect(fs.existsSync(operation.deploy_worktree)).toBe(true);
    expect(git(target, ['worktree', 'list', '--porcelain'])).toContain(
      `worktree ${fs.realpathSync(operation.deploy_worktree)}`
    );
  });

  test('pins post-merge verification to the foreign base script and timeout policy', async () => {
    const workspace_repo = path.join(root, 'workspace');
    const target = path.join(root, 'target');
    makeRepo(workspace_repo, 'origin');
    const shas = makeRepo(
      target,
      'upstream',
      VERIFY_CONFIG + '\ntimeout_ms = 42000\ntimeout_mode = "progress"'
    );
    const script = 'repo-ops/script/verify';
    const blob = git(target, ['rev-parse', shas.base_sha + ':' + script]);
    git(target, ['merge', '--ff-only', 'UI-1']);
    fs.writeFileSync(path.join(target, 'repo-ops/config.toml'), VERIFY_CONFIG);
    fs.writeFileSync(path.join(target, script), '#!/bin/sh\nexit 1\n');
    git(target, ['commit', '-qam', 'change verification']);
    const final_sha = git(target, ['rev-parse', 'HEAD']);
    const { coordinator } = realCoordinator(workspace_repo);

    const result = await coordinator.ensureVerify({
      ...foreignCandidate(target, shas),
      final_sha
    });

    expect(coordinator.observe(String(result.operation_id))).toMatchObject({
      state: 'running',
      verify_stage: 'post_merge',
      target_sha: final_sha,
      script_blob_sha: blob,
      timeout_mode: 'progress',
      timeout_ms: 42000
    });
  });

  test('keeps the workspace candidate in the temporary directory', async () => {
    const workspace_repo = path.join(root, 'workspace');
    const shas = makeRepo(workspace_repo, 'origin');
    const { store, coordinator } = realCoordinator(workspace_repo);

    const result = await coordinator.ensureVerify({
      repo: workspace_repo,
      origin: 'origin',
      target_base: 'main',
      base_sha: shas.base_sha,
      head_sha: shas.head_sha,
      bead_id: 'UI-1',
      pr_number: 4,
      script_path: 'repo-ops/script/verify'
    });

    expect(result.ok).toBe(true);
    const operation = /** @type {any} */ (
      store.snapshot(root).repo_operations[String(result.operation_id)]
    );
    expect(path.dirname(operation.deploy_worktree)).toBe(os.tmpdir());
    removeTempDir(operation.deploy_worktree);
  });

  test('gives a foreign candidate a different operation id than an identical workspace one', async () => {
    const workspace_repo = path.join(root, 'workspace');
    const target = path.join(root, 'target');
    const workspace_shas = makeRepo(workspace_repo, 'origin');
    const shas = makeRepo(target, 'upstream');
    const { store, coordinator } = realCoordinator(workspace_repo);

    const local = await coordinator.ensureVerify({
      repo: workspace_repo,
      origin: 'origin',
      target_base: 'main',
      base_sha: workspace_shas.base_sha,
      head_sha: workspace_shas.head_sha,
      bead_id: 'UI-1',
      pr_number: 4,
      script_path: 'repo-ops/script/verify'
    });
    const foreign = await coordinator.ensureVerify(
      foreignCandidate(target, shas)
    );

    const operations = /** @type {any} */ (
      store.snapshot(root).repo_operations
    );
    expect(workspace_shas).toEqual(shas);
    expect(operations[String(local.operation_id)].target_tree).toBe(
      operations[String(foreign.operation_id)].target_tree
    );
    expect(foreign.operation_id).not.toBe(local.operation_id);
    expect(operations[String(foreign.operation_id)].state).toBe('running');
    removeTempDir(operations[String(local.operation_id)].deploy_worktree);
  });

  test('removes the candidate when its run settles', async () => {
    const workspace_repo = path.join(root, 'workspace');
    const target = path.join(root, 'target');
    makeRepo(workspace_repo, 'origin');
    const shas = makeRepo(target, 'upstream');
    /** @type {string|null} */
    let settled_id = null;
    const { store, coordinator } = realCoordinator(workspace_repo, {
      readMarker: (_workspace, operation_id) =>
        operation_id === settled_id
          ? { exit_code: 0, signal: null, started_at: 1, finished_at: 2 }
          : null
    });
    const result = await coordinator.ensureVerify(
      foreignCandidate(target, shas)
    );
    settled_id = String(result.operation_id);
    const candidate = String(
      store.snapshot(root).repo_operations[settled_id].deploy_worktree
    );

    await coordinator.reconcile(root);

    expect(store.snapshot(root).repo_operations[settled_id].state).toBe(
      'succeeded'
    );
    expect(fs.existsSync(candidate)).toBe(false);
    expect(git(target, ['worktree', 'list', '--porcelain'])).not.toContain(
      'bdui-verify'
    );
  });

  test('sweeps only orphaned worktrees under bdui-verify on recovery', async () => {
    const workspace_repo = path.join(root, 'workspace');
    const target = path.join(root, 'target');
    makeRepo(workspace_repo, 'origin');
    const shas = makeRepo(target, 'upstream');
    const { store, coordinator } = realCoordinator(workspace_repo);
    const live = await coordinator.ensureVerify(foreignCandidate(target, shas));
    const live_path = String(
      store.snapshot(root).repo_operations[String(live.operation_id)]
        .deploy_worktree
    );
    const stray = path.join(target, '.git', 'bdui-verify', 'stray');
    git(target, ['worktree', 'add', '-q', '--detach', stray, shas.base_sha]);
    writeForeignCandidateOwner(fs, stray, root);
    const owned = path.join(target, '.worktrees', 'UI-9');
    git(target, ['worktree', 'add', '-q', '-b', 'UI-9', owned, shas.base_sha]);

    const removed = await coordinator.sweepForeignCandidates({ path: target });

    expect(removed).toEqual([stray]);
    expect(fs.existsSync(stray)).toBe(false);
    expect(fs.existsSync(`${stray}.owner.json`)).toBe(false);
    expect(fs.existsSync(live_path)).toBe(true);
    expect(fs.existsSync(owned)).toBe(true);
    const listed = git(target, ['worktree', 'list', '--porcelain']);
    expect(listed).not.toContain('bdui-verify/stray');
    expect(listed).toContain(`worktree ${fs.realpathSync(owned)}`);
  });

  test('leaves the live candidate of another workspace verifying the same target', async () => {
    const workspace_repo = path.join(root, 'workspace');
    const other_repo = path.join(root, 'other-workspace');
    const other_workspace = path.join(root, 'other-state');
    fs.mkdirSync(other_workspace);
    const target = path.join(root, 'target');
    makeRepo(workspace_repo, 'origin');
    makeRepo(other_repo, 'origin');
    const shas = makeRepo(target, 'upstream');
    const mine = realCoordinator(workspace_repo);
    const other = realCoordinator(other_repo, { workspace: other_workspace });
    const theirs = await other.coordinator.ensureVerify(
      foreignCandidate(target, shas)
    );
    const their_path = String(
      other.store.snapshot(other_workspace).repo_operations[
        String(theirs.operation_id)
      ].deploy_worktree
    );

    const removed = await mine.coordinator.sweepForeignCandidates({
      path: target
    });

    expect(removed).toEqual([]);
    expect(fs.existsSync(their_path)).toBe(true);
    expect(git(target, ['worktree', 'list', '--porcelain'])).toContain(
      `worktree ${fs.realpathSync(their_path)}`
    );
  });

  test('leaves a candidate without an owner marker', async () => {
    const workspace_repo = path.join(root, 'workspace');
    const target = path.join(root, 'target');
    makeRepo(workspace_repo, 'origin');
    const shas = makeRepo(target, 'upstream');
    const { coordinator } = realCoordinator(workspace_repo);
    const unknown = path.join(target, '.git', 'bdui-verify', 'unknown');
    git(target, ['worktree', 'add', '-q', '--detach', unknown, shas.base_sha]);

    const removed = await coordinator.sweepForeignCandidates({ path: target });

    expect(removed).toEqual([]);
    expect(fs.existsSync(unknown)).toBe(true);
  });

  test('starts a new verification when the PR head moves with the same tree', async () => {
    const workspace_repo = path.join(root, 'workspace');
    const target = path.join(root, 'target');
    makeRepo(workspace_repo, 'origin');
    const shas = makeRepo(target, 'upstream');
    const { store, coordinator } = realCoordinator(workspace_repo);
    const first = await coordinator.ensureVerify(
      foreignCandidate(target, shas)
    );
    git(target, ['checkout', '-q', 'UI-1']);
    git(target, ['commit', '-q', '--amend', '-m', 'work, reworded']);
    const amended = git(target, ['rev-parse', 'HEAD']);
    git(target, ['checkout', '-q', 'main']);

    const second = await coordinator.ensureVerify(
      foreignCandidate(target, { base_sha: shas.base_sha, head_sha: amended })
    );

    const operations = /** @type {any} */ (
      store.snapshot(root).repo_operations
    );
    expect(operations[String(second.operation_id)].target_tree).toBe(
      operations[String(first.operation_id)].target_tree
    );
    expect(second.operation_id).not.toBe(first.operation_id);
    expect(operations[String(first.operation_id)].verify_head_shas).toEqual([
      shas.head_sha
    ]);
  });
});

describe('cleanup retry successor (UI-btsr §3.2)', () => {
  const DEPLOY_SUBJECT = {
    target_base: 'main',
    target_sha: TARGET,
    subjects: [{ bead_id: 'UI-1', merged_sha: HEAD }]
  };

  /**
   * Every SHA declares the same `[deploy]` and `[verify]`, so the previous
   * success base and the target read one policy and the identity inputs stay
   * pinned across calls. `rev-parse` answers "absent" so a first attempt binds
   * through the deploy worktree fake, which pins the target to `TARGET`. The
   * previous success (`APPROVED`) contains nothing newer, so it never covers
   * the failure under test.
   *
   * @param {string[]} args
   */
  async function retryGit(args) {
    if (args[0] === 'merge-base' && args[1] === '--is-ancestor') {
      const covered = args[3] !== APPROVED || args[2] === APPROVED;
      return { code: covered ? 0 : 1, stdout: '', stderr: '' };
    }
    if (args[0] === 'show') {
      return { code: 0, stdout: `${CONFIG}\n${VERIFY_CONFIG}`, stderr: '' };
    }
    if (args[0] === 'ls-tree') {
      const requested = args.at(-1);
      const entry =
        requested === 'repo-ops/config.toml'
          ? `100644 blob ${'c'.repeat(40)}\trepo-ops/config.toml`
          : requested === 'repo-ops/script/verify'
            ? `100755 blob ${'5'.repeat(40)}\trepo-ops/script/verify`
            : `100755 blob ${'d'.repeat(40)}\trepo-ops/script/deploy`;
      return { code: 0, stdout: entry, stderr: '' };
    }
    if (args[0] === 'rev-parse') {
      return { code: 1, stdout: '', stderr: '' };
    }
    return { code: 0, stdout: '', stderr: '' };
  }

  /**
   * One coordinator whose deploy worktree HEAD moves to whatever it aligns
   * to, the way the shared worktree does: after the first run aligned the
   * target, HEAD already holds it.
   *
   * @param {{ instance?: string, runtime_sha?: string, aligned?: (sha:string)=>boolean, missing_ref?:string, progress?: boolean, lockBusy?: (options:any) => boolean, probe?: (identity: any) => any, repo?: string, sleep?: (ms: number) => Promise<void>, now?: () => number, conditionWaitPolicy?: () => any, timeline?: { append: (input: any) => unknown }, notify?: any, failureConversation?: any, comment?: (bead_id: string, text: string) => Promise<void> }} [options]
   */
  function retryHarness(options = {}) {
    const deploy = { head: /** @type {string|null} */ (null) };
    /** @type {{ current: { exit_code: number, signal: null, started_at?: number, raw_exit_code?: number, finished_at?: number }|null }} */
    const marker = { current: null };
    const start = vi.fn(() => ({
      ok: true,
      process_identity: { pid: 1, pgid: 1, started_at: 1 },
      log_path: path.join(root, 'operation.log')
    }));
    const store = createQueueStore({
      filePathFor: (workspace) => path.join(workspace, 'queue.json'),
      ...(options.now ? { now: options.now } : {})
    });
    const repo = options.repo ?? root;
    /** @type {Map<string, object>} */
    const launches = new Map();
    const cleanup = vi.fn(async () => {});
    const materialize = vi.fn(async () => ({
      ok: true,
      path: path.join(root, 'script')
    }));
    const coordinator = createRepoOperationCoordinator({
      workspace: root,
      repo,
      store,
      locks: createLockManager(),
      gitRun: async (args) => {
        const result = await retryGit(args);
        if (
          args[0] === 'merge-base' &&
          args[3] === FINAL &&
          args[2] === options.missing_ref
        ) {
          result.code = 1;
        }
        if (options.progress && args[0] === 'show') {
          result.stdout = [CONFIG, VERIFY_CONFIG]
            .map((text) => text + '\ntimeout_mode = "progress"')
            .join('\n');
        }
        return result;
      },
      runner: /** @type {never} */ ({
        start,
        readMarker: (
          /** @type {string} */ _workspace,
          /** @type {string} */ id
        ) => {
          if (!marker.current || !options.progress) {
            return marker.current;
          }
          const op = store.snapshot(root).repo_operations[id];
          return {
            ...marker.current,
            started_at: op.started_at,
            finished_at: op.started_at,
            target_sha: op.target_sha
          };
        },
        readLaunchMarker: (
          /** @type {string} */ _workspace,
          /** @type {string} */ id
        ) => {
          const op = store.snapshot(root).repo_operations[id];
          return (
            launches.get(id) ??
            (options.progress && op?.state === 'running'
              ? {
                  ...op.process_identity,
                  started_at: op.started_at,
                  target_sha: op.target_sha,
                  log_path: op.log_path
                }
              : null)
          );
        },
        processController: {
          probe: options.probe ?? (() => ({ state: 'owned' }))
        }
      }),
      transition: /** @type {never} */ ({
        materialize,
        reclaim: () => {}
      }),
      deployWorktree: /** @type {never} */ ({
        bindTarget: async () => ({ ok: true, target_sha: TARGET }),
        readState: async () => ({ ok: true, head: deploy.head, clean: true }),
        ensureAligned: async (/** @type {any} */ input) => {
          deploy.head = input.target_sha;
          return {
            ok: true,
            path: path.join(root, '.worktrees', '.repo-ops-deploy'),
            target_sha: input.target_sha
          };
        },
        verifyCovered: async () => ({ ok: true }),
        verifyAligned: async (/** @type {{target_sha:string}} */ input) => ({
          ok: options.aligned?.(input.target_sha) ?? true
        })
      }),
      deployLock: /** @type {never} */ (
        async (/** @type {any} */ input) =>
          options.lockBusy?.(input)
            ? { ok: false, code: 'deploy_lock_busy' }
            : { ok: true, release: async () => {} }
      ),
      verifyCheckout: /** @type {never} */ ({
        materialize: vi.fn(async () => ({
          ok: true,
          path: root,
          tree_sha: TREE
        })),
        verify: vi.fn(async () => ({ ok: true })),
        cleanup
      }),
      resolveBase: async () => ({
        ok: true,
        base: 'main',
        declared: true,
        remote: 'origin',
        remote_ref: 'refs/remotes/origin/main',
        base_oid: TARGET,
        local_only: false
      }),
      sleep: options.sleep,
      ...(options.timeline ? { timeline: options.timeline } : {}),
      ...(options.now ? { now: options.now } : {}),
      ...(options.conditionWaitPolicy
        ? { conditionWaitPolicy: options.conditionWaitPolicy }
        : {}),
      ...(options.instance
        ? {
            runtime_identity: {
              source_repo: path.join(root, '.worktrees', '.repo-ops-deploy'),
              source_sha: options.runtime_sha ?? TARGET,
              instance_id: options.instance
            }
          }
        : {}),
      ...(options.notify ? { notify: options.notify } : {}),
      ...(options.comment ? { comment: options.comment } : {}),
      ...(options.failureConversation
        ? { failureConversation: options.failureConversation }
        : {})
    });
    store.ensureRepoOperation(root, {
      operation_id: 'previous-deploy',
      repo_id: repo,
      kind: 'deploy',
      subjects: [{ bead_id: 'UI-0', merged_sha: APPROVED }],
      effective_base_sha: APPROVED,
      target_base: 'main',
      script_mode: '100755',
      script_blob_sha: 'd'.repeat(40)
    });
    const previous = store.snapshot(root).repo_operations['previous-deploy'];
    store.startRepoOperation(root, {
      operation_id: 'previous-deploy',
      attempt_id: previous.attempt_id,
      process_identity: { pid: 9, pgid: 9, started_at: 1 },
      log_path: path.join(root, 'previous.log'),
      target_sha: APPROVED
    });
    store.settleRepoOperation(root, {
      operation_id: 'previous-deploy',
      attempt_id: previous.attempt_id,
      exit_code: 0,
      signal: null
    });
    return {
      store,
      coordinator,
      start,
      deploy,
      marker,
      materialize,
      launches,
      cleanup
    };
  }

  /**
   * Fail the automatic deploy once after its alignment, which leaves the
   * deploy worktree HEAD at the target — the 2026-10-12 shape.
   *
   * @param {ReturnType<typeof retryHarness>} harness
   * @returns {Promise<string>}
   */
  async function seedFailedDeploy(harness) {
    harness.start.mockReturnValueOnce(
      /** @type {any} */ ({ ok: false, code: 'repo_operation_spawn_failed' })
    );
    const failed = await harness.coordinator.ensureDeploy(DEPLOY_SUBJECT);
    return String(failed.operation_id);
  }

  /** @param {object} [overrides] */
  function cleanupVerifyCandidate(overrides = {}) {
    return verifyCandidate({
      final_sha: FINAL,
      retry_chain: true,
      ...overrides
    });
  }

  /**
   * @param {ReturnType<typeof retryHarness>} harness
   * @returns {Promise<string>}
   */
  async function seedFailedVerify(harness) {
    harness.start.mockReturnValueOnce(
      /** @type {any} */ ({ ok: false, code: 'repo_operation_spawn_failed' })
    );
    const failed = await harness.coordinator.ensureVerify(
      cleanupVerifyCandidate()
    );
    return String(failed.operation_id);
  }

  test.each([
    ['deploy', 'queued'],
    ['verify', 'queued'],
    ['deploy', 'retry_pending'],
    ['verify', 'retry_pending']
  ])(
    'cancels %s in %s and ends its wait after restart without launching it',
    async (kind, state) => {
      const { coordinator, store, marker, start, cleanup } = retryHarness();
      const verify = kind === 'verify';
      if (verify && state === 'queued') {
        await coordinator.ensureDeploy(DEPLOY_SUBJECT);
      }
      const request = verify
        ? await coordinator.ensureVerify(verifyCandidate())
        : await coordinator.ensureDeploy({
            ...DEPLOY_SUBJECT,
            enqueue_only: state === 'queued'
          });
      const operation_id = String(request.operation_id);
      if (state === 'retry_pending') {
        marker.current = { exit_code: 1, signal: null };
        await coordinator.reconcile(root);
        marker.current = null;
      }
      const queue = store.snapshot(root);
      expect(queue.repo_operations[operation_id].state).toBe(state);
      start.mockClear();

      const result = await coordinator.cancel(operation_id, queue.revision);
      const restored = retryHarness();
      const receipt = verify
        ? await restored.coordinator.waitForTerminal(operation_id, {
            head_sha: HEAD
          })
        : await restored.coordinator.waitForDeployTerminal(operation_id, {
            target_base: 'main',
            merged_sha: HEAD,
            timeout_ms: 1
          });
      const duplicate = verify
        ? await restored.coordinator.ensureVerify(verifyCandidate())
        : await restored.coordinator.ensureDeploy(DEPLOY_SUBJECT);
      await restored.coordinator.reconcile(root);

      expect(result.ok).toBe(true);
      expect(receipt).toMatchObject({
        operation_id,
        state: 'failed',
        [verify ? 'reason' : 'code']: 'repo_operation_cancelled'
      });
      expect(duplicate.operation_id).toBe(operation_id);
      expect(restored.coordinator.observe(operation_id)).toMatchObject({
        state: 'cancelled',
        retry: queue.repo_operations[operation_id].retry,
        failure: null
      });
      expect(cleanup).toHaveBeenCalledTimes(verify ? 1 : 0);
      expect(start).not.toHaveBeenCalled();
      expect(restored.start).not.toHaveBeenCalled();
    }
  );

  test.each(['deploy', 'cleanup verify', 'merge verify'])(
    'restarts a cancelled %s only on fresh human authority',
    async (kind) => {
      const { coordinator, store, marker, start } = retryHarness({
        now: () => 20
      });
      /** @param {object} options */
      const request = (options) =>
        kind === 'deploy'
          ? coordinator.ensureDeploy({ ...DEPLOY_SUBJECT, ...options })
          : coordinator.ensureVerify(
              kind === 'cleanup verify'
                ? cleanupVerifyCandidate(options)
                : verifyCandidate(options)
            );
      const id = String((await request({})).operation_id);
      marker.current = { exit_code: 1, signal: null };
      await coordinator.reconcile(root);
      marker.current = null;
      const cancelled = await coordinator.cancel(
        id,
        store.snapshot(root).revision
      );
      expect(cancelled.ok).toBe(true);
      start.mockClear();

      const automatic = await request(
        kind === 'merge verify'
          ? { retry_requested_at: 20 }
          : { retry_authorized: true, automatic_retry: true }
      );
      const fresh = await request(
        kind === 'merge verify'
          ? { retry_requested_at: 21 }
          : { retry_authorized: true }
      );
      const replay = await request({});

      expect(automatic.operation_id).toBe(id);
      expect(fresh.operation_id).not.toBe(id);
      expect(replay.operation_id).toBe(fresh.operation_id);
      expect(coordinator.observe(id)).toMatchObject({
        state: 'cancelled',
        retry: cancelled.queue.repo_operations[id].retry
      });
      expect(coordinator.observe(String(fresh.operation_id))).toMatchObject({
        state: 'running',
        retry_of: id,
        retry: null
      });
      expect(start).toHaveBeenCalledTimes(1);
    }
  );

  test('rejects cancellation after deploy launch begins even if the runner never returns its identity', async () => {
    const { coordinator, start } = retryHarness();
    start.mockImplementationOnce(() => {
      throw new Error('runner response lost');
    });
    await expect(coordinator.ensureDeploy(DEPLOY_SUBJECT)).rejects.toThrow(
      'repo_operation_spawn_failed'
    );
    const restored = retryHarness();
    const queue = restored.store.snapshot(root);
    const id = Object.keys(queue.repo_operations).find(
      (key) => key !== 'previous-deploy'
    );

    const result = await restored.coordinator.cancel(
      String(id),
      queue.revision
    );

    expect(result.ok).toBe(false);
    expect(restored.store.snapshot(root)).toEqual(queue);
  });

  test.each([true, false])(
    'serializes launch and cancellation while allowing the next operation (cancel first %s)',
    async (cancel_first) => {
      const { coordinator, store, start } = retryHarness();
      const request = await coordinator.ensureDeploy({
        ...DEPLOY_SUBJECT,
        enqueue_only: true
      });
      const id = String(request.operation_id);
      const other = await coordinator.ensureDeploy({
        ...DEPLOY_SUBJECT,
        target_sha: ADVANCED_HEAD,
        enqueue_only: true
      });
      const revision = store.snapshot(root).revision;
      const cancel = () => coordinator.cancel(id, revision);
      const launch = () => coordinator.reconcile(root);

      const result = cancel_first
        ? (await Promise.all([cancel(), launch()]))[0]
        : (await Promise.all([launch(), cancel()]))[1];

      expect(result.ok).toBe(cancel_first);
      expect(result.conflict).toBe(!cancel_first);
      expect(start).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          operation_id: cancel_first ? other.operation_id : id
        })
      );
    }
  );

  test('leaves an unrelated directory intact when cancelling a stored verification', async () => {
    const { coordinator, store } = coordinatorFor();
    const unrelated = fs.mkdtempSync(path.join(root, 'unrelated-'));
    const queue = store.ensureRepoOperation(root, {
      operation_id: 'verify-temp',
      repo_id: root,
      kind: 'verify',
      subjects: [{ bead_id: 'UI-1', merged_sha: HEAD }],
      effective_base_sha: BASE,
      target_base: 'main',
      target_sha: HEAD,
      script_mode: '100755',
      script_blob_sha: TREE,
      verify_wait_timeout_ms: 5000,
      deploy_worktree: unrelated
    }).queue;

    const result = await coordinator.cancel('verify-temp', queue.revision);

    expect(result.ok).toBe(true);
    expect(fs.existsSync(unrelated)).toBe(true);
  });

  test.each([
    { exit: 1, launch_at: 10, allowed: true },
    { exit: 1, launch_at: 21, allowed: false },
    { exit: 124, launch_at: 10, allowed: false }
  ])(
    'checks retry markers against the completed first invocation %j',
    async ({ exit, launch_at, allowed }) => {
      const { coordinator, store, marker, launches } = retryHarness({
        now: () => 20
      });
      const request = await coordinator.ensureDeploy(DEPLOY_SUBJECT);
      const id = String(request.operation_id);
      marker.current = {
        exit_code: exit,
        signal: null,
        started_at: 10,
        finished_at: 19
      };
      await coordinator.reconcile(root);
      const queue = store.snapshot(root);
      expect(queue.repo_operations[id].state).toBe('retry_pending');
      launches.set(id, {
        pid: 1,
        pgid: 1,
        started_at: launch_at,
        target_sha: TARGET,
        log_path: queue.repo_operations[id].log_path
      });

      const result = await coordinator.cancel(id, queue.revision);

      expect(result.ok).toBe(allowed);
      expect(result.queue.revision).toBe(queue.revision + Number(allowed));
    }
  );

  test('rejects a damaged launch handshake without changing the queue', async () => {
    const { coordinator, store } = retryHarness();
    const request = await coordinator.ensureDeploy({
      ...DEPLOY_SUBJECT,
      enqueue_only: true
    });
    const id = String(request.operation_id);
    const queue = store.snapshot(root);
    const file = repoOperationLaunchMarkerPath(
      root,
      id,
      queue.repo_operations[id].attempt_id
    );
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{}');
    const restored = createRepoOperationCoordinator({
      workspace: root,
      repo: root,
      store,
      locks: createLockManager(),
      gitRun: retryGit
    });

    const result = await restored.cancel(id, queue.revision);

    expect(result.ok).toBe(false);
    expect(store.snapshot(root)).toEqual(queue);
  });

  test('keeps automatic, manual and verify ids byte-identical without retry_of', async () => {
    const harness = retryHarness({ repo: '/' });

    const manual_run = await harness.coordinator.runManualDeploy();
    const automatic_run =
      await harness.coordinator.ensureDeploy(DEPLOY_SUBJECT);
    const verify_run = await harness.coordinator.ensureVerify(
      verifyCandidate({ repo: '/', final_sha: FINAL })
    );

    expect([
      automatic_run.operation_id,
      manual_run.ok ? manual_run.operation_id : manual_run.reason,
      verify_run.operation_id
    ]).toEqual([
      '2dcebe6791b9125ec0126424',
      '5c0edeb576a9a2083566f7bc',
      '3cdc3960d65a4bcda696c481'
    ]);
  });

  test('records one successor continuing the failed tip when the retry is authorized', async () => {
    const harness = retryHarness();
    const failed_id = await seedFailedDeploy(harness);

    const retried = await harness.coordinator.ensureDeploy({
      ...DEPLOY_SUBJECT,
      retry_authorized: true
    });

    const operations = harness.store.snapshot(root).repo_operations;
    expect(retried.operation_id).not.toBe(failed_id);
    expect(operations[String(retried.operation_id)].retry_of).toBe(failed_id);
    expect(operations[failed_id].superseded_by).toBe(retried.operation_id);
  });

  test('runs the successor script although the deploy worktree HEAD already holds the target', async () => {
    const harness = retryHarness();
    await seedFailedDeploy(harness);

    const retried = await harness.coordinator.ensureDeploy({
      ...DEPLOY_SUBJECT,
      retry_authorized: true
    });

    expect(harness.deploy.head).toBe(TARGET);
    expect(harness.start).toHaveBeenCalledTimes(2);
    expect(
      harness.store.snapshot(root).repo_operations[String(retried.operation_id)]
        .state
    ).toBe('running');
  });

  test('adopts the running successor on a second authorized request', async () => {
    const harness = retryHarness();
    await seedFailedDeploy(harness);
    const first = await harness.coordinator.ensureDeploy({
      ...DEPLOY_SUBJECT,
      retry_authorized: true
    });

    const second = await harness.coordinator.ensureDeploy({
      ...DEPLOY_SUBJECT,
      retry_authorized: true
    });

    expect(second).toMatchObject({
      operation_id: first.operation_id,
      adopted: true
    });
    expect(harness.start).toHaveBeenCalledTimes(2);
  });

  test('gives the successor its own script_retry step', async () => {
    const harness = retryHarness();
    await seedFailedDeploy(harness);
    const retried = await harness.coordinator.ensureDeploy({
      ...DEPLOY_SUBJECT,
      retry_authorized: true
    });
    harness.marker.current = { exit_code: 2, signal: null };
    await harness.coordinator.reconcile(root);
    harness.marker.current = null;

    await harness.coordinator.reconcile(root);

    const successor =
      harness.store.snapshot(root).repo_operations[
        String(retried.operation_id)
      ];
    expect(successor.state).toBe('running');
    expect(successor.retry?.consumed_key).not.toBeNull();
    expect(harness.start).toHaveBeenCalledTimes(3);
  });

  test('runs a queued successor at a HEAD holding the target once the blocker settles', async () => {
    const harness = retryHarness();
    await seedFailedDeploy(harness);
    harness.store.ensureRepoOperation(root, {
      operation_id: 'blocker',
      repo_id: root,
      kind: 'deploy',
      subjects: [{ bead_id: 'UI-blocker', merged_sha: APPROVED }],
      effective_base_sha: APPROVED,
      target_base: 'other',
      script_mode: '100755',
      script_blob_sha: 'd'.repeat(40)
    });
    const blocker = harness.store.snapshot(root).repo_operations.blocker;
    harness.store.startRepoOperation(root, {
      operation_id: 'blocker',
      attempt_id: blocker.attempt_id,
      process_identity: { pid: 3, pgid: 3, started_at: 1 },
      log_path: path.join(root, 'blocker.log'),
      target_sha: APPROVED
    });
    const queued = await harness.coordinator.ensureDeploy({
      ...DEPLOY_SUBJECT,
      retry_authorized: true
    });
    harness.store.settleRepoOperation(root, {
      operation_id: 'blocker',
      attempt_id: blocker.attempt_id,
      exit_code: 0,
      signal: null
    });

    await harness.coordinator.reconcile(root);

    expect(
      harness.store.snapshot(root).repo_operations[String(queued.operation_id)]
        .state
    ).toBe('running');
    expect(harness.start).toHaveBeenCalledTimes(2);
  });

  test('adopts the failed tip without a new record when the request carries no authority', async () => {
    const harness = retryHarness();
    const failed_id = await seedFailedDeploy(harness);

    const adopted = await harness.coordinator.ensureDeploy(DEPLOY_SUBJECT);

    expect(adopted).toMatchObject({ operation_id: failed_id, adopted: true });
    expect(harness.start).toHaveBeenCalledTimes(1);
  });

  test('finds the running successor as the exact deploy of the subject', async () => {
    let requested_at = 0;
    const { store, coordinator } = coordinatorFor({
      storeNow: () => requested_at,
      gitRun: gitForTargetPolicy({ config: `${CONFIG}\ntimeout_ms = 4321` })
    });
    for (const [operation_id, retry_of] of [
      ['origin-failed', undefined],
      ['retry-1', 'origin-failed']
    ]) {
      requested_at += 1;
      store.ensureRepoOperation(root, {
        operation_id: String(operation_id),
        repo_id: root,
        kind: 'deploy',
        subjects: [{ bead_id: 'UI-1', merged_sha: HEAD }],
        effective_base_sha: TARGET,
        target_base: 'main',
        script_path: 'repo-ops/script/deploy',
        script_mode: '100755',
        script_blob_sha: 'd'.repeat(40),
        ...(retry_of ? { retry_of } : {})
      });
    }
    const origin = store.snapshot(root).repo_operations['origin-failed'];
    store.settleRepoOperation(root, {
      operation_id: 'origin-failed',
      attempt_id: origin.attempt_id,
      exit_code: 1,
      signal: null
    });
    const retry = store.snapshot(root).repo_operations['retry-1'];
    store.startRepoOperation(root, {
      operation_id: 'retry-1',
      attempt_id: retry.attempt_id,
      process_identity: { pid: 2, pgid: 2, started_at: 2 },
      log_path: path.join(root, 'retry.log'),
      target_sha: TARGET
    });

    const found = await coordinator.findExactDeployOperation({
      target_base: 'main',
      bead_id: 'UI-1',
      merged_sha: HEAD
    });

    expect(found).toEqual({ operation_id: 'retry-1', timeout_ms: 4321 });
  });

  test('keeps the failed PR check when the host pauses its turn before script retry', async () => {
    vi.stubEnv('HOME', root);
    try {
      const { coordinator, marker, start, store } = retryHarness();
      const run = await coordinator.ensureVerify(verifyCandidate());
      const id = String(run.operation_id);
      marker.current = { exit_code: 1, signal: null };
      await coordinator.reconcile(root);
      marker.current = null;
      const pending = store.snapshot(root).repo_operations[id];
      const candidate = digest([BASE, HEAD]);
      operationTurn(id, {
        token: {
          workspace: path.basename(root),
          worktree: root,
          branch: 'main',
          base_sha: BASE,
          head_sha: HEAD,
          candidate,
          stage: 'landing',
          route: 'pr',
          owner: 'owner',
          request_id: 'original',
          bead_id: 'UI-1',
          fence: 1
        },
        checkout: root,
        tree: TREE
      });
      const status = {
        version: 1,
        ticket: 3,
        generation: 1,
        attempts: 0,
        attempt_limit: 1,
        state: 'paused',
        reason: 'check_failed',
        candidate,
        base_sha: BASE,
        fence: 1,
        child_live: false,
        accepted_ms: 1
      };
      fs.mkdirSync(path.join(root, 'bin'));
      fs.writeFileSync(
        path.join(root, 'bin', 'verification-resources'),
        '#!/bin/sh\ncat >/dev/null\nprintf "%s\\n" \'' +
          JSON.stringify(status) +
          "'\n",
        { mode: 0o700 }
      );

      await coordinator.reconcile(root);

      expect(pending.state).toBe('retry_pending');
      expect(pending.retry?.first_failure?.code).toBe('script_failed');
      expect(coordinator.verifyReceipt(id, HEAD)).toMatchObject({
        state: 'failed',
        reason: 'script_failed'
      });
      expect(store.snapshot(root).repo_operations[id]).toMatchObject({
        failure: {
          fingerprint: pending.retry?.first_failure?.fingerprint,
          code: 'script_failed'
        },
        retry: {
          outcome: 'not_applicable',
          blocked_reason: 'landing_owner_changed'
        }
      });
      expect(start).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  test('records one verify successor with the stored PR head for an authorized cleanup retry', async () => {
    const harness = retryHarness();
    const failed_id = await seedFailedVerify(harness);

    const retried = await harness.coordinator.ensureVerify(
      cleanupVerifyCandidate({ retry_authorized: true })
    );

    const operations = harness.store.snapshot(root).repo_operations;
    expect(operations[String(retried.operation_id)]).toMatchObject({
      retry_of: failed_id,
      verify_head_sha: HEAD,
      state: 'running'
    });
    expect(operations[failed_id].superseded_by).toBe(retried.operation_id);
    expect(harness.start).toHaveBeenCalledTimes(2);
  });

  test('reuses the single direct post-merge successor after a failed candidate', async () => {
    const harness = retryHarness();
    const { failed_id } = await seedFailedPreMergeVerify(harness);
    const candidate = cleanupVerifyCandidate({ direct_merge: true });

    const retried = await harness.coordinator.ensureVerify(candidate);
    const duplicate = await harness.coordinator.ensureVerify(candidate);

    expect(duplicate.operation_id).toBe(retried.operation_id);
    expect(
      harness.store.snapshot(root).repo_operations[String(retried.operation_id)]
    ).toMatchObject({ retry_of: failed_id, verify_stage: 'post_merge' });
    expect(harness.start).toHaveBeenCalledTimes(2);
  });

  test('joins a running candidate and replaces its cancellation once after direct merge', async () => {
    const { coordinator, marker, store, start } = retryHarness({
      now: () => 20
    });
    const first = await coordinator.ensureVerify(verifyCandidate());
    const request = cleanupVerifyCandidate({ direct_merge: true });
    const joined = await coordinator.ensureVerify(request);
    marker.current = { exit_code: 1, signal: null };
    await coordinator.reconcile(root);
    marker.current = null;
    const id = String(first.operation_id);
    await coordinator.cancel(id, store.snapshot(root).revision);

    const retry = await coordinator.ensureVerify(request);
    const duplicate = await coordinator.ensureVerify(request);

    expect(joined.operation_id).toBe(id);
    expect(duplicate.operation_id).toBe(retry.operation_id);
    expect(coordinator.observe(String(retry.operation_id))).toMatchObject({
      retry_of: id,
      verify_stage: 'post_merge'
    });
    expect(start).toHaveBeenCalledTimes(2);
  });

  test('adopts a failed cleanup verify without authority', async () => {
    const harness = retryHarness();
    const failed_id = await seedFailedVerify(harness);

    const adopted = await harness.coordinator.ensureVerify(
      cleanupVerifyCandidate()
    );

    expect(adopted).toMatchObject({ operation_id: failed_id, adopted: true });
    expect(harness.start).toHaveBeenCalledTimes(1);
  });

  /**
   * Fail one pre-merge gate verify (no `final_sha`) and return its id and
   * settle time.
   *
   * @param {ReturnType<typeof retryHarness>} harness
   * @returns {Promise<{ failed_id: string, finished_at: number }>}
   */
  async function seedFailedPreMergeVerify(harness) {
    harness.start.mockReturnValueOnce(
      /** @type {any} */ ({ ok: false, code: 'repo_operation_spawn_failed' })
    );
    const failed = await harness.coordinator.ensureVerify(
      verifyCandidate({ pr_url: 'https://github.com/o/r/pull/7' })
    );
    const failed_id = String(failed.operation_id);
    const record = harness.store.snapshot(root).repo_operations[failed_id];
    return {
      failed_id,
      finished_at: Number(record.finished_at ?? record.requested_at)
    };
  }

  test.each(
    /** @type {const} */ ([
      ['candidate', {}, 'pre_merge', 'progress'],
      [
        'candidate with a null final SHA',
        { final_sha: null },
        'pre_merge',
        'progress'
      ],
      [
        'base',
        { base_only: true, head_sha: BASE, final_sha: BASE },
        'pre_merge',
        'progress'
      ],
      ['merged', { final_sha: FINAL }, 'post_merge', 'progress'],
      ['merged without a mode', { final_sha: FINAL }, 'post_merge', 'total']
    ])
  )(
    'binds %s verification timeout at first registration',
    async (_name, overrides, stage, mode) => {
      const harness = retryHarness({ progress: mode === 'progress' });

      const run = await harness.coordinator.ensureVerify(
        verifyCandidate(overrides)
      );

      expect(harness.start).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: 'verify',
          timeout_mode: mode,
          timeout_ms: 600_000
        })
      );
      expect(
        harness.store.snapshot(root).repo_operations[String(run.operation_id)]
      ).toMatchObject({ verify_stage: stage, timeout_mode: mode });
    }
  );

  test('keeps a registered total timeout on duplicate post-merge requests and retry after restart', async () => {
    const candidate = cleanupVerifyCandidate();
    const original = retryHarness();
    const run = await original.coordinator.ensureVerify(candidate);
    const id = String(run.operation_id);
    const restarted = retryHarness({ progress: true });

    const duplicate = await restarted.coordinator.ensureVerify(candidate);
    restarted.marker.current = { exit_code: 1, signal: null };
    await restarted.coordinator.reconcile(root);
    restarted.marker.current = null;
    await restarted.coordinator.reconcile(root);

    expect(duplicate).toMatchObject({ adopted: true, operation_id: id });
    expect(restarted.start).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        operation_id: id,
        retry: true,
        timeout_mode: 'total',
        timeout_ms: 600_000
      })
    );
  });

  test('cleans up a successful candidate once despite retained launch and exit markers', async () => {
    const harness = retryHarness({ progress: true });
    const run = await harness.coordinator.ensureVerify(verifyCandidate());
    const id = String(run.operation_id);
    const op = harness.store.snapshot(root).repo_operations[id];
    harness.launches.set(id, {
      ...op.process_identity,
      started_at: op.started_at,
      log_path: op.log_path,
      target_sha: op.target_sha
    });
    harness.marker.current = { exit_code: 0, signal: null };

    await harness.coordinator.reconcile(root);
    await harness.coordinator.reconcile(root);

    expect(harness.store.snapshot(root).repo_operations[id].state).toBe(
      'succeeded'
    );
    expect(harness.cleanup).toHaveBeenCalledOnce();
  });

  test.each([
    { stage: 'candidate', exit_code: 0 },
    { stage: 'candidate', exit_code: 1 },
    { stage: 'merged', exit_code: 0 },
    { stage: 'merged', exit_code: 1 }
  ])(
    'observes long $stage verification to exit $exit_code across restart and retry',
    async ({ stage, exit_code }) => {
      const candidate =
        stage === 'merged' ? cleanupVerifyCandidate() : verifyCandidate();
      const original = retryHarness({ progress: true });
      const run = await original.coordinator.ensureVerify(candidate);
      let clock = 1;
      const restarted = retryHarness({
        progress: true,
        now: () => clock,
        sleep: async () => {
          clock += 700_000;
          restarted.marker.current = { exit_code, signal: null };
        }
      });
      const adopted = await restarted.coordinator.ensureVerify(candidate);

      const receipt = await restarted.coordinator.waitForTerminal(
        String(adopted.operation_id),
        { head_sha: HEAD }
      );

      expect(receipt).toMatchObject({
        operation_id: run.operation_id,
        state: exit_code ? 'failed' : 'succeeded'
      });
      expect(restarted.start).toHaveBeenCalledTimes(exit_code);
      if (exit_code) {
        expect(restarted.start).toHaveBeenCalledWith(
          expect.objectContaining({ timeout_mode: 'progress' })
        );
      }
    }
  );

  test('defers a first verify shelved during preparation without blocking deployment', async () => {
    const { coordinator, store, start, materialize } = retryHarness();
    materialize.mockImplementationOnce(async () => {
      store.setMergeShelved(root, {
        expected_revision: store.snapshot(root).revision,
        bead_id: 'UI-1',
        overlay: true,
        on: true
      });
      return { ok: true, path: path.join(root, 'script') };
    });

    const run = await coordinator.ensureVerify(
      verifyCandidate({ pr_url: 'https://github.com/o/r/pull/7' })
    );
    await coordinator.reconcile(root);
    await coordinator.ensureDeploy(DEPLOY_SUBJECT);

    expect(
      store.snapshot(root).repo_operations[String(run.operation_id)].state
    ).toBe('queued');
    expect(start).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ kind: 'deploy' })
    );
  });

  test('launches a queued verify shared with an unshelved PR', async () => {
    const { coordinator, store, start, marker } = retryHarness();
    await coordinator.ensureDeploy(DEPLOY_SUBJECT);
    const run = await coordinator.ensureVerify(
      verifyCandidate({ pr_url: 'https://github.com/o/r/pull/7' })
    );
    store.setMergeShelved(root, {
      expected_revision: store.snapshot(root).revision,
      bead_id: 'UI-1',
      overlay: true,
      on: true
    });
    marker.current = { exit_code: 0, signal: null };
    await coordinator.reconcile(root);
    marker.current = null;
    await coordinator.reconcile(root);
    const held = store.snapshot(root).repo_operations[String(run.operation_id)];

    const shared = await coordinator.ensureVerify(
      verifyCandidate({
        bead_id: 'UI-2',
        pr_number: 8,
        pr_url: 'https://github.com/o/r/pull/8'
      })
    );
    await coordinator.reconcile(root);

    expect(held.state).toBe('queued');
    expect(shared.operation_id).toBe(run.operation_id);
    expect(start).toHaveBeenCalledTimes(2);
    expect(
      store.snapshot(root).repo_operations[String(run.operation_id)].state
    ).toBe('running');
  });

  test('stops observing a shelved retry without spending it', async () => {
    const harness = retryHarness({
      progress: true,
      sleep: async () => {
        throw new Error('continued waiting');
      }
    });
    const run = await harness.coordinator.ensureVerify(
      verifyCandidate({ pr_url: 'https://github.com/o/r/pull/7' })
    );
    harness.marker.current = { exit_code: 1, signal: null };
    harness.store.setMergeShelved(root, {
      expected_revision: harness.store.snapshot(root).revision,
      bead_id: 'UI-1',
      overlay: true,
      on: true
    });

    const receipt = await harness.coordinator.waitForTerminal(
      String(run.operation_id),
      { head_sha: HEAD }
    );

    expect(receipt).toBeNull();
    expect(harness.start).toHaveBeenCalledTimes(1);
  });

  test('starts the pinned queued deploy before the next reconcile', async () => {
    const { coordinator, start } = retryHarness();
    const run = await coordinator.ensureDeploy({
      ...DEPLOY_SUBJECT,
      target_sha: ADVANCED_HEAD,
      enqueue_only: true
    });
    expect(start).not.toHaveBeenCalled();

    await coordinator.wakeDeploy(String(run.operation_id));

    expect(start).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        operation_id: run.operation_id,
        target_sha: ADVANCED_HEAD
      })
    );
  });

  test('leaves a woken deploy queued behind an active verification', async () => {
    const { coordinator, store, start } = retryHarness();
    await coordinator.ensureVerify(verifyCandidate());
    const run = await coordinator.ensureDeploy({
      ...DEPLOY_SUBJECT,
      enqueue_only: true
    });

    await coordinator.wakeDeploy(String(run.operation_id));

    expect(start).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ kind: 'verify' })
    );
    expect(
      store.snapshot(root).repo_operations[String(run.operation_id)].state
    ).toBe('queued');
  });

  test('serializes a deploy wake with a concurrent periodic pass', async () => {
    const lockBusy = vi.fn(() => false);
    const { coordinator, start } = retryHarness({ lockBusy });
    const run = await coordinator.ensureDeploy({
      ...DEPLOY_SUBJECT,
      enqueue_only: true
    });

    await Promise.all([
      coordinator.reconcile(root),
      coordinator.wakeDeploy(String(run.operation_id))
    ]);

    expect(lockBusy).toHaveBeenCalledOnce();
    expect(start).toHaveBeenCalledOnce();
  });

  test('recovers a failed deploy wake on the next periodic pass', async () => {
    const lockBusy = vi
      .fn(() => false)
      .mockImplementationOnce(() => {
        throw new Error('lock unavailable');
      });
    const { coordinator, start, store } = retryHarness({ lockBusy });
    const run = await coordinator.ensureDeploy({
      ...DEPLOY_SUBJECT,
      enqueue_only: true
    });
    const id = String(run.operation_id);

    await expect(coordinator.wakeDeploy(id)).rejects.toThrow(
      'lock unavailable'
    );
    expect(store.snapshot(root).repo_operations[id].state).toBe('queued');
    await coordinator.reconcile(root);

    expect(start).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ operation_id: id })
    );
  });

  test('keeps a deploy wake behind an earlier queued deploy', async () => {
    const { coordinator, start } = retryHarness();
    const first = await coordinator.ensureDeploy({
      ...DEPLOY_SUBJECT,
      enqueue_only: true
    });
    const next = await coordinator.ensureDeploy({
      ...DEPLOY_SUBJECT,
      target_sha: ADVANCED_HEAD,
      enqueue_only: true
    });

    await coordinator.wakeDeploy(String(next.operation_id));
    expect(start).not.toHaveBeenCalled();
    await coordinator.reconcile(root);

    expect(start).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ operation_id: first.operation_id })
    );
  });

  test('keeps lock contention queued and observes a long deploy after restart', async () => {
    const first = retryHarness({ progress: true, lockBusy: () => true });
    const run = await first.coordinator.ensureDeploy(DEPLOY_SUBJECT);
    let clock = 1;
    const next = retryHarness({
      progress: true,
      now: () => clock,
      sleep: async () => {
        clock += 700_000;
        if (clock > 1_000_000) {
          next.marker.current = { exit_code: 0, signal: null };
        }
      }
    });

    const result = await next.coordinator.waitForDeployTerminal(
      String(run.operation_id),
      { target_base: 'main', merged_sha: HEAD, timeout_ms: 600_000 }
    );

    expect(run).toMatchObject({ ok: true, queued: true });
    expect(result).toMatchObject({ state: 'succeeded' });
    expect(first.start).not.toHaveBeenCalled();
    expect(next.start).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ kind: 'deploy', timeout_mode: 'progress' })
    );
  });

  test('holds an unspent deploy retry when a newer alignment has no exit evidence', async () => {
    let busy = false;
    const first = retryHarness({ progress: true, lockBusy: () => busy });
    const run = await first.coordinator.ensureDeploy(DEPLOY_SUBJECT);
    const id = String(run.operation_id);
    first.marker.current = { exit_code: 1, signal: null };
    await first.coordinator.reconcile(root);
    first.marker.current = null;
    busy = true;
    await first.coordinator.reconcile(root);
    const pending = first.store.snapshot(root).repo_operations[id];
    busy = false;
    first.deploy.head = FINAL;
    await first.coordinator.reconcile(root);
    const lockBusy = vi.fn(() => false);
    const next = retryHarness({
      progress: true,
      lockBusy,
      sleep: async () => {
        throw new Error('continued waiting');
      }
    });
    next.deploy.head = FINAL;
    next.launches.set(id, {
      pid: 1,
      pgid: 1,
      started_at: pending.started_at,
      target_sha: TARGET,
      log_path: pending.log_path
    });

    const verdict = await next.coordinator.waitForDeployTerminal(id, {
      target_base: 'main',
      merged_sha: HEAD,
      timeout_ms: 600_000
    });
    await next.coordinator.reconcile(root);

    expect(pending.retry).toMatchObject({
      outcome: 'pending',
      consumed_key: null
    });
    expect(next.store.snapshot(root).repo_operations[id]).toMatchObject({
      execution_hold: 'deployment_unconfirmed',
      hold_reason: 'deployment_exit_missing',
      retry: pending.retry
    });
    expect(verdict).toMatchObject({
      state: 'unknown',
      code: 'deployment_unconfirmed',
      target_sha: TARGET
    });
    expect(lockBusy).not.toHaveBeenCalled();
    expect(first.start).toHaveBeenCalledOnce();
    expect(next.start).not.toHaveBeenCalled();
  });

  /**
   * @param {ReturnType<typeof retryHarness>} harness
   * @param {string} operation_id
   */
  function deploymentCheck(harness, operation_id) {
    const row = harness.store.snapshot(root).repo_operations[operation_id];
    return {
      repo_id: root,
      operation_id,
      attempt_id: row.attempt_id,
      target_sha: TARGET,
      confirmed: true
    };
  }

  const restart = {
    schema: 1,
    result: 'ok',
    target_sha: FINAL,
    target_base: 'main',
    instance_id: 'shared-server',
    started_at: 20,
    finished_at: 30
  };

  /** @param {object} checkpoint */
  function writeRestart(checkpoint) {
    const directory = path.join(root, '.worktrees');
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(
      path.join(directory, '.repo-ops-deploy.restart.json'),
      JSON.stringify(checkpoint)
    );
  }

  test.each([false, true])(
    'uses a later live restart to confirm the original exit without relaunch (restored=%s)',
    async (restored) => {
      let clock = 10;
      const options = {
        progress: true,
        now: () => clock,
        instance: restart.instance_id,
        runtime_sha: FINAL,
        aligned: (/** @type {string} */ sha) => sha === FINAL
      };
      const first = retryHarness(options);
      const run = await first.coordinator.ensureDeploy(DEPLOY_SUBJECT);
      const id = String(run.operation_id);
      const original = first.coordinator.observe(id);
      first.marker.current = { exit_code: 0, signal: null };
      clock = 40;
      if (restored) {
        await first.coordinator.reconcile(root);
        expect(first.coordinator.observe(id)?.hold_reason).toBe(
          'deployment_readback_failed'
        );
      }
      const worker = restored ? retryHarness(options) : first;
      worker.marker.current = first.marker.current;
      writeRestart(restart);

      await worker.coordinator.reconcile(root);
      await worker.coordinator.reconcile(root);
      const next = retryHarness(options);
      const evidence = await next.coordinator.deploymentEvidence(id, {
        target_base: 'main',
        ...DEPLOY_SUBJECT.subjects[0]
      });

      expect(evidence).toEqual({ state: 'succeeded', operation_id: id });
      expect(next.coordinator.observe(id)).toMatchObject({
        attempt_id: original?.attempt_id,
        target_sha: TARGET,
        subjects: DEPLOY_SUBJECT.subjects,
        finished_at: 10,
        exit_code: 0,
        retry: null,
        restart_evidence: restart
      });
      expect(first.start).toHaveBeenCalledOnce();
      if (restored) {
        expect(worker.start).not.toHaveBeenCalled();
      }
    }
  );

  test('keeps automatic readback pending across missing or conflicting exits until the exact target is clean', async () => {
    let clean = false;
    let busy = false;
    const worker = retryHarness({
      progress: true,
      probe: () => ({ state: 'gone' }),
      aligned: (sha) => clean && sha === TARGET,
      lockBusy: () => busy
    });
    const run = await worker.coordinator.ensureDeploy(DEPLOY_SUBJECT);
    const id = String(run.operation_id);
    const success = { exit_code: 0, signal: null };
    worker.marker.current = success;
    await worker.coordinator.reconcile(root);
    const held = worker.coordinator.observe(id);

    clean = true;
    for (const exit of [null, { exit_code: 1, signal: null }, success]) {
      busy = exit === success;
      worker.marker.current = exit;
      await worker.coordinator.reconcile(root);
      expect(worker.coordinator.observe(id)).toEqual(held);
    }
    busy = false;
    await worker.coordinator.reconcile(root);

    expect(held?.hold_reason).toBe('deployment_readback_failed');
    expect(worker.coordinator.observe(id)).toMatchObject({
      state: 'succeeded',
      attempt_id: held?.attempt_id,
      target_sha: TARGET
    });
    expect(worker.coordinator.observe(id)?.restart_evidence).toBeUndefined();
    expect(worker.start).toHaveBeenCalledOnce();
  });

  test.each([
    { name: 'failed', patch: { result: 'failed' } },
    {
      name: 'in progress',
      patch: { result: undefined, finished_at: undefined }
    },
    { name: 'wrong instance', patch: { instance_id: 'retired' } },
    { name: 'wrong branch', patch: { target_base: 'release' } },
    { name: 'wrong commit', patch: { target_sha: ADVANCED_HEAD } },
    { name: 'stale', patch: { started_at: 9 } },
    { name: 'reversed times', patch: { finished_at: 19 } },
    { name: 'future', patch: { finished_at: 41 } },
    { name: 'missing target', missing_ref: TARGET },
    { name: 'missing subject', missing_ref: HEAD },
    { name: 'dirty worktree' },
    { name: 'checkpoint replaced' },
    { name: 'hold changed' }
  ])(
    'rejects incomplete readback proof ($name)',
    async ({ name, patch, missing_ref }) => {
      let clock = 10;
      const worker = retryHarness({
        progress: true,
        now: () => clock,
        instance: restart.instance_id,
        runtime_sha: FINAL,
        missing_ref,
        aligned: (sha) => {
          if (sha !== FINAL) {
            return false;
          }
          if (name === 'checkpoint replaced') {
            writeRestart({ ...restart, result: 'failed' });
          }
          if (name === 'hold changed') {
            worker.store.holdRepoOperation(root, {
              operation_id: id,
              attempt_id,
              hold: 'cleanup_unconfirmed',
              reason: 'supervisor_lost'
            });
          }
          return name !== 'dirty worktree';
        }
      });
      const run = await worker.coordinator.ensureDeploy(DEPLOY_SUBJECT);
      const id = String(run.operation_id);
      const { attempt_id } = worker.store.snapshot(root).repo_operations[id];
      worker.marker.current = { exit_code: 0, signal: null };
      clock = 40;
      writeRestart({ ...restart, ...patch });

      await worker.coordinator.reconcile(root);
      await worker.coordinator.reconcile(root);

      expect(worker.coordinator.observe(id)).toMatchObject({
        state: 'running',
        attempt_id,
        hold_reason:
          name === 'hold changed'
            ? 'supervisor_lost'
            : 'deployment_readback_failed',
        retry: null
      });
      expect(worker.start).toHaveBeenCalledOnce();
    }
  );

  test('rejects readback proof after restore dropped a malformed subject', async () => {
    const first = retryHarness({ progress: true, now: () => 10 });
    const run = await first.coordinator.ensureDeploy(DEPLOY_SUBJECT);
    const id = String(run.operation_id);
    const file = path.join(root, 'queue.json');
    const queue = JSON.parse(fs.readFileSync(file, 'utf8'));
    queue.repo_operations[id].subjects.push({
      bead_id: 'UI-2',
      merged_sha: null
    });
    fs.writeFileSync(file, JSON.stringify(queue));
    writeRestart(restart);
    const worker = retryHarness({
      progress: true,
      now: () => 40,
      instance: restart.instance_id,
      runtime_sha: FINAL,
      aligned: (sha) => sha === FINAL
    });
    worker.marker.current = { exit_code: 0, signal: null };

    await worker.coordinator.reconcile(root);

    expect(worker.coordinator.observe(id)).toMatchObject({
      state: 'running',
      execution_hold: 'deployment_unconfirmed',
      hold_reason: 'deployment_readback_failed',
      exit_code: 0
    });
    const checked = await worker.coordinator.confirmDeployment(
      deploymentCheck(worker, id)
    );
    expect(checked.ok).toBe(true);
    expect(worker.coordinator.observe(id)?.state).toBe('failed');
    expect(worker.start).not.toHaveBeenCalled();
  });

  test('confirms a checked deployment as failed without spending or resetting its consumed retry', async () => {
    const first = retryHarness({ progress: true, now: () => 12345 });
    const run = await first.coordinator.ensureDeploy(DEPLOY_SUBJECT);
    const id = String(run.operation_id);
    first.marker.current = { exit_code: 1, signal: null };
    await first.coordinator.reconcile(root);
    first.marker.current = null;
    await first.coordinator.reconcile(root);
    first.marker.current = { exit_code: 124, signal: null, raw_exit_code: 0 };
    await first.coordinator.reconcile(root);
    const held = first.store.snapshot(root).repo_operations[id];
    const next = retryHarness({ progress: true });
    next.marker.current = first.marker.current;
    const request = deploymentCheck(next, id);

    const result = await next.coordinator.confirmDeployment(request);
    await next.coordinator.reconcile(root);
    const duplicate = await next.coordinator.confirmDeployment(request);
    const closed = next.store.snapshot(root).repo_operations[id];

    expect(result.ok).toBe(true);
    expect(duplicate.ok).toBe(false);
    expect(held.retry?.outcome).toBe('consumed');
    expect(closed).toMatchObject({
      state: 'failed',
      attempt_id: held.attempt_id,
      target_sha: TARGET,
      exit_code: 124,
      log_path: held.log_path,
      retry: held.retry,
      failure: {
        code: 'timeout',
        detail: expect.stringContaining('timeout:aligned')
      }
    });
    expect(closed.failure?.detail).toContain('raw_exit_code=0');
    expect(closed.execution_hold).toBeUndefined();
    expect(next.start).not.toHaveBeenCalled();
    expect((await next.coordinator.runManualDeploy()).ok).toBe(true);
    expect(next.start).toHaveBeenCalledOnce();
  });

  test('refuses stale or unconfirmed checks against a held deployment', async () => {
    const harness = retryHarness({ progress: true });
    harness.deploy.head = TARGET;
    const run = await harness.coordinator.ensureDeploy(DEPLOY_SUBJECT);
    const id = String(run.operation_id);
    const input = deploymentCheck(harness, id);

    for (const patch of [
      { confirmed: false },
      { attempt_id: 'stale' },
      { target_sha: FINAL },
      { operation_id: 'previous-deploy' },
      { repo_id: root + '-other' }
    ]) {
      const result = await harness.coordinator.confirmDeployment({
        ...input,
        ...patch
      });

      expect(result.ok).toBe(false);
    }
    expect(harness.coordinator.observe(id)?.execution_hold).toBe(
      'deployment_unconfirmed'
    );
    expect(harness.start).not.toHaveBeenCalled();
  });

  test('refuses queue cancellation while deployment evidence needs confirmation', async () => {
    const harness = retryHarness({ progress: true });
    harness.deploy.head = TARGET;
    const run = await harness.coordinator.ensureDeploy(DEPLOY_SUBJECT);
    const id = String(run.operation_id);
    const queue = harness.store.snapshot(root);

    const result = await harness.coordinator.cancel(id, queue.revision);

    expect(result.ok).toBe(false);
    expect(harness.coordinator.observe(id)).toMatchObject({
      state: 'queued',
      execution_hold: 'deployment_unconfirmed'
    });
  });

  test('checks the deployment lock without waiting even when alignment prevented a launch', async () => {
    let busy = false;
    const lockBusy = vi.fn(() => busy);
    const harness = retryHarness({ progress: true, lockBusy });
    harness.deploy.head = TARGET;
    const run = await harness.coordinator.ensureDeploy(DEPLOY_SUBJECT);
    const id = String(run.operation_id);
    const input = deploymentCheck(harness, id);
    busy = true;

    const blocked = await harness.coordinator.confirmDeployment(input);
    const held = harness.coordinator.observe(id);
    busy = false;
    const confirmed = await harness.coordinator.confirmDeployment(input);
    await harness.coordinator.reconcile(root);

    expect(blocked).toMatchObject({ ok: false, code: 'deploy_lock_busy' });
    expect(held?.execution_hold).toBe('deployment_unconfirmed');
    expect(confirmed.ok).toBe(true);
    expect(lockBusy).toHaveBeenLastCalledWith(
      expect.objectContaining({ nonblocking: true })
    );
    expect(harness.coordinator.observe(id)).toMatchObject({
      state: 'failed',
      failure: {
        code: 'interrupted',
        detail: expect.stringContaining('deployment_exit_missing')
      },
      retry: null
    });
    expect(harness.start).not.toHaveBeenCalled();
  });

  test('refuses a deployment check while cleanup or execution is unconfirmed', async () => {
    let state = 'owned';
    const harness = retryHarness({
      progress: true,
      probe: (identity) => ({ state: identity.pid === 1 ? 'gone' : state })
    });
    const run = await harness.coordinator.ensureDeploy(DEPLOY_SUBJECT);
    const id = String(run.operation_id);
    const row = harness.store.snapshot(root).repo_operations[id];
    harness.launches.set(id, {
      ...row.process_identity,
      started_at: row.started_at,
      log_path: row.log_path,
      target_sha: TARGET,
      script_identity: { pid: 44, pgid: 44, started_at: 2 }
    });
    await harness.coordinator.reconcile(root);
    const input = deploymentCheck(harness, id);

    const cleanup = await harness.coordinator.confirmDeployment(input);
    const initial = harness.coordinator.observe(id);
    state = 'gone';
    await harness.coordinator.reconcile(root);
    state = 'unknown';
    const uncertain = await harness.coordinator.confirmDeployment(input);
    const held = harness.coordinator.observe(id);
    state = 'gone';
    const checked = await harness.coordinator.confirmDeployment(input);

    expect(cleanup.ok).toBe(false);
    expect(initial?.execution_hold).toBe('cleanup_unconfirmed');
    expect(uncertain.ok).toBe(false);
    expect(held?.execution_hold).toBe('deployment_unconfirmed');
    expect(checked.ok).toBe(true);
    expect(harness.coordinator.observe(id)).toMatchObject({
      state: 'failed',
      failure: { code: 'interrupted' }
    });
    expect(harness.start).toHaveBeenCalledOnce();
  });

  test('confirms a deployment blocked before retry and preserves the first failure', async () => {
    const harness = retryHarness({ progress: true });
    const run = await harness.coordinator.ensureDeploy(DEPLOY_SUBJECT);
    const id = String(run.operation_id);
    harness.marker.current = { exit_code: 1, signal: null };
    await harness.coordinator.reconcile(root);
    const pending = harness.store.snapshot(root).repo_operations[id];
    harness.marker.current = null;
    harness.deploy.head = FINAL;
    await harness.coordinator.reconcile(root);

    const checked = await harness.coordinator.confirmDeployment(
      deploymentCheck(harness, id)
    );
    await harness.coordinator.reconcile(root);

    expect(checked.ok).toBe(true);
    expect(harness.coordinator.observe(id)).toMatchObject({
      state: 'failed',
      attempt_id: pending.attempt_id,
      exit_code: 1,
      failure: {
        code: 'script_failed',
        detail: expect.stringContaining('deployment_exit_missing')
      },
      retry: {
        first_failure: pending.retry?.first_failure,
        consumed_key: null,
        outcome: 'not_applicable'
      }
    });
    expect(harness.start).toHaveBeenCalledOnce();
  });

  test.each([0, 124])(
    'limits a confirmed comparison timeout to one readback retry across restart (exit %i)',
    async (exit_code) => {
      const options = { progress: true, instance: 'live-worker', now: () => 1 };
      const first = retryHarness(options);
      const run = await first.coordinator.ensureDeploy(DEPLOY_SUBJECT);
      const id = String(run.operation_id);
      fs.mkdirSync(path.join(root, '.worktrees'), { recursive: true });
      fs.writeFileSync(
        path.join(root, '.worktrees', '.repo-ops-deploy.restart.json'),
        JSON.stringify({
          schema: 1,
          target_sha: TARGET,
          target_base: 'main',
          started_at: 1,
          finished_at: 1,
          result: 'failed',
          review_evidence_instance: options.instance
        })
      );
      first.marker.current = {
        exit_code: 124,
        raw_exit_code: 124,
        signal: null
      };
      await first.coordinator.reconcile(root);

      const next = retryHarness(options);
      next.deploy.head = TARGET;
      await next.coordinator.ensureDeploy(DEPLOY_SUBJECT);
      await next.coordinator.reconcile(root);
      next.marker.current = {
        exit_code,
        raw_exit_code: exit_code,
        signal: null
      };
      await next.coordinator.reconcile(root);
      await next.coordinator.reconcile(root);

      expect(next.start).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ readback_instance: options.instance })
      );
      expect(next.coordinator.observe(id)).toMatchObject({
        state: exit_code === 0 ? 'succeeded' : 'failed',
        retry: { outcome: exit_code === 0 ? 'absorbed' : 'consumed' }
      });
    }
  );

  test('keeps an old deployment hold closed when the repository opts in later', async () => {
    const launchForRepoOperation = vi.fn(async () => ({ session: 'launched' }));
    const harness = retryHarness({
      progress: true,
      failureConversation: {
        autoLaunchEnabled: () => true,
        launchForRepoOperation
      }
    });
    await harness.coordinator.ensureDeploy(DEPLOY_SUBJECT);
    harness.marker.current = { exit_code: 124, signal: null };
    await harness.coordinator.reconcile(root);

    harness.store.setRepoOpsAutoResolve(root, {
      enabled: true,
      expected_revision: harness.store.snapshot(root).revision
    });
    await harness.coordinator.reconcile(root);

    expect(launchForRepoOperation).not.toHaveBeenCalled();
    expect(harness.start).toHaveBeenCalledOnce();
  });

  test('requests a service check once when the diagnosis launcher throws', async () => {
    const needsHuman = vi.fn();
    const launchForRepoOperation = vi.fn(async () => {
      throw new Error('inquiry unavailable');
    });
    const harness = retryHarness({
      progress: true,
      notify: { needsHuman },
      failureConversation: {
        autoLaunchEnabled: () => true,
        launchForRepoOperation
      }
    });
    harness.store.setRepoOpsAutoResolve(root, {
      enabled: true,
      expected_revision: harness.store.snapshot(root).revision
    });
    await harness.coordinator.ensureDeploy(DEPLOY_SUBJECT);
    harness.marker.current = { exit_code: 124, signal: null };

    await harness.coordinator.reconcile(root);
    await harness.coordinator.reconcile(root);

    expect(needsHuman).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        bead_id: 'UI-1',
        failure_class: '배포 결과 미확인'
      })
    );
    expect(launchForRepoOperation).toHaveBeenCalledOnce();
    expect(harness.start).toHaveBeenCalledOnce();
  });

  test('diagnoses a restored deployment hold once without repeating the deployment', async () => {
    const launchForRepoOperation = vi.fn(async () => ({ session: 'launched' }));
    let enabled = false;
    const options = {
      progress: true,
      failureConversation: {
        autoLaunchEnabled: () => enabled,
        launchForRepoOperation
      }
    };
    const first = retryHarness(options);
    first.store.setRepoOpsAutoResolve(root, {
      enabled: true,
      expected_revision: first.store.snapshot(root).revision
    });
    const run = await first.coordinator.ensureDeploy(DEPLOY_SUBJECT);
    const id = String(run.operation_id);
    first.marker.current = { exit_code: 124, raw_exit_code: 124, signal: null };
    await first.coordinator.reconcile(root);
    expect(launchForRepoOperation).not.toHaveBeenCalled();

    enabled = true;
    for (let i = 0; i < 2; i++) {
      const restored = retryHarness(options);
      restored.marker.current = first.marker.current;
      await restored.coordinator.reconcile(root);
      await restored.coordinator.ensureDeploy(DEPLOY_SUBJECT);
      expect(restored.start).not.toHaveBeenCalled();
    }

    expect(launchForRepoOperation).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ operation_id: id, early_diagnosis: true })
    );
    expect(first.start).toHaveBeenCalledOnce();
    expect(
      createQueueStore({
        filePathFor: () => path.join(root, 'queue.json')
      }).snapshot(root).repo_operations[id]
    ).toMatchObject({
      execution_hold: 'deployment_unconfirmed',
      retry: null
    });
  });

  test('blocks a repeated or later deploy after an ambiguous exit even on a clean target', async () => {
    const first = retryHarness({ progress: true });
    const run = await first.coordinator.ensureDeploy(DEPLOY_SUBJECT);
    first.marker.current = { exit_code: 124, signal: null };
    await first.coordinator.reconcile(root);
    const next = retryHarness({ progress: true });

    const duplicate = await next.coordinator.ensureDeploy(DEPLOY_SUBJECT);
    const subsequent = await next.coordinator.runManualDeploy();
    await next.coordinator.reconcile(root);

    expect(
      next.store.snapshot(root).repo_operations[String(run.operation_id)]
    ).toMatchObject({
      execution_hold: 'deployment_unconfirmed',
      target_sha: TARGET
    });
    expect(duplicate.operation_id).toBe(run.operation_id);
    expect(subsequent.ok).toBe(false);
    expect(next.start).not.toHaveBeenCalled();
  });

  test('quarantines only the lost supervisor repository until its script group is gone', async () => {
    let gone = false;
    const options = {
      progress: true,
      sleep: async () => {
        throw new Error(
          'verification kept waiting behind an unresolved cleanup'
        );
      },
      probe: (/** @type {any} */ identity) => ({
        state: identity.pid === 1 || gone ? 'gone' : 'owned'
      })
    };
    const first = retryHarness(options);
    const run = await first.coordinator.ensureVerify(verifyCandidate());
    const id = String(run.operation_id);
    const launch = {
      pid: 1,
      pgid: 1,
      started_at: 1,
      target_sha: HEAD,
      log_path: path.join(root, 'operation.log'),
      script_identity: { pid: 44, pgid: 44, started_at: 2 }
    };
    first.launches.set(id, launch);
    await first.coordinator.reconcile(root);
    const restarted = retryHarness(options);
    restarted.launches.set(id, launch);
    const next = await restarted.coordinator.ensureVerify(
      verifyCandidate({ base_sha: APPROVED })
    );
    const waiting = await restarted.coordinator.waitForTerminal(
      String(next.operation_id),
      { head_sha: HEAD }
    );
    const blocked = restarted.store.snapshot(root).repo_operations;
    const other = retryHarness({
      progress: true,
      repo: path.join(root, 'foreign')
    });
    await other.coordinator.ensureDeploy(DEPLOY_SUBJECT);

    gone = true;
    await restarted.coordinator.reconcile(root);
    await restarted.coordinator.reconcile(root);

    expect(waiting).toBeNull();
    expect(blocked[id].execution_hold).toBe('cleanup_unconfirmed');
    expect(
      restarted.store.snapshot(root).repo_operations[id].execution_hold
    ).toBeUndefined();
    expect(blocked[String(next.operation_id)].state).toBe('queued');
    expect(other.start).toHaveBeenCalledOnce();
    expect(restarted.start).toHaveBeenCalledOnce();
  });

  test('serializes initial verification across restart, duplicates and an automatic retry', async () => {
    const harness = retryHarness();
    const second_candidate = verifyCandidate({
      base_sha: APPROVED,
      head_sha: ADVANCED_HEAD,
      bead_id: 'UI-2',
      pr_number: 8
    });
    const [first, second, duplicate] = await Promise.all([
      harness.coordinator.ensureVerify(verifyCandidate()),
      harness.coordinator.ensureVerify(second_candidate),
      harness.coordinator.ensureVerify(second_candidate)
    ]);

    const { coordinator, start, marker, store } = retryHarness();
    await coordinator.reconcile(root);
    const waiting = store.snapshot(root).repo_operations;
    marker.current = { exit_code: 1, signal: null };
    await coordinator.reconcile(root);
    marker.current = null;
    await coordinator.reconcile(root);
    const retrying = store.snapshot(root).repo_operations;
    marker.current = { exit_code: 0, signal: null };
    await coordinator.reconcile(root);
    marker.current = null;
    await coordinator.reconcile(root);

    expect(harness.start).toHaveBeenCalledTimes(1);
    expect(second.operation_id).toBe(duplicate.operation_id);
    const id = String(second.operation_id);
    expect(waiting[id].state).toBe('queued');
    expect(retrying[String(first.operation_id)].state).toBe('running');
    expect(retrying[id].state).toBe('queued');
    expect(start).toHaveBeenCalledTimes(2);
    expect(store.snapshot(root).repo_operations[id]).toMatchObject({
      state: 'running',
      target_sha: ADVANCED_HEAD,
      retry: null
    });
  });

  /** @param {ReturnType<typeof retryHarness>} harness */
  async function pendingVerifications(harness) {
    const { coordinator, marker } = harness;
    const first = await coordinator.ensureVerify(
      verifyCandidate({ pr_url: 'https://github.com/o/r/pull/7' })
    );
    const second = await coordinator.ensureVerify(
      verifyCandidate({
        base_sha: APPROVED,
        bead_id: 'UI-2',
        pr_number: 8,
        pr_url: 'https://github.com/o/r/pull/8',
        head_sha: ADVANCED_HEAD
      })
    );
    // Restore the legacy overlap: both processes had started before either failed.
    const id = String(second.operation_id);
    harness.store.startRepoOperation(root, {
      operation_id: id,
      attempt_id: harness.store.snapshot(root).repo_operations[id].attempt_id,
      process_identity: { pid: 2, pgid: 2, started_at: 2 },
      log_path: path.join(root, 'second.log'),
      target_sha: ADVANCED_HEAD
    });
    marker.current = { exit_code: 1, signal: null };
    await coordinator.reconcile(root);
    marker.current = null;
    return [String(first.operation_id), String(second.operation_id)];
  }

  test('retires nine older base retries only for fully covered PRs after restart', async () => {
    const harness = retryHarness();
    const ids = await pendingVerifications(harness);
    const file = path.join(root, 'queue.json');
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    const ops = saved.repo_operations;
    const first = ops[ids[0]];
    const second = ops[ids[1]];
    saved.merge_shelved = { 'UI-1': { at: 1 }, 'UI-2': { at: 1 } };
    for (let i = 0; i < 9; i++) {
      ops['old-' + i] = {
        ...(i < 5 ? first : second),
        effective_base_sha: i.toString(16).padStart(40, 'a')
      };
    }
    for (const id of ids) {
      const row = ops[id];
      const at = row.requested_at + 100;
      Object.assign(row, {
        state: 'succeeded',
        retry: null,
        exit_code: 0,
        requested_at: at,
        finished_at: at + 1,
        pr_verifications: Object.fromEntries(
          Object.entries(row.pr_verifications).map(([key, value]) => [
            key,
            { .../** @type {object} */ (value), at }
          ])
        )
      });
    }
    const old = ops['old-0'];
    ops.other = { ...old, target_base: 'release' };
    ops.same = { ...old, effective_base_sha: first.effective_base_sha };
    ops.shared = {
      ...old,
      pr_verifications: {
        ...old.pr_verifications,
        'UI-2': { ...second.pr_verifications['UI-2'], head_sha: FINAL }
      }
    };
    fs.writeFileSync(file, JSON.stringify(saved));
    const restored = retryHarness();

    await restored.coordinator.reconcile(root);
    const records = retryHarness().store.snapshot(root).repo_operations;

    expect(
      Object.values(records).filter((row) => row.state === 'cancelled')
    ).toHaveLength(9);
    expect(records['old-0']).toMatchObject({
      cancellation_reason: 'newer_verify',
      log_path: old.log_path,
      retry: { consumed_key: null }
    });
    expect(
      [records.other, records.same, records.shared].map((row) => row.state)
    ).toEqual(['retry_pending', 'retry_pending', 'retry_pending']);
    expect(restored.start).not.toHaveBeenCalled();
  });

  test('retries only the unshelved verification after restart', async () => {
    const harness = retryHarness();
    const [first, second] = await pendingVerifications(harness);
    harness.store.setMergeShelved(root, {
      expected_revision: harness.store.snapshot(root).revision,
      bead_id: 'UI-1',
      overlay: true,
      on: true
    });
    const { coordinator, store, start, marker } = retryHarness();

    await coordinator.reconcile(root);
    marker.current = { exit_code: 0, signal: null };
    await coordinator.reconcile(root);
    await coordinator.reconcile(root);

    const operations = store.snapshot(root).repo_operations;
    expect(start).toHaveBeenCalledTimes(1);
    expect(operations[second].state).toBe('succeeded');
    expect(operations[first]).toMatchObject({
      state: 'retry_pending',
      retry: { consumed_key: null }
    });
  });

  test('serializes pending verifications by request time across repeated reconciliation', async () => {
    let time = 100;
    const harness = retryHarness({ now: () => ++time });
    const [first, second] = await pendingVerifications(harness);
    const { start, coordinator, store, marker } = retryHarness();

    await coordinator.reconcile(root);
    await coordinator.reconcile(root);
    const active = store.snapshot(root).repo_operations;
    marker.current = { exit_code: 1, signal: null };
    await coordinator.reconcile(root);
    await coordinator.reconcile(root);
    await coordinator.reconcile(root);

    expect(active[first].state).toBe('running');
    expect(active[second].retry?.consumed_key).toBeNull();
    expect(start).toHaveBeenCalledTimes(2);
    expect(store.snapshot(root).repo_operations[second].state).toBe('failed');
  });

  test('resumes a retry shelved during script preparation only after unshelving', async () => {
    const { coordinator, store, start, marker, materialize } = retryHarness();
    const run = await coordinator.ensureVerify(
      verifyCandidate({ pr_url: 'https://github.com/o/r/pull/7' })
    );
    marker.current = { exit_code: 1, signal: null };
    await coordinator.reconcile(root);
    marker.current = null;
    /** @param {boolean} on */
    const setShelf = (on) =>
      store.setMergeShelved(root, {
        expected_revision: store.snapshot(root).revision,
        bead_id: 'UI-1',
        overlay: true,
        on
      });
    materialize.mockImplementationOnce(async () => {
      setShelf(true);
      return { ok: true, path: path.join(root, 'script') };
    });

    await coordinator.reconcile(root);
    const held = store.snapshot(root).repo_operations[String(run.operation_id)];
    setShelf(false);
    await coordinator.reconcile(root);

    expect(held.retry?.consumed_key).toBeNull();
    expect(start).toHaveBeenCalledTimes(2);
    expect(
      store.snapshot(root).repo_operations[String(run.operation_id)].state
    ).toBe('running');
  });

  test('excludes queue time from the verification execution deadline', async () => {
    const { coordinator, marker } = retryHarness();
    await coordinator.ensureVerify(verifyCandidate());
    const second = await coordinator.ensureVerify(
      verifyCandidate({
        base_sha: APPROVED,
        head_sha: ADVANCED_HEAD
      })
    );
    vi.useFakeTimers();
    try {
      const receipt = coordinator.waitForTerminal(String(second.operation_id), {
        head_sha: ADVANCED_HEAD,
        poll_ms: 1000,
        timeout_ms: 100
      });

      await vi.advanceTimersByTimeAsync(7000);
      marker.current = { exit_code: 0, signal: null };
      await vi.advanceTimersByTimeAsync(3000);

      expect(await receipt).toMatchObject({ state: 'succeeded' });
    } finally {
      vi.useRealTimers();
    }
  });

  test('adopts a live verification retry before launching the next queued candidate', async () => {
    const harness = retryHarness();
    const first = await harness.coordinator.ensureVerify(verifyCandidate());
    const id = String(first.operation_id);
    const next = await harness.coordinator.ensureVerify(
      verifyCandidate({ base_sha: APPROVED })
    );
    harness.marker.current = { exit_code: 1, signal: null };
    await harness.coordinator.reconcile(root);
    const op = harness.store.snapshot(root).repo_operations[id];
    harness.store.consumeRepoOperationRetry(root, {
      operation_id: id,
      attempt_id: op.attempt_id,
      consumed_key: [op.attempt_id, HEAD, String(scriptIdentity(op))]
    });
    const { coordinator, store, launches, start } = retryHarness();
    launches.set(id, {
      pid: 2,
      pgid: 2,
      started_at: Date.now() + 1,
      target_sha: HEAD,
      log_path: op.log_path
    });

    await coordinator.reconcile(root);

    const restored = store.snapshot(root).repo_operations;
    expect(restored[id].state).toBe('running');
    expect(restored[String(next.operation_id)].state).toBe('queued');
    expect(start).not.toHaveBeenCalled();
  });

  test('records one pre-merge verify successor for a merge authority granted after the failure', async () => {
    const harness = retryHarness();
    const { failed_id, finished_at } = await seedFailedPreMergeVerify(harness);

    const retried = await harness.coordinator.ensureVerify(
      verifyCandidate({ retry_requested_at: finished_at + 1 })
    );

    const operations = harness.store.snapshot(root).repo_operations;
    expect(operations[String(retried.operation_id)]).toMatchObject({
      retry_of: failed_id,
      verify_head_sha: HEAD,
      state: 'running'
    });
    expect(harness.start).toHaveBeenCalledTimes(2);
  });

  test('adopts a pre-merge verify that failed after the merge authority', async () => {
    const harness = retryHarness();
    const { failed_id, finished_at } = await seedFailedPreMergeVerify(harness);

    const adopted = await harness.coordinator.ensureVerify(
      verifyCandidate({ retry_requested_at: finished_at - 1 })
    );

    expect(adopted).toMatchObject({ operation_id: failed_id, adopted: true });
    expect(harness.start).toHaveBeenCalledTimes(1);
  });

  test('adopts the pre-merge verify chain tip without authority', async () => {
    const harness = retryHarness();
    const { finished_at } = await seedFailedPreMergeVerify(harness);
    const retried = await harness.coordinator.ensureVerify(
      verifyCandidate({ retry_requested_at: finished_at + 1 })
    );

    const adopted = await harness.coordinator.ensureVerify(verifyCandidate());

    expect(adopted).toMatchObject({
      operation_id: retried.operation_id,
      adopted: true
    });
    expect(harness.start).toHaveBeenCalledTimes(2);
  });

  test('returns the succeeded pre-merge verify successor without authority', async () => {
    const harness = retryHarness();
    const { finished_at } = await seedFailedPreMergeVerify(harness);
    const pr_url = 'https://github.com/o/r/pull/7';
    const observed = {
      pr: {
        state: 'OPEN',
        number: 7,
        url: pr_url,
        head_sha: HEAD,
        base_ref: 'main'
      }
    };
    const retried = await harness.coordinator.ensureVerify(
      verifyCandidate({ retry_requested_at: finished_at + 1, pr_url })
    );
    const retried_id = String(retried.operation_id);
    const running = currentPrVerification(
      harness.store.snapshot(root).repo_operations,
      'UI-1',
      observed,
      root,
      BASE
    );
    harness.store.settleRepoOperation(root, {
      operation_id: retried_id,
      attempt_id:
        harness.store.snapshot(root).repo_operations[retried_id].attempt_id,
      exit_code: 0,
      signal: null
    });

    const adopted = await harness.coordinator.ensureVerify(
      verifyCandidate({ pr_url })
    );
    const after_adoption = harness.store.snapshot(root).repo_operations;

    expect([
      adopted.operation_id,
      after_adoption[retried_id].state,
      harness.start.mock.calls.length,
      running?.reason,
      currentPrVerification(after_adoption, 'UI-1', observed, root, BASE)
    ]).toEqual([retried_id, 'succeeded', 2, 'retry', null]);
  });

  test('finds the cleanup verify chain tip with its stored PR head', async () => {
    const harness = retryHarness();
    await seedFailedVerify(harness);
    const retried = await harness.coordinator.ensureVerify(
      cleanupVerifyCandidate({ retry_authorized: true })
    );

    const found = await harness.coordinator.findCleanupVerifyOperation({
      target_base: 'main',
      bead_id: 'UI-1',
      merged_sha: FINAL
    });

    expect(found).toEqual({
      operation_id: retried.operation_id,
      head_sha: HEAD,
      state: 'running',
      timeout_ms: 600_000
    });
  });

  test('waits on the running successor when handed the failed deploy it replaced', async () => {
    let release = () => {};
    const harness = retryHarness({
      sleep: async () => {
        release();
      }
    });
    release = () => {
      harness.marker.current = { exit_code: 0, signal: null };
    };
    const failed_id = await seedFailedDeploy(harness);
    const retried = await harness.coordinator.ensureDeploy({
      ...DEPLOY_SUBJECT,
      retry_authorized: true
    });

    const evidence = await harness.coordinator.waitForDeployTerminal(
      failed_id,
      { target_base: 'main', merged_sha: HEAD, timeout_ms: 1000 }
    );

    expect(evidence).toMatchObject({
      state: 'succeeded',
      operation_id: retried.operation_id
    });
  });

  test('waits on the running verify successor when handed the failed verify it replaced', async () => {
    const harness = retryHarness();
    const failed_id = await seedFailedVerify(harness);
    const retried = await harness.coordinator.ensureVerify(
      cleanupVerifyCandidate({ retry_authorized: true })
    );
    harness.marker.current = { exit_code: 0, signal: null };

    const receipt = await harness.coordinator.waitForTerminal(failed_id, {
      head_sha: HEAD,
      timeout_ms: 1000
    });

    expect(receipt).toMatchObject({
      operation_id: retried.operation_id,
      state: 'succeeded'
    });
  });

  describe('deploy condition wait recheck (dotfiles-rnyd9)', () => {
    const POLICY = {
      failure_code: 'condition_wait',
      interval_ms: 1_000,
      deadline_ms: 10_000
    };

    /**
     * A harness whose store and coordinator share one movable clock and whose
     * pin grants the condition wait (or, with `policy: null`, predates it).
     *
     * @param {{ policy?: any, failureConversation?: any, timeline?: { append: (input: any) => unknown } }} [options]
     */
    function waitHarness(options = {}) {
      const clock = { now: 100_000 };
      const policy = options.policy === undefined ? POLICY : options.policy;
      const notify = {
        needsHuman: vi.fn(async () => {}),
        conditionWaitEntered: vi.fn(async () => {})
      };
      /** @type {import('vitest').Mock<(bead_id: string, text: string) => Promise<void>>} */
      const comment = vi.fn(async () => {});
      const harness = retryHarness({
        now: () => clock.now,
        conditionWaitPolicy: () => policy,
        notify,
        comment,
        failureConversation: options.failureConversation,
        ...(options.timeline ? { timeline: options.timeline } : {})
      });
      return { ...harness, clock, notify, comment };
    }

    /**
     * Run the automatic deploy and settle it on the given exit, which leaves
     * the deploy worktree HEAD at the target (UI-btsr §4).
     *
     * @param {ReturnType<typeof waitHarness>} harness
     * @param {number} exit_code
     * @param {any} [subject]
     * @returns {Promise<string>}
     */
    async function settleRun(harness, exit_code, subject = DEPLOY_SUBJECT) {
      const run = await harness.coordinator.ensureDeploy(subject);
      harness.marker.current = { exit_code, signal: null };
      await harness.coordinator.reconcile(root);
      harness.marker.current = null;
      return String(run.operation_id);
    }

    /**
     * @param {ReturnType<typeof waitHarness>} harness
     * @param {string} operation_id
     */
    function successorsOf(harness, operation_id) {
      return Object.values(harness.store.snapshot(root).repo_operations).filter(
        (operation) => operation.retry_of === operation_id
      );
    }

    test('조건 대기 제거가 재시작 뒤에도 재확인을 멈춘다', async () => {
      const h = waitHarness();
      const id = await settleRun(h, 75);
      const before = h.coordinator.observe(id);

      const result = await h.coordinator.removeOperation({
        ...selection(h.store, id),
        action: 'stop_condition',
        confirmed: true
      });
      const next = waitHarness();
      next.clock.now += POLICY.interval_ms;
      await next.coordinator.ensureDeploy(DEPLOY_SUBJECT);

      expect(result.ok).toBe(true);
      expect(next.coordinator.observe(id)).toEqual({
        ...before,
        dismissed: { at: h.clock.now, by: 'user' }
      });
      expect(successorsOf(next, id)).toHaveLength(0);
      expect(next.start).not.toHaveBeenCalled();
    });

    test.each(['expired', 'successor', 'ordinary', 'unconfirmed'])(
      '조건 대기 제거 범위를 벗어나면 기록을 유지한다 · %s',
      async (scenario) => {
        const h = waitHarness();
        const id = await settleRun(h, scenario === 'ordinary' ? 1 : 75);
        const input = selection(h.store, id);
        if (scenario === 'successor') {
          h.clock.now += POLICY.interval_ms;
          await h.coordinator.ensureDeploy(DEPLOY_SUBJECT);
        } else if (scenario === 'expired') {
          h.clock.now += POLICY.deadline_ms;
        }
        const before = h.store.snapshot(root);

        const result = await h.coordinator.removeOperation({
          ...input,
          action: 'stop_condition',
          confirmed: scenario !== 'unconfirmed'
        });

        expect(result.ok).toBe(false);
        expect(h.store.snapshot(root)).toEqual(before);
      }
    );

    test('settles a deploy exit 75 as condition_wait', async () => {
      const harness = waitHarness();

      const tip_id = await settleRun(harness, 75);

      const tip = harness.store.snapshot(root).repo_operations[tip_id];
      expect([tip.state, tip.failure?.code]).toEqual([
        'failed',
        'condition_wait'
      ]);
    });

    test('opens early diagnosis once after the second 75 and preserves the deadline marker', async () => {
      const launcher = {
        autoLaunchEnabled: () => true,
        launchForBead: vi.fn(async () => ({ session: 'launched' }))
      };
      const harness = waitHarness({ failureConversation: launcher });
      harness.store.setRepoOpsAutoResolve(root, {
        enabled: true,
        expected_revision: harness.store.snapshot(root).revision
      });
      const head = await settleRun(harness, 75);
      expect(launcher.launchForBead).not.toHaveBeenCalled();
      harness.clock.now += POLICY.interval_ms;

      await settleRun(harness, 75);
      harness.clock.now += POLICY.interval_ms;
      await settleRun(harness, 75);
      await harness.coordinator.reconcile(root);

      expect(launcher.launchForBead).toHaveBeenCalledTimes(1);
      const restarted = createQueueStore({
        filePathFor: (workspace) => path.join(workspace, 'queue.json')
      });
      expect(
        restarted.snapshot(root).repo_operations[head].early_diagnosis_at
      ).toBeTypeOf('number');
      expect(
        harness.store.snapshot(root).repo_operations[head].failure_notice
          ?.consumed_at
      ).toBeNull();
      expect(harness.notify.needsHuman).not.toHaveBeenCalled();
    });

    test('UI-qyr9 reports an unconfirmed early diagnosis once while other rechecks continue', async () => {
      /** @type {(value: any) => void} */
      let finish = () => {};
      const launch = new Promise((resolve) => {
        finish = resolve;
      });
      const launcher = {
        autoLaunchEnabled: () => true,
        launchForBead: vi.fn(() => launch)
      };
      const harness = waitHarness({ failureConversation: launcher });
      harness.store.setRepoOpsAutoResolve(root, {
        enabled: true,
        expected_revision: harness.store.snapshot(root).revision
      });
      const head = await settleRun(harness, 75);
      harness.clock.now += POLICY.interval_ms;

      await settleRun(harness, 75);
      harness.clock.now += POLICY.interval_ms;
      await settleRun(harness, 75);
      finish({
        session: 'launched',
        tmux_session: 'bdui-inquiry',
        tmux_window: 'resolve-UI-7',
        startup: { state: 'unconfirmed', reason: 'timeout' }
      });
      await harness.coordinator.reconcile(root);
      await harness.coordinator.reconcile(root);

      expect(launcher.launchForBead).toHaveBeenCalledTimes(1);
      expect(harness.notify.needsHuman).toHaveBeenCalledTimes(1);
      expect(harness.notify.needsHuman).toHaveBeenCalledWith(
        expect.objectContaining({
          reason: '시작 확인 못함',
          conversation: expect.objectContaining({
            startup: { state: 'unconfirmed', reason: 'timeout' }
          })
        })
      );
      expect(
        harness.store.snapshot(root).repo_operations[head].failure_notice
          ?.consumed_at
      ).toBeNull();
    });

    test('keeps early diagnosis off with the shared launch switch', async () => {
      const launcher = {
        autoLaunchEnabled: () => false,
        launchForBead: vi.fn(async () => ({ session: 'launched' }))
      };
      const harness = waitHarness({ failureConversation: launcher });
      harness.store.setRepoOpsAutoResolve(root, {
        enabled: true,
        expected_revision: harness.store.snapshot(root).revision
      });
      const head = await settleRun(harness, 75);
      harness.clock.now += POLICY.interval_ms;

      await settleRun(harness, 75);

      expect(launcher.launchForBead).not.toHaveBeenCalled();
      expect(
        harness.store.snapshot(root).repo_operations[head].early_diagnosis_at
      ).toBeUndefined();
    });

    test('keeps a chain that passes its first recheck out of early diagnosis', async () => {
      const launcher = {
        autoLaunchEnabled: () => true,
        launchForBead: vi.fn(async () => ({ session: 'launched' }))
      };
      const harness = waitHarness({ failureConversation: launcher });
      await settleRun(harness, 75);
      harness.clock.now += POLICY.interval_ms;

      await settleRun(harness, 0);

      expect(launcher.launchForBead).not.toHaveBeenCalled();
    });

    test('records the skipped script_retry as not applicable', async () => {
      const harness = waitHarness();

      const tip_id = await settleRun(harness, 75);
      await harness.coordinator.reconcile(root);

      const tip = harness.store.snapshot(root).repo_operations[tip_id];
      expect(tip.retry).toMatchObject({
        outcome: 'not_applicable',
        blocked_reason: 'deploy_exit_75',
        consumed_key: null
      });
      expect(harness.start).toHaveBeenCalledTimes(1);
    });

    test('keeps a deploy exit 75 an ordinary script failure under a pin without the wait', async () => {
      const harness = waitHarness({ policy: null });

      const tip_id = await settleRun(harness, 75);

      const tip = harness.store.snapshot(root).repo_operations[tip_id];
      expect(tip.state).toBe('retry_pending');
      expect(tip.retry?.first_failure?.code).toBe('script_failed');
    });

    test('keeps a verify exit 75 an ordinary script failure', async () => {
      const harness = waitHarness();
      const run = await harness.coordinator.ensureVerify(
        cleanupVerifyCandidate()
      );
      harness.marker.current = { exit_code: 75, signal: null };

      await harness.coordinator.reconcile(root);

      const verify =
        harness.store.snapshot(root).repo_operations[String(run.operation_id)];
      expect(verify.retry?.first_failure?.code).toBe('script_failed');
    });

    test('records one successor that really runs once the recheck time came', async () => {
      const harness = waitHarness();
      const tip_id = await settleRun(harness, 75);
      harness.clock.now += POLICY.interval_ms;

      const rechecked = await harness.coordinator.ensureDeploy(DEPLOY_SUBJECT);

      const operations = harness.store.snapshot(root).repo_operations;
      expect(operations[String(rechecked.operation_id)]).toMatchObject({
        retry_of: tip_id,
        state: 'running'
      });
      expect(operations[tip_id].superseded_by).toBe(rechecked.operation_id);
      expect(harness.deploy.head).toBe(TARGET);
      expect(harness.start).toHaveBeenCalledTimes(2);
    });

    test('preserves one cleanup claim across restarts when another row retries through exit 75', async () => {
      const policy = conditionWaitPolicy();
      const harness = waitHarness({ policy });
      const other = {
        ...DEPLOY_SUBJECT,
        subjects: [{ bead_id: 'UI-2', merged_sha: ADVANCED_HEAD }]
      };
      const original = await settleRun(harness, 75);
      harness.store.promoteMergedExternal(root, {
        bead_id: 'UI-1',
        merge_sha: HEAD,
        head_ref: 'UI-1',
        pr_url: 'https://github.com/o/r/pull/851'
      });
      harness.store.recordCleanupFailure(root, {
        bead_id: 'UI-1',
        step: 'repo_operations',
        reason: 'condition_wait',
        deploy_operation_id: original
      });
      const first_exit = harness.clock.now;
      harness.clock.now += 30 * 60_000;
      const waiting = await settleRun(harness, 75, other);
      const pending = harness.store.claimCoverageResume(root, original, 'UI-1');

      const restarted = waitHarness({ policy });
      restarted.clock.now = first_exit + 60 * 60_000;
      const success = await settleRun(restarted, 0, other);
      const operations = restarted.store.snapshot(root).repo_operations;
      const claim = restarted.store.claimCoverageResume(root, original, 'UI-1');
      const duplicate = waitHarness({ policy }).store.claimCoverageResume(
        root,
        original,
        'UI-1'
      );

      expect(operations[waiting].retry_of).toBe(original);
      expect(operations[success]).toMatchObject({
        retry_of: waiting,
        state: 'succeeded',
        subjects: other.subjects
      });
      expect([pending.ok, claim.ok, duplicate.ok]).toEqual([
        false,
        true,
        false
      ]);
      expect(restarted.start).toHaveBeenCalledOnce();
    });

    test('calls the retry hook when the automatic recheck records its successor', async () => {
      const harness = waitHarness();
      await settleRun(harness, 75);
      harness.clock.now += POLICY.interval_ms;
      const on_retry_recorded = vi.fn();

      await harness.coordinator.ensureDeploy({
        ...DEPLOY_SUBJECT,
        on_retry_recorded
      });

      expect(on_retry_recorded).toHaveBeenCalledTimes(1);
    });

    test('records no recheck successor for an exit 75 after a cancel request', async () => {
      const harness = waitHarness();
      const run = await harness.coordinator.ensureDeploy(DEPLOY_SUBJECT);
      const tip_id = String(run.operation_id);
      const running = harness.store.snapshot(root).repo_operations[tip_id];
      const identity = /** @type {{ pid: number, started_at: number }} */ (
        running.process_identity
      );
      harness.store.requestRepoOperationCancel(root, {
        operation_id: tip_id,
        attempt_id: running.attempt_id,
        repo_id: running.repo_id,
        pid: identity.pid,
        started_at: identity.started_at
      });
      harness.marker.current = { exit_code: 75, signal: null };
      await harness.coordinator.reconcile(root);
      harness.marker.current = null;
      harness.clock.now += POLICY.interval_ms;

      const adopted = await harness.coordinator.ensureDeploy(DEPLOY_SUBJECT);

      expect(adopted).toMatchObject({ operation_id: tip_id, adopted: true });
      expect(successorsOf(harness, tip_id)).toHaveLength(0);
      expect(harness.notify.conditionWaitEntered).not.toHaveBeenCalled();
    });

    test('adopts the tip before the recheck time', async () => {
      const harness = waitHarness();
      const tip_id = await settleRun(harness, 75);
      harness.clock.now += POLICY.interval_ms - 1;

      const adopted = await harness.coordinator.ensureDeploy(DEPLOY_SUBJECT);

      expect(adopted).toMatchObject({ operation_id: tip_id, adopted: true });
      expect(successorsOf(harness, tip_id)).toHaveLength(0);
    });

    test('adopts the tip once the chain deadline passed', async () => {
      const harness = waitHarness();
      const head_id = await settleRun(harness, 75);
      harness.clock.now += POLICY.interval_ms;
      const tip_id = await settleRun(harness, 75);
      harness.clock.now += POLICY.deadline_ms;

      const adopted = await harness.coordinator.ensureDeploy(DEPLOY_SUBJECT);

      expect(tip_id).not.toBe(head_id);
      expect(adopted).toMatchObject({ operation_id: tip_id, adopted: true });
      expect(successorsOf(harness, tip_id)).toHaveLength(0);
    });

    test('adopts a tip that failed otherwise however long ago', async () => {
      const harness = waitHarness();
      const failed_id = await seedFailedDeploy(harness);
      harness.clock.now += POLICY.interval_ms;

      const adopted = await harness.coordinator.ensureDeploy(DEPLOY_SUBJECT);

      expect(adopted).toMatchObject({ operation_id: failed_id, adopted: true });
      expect(successorsOf(harness, failed_id)).toHaveLength(0);
    });

    test('records a person retry successor past the deadline', async () => {
      const harness = waitHarness();
      const tip_id = await settleRun(harness, 75);
      harness.clock.now += POLICY.deadline_ms;

      const retried = await harness.coordinator.ensureDeploy({
        ...DEPLOY_SUBJECT,
        retry_authorized: true
      });

      expect(
        harness.store.snapshot(root).repo_operations[
          String(retried.operation_id)
        ].retry_of
      ).toBe(tip_id);
    });

    test('records one successor when a tick and a click meet the same tip', async () => {
      const harness = waitHarness();
      const tip_id = await settleRun(harness, 75);
      harness.clock.now += POLICY.interval_ms;

      const [tick, click] = await Promise.all([
        harness.coordinator.ensureDeploy(DEPLOY_SUBJECT),
        harness.coordinator.ensureDeploy({
          ...DEPLOY_SUBJECT,
          retry_authorized: true
        })
      ]);

      expect(successorsOf(harness, tip_id)).toHaveLength(1);
      expect(tick.operation_id).toBe(click.operation_id);
      expect(harness.start).toHaveBeenCalledTimes(2);
    });

    test('keeps the recheck time of a condition_wait tip across a restart', async () => {
      const harness = waitHarness();
      const tip_id = await settleRun(harness, 75);
      const finished_at = Number(
        harness.store.snapshot(root).repo_operations[tip_id].finished_at
      );
      const restarted = waitHarness();
      restarted.clock.now = finished_at + POLICY.interval_ms - 1;

      const early = await restarted.coordinator.ensureDeploy(DEPLOY_SUBJECT);
      restarted.clock.now = finished_at + POLICY.interval_ms;
      const due = await restarted.coordinator.ensureDeploy(DEPLOY_SUBJECT);

      expect(early).toMatchObject({ operation_id: tip_id, adopted: true });
      expect(
        restarted.store.snapshot(root).repo_operations[String(due.operation_id)]
          .retry_of
      ).toBe(tip_id);
    });

    test('writes the history line once per condition-wait chain', async () => {
      const timeline = createBeadTimeline({ workspace_root: root });
      const harness = waitHarness({ timeline });
      await settleRun(harness, 75);
      harness.clock.now += POLICY.interval_ms;

      await settleRun(harness, 75);

      const lines = timeline
        .readTimeline('UI-1')
        .filter(
          (/** @type {any} */ event) =>
            event.kind === 'operation_failed' ||
            event.kind === 'operation_recovery'
        );
      expect(lines.map((/** @type {any} */ event) => event.kind)).toEqual([
        'operation_failed',
        'operation_recovery'
      ]);
      expect(lines[0].summary).toMatch(/^배포 조건 대기 — 배포 스크립트가/);
      expect(lines[0].code).toBe('condition_wait');
    });

    test('pushes one wait notification at the first exit 75 of a chain', async () => {
      const harness = waitHarness();

      await settleRun(harness, 75);

      expect(harness.notify.conditionWaitEntered).toHaveBeenCalledOnce();
      expect(harness.notify.conditionWaitEntered).toHaveBeenCalledWith(
        expect.objectContaining({
          bead_id: 'UI-1',
          release: expect.stringMatching(/^다음 자동 재확인 \d\d:\d\d · 기한 /)
        })
      );
      expect(harness.notify.needsHuman).not.toHaveBeenCalled();
    });

    test('pushes no wait notification for a repeat exit 75 in the chain', async () => {
      const harness = waitHarness();
      await settleRun(harness, 75);
      harness.clock.now += POLICY.interval_ms;

      await settleRun(harness, 75);
      await harness.coordinator.reconcile(root);

      expect(harness.notify.conditionWaitEntered).toHaveBeenCalledOnce();
    });

    test('pushes the wait notification once across a restart', async () => {
      const harness = waitHarness();
      await settleRun(harness, 75);
      const restarted = waitHarness();

      await restarted.coordinator.reconcile(root);

      expect(restarted.notify.conditionWaitEntered).not.toHaveBeenCalled();
    });

    test('pushes no wait notification under a pin without the wait', async () => {
      const harness = waitHarness({ policy: null });

      await settleRun(harness, 75);
      await harness.coordinator.reconcile(root);

      expect(harness.notify.conditionWaitEntered).not.toHaveBeenCalled();
    });

    test('posts one wait comment at the first exit 75 of a chain', async () => {
      const harness = waitHarness();

      await settleRun(harness, 75);

      expect(harness.comment).toHaveBeenCalledOnce();
      expect(harness.comment.mock.calls[0][0]).toBe('UI-1');
      expect(harness.comment.mock.calls[0][1]).toMatch(/^배포 조건 대기/);
    });

    test('posts no wait comment for a repeat exit 75 in the chain', async () => {
      const harness = waitHarness();
      await settleRun(harness, 75);
      harness.clock.now += POLICY.interval_ms;

      await settleRun(harness, 75);
      await harness.coordinator.reconcile(root);

      expect(harness.comment).toHaveBeenCalledOnce();
    });

    test('posts the wait comment once across a restart', async () => {
      const harness = waitHarness();
      await settleRun(harness, 75);
      const restarted = waitHarness();

      await restarted.coordinator.reconcile(root);

      expect(restarted.comment).not.toHaveBeenCalled();
    });

    test('keeps the chain head deadline and leaves no second wait record for a recheck pinned to the waiting tip target', async () => {
      const harness = waitHarness();
      const head_id = await settleRun(harness, 75);
      const head_finished_at = Number(
        harness.store.snapshot(root).repo_operations[head_id].finished_at
      );
      harness.clock.now += POLICY.interval_ms;

      const tip_id = await settleRun(harness, 75, DEPLOY_SUBJECT);

      const operations = harness.store.snapshot(root).repo_operations;
      expect(operations[tip_id]).toMatchObject({
        retry_of: head_id,
        target_sha: TARGET
      });
      expect(
        conditionWaitSchedule(operations, tip_id, POLICY)?.deadline_at
      ).toBe(head_finished_at + POLICY.deadline_ms);
      expect(harness.notify.conditionWaitEntered).toHaveBeenCalledOnce();
      expect(harness.comment).toHaveBeenCalledOnce();
    });

    test('records the script exit time of a condition wait settled late', async () => {
      const harness = waitHarness();
      const run = await harness.coordinator.ensureDeploy(DEPLOY_SUBJECT);
      const exited_at = harness.clock.now - 5_000;
      harness.marker.current = {
        exit_code: 75,
        signal: null,
        finished_at: exited_at
      };

      await harness.coordinator.reconcile(root);

      const operations = harness.store.snapshot(root).repo_operations;
      const tip_id = String(run.operation_id);
      expect(operations[tip_id].finished_at).toBe(exited_at);
      expect(conditionWaitSchedule(operations, tip_id, POLICY)).toMatchObject({
        next_at: exited_at + POLICY.interval_ms,
        deadline_at: exited_at + POLICY.deadline_ms
      });
    });
  });

  describe('check that never got a seat (UI-eliy)', () => {
    /**
     * Write what the common runner left about the test step of one check.
     *
     * @param {ReturnType<typeof retryHarness>['store']} store
     * @param {string} id
     * @param {Record<string, unknown>} [record]
     */
    function leaveRecord(store, id, record = {}) {
      vi.stubEnv('HOME', root);
      const runs = path.join(
        root,
        '.local/state/verification-resources/v1/runs'
      );
      fs.mkdirSync(runs, { recursive: true, mode: 0o700 });
      const { attempt_id, target_sha } =
        store.snapshot(root).repo_operations[id];
      const workspace = path.basename(root);
      const run_id = attempt_id + '/test';
      const name = crypto
        .createHash('sha256')
        .update(workspace + '\n' + run_id)
        .digest('hex');
      fs.writeFileSync(
        path.join(runs, name + '.json'),
        JSON.stringify({
          version: 1,
          at_ms: Date.now(),
          workspace,
          run_id,
          target_sha,
          state: 'finished',
          not_run: true,
          expired_by: 'seat_limit',
          ...record
        }),
        { mode: 0o600 }
      );
    }

    /**
     * Install a common runner that answers its capabilities with this.
     *
     * @param {string} reply
     */
    function installHost(reply) {
      const bin = path.join(root, 'bin');
      fs.mkdirSync(bin, { recursive: true });
      fs.writeFileSync(
        path.join(bin, 'verification-resources'),
        `#!/bin/sh\n[ "$1" = capabilities ] || exit 2\n${reply}\n`,
        { mode: 0o755 }
      );
    }

    /** @param {string[]} features */
    function offers(...features) {
      return `echo '${JSON.stringify({
        queue_version: 1,
        features: ['submit', 'status', 'cancel', 'result', ...features]
      })}'`;
    }

    beforeEach(() => {
      installHost(offers('seat-wait-v1'));
    });

    /**
     * Let the wait of a new cleanup verify end without a seat.
     *
     * @param {ReturnType<typeof retryHarness>} harness
     * @param {any} [candidate]
     */
    async function holdVerify(harness, candidate = cleanupVerifyCandidate()) {
      const run = await harness.coordinator.ensureVerify(candidate);
      const id = String(run.operation_id);
      leaveRecord(harness.store, id);
      harness.marker.current = {
        exit_code: 124,
        raw_exit_code: 124,
        signal: null,
        finished_at: 20
      };
      await harness.coordinator.reconcile(root);
      harness.marker.current = null;
      harness.start.mockClear();
      return id;
    }

    function notifier() {
      return { needsHuman: vi.fn(async () => {}) };
    }

    test.each(['total', 'progress'])(
      'holds a verify whose wait for a seat ended without spending its retry (%s limit)',
      async (mode) => {
        const harness = retryHarness({ progress: mode === 'progress' });

        const id = await holdVerify(harness);
        await harness.coordinator.reconcile(root);

        expect(harness.coordinator.observe(id)).toMatchObject({
          state: 'cancelled',
          cancellation_reason: 'seat_wait_expired',
          exit_code: 124,
          failure: null,
          retry: null
        });
        expect(harness.start).not.toHaveBeenCalled();
      }
    );

    test('holds a verify whose settings recheck finds that it never got a seat', async () => {
      const { coordinator, store } = retryHarness({ progress: true });
      const run = await coordinator.ensureVerify(cleanupVerifyCandidate());
      const id = String(run.operation_id);
      const { started_at, target_sha, log_path, process_identity } =
        store.snapshot(root).repo_operations[id];
      const restored = retryHarness({ progress: true });
      restored.launches.set(id, {
        ...process_identity,
        pid: 2,
        pgid: 2,
        started_at,
        target_sha,
        log_path
      });
      restored.store.startRepoOperation(root, {
        operation_id: id,
        attempt_id: store.snapshot(root).repo_operations[id].attempt_id,
        process_identity: {
          pid: 2,
          pgid: 2,
          started_at: Number(started_at)
        },
        log_path: String(log_path)
      });
      leaveRecord(restored.store, id);
      restored.marker.current = {
        exit_code: 124,
        raw_exit_code: 124,
        signal: null
      };

      const result = await restored.coordinator.removeOperation({
        ...selection(restored.store, id),
        action: 'recheck'
      });

      expect(result).toEqual({ ok: true, applied: true });
      expect(restored.coordinator.observe(id)).toMatchObject({
        state: 'cancelled',
        cancellation_reason: 'seat_wait_expired'
      });
    });

    test('keeps the hold and its one notice across a restart', async () => {
      const notify = notifier();
      const id = await holdVerify(retryHarness({ notify }));

      const restored = retryHarness({ notify });
      await restored.coordinator.reconcile(root);
      await restored.coordinator.reconcile(root);

      expect(restored.coordinator.observe(id)).toMatchObject({
        state: 'cancelled',
        cancellation_reason: 'seat_wait_expired'
      });
      expect(notify.needsHuman).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          bead_id: 'UI-1',
          reason: `seat_wait_expired:${id}`
        })
      );
    });

    test('sends the notice of a hold that a crash left unannounced', async () => {
      const id = await holdVerify(retryHarness());
      const notify = notifier();

      await retryHarness({ notify }).coordinator.reconcile(root);

      expect(notify.needsHuman).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ reason: `seat_wait_expired:${id}` })
      );
    });

    test('names the hold in the receipt its waiters read', async () => {
      const { coordinator, ...harness } = retryHarness();
      const id = await holdVerify({ coordinator, ...harness });

      const receipt = await coordinator.waitForTerminal(id, {
        head_sha: HEAD
      });

      expect(receipt).toMatchObject({
        ok: false,
        state: 'failed',
        reason: 'seat_wait_expired'
      });
    });

    test.each([
      ['cleanup', { retry_authorized: true }],
      ['merge', { retry_requested_at: 21 }]
    ])(
      'submits a held %s verify again on the retry of a person with its own retry unspent',
      async (kind, click) => {
        const harness = retryHarness();
        const candidate =
          kind === 'cleanup' ? cleanupVerifyCandidate : verifyCandidate;
        const id = await holdVerify(harness, candidate());

        const again = await harness.coordinator.ensureVerify(candidate(click));

        expect(harness.start).toHaveBeenCalledTimes(1);
        expect(
          harness.coordinator.observe(String(again.operation_id))
        ).toMatchObject({
          state: 'running',
          retry_of: id,
          retry: null,
          resubmit_id: expect.any(String)
        });
        expect(harness.coordinator.observe(id)).toMatchObject({
          state: 'cancelled',
          superseded_by: again.operation_id
        });
      }
    );

    test('gives one answer for one click however often the base moves', async () => {
      const harness = retryHarness();
      await holdVerify(harness, verifyCandidate());
      const answer = async (/** @type {object} */ options) => {
        const { operation_id } = await harness.coordinator.ensureVerify(
          verifyCandidate(options)
        );
        return harness.coordinator.observe(String(operation_id));
      };

      const moved = await answer({ base_sha: TARGET, retry_requested_at: 21 });
      const again = await answer({ base_sha: FINAL, retry_requested_at: 21 });

      expect(moved?.resubmit_id).toEqual(expect.any(String));
      expect(again).toMatchObject({
        effective_base_sha: FINAL,
        resubmit_id: moved?.resubmit_id
      });
    });

    test('gives another click on a held verify another answer', async () => {
      /** @param {number} retry_requested_at */
      async function answer(retry_requested_at) {
        const harness = retryHarness();
        await holdVerify(harness, verifyCandidate());
        const { operation_id } = await harness.coordinator.ensureVerify(
          verifyCandidate({ retry_requested_at })
        );
        fs.rmSync(path.join(root, 'queue.json'));
        return harness.coordinator.observe(String(operation_id))?.resubmit_id;
      }

      const answers = [await answer(21), await answer(21), await answer(22)];

      expect(answers[1]).toBe(answers[0]);
      expect(answers[2]).not.toBe(answers[0]);
    });

    test.each([
      ['no click', {}],
      ['a click from before the hold', { retry_requested_at: 19 }],
      ['an automatic retry', { retry_requested_at: 21, automatic_retry: true }],
      [
        'a click on another head',
        { retry_requested_at: 21, head_sha: APPROVED }
      ],
      ['a click on another issue', { retry_requested_at: 21, bead_id: 'UI-2' }]
    ])(
      'leaves a held verify closed when the base moved with %s',
      async (_name, options) => {
        const harness = retryHarness();
        await holdVerify(harness, verifyCandidate());

        const moved = await harness.coordinator.ensureVerify(
          verifyCandidate({ base_sha: TARGET, ...options })
        );

        const operation = harness.coordinator.observe(
          String(moved.operation_id)
        );
        expect(operation).toMatchObject({ effective_base_sha: TARGET });
        expect(operation).not.toHaveProperty('resubmit_id');
      }
    );

    test('gives a click after a real failure no answer to the hold before it', async () => {
      const harness = retryHarness();
      await holdVerify(harness, verifyCandidate());
      const answered = await harness.coordinator.ensureVerify(
        verifyCandidate({ base_sha: TARGET, retry_requested_at: 21 })
      );
      harness.store.settleRepoOperation(root, {
        operation_id: String(answered.operation_id),
        attempt_id: String(
          harness.coordinator.observe(String(answered.operation_id))?.attempt_id
        ),
        exit_code: 1,
        signal: null,
        failure: {
          code: 'script_failed',
          fingerprint: 'red',
          detail: '',
          interrupted: false
        },
        finished_at: 30
      });

      const next = await harness.coordinator.ensureVerify(
        verifyCandidate({ base_sha: FINAL, retry_requested_at: 31 })
      );

      expect(
        harness.coordinator.observe(String(next.operation_id))
      ).not.toHaveProperty('resubmit_id');
    });

    test('submits a held verify again on a forced run', async () => {
      const harness = retryHarness();
      const id = await holdVerify(harness, verifyCandidate());

      const again = await harness.coordinator.forceRun({
        operation_id: id,
        request_id: 'forced-1'
      });

      expect(again).toMatchObject({ ok: true, state: 'started' });
      expect(harness.start).toHaveBeenCalledTimes(1);
      expect(
        harness.coordinator.observe(String(Reflect.get(again, 'operation_id')))
      ).toMatchObject({
        state: 'running',
        retry_of: id,
        retry: null,
        resubmit_id: expect.any(String)
      });
    });

    test.each([
      ['pre_merge', '⋯ 강제 조작의 [지금 다시 실행]'],
      ['post_merge', '[정리 재시도]']
    ])(
      'names the control that runs a held %s verify again',
      async (stage, next_action) => {
        const notify = notifier();

        await holdVerify(
          retryHarness({ notify }),
          stage === 'pre_merge' ? verifyCandidate() : cleanupVerifyCandidate()
        );

        expect(notify.needsHuman).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ next_action })
        );
      }
    );

    test.each([
      [
        'an automatic cleanup',
        { retry_authorized: true, automatic_retry: true }
      ],
      ['a repeated cleanup', {}],
      ['a click from before the hold', { retry_requested_at: 19 }]
    ])('leaves a held verify closed to %s', async (_name, options) => {
      const harness = retryHarness();
      const id = await holdVerify(harness);

      const again = await harness.coordinator.ensureVerify(
        cleanupVerifyCandidate(options)
      );

      expect(again.operation_id).toBe(id);
      expect(harness.start).not.toHaveBeenCalled();
    });

    test.each([
      ['on the same base', BASE, 0],
      ['after the base moved', TARGET, 1]
    ])(
      'leaves a held verify closed to an automatic reverify %s',
      async (_name, base_sha, starts) => {
        const harness = retryHarness();
        const id = await holdVerify(harness, verifyCandidate());
        const file = path.join(root, 'queue.json');
        const queue = JSON.parse(fs.readFileSync(file, 'utf8'));
        queue.merge_queue = [
          {
            bead_id: 'UI-1',
            authority: {
              id: 'reverify',
              source: 'auto_reverify',
              granted_at: 21,
              requested_head_sha: HEAD,
              target_base: 'main',
              reverify: {
                pr_url: 'https://github.com/o/r/pull/1',
                head_sha: HEAD,
                operation_id: id,
                script_path: 'repo-ops/script/verify',
                script_blob_sha: '5'.repeat(40),
                comparisons: ['base-verify']
              }
            }
          }
        ];
        fs.writeFileSync(file, JSON.stringify(queue));
        const restored = retryHarness();
        expect(
          restored.store.snapshot(root).merge_queue[0]?.authority?.reverify
        ).toBeTruthy();

        const again = await restored.coordinator.ensureVerify(
          verifyCandidate({ base_sha, retry_requested_at: 21 })
        );

        expect(restored.start).toHaveBeenCalledTimes(starts);
        expect(
          restored.coordinator.observe(String(again.operation_id))
        ).not.toHaveProperty('resubmit_id');
      }
    );

    test.each([
      ['no record', null],
      ['a record of a started check', { not_run: undefined }],
      ['a record of an earlier run', { at_ms: 1 }],
      ['a record without a time', { at_ms: undefined }],
      ['a record of another commit', { target_sha: APPROVED }]
    ])('settles an exit 124 with %s as a timeout', async (_name, record) => {
      const harness = retryHarness();
      const run = await harness.coordinator.ensureVerify(
        cleanupVerifyCandidate()
      );
      const id = String(run.operation_id);
      if (record) {
        leaveRecord(harness.store, id, record);
      }
      harness.marker.current = {
        exit_code: 124,
        raw_exit_code: 124,
        signal: null,
        started_at: 2
      };

      await harness.coordinator.reconcile(root);

      expect(harness.coordinator.observe(id)).toMatchObject({
        state: 'retry_pending',
        retry: { first_failure: { code: 'timeout' }, outcome: 'pending' }
      });
    });

    test.each([
      ['does not offer the hold', offers('run')],
      ['does not answer', 'exit 1']
    ])(
      'settles a record of a check that never ran as a timeout when the runner %s',
      async (_name, reply) => {
        installHost(reply);
        const harness = retryHarness();
        const run = await harness.coordinator.ensureVerify(
          cleanupVerifyCandidate()
        );
        const id = String(run.operation_id);
        leaveRecord(harness.store, id);
        harness.marker.current = {
          exit_code: 124,
          raw_exit_code: 124,
          signal: null,
          started_at: 2
        };

        await harness.coordinator.reconcile(root);

        expect(harness.coordinator.observe(id)).toMatchObject({
          state: 'retry_pending',
          retry: { first_failure: { code: 'timeout' } }
        });
      }
    );

    test('settles a script that its silence limit killed as a timeout', async () => {
      const harness = retryHarness();
      const run = await harness.coordinator.ensureVerify(
        cleanupVerifyCandidate()
      );
      const id = String(run.operation_id);
      leaveRecord(harness.store, id, { expired_by: undefined });
      harness.marker.current = /** @type {any} */ ({
        exit_code: 124,
        raw_exit_code: null,
        signal: 'SIGTERM',
        timed_out: true
      });

      await harness.coordinator.reconcile(root);

      expect(harness.coordinator.observe(id)).toMatchObject({
        state: 'retry_pending',
        retry: { first_failure: { code: 'timeout' } }
      });
    });
  });
});

describe('base-only verify candidate (UI-ty6k §3 결정 2)', () => {
  function baseOnlyHarness() {
    const verifyCheckout = {
      materialize: vi.fn(async () => ({
        ok: true,
        path: root,
        tree_sha: TREE
      })),
      verify: vi.fn(async () => ({ ok: true })),
      cleanup: vi.fn(async () => {})
    };
    const { store, coordinator } = coordinatorFor({
      gitRun: gitForVerify({ verify: true }),
      resolveBase: async () => ({
        ok: true,
        base: 'main',
        base_oid: BASE,
        remote: 'origin'
      }),
      verifyCheckout
    });
    return { store, coordinator, verifyCheckout };
  }

  /** @param {object} [overrides] */
  function baseOnlyCandidate(overrides = {}) {
    return verifyCandidate({
      head_sha: BASE,
      final_sha: BASE,
      base_only: true,
      ...overrides
    });
  }

  test('offers the terminal manual verification failure to conversation settings once', async () => {
    const launchForRepoOperation = vi.fn(async () => ({ launched: false }));
    const { coordinator } = coordinatorFor({
      gitRun: gitForVerify({ verify: true }),
      resolveBase: async () => ({
        ok: true,
        base: 'main',
        base_oid: BASE,
        remote: 'origin'
      }),
      verifyCheckout: {
        materialize: async () => ({ ok: true, path: root, tree_sha: TREE }),
        cleanup: async () => {}
      },
      transition: {
        materialize: async () => ({ ok: false }),
        reclaim: () => {}
      },
      failureConversation: { launchForRepoOperation }
    });

    const result = await coordinator.requestManualVerify('fail');
    await coordinator.reconcile(root);

    expect(launchForRepoOperation.mock.calls).toEqual([
      [{ workspace: root, repo: root, operation_id: result.operation_id }]
    ]);
  });

  test('deduplicates a manual base check independently of automatic verification', async () => {
    const { store, coordinator, verifyCheckout } = baseOnlyHarness();
    store.setRepoOpsOptOut(root, {
      expected_revision: store.snapshot(root).revision,
      kind: 'verify',
      opted_out: true
    });

    const result = await coordinator.requestManualVerify('request');
    const repeated = await coordinator.requestManualVerify('request');
    const automatic = await coordinator.ensureVerify(baseOnlyCandidate());

    expect(result.ok).toBe(true);
    expect(repeated.operation_id).toBe(result.operation_id);
    expect(automatic).toMatchObject({ opted_out: true });
    expect(verifyCheckout.materialize).toHaveBeenCalledTimes(1);
    expect(
      store.snapshot(root).repo_operations[String(result.operation_id)]
    ).toMatchObject({
      kind: 'verify',
      source: 'manual',
      target: 'base_only',
      target_sha: BASE,
      state: 'running'
    });
  });

  test('재시작한 Worker가 요청 이름만으로 그 검증을 찾는다', async () => {
    const { store, coordinator } = baseOnlyHarness();

    await coordinator.requestManualVerify('fix-wait-first-1000');

    expect(
      store.snapshot(root).repo_operations[
        manualVerifyOperationId(root, 'fix-wait-first-1000')
      ]
    ).toMatchObject({ kind: 'verify', source: 'manual', target: 'base_only' });
  });

  test('checks out the base alone without squashing a PR head', async () => {
    const { coordinator, verifyCheckout } = baseOnlyHarness();

    const result = await coordinator.ensureVerify(baseOnlyCandidate());

    expect(result.ok).toBe(true);
    expect(verifyCheckout.materialize).toHaveBeenCalledWith(
      expect.objectContaining({
        base_sha: BASE,
        head_sha: BASE,
        final_sha: BASE
      })
    );
  });

  test('marks the base-only verify record in the operation ledger', async () => {
    const { store, coordinator } = baseOnlyHarness();

    const result = await coordinator.ensureVerify(baseOnlyCandidate());

    expect(
      store.snapshot(root).repo_operations[String(result.operation_id)]
    ).toMatchObject({
      kind: 'verify',
      target: 'base_only',
      verify_head_shas: [BASE]
    });
  });

  test('gives a base-only verify an id apart from the same tree as a candidate', async () => {
    const { coordinator } = baseOnlyHarness();

    const base_only = await coordinator.ensureVerify(baseOnlyCandidate());
    const candidate = await coordinator.ensureVerify(
      verifyCandidate({ head_sha: BASE, final_sha: BASE })
    );

    expect(base_only.operation_id).not.toBe(candidate.operation_id);
  });

  test('refuses a base-only candidate that carries a PR head', async () => {
    const { coordinator, verifyCheckout } = baseOnlyHarness();

    const result = await coordinator.ensureVerify(
      baseOnlyCandidate({ head_sha: HEAD })
    );

    expect(result).toEqual({ ok: false, code: 'verify_candidate_mismatch' });
    expect(verifyCheckout.materialize).not.toHaveBeenCalled();
  });
});

describe('running repo operation cancel', () => {
  const IDENTITY = { pid: 4242, pgid: 4242, started_at: 77 };

  /**
   * One running operation whose supervisor advertises cancel. `state` is the
   * runner's view of the files and the supervisor, edited between passes.
   *
   * @param {{ kind?: 'verify'|'deploy' }} [options]
   */
  function cancelHarness(options = {}) {
    const kind = options.kind ?? 'verify';
    const log_path = path.join(root, 'operation.log');
    fs.writeFileSync(log_path, 'running\n');
    const state = {
      /** @type {Record<string, unknown>|null} */
      marker: null,
      launch: {
        pid: IDENTITY.pid,
        pgid: IDENTITY.pgid,
        started_at: 1000,
        log_path,
        target_sha: TARGET,
        script_identity:
          /** @type {{ pid: number, pgid: number, started_at: number }|null} */ (
            null
          ),
        cancel: true
      },
      probe: 'owned'
    };
    const runner = {
      start: vi.fn(() => ({ ok: false, code: 'unexpected_start' })),
      readMarker: () => state.marker,
      readLaunchMarker: () => state.launch,
      cancel: vi.fn(() => ({ ok: true, state: 'owned' })),
      processController: { probe: () => ({ state: state.probe }) }
    };
    const verifyCheckout = {
      cleanup: vi.fn(async () => {}),
      verify: async () => ({ ok: true })
    };
    const options_for_store = {
      runner,
      gitRun: gitForTargetPolicy({
        config: kind === 'verify' ? VERIFY_CONFIG : CONFIG
      }),
      verifyCheckout,
      deployLock: async () => ({ ok: true, release: async () => {} })
    };
    const harness = coordinatorFor(options_for_store);
    harness.store.ensureRepoOperation(root, {
      operation_id: 'op-1',
      repo_id: root,
      kind,
      subjects: [{ bead_id: 'UI-source', merged_sha: TARGET }],
      effective_base_sha: TARGET,
      target_base: 'main',
      target_sha: TARGET,
      script_path: `repo-ops/script/${kind}`,
      script_mode: '100755',
      script_blob_sha: 'd'.repeat(40),
      ...(kind === 'verify'
        ? { verify_head_sha: TARGET, deploy_worktree: root }
        : {})
    });
    const attempt_id =
      harness.store.snapshot(root).repo_operations['op-1'].attempt_id;
    harness.store.startRepoOperation(root, {
      operation_id: 'op-1',
      attempt_id,
      process_identity: IDENTITY,
      log_path
    });
    /** @param {Record<string, unknown>} [patch] */
    const request = (patch = {}) =>
      harness.coordinator.cancelRunning({
        operation_id: 'op-1',
        attempt_id,
        repo_id: root,
        started_at: IDENTITY.started_at,
        pid: IDENTITY.pid,
        confirmed: true,
        ...patch
      });
    const operation = () =>
      harness.store.snapshot(root).repo_operations['op-1'];
    return {
      ...harness,
      runner,
      state,
      verifyCheckout,
      attempt_id,
      request,
      operation,
      options_for_store
    };
  }

  /** @param {Record<string, unknown>} [patch] */
  function exitMarker(patch = {}) {
    return {
      exit_code: null,
      raw_exit_code: null,
      signal: 'SIGTERM',
      timed_out: false,
      cleanup_unconfirmed: false,
      cancelled: true,
      target_sha: TARGET,
      started_at: 1000,
      finished_at: 1001,
      ...patch
    };
  }

  test.each([
    'legacy',
    'metadata',
    'claimed',
    'unregistered',
    'consumed',
    'timeout',
    'interrupted',
    'missing'
  ])('기존 대기 취소에서 빠진 행을 한 번 판정한다 · %s', async (scenario) => {
    const h = cancelHarness();
    const operation_id = 'op-1';
    const first = h.operation();
    const queued = ['legacy', 'metadata', 'claimed', 'unregistered'].includes(
      scenario
    );
    const timeout = scenario === 'timeout';
    if (queued) {
      const queue = h.store.snapshot(root);
      const prior = queue.repo_operations[operation_id];
      const empty = coordinatorFor({ runner: h.runner });
      const input = {
        operation_id: 'waiting',
        repo_id: root,
        kind: /** @type {const} */ ('verify'),
        subjects: prior.subjects,
        effective_base_sha: TARGET,
        target_base: 'main',
        target_sha: TARGET,
        script_mode: '100755',
        script_blob_sha: 'd'.repeat(40),
        verify_head_sha: TARGET,
        target_tree: TREE,
        deploy_worktree: root,
        ...(scenario === 'claimed' ? { verify_wait_timeout_ms: 123 } : {})
      };
      const op = empty.store.ensureRepoOperation(root, input).queue
        .repo_operations.waiting;
      if (scenario === 'claimed') {
        empty.store.claimRepoOperationLaunch(root, {
          operation_id: 'waiting',
          attempt_id: op.attempt_id
        });
      }
      const recorded = structuredClone(empty.store.snapshot(root));
      if (scenario === 'unregistered') {
        delete recorded.repo_operations.waiting.verify_wait_attempt_id;
      }
      if (scenario === 'metadata') {
        recorded.repo_operations.waiting.retry = {
          first_failure: null,
          first_fingerprint: null,
          first_failed_at: null,
          consumed_key: null,
          absorbed: null,
          outcome: 'not_applicable',
          blocked_reason: null
        };
      }
      fs.writeFileSync(path.join(root, 'queue.json'), JSON.stringify(recorded));
    } else {
      h.store.deferRepoOperationRetry(root, {
        operation_id,
        attempt_id: first.attempt_id,
        exit_code: timeout ? 124 : null,
        signal: timeout ? null : 'SIGTERM',
        failure: {
          code: timeout ? 'timeout' : 'interrupted',
          detail: 'first',
          fingerprint: 'abc',
          interrupted: !timeout
        }
      });
      if (scenario === 'consumed') {
        h.store.consumeRepoOperationRetry(root, {
          operation_id,
          attempt_id: first.attempt_id,
          consumed_key: [first.attempt_id, TARGET, 'test']
        });
      }
      if (scenario !== 'missing') {
        h.state.marker = exitMarker({
          cancelled: false,
          ...(timeout ? { exit_code: 124, signal: null, timed_out: true } : {})
        });
      }
    }
    const runner = queued
      ? { ...h.runner, readLaunchMarker: () => null, readMarker: () => null }
      : h.runner;
    const { coordinator, store } = coordinatorFor({
      ...h.options_for_store,
      runner
    });
    const id = queued ? 'waiting' : operation_id;
    const before = store.snapshot(root);
    const input = selection(store, id);
    expect(
      coordinator
        .cancellationTargets(before)
        .some((item) => item.operation_id === id)
    ).toBe(false);

    const review = await coordinator.removeOperation({
      ...input,
      action: 'recheck'
    });
    const after_review = store.snapshot(root);
    const result = await coordinator.removeOperation({
      ...input,
      action: 'cancel_wait',
      confirmed: true,
      bead_ids: ['UI-source']
    });

    expect(after_review).toEqual(before);
    if (['claimed', 'unregistered', 'consumed', 'missing'].includes(scenario)) {
      expect(review).toMatchObject({ ok: false, code: expect.any(String) });
      expect(result.ok).toBe(false);
      expect(store.snapshot(root)).toEqual(before);
    } else {
      expect(review).toMatchObject({ ok: true, bead_ids: ['UI-source'] });
      expect(result.ok).toBe(true);
      expect(coordinator.observe(id)).toMatchObject({
        state: 'cancelled',
        retry: before.repo_operations[id].retry
      });
    }
    expect(runner.start).not.toHaveBeenCalled();
  });

  test('signals the owned supervisor and records the request on the running record', async () => {
    const h = cancelHarness();

    const result = await h.request();

    expect(result).toEqual({ ok: true, operation_id: 'op-1' });
    expect(h.runner.cancel).toHaveBeenCalledExactlyOnceWith(IDENTITY);
    expect(h.operation()).toMatchObject({
      state: 'running',
      cancel_request: { pid: IDENTITY.pid, started_at: IDENTITY.started_at }
    });
  });

  test('refuses a request without explicit confirmation', async () => {
    const h = cancelHarness();

    const result = await h.request({ confirmed: false });

    expect(result).toEqual({
      ok: false,
      code: 'repo_operation_cancel_unconfirmed'
    });
    expect(h.runner.cancel).not.toHaveBeenCalled();
  });

  test('refuses a request from a screen that saw an earlier invocation', async () => {
    const h = cancelHarness();

    const result = await h.request({ started_at: IDENTITY.started_at - 1 });

    expect(result).toEqual({ ok: false, code: 'repo_operation_cancel_stale' });
    expect(h.operation().cancel_request).toBeUndefined();
  });

  test('refuses a request aimed at another process started in the same second', async () => {
    const h = cancelHarness();

    const result = await h.request({ pid: IDENTITY.pid + 1 });

    expect(result).toEqual({ ok: false, code: 'repo_operation_cancel_stale' });
    expect(h.runner.cancel).not.toHaveBeenCalled();
  });

  test('refuses a supervisor that does not advertise cancel', async () => {
    const h = cancelHarness();
    h.state.launch = { ...h.state.launch, cancel: false };

    const result = await h.request();

    expect(result).toEqual({
      ok: false,
      code: 'repo_operation_cancel_unsupported'
    });
    expect(h.runner.cancel).not.toHaveBeenCalled();
  });

  test('refuses cancel once the script already exited', async () => {
    const h = cancelHarness();
    h.state.marker = exitMarker({
      exit_code: 0,
      signal: null,
      cancelled: false
    });

    const result = await h.request();

    expect(result).toEqual({ ok: false, code: 'repo_operation_finishing' });
    expect(h.operation().cancel_request).toBeUndefined();
  });

  test('answers a duplicate request without replacing the first one', async () => {
    const h = cancelHarness();
    await h.request();
    const first = h.operation().cancel_request;

    const again = await h.request();

    expect(again).toEqual({
      ok: true,
      operation_id: 'op-1',
      already_requested: true
    });
    expect(h.operation().cancel_request).toEqual(first);
    expect(h.runner.cancel).toHaveBeenCalledOnce();
  });

  test.each([false, true])(
    '재확인한 검증 실패는 재시작 후에도 다시 실행하거나 수리하지 않는다 · 재시도 사용 %s',
    async (retried) => {
      const h = cancelHarness();
      if (retried) {
        h.store.deferRepoOperationRetry(root, {
          operation_id: 'op-1',
          attempt_id: h.attempt_id,
          exit_code: 1,
          signal: null,
          failure: {
            code: 'script_failed',
            fingerprint: 'original',
            detail: 'first',
            interrupted: false
          }
        });
        h.store.consumeRepoOperationRetry(root, {
          operation_id: 'op-1',
          attempt_id: h.attempt_id,
          consumed_key: [
            h.attempt_id,
            TARGET,
            String(scriptIdentity(h.operation()))
          ]
        });
        const identity = { pid: 4500, pgid: 4500, started_at: Date.now() };
        h.state.launch = { ...h.state.launch, ...identity };
        h.store.startRepoOperation(root, {
          operation_id: 'op-1',
          attempt_id: h.attempt_id,
          process_identity: identity,
          log_path: h.state.launch.log_path
        });
      }
      const original = h.operation().retry;
      h.store.holdRepoOperation(root, {
        operation_id: 'op-1',
        attempt_id: h.attempt_id,
        hold: 'cleanup_unconfirmed',
        reason: 'supervisor_lost'
      });
      h.state.marker = exitMarker({
        cancelled: false,
        exit_code: 2,
        raw_exit_code: 2,
        signal: null,
        started_at: h.state.launch.started_at,
        finished_at: h.state.launch.started_at + 1
      });
      h.state.probe = 'gone';

      const result = await h.coordinator.removeOperation({
        ...selection(h.store, 'op-1'),
        action: 'recheck'
      });
      const settled = h.operation();
      const { coordinator } = coordinatorFor(h.options_for_store);
      await coordinator.reconcile(root);
      await coordinator.reconcile(root);

      expect(result.ok).toBe(true);
      expect(settled).toMatchObject({
        state: 'failed',
        attempt_id: h.attempt_id,
        exit_code: 2,
        failure: { code: 'script_failed' },
        retry: original
          ? {
              outcome: 'consumed',
              consumed_key: original.consumed_key,
              first_failure: original.first_failure,
              first_failed_at: original.first_failed_at
            }
          : { outcome: 'not_applicable', consumed_key: null }
      });
      expect(coordinator.observe('op-1')).toEqual(settled);
      expect(h.runner.start).not.toHaveBeenCalled();
    }
  );

  test.each(['success', 'mismatch'])(
    '생존 검사 중 도착한 배포 종료 기록을 다시 대조한다 · %s',
    async (scenario) => {
      const h = cancelHarness({ kind: 'deploy' });
      h.store.holdRepoOperation(root, {
        operation_id: 'op-1',
        attempt_id: h.attempt_id,
        hold: 'cleanup_unconfirmed',
        reason: 'supervisor_lost'
      });
      h.state.launch.script_identity = { ...IDENTITY };
      h.runner.processController.probe = () => {
        h.state.marker = exitMarker({
          exit_code: 0,
          raw_exit_code: 0,
          signal: null,
          cancelled: false,
          target_sha: scenario === 'success' ? TARGET : HEAD
        });
        return { state: 'gone' };
      };
      const before = h.operation();

      const result = await h.coordinator.removeOperation({
        ...selection(h.store, 'op-1'),
        action: 'recheck'
      });

      if (scenario === 'success') {
        expect(result.ok).toBe(true);
        expect(h.operation().state).toBe('succeeded');
      } else {
        expect(result).toMatchObject({
          ok: false,
          code: 'marker_identity_mismatch'
        });
        expect(h.operation()).toEqual(before);
      }
      expect(h.runner.start).not.toHaveBeenCalled();
    }
  );

  test.each(['interrupted', 'timeout'])(
    '배포 재시도 대기는 서비스 확인 뒤 원래 실패와 시도 이력을 남긴다 · %s',
    async (code) => {
      const h = cancelHarness({ kind: 'deploy' });
      const timeout = code === 'timeout';
      const exit = {
        exit_code: timeout ? 124 : null,
        signal: timeout ? null : 'SIGTERM'
      };
      h.store.deferRepoOperationRetry(root, {
        operation_id: 'op-1',
        attempt_id: h.attempt_id,
        ...exit,
        failure: {
          code,
          detail: 'first failure',
          fingerprint: 'abc',
          interrupted: !timeout
        }
      });
      h.state.marker = exitMarker({
        ...exit,
        cancelled: false,
        timed_out: timeout
      });
      const prior = h.operation();
      const input = selection(h.store, 'op-1');

      const review = await h.coordinator.removeOperation({
        ...input,
        action: 'recheck'
      });
      const hold = h.operation();
      const { coordinator, store } = coordinatorFor(h.options_for_store);
      const result = await coordinator.confirmDeployment({
        ...selection(store, 'op-1'),
        target_sha: TARGET,
        confirmed: true,
        service_checked: true
      });
      await coordinator.reconcile(root);

      expect(review).toMatchObject({ ok: true, applied: true });
      expect(hold).toMatchObject({
        state: 'retry_pending',
        execution_hold: 'deployment_unconfirmed',
        retry: prior.retry
      });
      expect(result.ok).toBe(true);
      expect(coordinator.observe('op-1')).toMatchObject({
        state: 'failed',
        attempt_id: prior.attempt_id,
        log_path: prior.log_path,
        failure: { code, detail: expect.stringContaining('first failure') },
        retry: {
          outcome: 'not_applicable',
          first_failure: prior.retry?.first_failure,
          first_failed_at: prior.retry?.first_failed_at,
          consumed_key: null
        }
      });
      expect(h.runner.start).not.toHaveBeenCalled();
    }
  );

  test.each(['launch', 'marker', 'group', 'missing', 'ended'])(
    '종료 불명은 한 번 재확인하고 이유를 남긴다 · %s',
    async (scenario) => {
      const h = cancelHarness();
      await h.request();
      h.state.marker = exitMarker({ cleanup_unconfirmed: true });
      await h.coordinator.reconcile(root);
      h.state.launch.script_identity = { ...IDENTITY };
      h.state.probe = scenario === 'group' ? 'unknown' : 'gone';
      if (scenario === 'launch') {
        h.state.launch.pid++;
      } else if (scenario === 'marker') {
        h.state.marker.started_at = 500;
      } else if (scenario === 'missing') {
        h.state.marker = null;
      }
      const before = h.operation();

      const result = await h.coordinator.removeOperation({
        ...selection(h.store, 'op-1'),
        action: 'recheck'
      });

      if (scenario === 'ended') {
        expect(result.ok).toBe(true);
        expect(h.operation().state).toBe('cancelled');
      } else {
        expect(result).toMatchObject({
          ok: false,
          code: {
            launch: 'launch_identity_mismatch',
            marker: 'marker_identity_mismatch',
            group: 'group_exit_unconfirmed',
            missing: 'marker_missing'
          }[scenario]
        });
        expect(h.operation()).toEqual(before);
      }
      expect(h.runner.start).not.toHaveBeenCalled();
      expect(h.runner.cancel).toHaveBeenCalledOnce();
    }
  );

  test.each([
    ['target_sha', 'target_unresolved'],
    ['hold_reason', 'execution_unconfirmed']
  ])(
    '배포 보류 재확인 시 %s 누락 사유를 알리고 보류를 유지한다',
    async (missing, code) => {
      const h = cancelHarness({ kind: 'deploy' });
      const queue = structuredClone(h.store.snapshot(root));
      const op = queue.repo_operations['op-1'];
      op.execution_hold = 'deployment_unconfirmed';
      op.target_sha = missing === 'target_sha' ? null : TARGET;
      op.hold_reason = missing === 'hold_reason' ? '' : 'timeout:aligned';
      fs.writeFileSync(path.join(root, 'queue.json'), JSON.stringify(queue));
      const { coordinator, store } = coordinatorFor(h.options_for_store);
      const before = store.snapshot(root);

      const result = await coordinator.removeOperation({
        ...selection(store, 'op-1'),
        action: 'recheck'
      });

      expect(result).toEqual({ ok: false, code });
      expect(store.snapshot(root)).toEqual(before);
      expect(h.runner.start).not.toHaveBeenCalled();
      expect(h.runner.cancel).not.toHaveBeenCalled();
    }
  );

  test('재확인 때 종료가 확인된 배포는 서비스 확인을 기다린다', async () => {
    const h = cancelHarness({ kind: 'deploy' });
    await h.request();
    h.state.marker = exitMarker({ cleanup_unconfirmed: true });
    await h.coordinator.reconcile(root);
    h.state.launch.script_identity = { ...IDENTITY };
    h.state.probe = 'gone';

    const result = await h.coordinator.removeOperation({
      ...selection(h.store, 'op-1'),
      action: 'recheck'
    });

    expect(result.ok).toBe(true);
    expect(h.operation()).toMatchObject({
      state: 'running',
      execution_hold: 'deployment_unconfirmed',
      hold_reason: 'cancelled:aligned'
    });
    expect(h.runner.start).not.toHaveBeenCalled();
  });

  test('records a cancelled verify only after the supervisor marker confirms the end', async () => {
    const h = cancelHarness();
    await h.request();
    await h.coordinator.reconcile(root);
    const before = h.operation().state;

    h.state.marker = exitMarker();
    h.state.probe = 'gone';
    await h.coordinator.reconcile(root);

    expect(before).toBe('running');
    expect(h.operation()).toMatchObject({
      state: 'cancelled',
      cancellation_reason: 'user_request',
      process_identity: null
    });
    expect(h.verifyCheckout.cleanup).toHaveBeenCalledOnce();
  });

  test('keeps the cleanup hold when the cancelled group end is unconfirmed', async () => {
    const h = cancelHarness();
    await h.request();
    h.state.marker = exitMarker({ cleanup_unconfirmed: true });

    await h.coordinator.reconcile(root);

    expect(h.operation()).toMatchObject({
      state: 'running',
      execution_hold: 'cleanup_unconfirmed'
    });
  });

  test('records the cancelled verify once a later pass sees the held group gone', async () => {
    const h = cancelHarness();
    h.state.launch = {
      ...h.state.launch,
      script_identity: { pid: 5151, pgid: 4242, started_at: 78 }
    };
    await h.request();
    h.state.marker = exitMarker({ cleanup_unconfirmed: true });
    await h.coordinator.reconcile(root);
    const held = h.operation().execution_hold;

    h.state.probe = 'gone';
    await h.coordinator.reconcile(root);

    expect(held).toBe('cleanup_unconfirmed');
    expect(h.operation()).toMatchObject({
      state: 'cancelled',
      cancellation_reason: 'user_request'
    });
    expect(h.operation().execution_hold).toBeUndefined();
  });

  test('settles a natural failure after a cancel request without an automatic retry', async () => {
    const h = cancelHarness();
    await h.request();
    h.state.marker = exitMarker({
      exit_code: 2,
      raw_exit_code: 2,
      signal: null,
      cancelled: false
    });
    h.state.probe = 'gone';

    for (let pass = 0; pass < 3; pass += 1) {
      await h.coordinator.reconcile(root);
    }

    expect(h.runner.start).not.toHaveBeenCalled();
    expect(h.operation()).toMatchObject({
      state: 'failed',
      retry: { outcome: 'not_applicable', blocked_reason: 'user_cancel' }
    });
  });

  test('keeps a success that finished before the cancel signal landed', async () => {
    const h = cancelHarness();
    await h.request();
    h.state.marker = exitMarker({
      exit_code: 0,
      raw_exit_code: 0,
      signal: null,
      cancelled: false
    });
    h.state.probe = 'gone';

    await h.coordinator.reconcile(root);

    expect(h.operation().state).toBe('succeeded');
  });

  test('holds a cancelled deploy for the deployment check instead of settling it', async () => {
    const h = cancelHarness({ kind: 'deploy' });
    await h.request();
    h.state.marker = exitMarker();
    h.state.probe = 'gone';

    await h.coordinator.reconcile(root);

    expect(h.operation()).toMatchObject({
      state: 'running',
      execution_hold: 'deployment_unconfirmed',
      hold_reason: 'cancelled:aligned'
    });
  });

  test('records a checked cancelled deploy as cancelled', async () => {
    const h = cancelHarness({ kind: 'deploy' });
    await h.request();
    h.state.marker = exitMarker();
    h.state.probe = 'gone';
    await h.coordinator.reconcile(root);

    const checked = await h.coordinator.confirmDeployment({
      operation_id: 'op-1',
      attempt_id: h.attempt_id,
      repo_id: root,
      target_sha: TARGET,
      confirmed: true
    });

    expect(checked).toEqual({ ok: true, operation_id: 'op-1' });
    expect(h.operation()).toMatchObject({
      state: 'cancelled',
      cancellation_reason: 'user_request'
    });
  });

  test('repeats the cancel signal after a restart while the supervisor runs', async () => {
    const h = cancelHarness();
    await h.request();
    h.runner.cancel.mockClear();
    const restarted = coordinatorFor(h.options_for_store);

    await restarted.coordinator.reconcile(root);

    expect(h.runner.cancel).toHaveBeenCalledWith(IDENTITY);
    expect(h.operation().state).toBe('running');
  });
});
