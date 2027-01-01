/**
 * The PR-wait actions (worker-phase2 §6 · plan Test scope P5).
 *
 * `gh` is fully mocked here — this suite never reaches the network and never
 * merges anything real. What it holds down:
 *
 *   - the click's CLEAN merge, DIRTY resolution, and unclean refusal paths,
 *   - that a head SHA which moved between render and click re-opens the gate,
 *     that a stale green does not pass, and that an empty cache (restart)
 *     VERIFIES rather than passing,
 *   - the cleanup ORDER (asserted as a sequence, not just an end state), its
 *     mid-sequence failure behaviour, and that the externally-observed MERGED
 *     trigger runs the identical path,
 *   - the [폐기] transition, step by step and in order, its authoritative
 *     click-time re-read, and that the poller cannot publish a discard's own
 *     close as an abandonment.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  onTestFinished,
  test,
  vi
} from 'vitest';
import { removeTempDir } from '../../test/remove-temp-dir.js';
import { sharedFixture } from '../../test/shared-group.js';
import { createActivityStore } from './activity-store.js';
import { workflowScriptDir } from './attempt-facts.js';
import { beadDeferLockKey } from './bead-defer.js';
import { createCleanupInterruptionAnnouncer } from './completion-intent.js';
import {
  createCompletionActionDriver,
  decideCompletionAction
} from './completion-intent.js';
import { createLockManager } from './locks.js';
import { createMergeQueue } from './merge-queue.js';
import { CLEANUP_STEPS, createPrActions } from './pr-actions.js';
import { cleanupSkip } from './pr-failure-skip.js';
import { createPrObservationStore } from './pr-observations.js';
import { createPrPoller } from './pr-poller.js';
import { createQueueStore } from './queue-store.js';
import * as receiptCheck from './receipt-check.js';
import { createRepoOperationCoordinator } from './repo-operation-coordinator.js';
import * as sharedFinish from './shared-finish.js';
import { queueFilePath } from './state-paths.js';
import { createVerificationQueue } from './verification-queue.js';
import {
  LandingIssue,
  createLandingTurns,
  operationContext,
  operationTurn
} from './verification-turns.js';

const WS = '/tmp/example-workspace/project-p5';
const REPO = '/tmp/example-workspace/project-p5';
const BEAD = 'UI-1';
const BASE_SHA = 'd'.repeat(40);

/** @type {string} */
let tmp_state;

beforeEach(() => {
  tmp_state = fs.mkdtempSync(path.join(os.tmpdir(), 'bdui-pract-'));
  process.env.XDG_STATE_HOME = tmp_state;
});

afterEach(() => {
  delete process.env.XDG_STATE_HOME;
  try {
    removeTempDir(tmp_state);
  } catch {
    /* ignore */
  }
});

/**
 * One PR detail shape, with the fields the branch logic reads.
 *
 * @param {Partial<import('./gh.js').PrDetail>} [over]
 * @returns {import('./gh.js').PrDetail}
 */
function prOf(over = {}) {
  return {
    number: 304,
    url: 'https://github.com/o/r/pull/304',
    state: 'OPEN',
    mergeable: 'MERGEABLE',
    merge_state_status: 'CLEAN',
    head_ref: BEAD,
    base_ref: 'main',
    head_sha: 'sha-aaa',
    merged_sha: null,
    ...over
  };
}

/**
 * A queue store seeded with a `pr_wait` bead whose attempt records the PR.
 *
 * @param {{ cleanup_failed?: Record<string, any>, attempt_evidence?: Partial<Pick<import('./queue-store.js').Attempt, 'receipt_baseline'|'exec_values'|'delegation_sessions'>> }} [options]
 */
function seedStore(options = {}) {
  const store = createQueueStore();
  store.appendAttempt(WS, {
    expected_revision: store.snapshot(WS).revision,
    attempt: {
      attempt_id: 'a1',
      bead_id: BEAD,
      repo: REPO,
      target_base: 'main',
      base_oid: 'b'.repeat(40),
      runner: 'claude',
      ...options.attempt_evidence
    }
  });
  store.updateAttempt(WS, {
    attempt_id: 'a1',
    patch: {
      repo: REPO,
      target_base: 'main',
      session_id: 'sess-1',
      finished_at: 10,
      verify_result: /** @type {any} */ ({
        ok: true,
        pr_url: 'https://github.com/o/r/pull/304',
        pr_number: 304
      })
    }
  });
  store.moveToPrWait(WS, {
    bead_id: BEAD,
    attempt_id: 'a1',
    patch: { status: 'done' }
  });
  if (options.cleanup_failed) {
    for (const [bead_id, rec] of Object.entries(options.cleanup_failed)) {
      store.recordCleanupFailure(WS, {
        bead_id,
        step: rec.step,
        reason: rec.reason
      });
    }
  }
  return store;
}

/**
 * Build the action module over fakes, recording EVERY outward call on one
 * shared ordered log — which is what lets a test assert the cleanup sequence
 * rather than only its outcome.
 *
 * @param {{
 *   details?: any[],
 *   store?: any,
 *   verify?: { cmd: string[], timeout_ms: number }|null,
 *   verifyResults?: Array<{ ok: boolean, reason: string, detail?: string, output_tail?: string, log_path?: string, attempts?: { reason: string, log_path?: string }[] }>,
 *   verifyResolution?: any,
 *   verifyResolutions?: any[],
 *   repo?: string,
 *   gitFail?: (args: string[]) => boolean,
 *   gitResult?: (args: string[]) => number|null,
 *   gitStdout?: (args: string[]) => string|undefined,
 *   gitBranch?: string,
 *   gitStatus?: string,
 *   gitHead?: string,
 *   baseSyncOutput?: string,
 *   baseSyncError?: Error,
 *   baseSyncInstalled?: boolean,
 *   baseSyncRunner?: string,
 *   bdFail?: (method: string, id: string) => boolean,
 *   mergeFails?: boolean,
 *   updateBranchResult?: any,
 *   afterMerge?: any,
 *   worktreeExists?: boolean,
 *   worktrees?: Record<string, string>,
 *   removeByBranchResult?: { ok: boolean, removed: boolean, reason: string|null, worktree_removed?: boolean, branch_removed?: boolean },
 *   resolveConflictResult?: any,
 *   externalConflictResult?: any,
 *   activity?: any,
 *   external?: Record<string, { bead_id: string, pr_url: string, pr_number: number|null, added_at: number }>,
 *   bdStatus?: Record<string, string>,
 *   bdPrUrl?: string|null,
 *   bdMetadata?: Record<string, unknown>,
 *   originSlug?: string,
 *   bdSpecId?: string|null,
 *   implReviewAncestry?: 'ancestor'|'non_ancestor'|'probe_error',
 *   declaredBase?: string,
 *   resolveBase?: (options?: { force?: boolean }) => Promise<any>,
 *   resolveVerify?: (pin?: { sha?: string|null, force?: boolean }) => Promise<any>,
 *   repoOperations?: any,
 *   landingTurns?: import('./verification-turns.js').LandingTurns,
 *   resolveShared?: typeof import('./shared-spec.js').resolveSharedSpec,
 *   resolveRepoOps?: (input: any) => Promise<any>,
 *   locks?: { acquire: (key: string) => Promise<() => void> },
 *   noNotify?: boolean,
 *   failureConversation?: { launchForBead: (input: any) => Promise<any> },
 *   timeline?: { append: (input: any) => unknown },
 *   now?: () => number,
 *   sleep?: (ms: number) => Promise<void>,
 *   conditionWaitPolicy?: () => any
 * }} [options]
 */
function makeActions(options = {}) {
  /** @type {string[]} */
  const calls = [];
  const store = options.store || seedStore();
  const observations = createPrObservationStore();
  const activity = options.activity ?? createActivityStore({ now: () => 1000 });
  /** @type {string[]} */
  const steps = [];

  const details = options.details || [prOf()];
  let detail_i = 0;
  /** How many verify resolutions the actions have asked for. */
  let verify_resolutions = 0;
  const resolveVerify =
    options.resolveVerify ||
    (async () =>
      (Array.isArray(options.verifyResolutions)
        ? options.verifyResolutions[
            Math.min(verify_resolutions++, options.verifyResolutions.length - 1)
          ]
        : null) ??
      options.verifyResolution ??
      (options.verify
        ? {
            state: /** @type {const} */ ('resolved'),
            source: /** @type {const} */ ('config'),
            value: options.verify
          }
        : { state: /** @type {const} */ ('absent') }));
  // What GitHub reports about the PR once OUR merge command has returned zero.
  // The default is the ordinary case (it really merged); a test overrides it to
  // model a merge queue that only ENQUEUED the PR, or an unreadable re-check.
  let merge_issued = false;
  const after_merge = Object.hasOwn(options, 'afterMerge')
    ? options.afterMerge
    : {
        state: 'ok',
        data: prOf({ state: 'MERGED', merged_sha: 'c'.repeat(40) })
      };
  const gh = {
    ...(options.originSlug
      ? { repoSlug: async () => options.originSlug || null }
      : {}),
    prDetail: vi.fn(async () => {
      calls.push(`gh:prDetail`);
      if (merge_issued) {
        return after_merge;
      }
      const d = details[Math.min(detail_i, details.length - 1)];
      detail_i += 1;
      return d.state === 'error' ? d : { state: 'ok', data: d };
    }),
    mergeSquash: vi.fn(async () => {
      calls.push('gh:mergeSquash');
      if (options.mergeFails) {
        return { state: 'error', reason: 'gh_failed' };
      }
      merge_issued = true;
      return { state: 'ok', data: true };
    }),
    updateBranch: vi.fn(async () => {
      calls.push('gh:updateBranch');
      return (
        options.updateBranchResult || {
          state: 'ok',
          data: 'b'.repeat(40)
        }
      );
    }),
    closePr: vi.fn(async () => {
      calls.push('gh:closePr');
      return { state: 'ok', data: true };
    })
  };

  const bd = {
    async closeAfterLanding(/** @type {string} */ id) {
      await this.setStatus(id, 'closed');
    },
    setStatus: vi.fn(async (/** @type {string} */ id, s) => {
      calls.push(`bd:setStatus:${id}:${s}`);
      if (options.bdFail && options.bdFail('setStatus', id)) {
        throw new Error('bd down');
      }
    }),
    readStatus: vi.fn(async (/** @type {string} */ id) => {
      calls.push(`bd:readStatus:${id}`);
      if (options.bdFail && options.bdFail('readStatus', id)) {
        throw new Error('bd down');
      }
      return bd_status.get(id) ?? 'closed';
    }),
    unsetMetadata: vi.fn(async (/** @type {string} */ id, k) => {
      calls.push(`bd:unsetMetadata:${id}:${k}`);
    }),
    readMetadata: vi.fn(async (/** @type {string} */ id, k) => {
      calls.push(`bd:readMetadata:${id}:${k}`);
      if (k === 'pr_url' && Object.hasOwn(options, 'bdPrUrl')) {
        return options.bdPrUrl ?? null;
      }
      return null;
    }),
    readIssue: vi.fn(async (/** @type {string} */ id) => {
      calls.push(`bd:readIssue:${id}`);
      if (options.bdFail && options.bdFail('readIssue', id)) {
        throw new Error('bd down');
      }
      return {
        id,
        spec_id: options.bdSpecId ?? null,
        // The CLICK-TIME guard answer, kept apart from `bd_status` (which
        // models the cleanup's own close/restore readbacks).
        status: (options.bdStatus || {})[id] ?? bd_status.get(id) ?? 'resolved',
        metadata: {
          route: 'quick_fix',
          ...(options.bdMetadata || {}),
          ...(Object.hasOwn(options, 'bdPrUrl')
            ? { pr_url: options.bdPrUrl ?? undefined }
            : {})
        }
      };
    }),
    updateFields: vi.fn(
      async (/** @type {string} */ id, /** @type {any} */ input) => {
        calls.push(`bd:updateFields:${id}`);
        if (options.bdFail && options.bdFail('updateFields', id)) {
          throw new Error('bd down');
        }
        return input;
      }
    )
  };
  /** @type {Map<string, string>} */
  const bd_status = new Map();

  // Which worktree holds which branch — the fake stands in for real git's
  // causality: a branch a worktree has checked out cannot be deleted, and only
  // taking that worktree down frees it. Without this the harness would let
  // `branch -D` succeed no matter what the worktree step did, and no test of
  // the cleanup could tell a found worktree from a missed one.
  /** @type {Map<string, string>} */
  const worktree_holds = new Map(Object.entries(options.worktrees || {}));
  /** @param {string} branch */
  const branchHeld = (branch) => [...worktree_holds.values()].includes(branch);

  const worktree = {
    pathFor: vi.fn(
      (/** @type {string} */ repo, /** @type {string} */ name) =>
        `${repo}/.worktrees/${name}`
    ),
    remove: vi.fn(async (/** @type {{ bead_id: string }} */ input) => {
      calls.push('wt:remove');
      // Names the worktree, so it frees the branch only when that computed
      // name is the one actually holding it.
      worktree_holds.delete(input.bead_id);
      return { code: 0, stderr: '' };
    }),
    removeByBranch: vi.fn(async (/** @type {{ branch: string }} */ input) => {
      calls.push('wt:removeByBranch');
      if (options.removeByBranchResult) {
        return options.removeByBranchResult;
      }
      const name = [...worktree_holds.entries()].find(
        ([, held]) => held === input.branch
      )?.[0];
      if (name === undefined) {
        return { ok: true, removed: false, reason: null };
      }
      worktree_holds.delete(name);
      return { ok: true, removed: true, reason: null };
    }),
    removeCompleted: vi.fn(async (/** @type {{ branch: string }} */ input) => {
      calls.push('wt:removeCompleted');
      if (options.removeByBranchResult) {
        return options.removeByBranchResult;
      }
      const name = [...worktree_holds.entries()].find(
        ([, held]) => held === input.branch
      )?.[0];
      if (name !== undefined) {
        worktree_holds.delete(name);
      }
      return { ok: true, removed: name !== undefined, reason: null };
    }),
    exists: vi.fn(() => options.worktreeExists === true),
    // The repo topology lock, recorded on the SAME ordered log as the git and
    // worktree calls so a test can assert which commands run inside it.
    withTopologyLock: vi.fn(
      async (/** @type {string} */ _repo, /** @type {any} */ fn) => {
        calls.push('lock:acquire');
        try {
          return await fn();
        } finally {
          calls.push('lock:release');
        }
      }
    )
  };

  // The local checkout cleanup reads: which branch it is on, whether it is
  // clean, and what HEAD points at.
  const git_branch = options.gitBranch ?? 'feature';
  const git_status = options.gitStatus ?? '';
  const git_head = options.gitHead ?? BASE_SHA;

  // The ancestry the shared probe (`merge-gate.js`) will read for this Bead's
  // `impl_review` receipt. Keyed on the receipt sha so it never answers for the
  // cleanup's own `merge-base --is-ancestor <merge_sha> <base>` probe.
  const impl_receipt_sha = String(
    (options.bdMetadata || {}).impl_review || ''
  ).split('@')[1];
  const impl_review_ancestry = options.implReviewAncestry ?? 'non_ancestor';

  /** @type {string[][]} */
  const git_argv = [];
  const gitRun = vi.fn(async (/** @type {string[]} */ args) => {
    git_argv.push(args);
    calls.push(`git:${args.slice(0, 2).join(' ')}`);
    const forced_code = options.gitResult?.(args);
    if (typeof forced_code === 'number' && forced_code !== 0) {
      return { code: forced_code, stdout: '', stderr: 'boom' };
    }
    // What a specific read answers, for the probes whose VALUE is the verdict.
    const forced_stdout = options.gitStdout?.(args);
    if (typeof forced_stdout === 'string') {
      return { code: 0, stdout: forced_stdout, stderr: '' };
    }
    if (options.gitFail && options.gitFail(args)) {
      return { code: 1, stdout: '', stderr: 'boom' };
    }
    // git refuses to delete a branch a worktree has checked out; the
    // confirming `rev-parse --verify` then still finds it (the default below).
    if (args[0] === 'branch' && args[1] === '-D' && branchHeld(args[2])) {
      return { code: 1, stdout: '', stderr: 'used by worktree' };
    }
    if (
      impl_receipt_sha &&
      args[0] === 'merge-base' &&
      args[1] === '--is-ancestor' &&
      args[2] === impl_receipt_sha
    ) {
      return {
        code: impl_review_ancestry === 'ancestor' ? 0 : 1,
        stdout: '',
        stderr: ''
      };
    }
    if (
      impl_receipt_sha &&
      impl_review_ancestry === 'probe_error' &&
      args[0] === 'rev-parse' &&
      args[1] === '--verify'
    ) {
      return { code: 128, stdout: '', stderr: 'bad object' };
    }
    if (args[0] === 'rev-parse' && args[1] === 'origin/main') {
      return { code: 0, stdout: `${BASE_SHA}\n`, stderr: '' };
    }
    if (args[0] === 'rev-parse' && String(args[1]).endsWith('^')) {
      return { code: 0, stdout: `${'a'.repeat(40)}\n`, stderr: '' };
    }
    if (args.join(' ') === 'remote get-url origin') {
      return {
        code: 0,
        stdout: 'git@example.test:o/r.git\n',
        stderr: ''
      };
    }
    if (args[0] === 'rev-parse' && args[1] === '--abbrev-ref') {
      return { code: 0, stdout: `${git_branch}\n`, stderr: '' };
    }
    if (args[0] === 'rev-parse' && args[1] === 'HEAD') {
      return { code: 0, stdout: `${git_head}\n`, stderr: '' };
    }
    if (args[0] === 'status') {
      return { code: 0, stdout: git_status, stderr: '' };
    }
    if (args[0] === 'ls-remote') {
      return { code: 0, stdout: '', stderr: '' };
    }
    return { code: 0, stdout: '', stderr: '' };
  });

  // The merge notification (UI-9rrk), recorded on the same ordered log so a
  // test can place it relative to the cleanup's other outward calls.
  // The registry retirement the cleanup performs (UI-wwby §1). A spy rather
  // than a real store: the assertion is that the CLEANUP calls it, which is the
  // wiring `external-pr.test.js` cannot see.
  const external_drop = vi.fn(() => {
    calls.push('external:drop');
    return true;
  });
  /** @type {any[]} */
  const merge_notices = [];
  /** @type {any[]} */
  const human_notices = [];
  const notify = {
    needsHuman: vi.fn(async (/** @type {any} */ input) => {
      calls.push('notify:needsHuman');
      human_notices.push(input);
    }),
    mergeCompleted: vi.fn(async (/** @type {any} */ input) => {
      calls.push('notify:mergeCompleted');
      merge_notices.push(input);
      // The real notifier reads the bead title before it spawns, so the send
      // finishes a few ticks after the call. `notify:spawned` is that finish —
      // what the cleanup must not run past (UI-vb0t §3.4).
      await Promise.resolve();
      await Promise.resolve();
      calls.push('notify:spawned');
    })
  };

  const scheduler = {
    reconcileInteractiveSessions: vi.fn(async () => {}),
    resolveConflict: vi.fn(async () => {
      calls.push('sched:resolveConflict');
      return options.resolveConflictResult || { ok: true, attempt_id: 'a2' };
    }),
    dispatchExternalConflict: vi.fn(async () => {
      calls.push('sched:dispatchExternalConflict');
      return options.externalConflictResult || { ok: true, attempt_id: 'x1' };
    }),
    tick: vi.fn(async () => {
      calls.push('sched:tick');
    }),
    /** @type {Array<(workspace: string) => Promise<unknown>>} */
    condition_listeners: [],
    /** @param {(workspace: string) => Promise<unknown>} listener */
    onConditionRecheck(listener) {
      scheduler.condition_listeners.push(listener);
      return () => {};
    }
  };

  const verify_results = options.verifyResults || [{ ok: true, reason: 'ok' }];
  let verify_i = 0;
  const runVerify = vi.fn(async () => {
    calls.push('verify:run');
    const r = verify_results[Math.min(verify_i, verify_results.length - 1)];
    verify_i += 1;
    return { ...r, exit: r.ok ? 0 : 1 };
  });

  const sync_script = path.join(
    workflowScriptDir(tmp_state, options.baseSyncRunner),
    'sync-target-base-checkout.py'
  );
  if (options.baseSyncInstalled !== false) {
    fs.mkdirSync(path.dirname(sync_script), { recursive: true });
    fs.writeFileSync(sync_script, '');
  }
  const runBaseSync = vi.fn(async () => {
    calls.push('base-sync:run');
    if (options.baseSyncError) {
      throw options.baseSyncError;
    }
    return {
      stdout:
        options.baseSyncOutput ??
        JSON.stringify({ result: 'synced', reason: 'fast_forwarded' })
    };
  });

  // The production `정리 중단` announcer over the same notifier (UI-gske §3.5).
  const cleanup_interruption = createCleanupInterruptionAnnouncer({
    workspace: WS,
    repo: options.repo || REPO,
    store,
    notify,
    failureConversation: options.failureConversation ?? null
  });

  const actions = createPrActions({
    landingTurns: options.landingTurns,
    resolveShared: options.resolveShared,
    workspace: WS,
    // Distinct from `workspace` only where a test needs to prove which of the two
    // a path is keyed on (attach.js resolves `options.repo || workspace_root`, so
    // they really can differ).
    repo: options.repo || REPO,
    store,
    gh,
    observations,
    activity: {
      ...activity,
      /**
       * @param {string} ws
       * @param {string} bead_id
       * @param {string} step
       */
      setMergeProgress(ws, bead_id, step) {
        steps.push(step);
        activity.setMergeProgress(ws, bead_id, step);
      },
      /**
       * @param {string} ws
       * @param {string} bead_id
       */
      clearMergeProgress(ws, bead_id) {
        steps.push('(cleared)');
        activity.clearMergeProgress(ws, bead_id);
      }
    },
    bd,
    external: {
      // The fixtures below carry only the fields the merge path reads; the
      // registry's display-only receipt observation (UI-17mj §2.2) is not one
      // of them.
      get: (/** @type {string} */ _ws, /** @type {string} */ bead_id) =>
        /** @type {any} */ ((options.external || {})[bead_id] || null),
      drop: external_drop
    },
    worktree,
    gitRun,
    runBaseSync,
    homeDir: tmp_state,
    scheduler,
    // The repo declaration resolver (worker-base-scope-alignment §5). Default:
    // an undeclared repo, i.e. `main` — the same base every fixture PR here is
    // opened against. A test that needs a mismatch overrides it.
    resolveBase:
      options.resolveBase ||
      (async () => ({
        ok: /** @type {const} */ (true),
        base: options.declaredBase || 'main',
        declared: !!options.declaredBase,
        remote: 'origin',
        remote_ref: `refs/remotes/origin/${options.declaredBase || 'main'}`,
        base_oid: 'a'.repeat(40),
        local_only: false
      })),
    // The verify resolver's two-rung contract (UI-kfl4). `verify` is shorthand
    // for "this repo resolves THIS command"; `verifyResolution` drives the
    // three-state tests.
    resolveVerify,
    runVerify,
    resolveRepoOps: options.resolveRepoOps,
    // Every live attachment wires the coordinator; a base that declares no
    // `repo-ops/config.toml` is the default so cleanup runs straight to closure.
    repoOperations: options.repoOperations ?? {
      hasConfig: async () => ({ ok: true, present: false })
    },
    requeryDelayMs: 0,
    sleep: options.sleep || (async () => {}),
    now: options.now || (() => 1000),
    ...(options.conditionWaitPolicy
      ? { conditionWaitPolicy: options.conditionWaitPolicy }
      : {}),
    // `noNotify` builds the actions with no notifier at all — the shape every
    // pre-UI-9rrk construction site still has.
    notify: options.noNotify === true ? undefined : notify,
    announceCleanupInterruption:
      options.noNotify === true
        ? undefined
        : (bead_id) => cleanup_interruption.announce(bead_id),
    timeline: options.timeline,
    locks: options.locks
  });

  return {
    actions,
    calls,
    store,
    observations,
    activity,
    steps,
    gh,
    bd,
    bd_status,
    worktree,
    gitRun,
    git_argv,
    runBaseSync,
    sync_script,
    external_drop,
    scheduler,
    resolveVerify,
    runVerify,
    notify,
    merge_notices,
    human_notices
  };
}

/** Let a fire-and-forget launch-then-notify chain run to its end. */
async function settleAnnouncements() {
  for (let i = 0; i < 5; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

/** One declared verify command for post-merge verification tests. */
const VERIFY_CFG = {
  cmd: ['npm', 'test'],
  timeout_ms: 1000
};

/** What `hasConfig` reports for a base that declares `[verify]`. */
const VERIFY_SCRIPT_PATH = 'repo-ops/script/verify';

/**
 * @returns {any}
 */
function failedVerifyOperations() {
  let candidate = { base_sha: 'a'.repeat(40), head_sha: 'sha-aaa' };
  return {
    hasConfig: vi.fn(async () => ({
      ok: true,
      present: true,
      verify_script_path: VERIFY_SCRIPT_PATH
    })),
    ensureVerify: vi.fn(async (input) => {
      candidate = input;
      return {
        ok: true,
        operation_id: 'verify-failed',
        timeout_ms: 1000
      };
    }),
    waitForTerminal: vi.fn(async () => ({
      operation_id: 'verify-failed',
      effective_base_sha: candidate.base_sha,
      head_sha: candidate.head_sha,
      candidate_tree_sha: 'c'.repeat(40),
      script_object_type: 'blob',
      script_mode: '100755',
      script_blob_sha: 'd'.repeat(40),
      ok: false,
      reason: 'verify_cmd_failed',
      state: 'failed',
      at: 1
    })),
    verifyReceipt: vi.fn()
  };
}

/**
 * Harness options that put the local checkout on a clean target-base SHA.
 *
 * @type {{ gitBranch: string, gitStatus: string, gitHead: string }}
 */
const ON_BASE = {
  gitBranch: 'main',
  gitStatus: '',
  gitHead: BASE_SHA
};

describe('managed PR completion after a competing landing', () => {
  /** @param {{moves?:number,write_move?:boolean,unreadable?:number,reset?:boolean,fail_deploy?:boolean,failed_read?:boolean,unready?:boolean,deadline?:number,stop?:string,on_wait?:string,unknown?:'grant'|'write',failed_check?:boolean,no_seat?:boolean,draft_on_grant?:boolean}} [options] */
  function landing(options = {}) {
    const repo = path.join(tmp_state, 'beads-ui');
    fs.mkdirSync(repo);
    /** @param {...string} args */
    const git = (...args) =>
      execFileSync(
        'git',
        [
          '-c',
          'user.name=fixture',
          '-c',
          'user.email=test@example.invalid',
          ...args
        ],
        {
          cwd: repo,
          encoding: 'utf8',
          env: {
            PATH: process.env.PATH,
            HOME: tmp_state,
            GIT_ALLOW_PROTOCOL: 'file',
            GIT_CONFIG_SYSTEM: '/dev/null',
            GIT_CONFIG_GLOBAL: '/dev/null'
          }
        }
      ).trim();
    git('init', '-b', 'main');
    git('remote', 'add', 'origin', repo);
    const advance = () => {
      git('commit', '-qm', 'next', '--allow-empty');
      return git('rev-parse', 'HEAD');
    };
    const original = advance();
    let tip = advance();
    const pr = prOf({ head_sha: '9'.repeat(40) });
    /** @type {Record<string,unknown>} */
    const metadata = {};
    const details = [pr];
    const host = createVerificationQueue(tmp_state);
    let now = 1000;
    /** @type {number[]} */
    const waits = [];
    /** @type {string[]} */
    const checked = [];
    /** @type {any} */
    const row = {
      state: 'waiting',
      attempts: 0,
      attempt_limit: 1,
      accepted_ms: now,
      ticket: 7,
      fence: 0,
      generation: 1,
      deadline_ms: options.deadline,
      priority: 'pr',
      child_live: false
    };
    /** @type {string[]} */
    const effects = [];
    let unreadable = options.unreadable ?? 0;
    let moves = options.moves ?? 0;
    let write_move = options.write_move;
    let lost = '';
    let stopped = false;
    let stop = options.stop;
    let failed_read = options.failed_read;
    let unready = options.unready;
    const verified = new Set();
    /** @param {string} where */
    function interrupt(where) {
      if (where === stop) {
        stopped = true;
        stop = '';
        throw new Error('interrupted');
      }
    }
    const ids = new Set();
    host.supports = async () => true;
    host.call = async (action, request) => {
      if (stopped) {
        throw new Error('interrupted');
      }
      ids.add(request.request_id);
      if (action === 'submit' && !row.candidate) {
        row.candidate = request.candidate;
        row.base_sha = request.base_sha;
      }
      if (action === 'yield') {
        row.state = 'paused';
      }
      if (action === 'retarget') {
        if (
          request.previous_candidate !== row.candidate ||
          row.state !== 'paused'
        ) {
          throw new Error('invalid retarget');
        }
        row.generation++;
        row.candidate = request.candidate;
        row.base_sha = request.base_sha;
      }
      if (action === 'resume') {
        row.state = 'waiting';
        row.reason = null;
      }
      if (action === 'claim') {
        row.state = 'held';
        row.fence++;
        if (options.draft_on_grant && row.fence === 1) {
          pr.is_draft = true;
        }
        if (moves-- > 0) {
          tip = options.reset ? original : advance();
          git('update-ref', 'refs/heads/main', tip);
          if (options.unknown === 'grant') {
            pr.mergeable = 'UNKNOWN';
          }
        }
      }
      if (action === 'begin-write') {
        row.state = 'writing';
        row.write_sha = request.write_sha;
        row.attempts++;
      }
      if (action === 'observe') {
        row.state = request.observation === 'included' ? 'landed' : 'writing';
        if (row.state === 'landed') {
          pr.state = 'MERGED';
          pr.merged_sha = 'c'.repeat(40);
        }
      }
      if (!['status', 'submit'].includes(action)) {
        effects.push(action);
      }
      if (lost === action) {
        lost = '';
        throw new Error('reply lost');
      }
      interrupt(action);
      return { ...row };
    };
    const store = seedStore();
    const deploy = vi.fn(async () => ({ ok: true, operation_id: 'deploy' }));
    const delivered = vi.fn(async () => ({
      state: options.fail_deploy ? 'failed' : 'succeeded'
    }));
    const clock = {
      now: () => now,
      sleep: async (/** @type {number} */ ms) => {
        expect(row.state).toBe('paused');
        waits.push(ms);
        now += ms;
        pr.mergeable =
          options.on_wait === 'conflict' ? 'CONFLICTING' : 'MERGEABLE';
        pr.merge_state_status = 'CLEAN';
        details[0] = pr;
        if (options.on_wait === 'review') {
          metadata.route = 'spec_backed';
          metadata.spec_review = 'self@' + '3'.repeat(40);
          metadata.impl_review = 'self@' + '4'.repeat(40);
        }
        if (options.on_wait === 'shared') {
          metadata.shared_spec = 'changed';
        }
      }
    };
    const outcome = options.failed_check
      ? 'verify_failed'
      : options.no_seat
        ? 'seat_wait_expired'
        : null;
    /** @param {{ base_sha: string, head_sha: string }} input */
    function holdVerify({ base_sha, head_sha }) {
      const operation_id = base_sha;
      store.ensureRepoOperation(WS, {
        operation_id,
        attempt_id: 'held',
        repo_id: repo,
        kind: 'verify',
        subjects: [{ bead_id: BEAD, merged_sha: head_sha }],
        effective_base_sha: base_sha,
        target_base: 'main',
        target_sha: head_sha,
        script_mode: '100755',
        script_blob_sha: 'd'.repeat(40)
      });
      store.startRepoOperation(WS, {
        operation_id,
        attempt_id: 'held',
        process_identity: { pid: 2, pgid: 2, started_at: 1 },
        log_path: '/logs/held.log'
      });
      store.holdRepoOperationForSeat(WS, {
        operation_id,
        attempt_id: 'held',
        log_digest: null,
        finished_at: 2
      });
    }
    const open = () =>
      makeActions({
        ...ON_BASE,
        repo,
        store,
        details,
        gitResult: (args) =>
          args[0] === 'merge-base' && args[2] === '4'.repeat(40) ? 1 : null,
        bdMetadata: metadata,
        bdSpecId: 'docs/spec.md',
        resolveShared: async () => /** @type {any} */ ({ ready: false }),
        afterMerge: {
          state: 'ok',
          data: { ...pr, state: 'MERGED', merged_sha: 'c'.repeat(40) }
        },
        landingTurns: createLandingTurns(repo, host, clock),
        resolveBase: async () => {
          if (row.fence > 0 && unreadable-- > 0) {
            return { ok: false, step: 'fetch', failure_class: 'network' };
          }
          return { ok: true, base: 'main', base_oid: tip, remote: 'origin' };
        },
        repoOperations: {
          hasConfig: async () => {
            if (checked.length && !row.attempts) {
              interrupt('before-write');
            }
            if (write_move && checked.length) {
              tip = advance();
              write_move = false;
              if (options.unknown === 'write') {
                details[0] = { ...pr, merge_state_status: 'UNKNOWN' };
              }
            }
            return {
              ok: true,
              present: true,
              verify_script_path: VERIFY_SCRIPT_PATH
            };
          },
          ensureVerify: async (/** @type {any} */ input) => {
            if (!input.final_sha && !verified.has(input.base_sha)) {
              if (failed_read) {
                failed_read = false;
                unreadable = 1;
                const tree = git('write-tree');
                operationTurn(
                  input.base_sha,
                  { token: input.turn.token, checkout: repo, tree },
                  host
                );
                try {
                  await operationContext(
                    input.base_sha,
                    {
                      repo_id: repo,
                      deploy_worktree: repo,
                      target_sha: input.head_sha,
                      target_base: 'main',
                      effective_base_sha: input.base_sha,
                      target_tree: tree,
                      subjects: [{ bead_id: BEAD, merged_sha: input.head_sha }]
                    },
                    host
                  );
                } catch (error) {
                  if (!(error instanceof LandingIssue)) {
                    throw error;
                  }
                  return {
                    ok: false,
                    operation_id: input.base_sha,
                    code: error.code
                  };
                }
              }
              if (unready) {
                unready = false;
                row.state = 'paused';
                row.reason = 'candidate_unconfirmed';
                return {
                  ok: false,
                  operation_id: input.base_sha,
                  code: 'verify_failed'
                };
              }
              interrupt('before-check');
              checked.push(input.base_sha);
              verified.add(input.base_sha);
              if (options.failed_check) {
                row.state = 'paused';
                row.reason = 'check_failed';
              }
              if (options.no_seat) {
                row.state = 'paused';
                row.reason = 'check_seat_wait';
                holdVerify(input);
              }
              interrupt('after-check');
            }
            return { ok: true, operation_id: input.base_sha };
          },
          waitForTerminal: async (/** @type {string} */ operation_id) => ({
            state: outcome ? 'failed' : 'succeeded',
            ok: !outcome,
            reason: outcome,
            operation_id,
            effective_base_sha: operation_id,
            head_sha: pr.head_sha,
            candidate_tree_sha: 'c'.repeat(40),
            script_object_type: 'blob',
            script_mode: '100755',
            script_blob_sha: 'd'.repeat(40),
            at: 1
          }),
          ensureDeploy: deploy,
          waitForDeployTerminal: delivered
        }
      });
    return {
      open,
      pr,
      row,
      waits,
      checked,
      ids,
      effects,
      tip: () => tip,
      deploy,
      delivered,
      restore() {
        expect(stopped).toBe(true);
        stopped = false;
        if (row.state === 'held' || row.state === 'waiting') {
          row.state = 'paused';
          row.reason = 'owner_gone';
        }
        return open();
      },
      lose: (/** @type {string} */ action) => {
        lost = action;
      }
    };
  }

  test.each([
    ['conflict', 'verify_candidate_moved'],
    ['review', 'review_receipt_stale'],
    ['shared', 'shared_spec_changed']
  ])(
    'returns the pinned PR to the merge queue when refresh finds %s',
    async (on_wait, reason) => {
      const h = landing({ moves: 1, on_wait });

      const result = await h.open().actions.merge(BEAD);

      expect(result).toMatchObject({
        action: 'refused',
        reason,
        head_sha: '9'.repeat(40),
        head_ref: BEAD,
        base_ref: 'main'
      });
      expect(h.checked).toEqual([]);
      expect(h.row.attempts).toBe(0);
    }
  );

  test.each(/** @type {const} */ (['grant', 'write']))(
    'refreshes a moved base while mergeability is unknown at %s',
    async (unknown) => {
      const h = landing({
        unknown,
        moves: unknown === 'grant' ? 1 : 0,
        write_move: unknown === 'write'
      });

      const result = await h.open().actions.merge(BEAD);

      expect(result).toMatchObject({ action: 'merged', ok: true });
      expect(h.waits).toEqual([2000]);
      expect(h.checked.at(-1)).toBe(h.tip());
      expect(h.row.attempts).toBe(1);
    }
  );

  describe('for a PR that turned draft on its turn (UI-yvny §2)', () => {
    /** @param {ReturnType<typeof seedStore>} store */
    const automate = (store) =>
      store.toggleAutoMerge(WS, {
        expected_revision: store.snapshot(WS).revision,
        on: true
      });

    /**
     * Queue the PR the way automatic merge does.
     *
     * @param {ReturnType<typeof seedStore>} store
     * @param {import('./gh.js').PrDetail} pr
     * @param {boolean} rooted - As a completion root.
     */
    const enroll = (store, pr, rooted) =>
      store.enqueueMergeAuto(WS, {
        entries: [
          {
            bead_id: BEAD,
            head_sha: pr.head_sha,
            target_base: 'main',
            ...(rooted
              ? {
                  completion: {
                    source_attempt_id: 'a1',
                    target_base: 'main',
                    subject: {
                      role: /** @type {const} */ ('root'),
                      bead_id: BEAD,
                      pr_url: pr.url,
                      head_sha: pr.head_sha,
                      base_sha: 'b'.repeat(40),
                      merged_sha: null
                    }
                  }
                }
              : {})
          }
        ]
      });

    test('lands a completion root on the turn it had once the draft is over', async () => {
      const h = landing({ draft_on_grant: true });
      const { actions, store } = h.open();
      automate(store);
      enroll(store, h.pr, true);
      const held = await actions.merge(BEAD);
      store.leaveMergeQueue(WS, BEAD);
      h.pr.is_draft = false;
      enroll(store, h.pr, true);

      const result = await h.open().actions.merge(BEAD);

      expect(held.reason).toBe('pr_draft');
      expect(result.action).toBe('merged');
      expect(h.ids.size).toBe(1);
      expect(h.row).toMatchObject({ ticket: 7, attempts: 1, attempt_limit: 1 });
    });

    test('lands an item without a completion root on the turn it had', async () => {
      const h = landing({ draft_on_grant: true });
      const { actions, store } = h.open();
      automate(store);
      enroll(store, h.pr, false);
      await createMergeQueue({
        workspace: WS,
        store,
        merge: actions.merge,
        observePr: async () => ({ state: 'OPEN', error: null }),
        headSha: () => h.pr.head_sha
      }).kick();
      const left = store.snapshot(WS);
      h.pr.is_draft = false;
      enroll(store, h.pr, false);

      const result = await h.open().actions.merge(BEAD);

      expect([left.merge_queue, left.auto_merge_skips]).toEqual([[], {}]);
      expect(result.action).toBe('merged');
      expect(h.ids.size).toBe(1);
    });
  });

  test('keeps a failed verification blocked after the PR turn pauses', async () => {
    const h = landing({ failed_check: true });

    const result = await h.open().actions.merge(BEAD);

    expect(result).toMatchObject({
      action: 'verify_blocked',
      reason: 'verify_failed',
      head_sha: '9'.repeat(40)
    });
    expect(result).not.toHaveProperty('verify_operation_id');
    expect(h.checked).toHaveLength(1);
    expect(h.row.attempts).toBe(0);
  });

  test('names the check that never got a seat before its turn is released', async () => {
    const h = landing({ no_seat: true });

    const result = await h.open().actions.merge(BEAD);

    expect(result).toMatchObject({
      action: 'verify_blocked',
      reason: 'seat_wait_expired',
      verify_operation_id: h.tip(),
      head_sha: '9'.repeat(40)
    });
  });

  test.each([
    'yield',
    'retarget',
    'resume',
    'claim',
    'before-check',
    'after-check',
    'before-write',
    'observe'
  ])(
    'resumes a stopped controller at %s without repeating an external effect',
    async (stop) => {
      const h = landing({ moves: 1, stop, deadline: 30000 });
      const first = h.open();

      await expect(first.actions.merge(BEAD)).rejects.toThrow('interrupted');
      const restored = h.restore();
      const result = await restored.actions.merge(BEAD);

      expect(result.ok).toBe(true);
      expect(h.ids.size).toBe(1);
      expect(h.row).toMatchObject({
        ticket: 7,
        attempts: 1,
        deadline_ms: 30000,
        state: 'landed'
      });
      expect(h.effects.filter((effect) => effect === 'retarget')).toHaveLength(
        1
      );
      expect(h.checked).toEqual([h.tip()]);
      expect(
        first.gh.mergeSquash.mock.calls.length +
          restored.gh.mergeSquash.mock.calls.length
      ).toBe(1);
      expect(h.deploy).toHaveBeenCalledOnce();
    }
  );

  test.each(['failed_read', 'unready'])(
    'yields before retrying an unstarted check on the same base (%s)',
    async (mode) => {
      const h = landing({ [mode]: true });

      const result = await h.open().actions.merge(BEAD);

      expect(result).toMatchObject({ ok: true, action: 'merged' });
      expect(h.waits).toEqual([2000]);
      expect(h.row).toMatchObject({ attempts: 1, fence: 2 });
      expect(h.checked).toEqual([h.tip()]);
    }
  );

  test('honors the original deadline while a moved base is released', async () => {
    const h = landing({ moves: 1, deadline: 2400 });

    const result = await h.open().actions.merge(BEAD);

    expect(result.reason).toBe('landing_deadline_expired');
    expect(h.waits).toEqual([1400]);
    expect(h.checked).toEqual([]);
    expect(h.row.attempts).toBe(0);
  });

  test('observes a recorded write after restart without sending another merge', async () => {
    const h = landing({ stop: 'begin-write' });
    const first = h.open();

    const initial = await first.actions.merge(BEAD);
    const restored = h.restore();
    const result = await restored.actions.merge(BEAD);

    expect(initial.action).toBe('merge_unconfirmed');
    expect(result.action).toBe('merge_unconfirmed');
    expect(h.row.attempts).toBe(1);
    expect(restored.gh.mergeSquash).not.toHaveBeenCalled();
    expect(h.deploy).not.toHaveBeenCalled();
  });

  test('finishes the latest candidate once when the base moves on two grants and again before writing', async () => {
    const h = landing({ moves: 2, write_move: true });
    const session = h.open();

    const merging = session.actions.merge(BEAD);
    const duplicate = await session.actions.merge(BEAD);
    const result = await merging;

    expect(duplicate.reason).toBe('action_in_flight');
    expect(result).toMatchObject({ ok: true, action: 'merged' });
    expect(h.waits).toEqual([2000, 5000, 15000]);
    expect(h.ids.size).toBe(1);
    expect(h.row).toMatchObject({
      ticket: 7,
      attempts: 1,
      fence: 4,
      state: 'landed'
    });
    expect(h.checked).toHaveLength(2);
    expect(h.checked[1]).toBe(h.tip());
    expect(session.gh.mergeSquash).toHaveBeenCalledOnce();
    expect(h.deploy).toHaveBeenCalledOnce();
    expect(h.delivered).toHaveBeenCalledOnce();
    expect(session.store.snapshot(WS).pr_wait).toHaveLength(0);
    expect(session.calls).toContain('bd:setStatus:' + BEAD + ':closed');
  });

  test('keeps the original movement budget across a recreated coordinator', async () => {
    const h = landing({ moves: 5 });

    const result = await h.open().actions.merge(BEAD);
    const duplicate = await h.open().actions.merge(BEAD);

    expect(result.reason).toBe('landing_refresh_exhausted');
    expect(duplicate.reason).toBe(result.reason);
    expect(h.waits).toEqual([2000, 5000, 15000]);
    expect(h.ids.size).toBe(1);
    expect(h.row).toMatchObject({ attempts: 0, fence: 4, state: 'paused' });
    expect(h.checked).toEqual([]);
  });

  test('stops after three read retries without treating a network failure as a movement', async () => {
    const h = landing({ unreadable: 10 });

    const result = await h.open().actions.merge(BEAD);

    expect(result.reason).toBe('landing_read_unconfirmed');
    expect(h.waits).toEqual([2000, 5000, 15000]);
    expect(h.effects).not.toContain('retarget');
    expect(h.checked).toEqual([]);
    expect(h.row.attempts).toBe(0);
  });

  test('refuses a rewritten base without reusing the merge authority', async () => {
    const h = landing({ moves: 1, reset: true });

    const result = await h.open().actions.merge(BEAD);

    expect(result.reason).toBe('landing_base_replaced');
    expect(h.effects).not.toContain('retarget');
    expect(h.checked).toEqual([]);
    expect(h.row.attempts).toBe(0);
  });

  test.each(['yield', 'retarget', 'resume', 'claim'])(
    'reconciles a lost %s reply and preserves the deployment stop',
    async (action) => {
      const h = landing({ moves: 1, fail_deploy: true });
      h.lose(action);
      const session = h.open();

      const result = await session.actions.merge(BEAD);

      expect(result).toMatchObject({
        ok: false,
        action: 'merged',
        cleanup_step: 'repo_operations'
      });
      expect(h.effects.filter((effect) => effect === 'retarget')).toHaveLength(
        1
      );
      expect(h.effects.filter((effect) => effect === 'claim')).toHaveLength(2);
      expect(h.waits).toEqual([2000]);
      expect(h.row.attempts).toBe(1);
      expect(h.deploy).toHaveBeenCalledOnce();
      expect(session.store.snapshot(WS).pr_wait).toHaveLength(1);
      expect(session.calls).not.toContain('bd:setStatus:' + BEAD + ':closed');
    }
  );
});

describe('worker/pr-actions — quick_fix merge non-participation', () => {
  test('issues no merge or cleanup effects for a quick_fix attempt naturally lacking pr_url and pr_wait', async () => {
    const store = createQueueStore();
    store.appendAttempt(WS, {
      expected_revision: store.snapshot(WS).revision,
      attempt: {
        attempt_id: 'qf-a1',
        bead_id: BEAD,
        repo: REPO,
        target_base: 'main',
        runner: 'codex',
        quickfix_lane: true
      }
    });
    const env = makeActions({ store });

    const result = await env.actions.merge(BEAD);

    // The quick_fix lane creates neither natural merge input: no PR URL and no
    // durable pr_wait row, so the ordinary boundary refuses it before effects.
    expect(result).toEqual({
      ok: false,
      action: 'refused',
      reason: 'not_in_pr_wait'
    });
    expect(env.gh.prDetail).not.toHaveBeenCalled();
    expect(env.gh.mergeSquash).not.toHaveBeenCalled();
    expect(env.bd.setStatus).not.toHaveBeenCalled();
    expect(env.worktree.removeByBranch).not.toHaveBeenCalled();
  });
});

describe('worker/pr-actions rollback verify compatibility', () => {
  test('is inert when pinned repo ops declares no verify', async () => {
    const env = makeActions({ verifyResolution: { state: 'absent' } });

    const result = await env.actions.rollbackVerify(BEAD, BASE_SHA);

    expect(result).toEqual({ ok: true });
    expect(env.runVerify).not.toHaveBeenCalled();
  });

  test('fails closed without a raw run when pinned repo ops is invalid', async () => {
    const env = makeActions({
      verifyResolution: {
        state: 'invalid',
        reason: 'repo_ops_config_invalid'
      }
    });

    const result = await env.actions.rollbackVerify(BEAD, BASE_SHA);

    expect(result).toEqual({ ok: false, reason: 'repo_ops_config_invalid' });
    expect(env.runVerify).not.toHaveBeenCalled();
  });
});

describe('merge click — the three branches (worker-phase2 §6)', () => {
  test('returns the authoritative base-update result head', async () => {
    const result_head_sha = 'd'.repeat(40);
    const h = makeActions({
      updateBranchResult: { state: 'ok', data: result_head_sha }
    });

    const result = await h.actions.updateBase(BEAD);

    expect(result).toEqual({
      ok: true,
      reason: null,
      result_head_sha
    });
    expect(h.gh.updateBranch).toHaveBeenCalledWith(REPO, 304);
    expect(
      h.activity.baseUpdateHead(WS, BEAD, prOf().url, result_head_sha)
    ).toBe(result_head_sha);
  });

  test('fails closed when a base update returns no result head', async () => {
    const h = makeActions({
      updateBranchResult: { state: 'ok', data: true }
    });

    const result = await h.actions.updateBase(BEAD);

    expect(result).toEqual({
      ok: false,
      reason: 'update_branch_failed',
      result_head_sha: null
    });
  });

  test('refuses a bead fenced by an active discard operation', async () => {
    const h = makeActions();
    const snapshot = h.store.snapshot(WS);
    h.store.createDiscardOperation(WS, {
      expected_revision: snapshot.revision,
      operation: {
        operation_id: 'discard-1',
        bead_id: BEAD,
        attempt_id: 'a1',
        source_snapshot: { repo: REPO, branch: BEAD }
      }
    });

    const result = await h.actions.merge(BEAD);

    expect(result).toMatchObject({
      ok: false,
      action: 'refused',
      reason: 'discard_in_progress'
    });
    expect(h.gh.prDetail).not.toHaveBeenCalled();
  });

  test('permits merge after the discard is abandoned', async () => {
    const h = makeActions();
    h.store.createDiscardOperation(WS, {
      expected_revision: h.store.snapshot(WS).revision,
      operation: {
        operation_id: 'discard-1',
        bead_id: BEAD,
        attempt_id: 'a1',
        source_snapshot: { repo: REPO, branch: BEAD }
      }
    });
    h.store.failDiscardOperation(WS, {
      operation_id: 'discard-1',
      expected_phase: 'requested',
      reason: 'archive_failed'
    });
    h.store.forceAbandonDiscardOperation(WS, {
      operation_id: 'discard-1',
      resume: null,
      done: []
    });

    const result = await h.actions.merge(BEAD);

    expect(result).toMatchObject({ ok: true, action: 'merged' });
    expect(h.gh.prDetail).toHaveBeenCalled();
  });

  test('squash-merges a CLEAN pull request', async () => {
    const h = makeActions({ details: [prOf({ merge_state_status: 'CLEAN' })] });

    const r = await h.actions.merge(BEAD);

    expect(r).toMatchObject({ ok: true, action: 'merged', reason: null });
    // Pinned to the gated head — a push landing mid-click cannot slip in.
    expect(h.gh.mergeSquash).toHaveBeenCalledWith(REPO, 304, 'sha-aaa');
    expect(h.gh.updateBranch).not.toHaveBeenCalled();
    expect(h.scheduler.resolveConflict).not.toHaveBeenCalled();
  });

  test('holds the same target through the merge observation without verifying an opted out PR', async () => {
    /** @type {string[]} */
    const events = [];
    const head = '9'.repeat(40);
    const pr = prOf({ head_sha: head });
    const h = makeActions({
      details: [pr],
      afterMerge: {
        state: 'ok',
        data: { ...pr, state: 'MERGED', merged_sha: 'c'.repeat(40) }
      },
      landingTurns: /** @type {any} */ ({
        enabled: async () => true,
        acquire: async () => {
          events.push('held');
          return {
            current: async () => true,
            begin: async () => {
              events.push('writing');
            },
            observe: async (/** @type {string} */ state) => {
              events.push(state);
            },
            release: async () => {
              events.push('released');
            }
          };
        }
      }),
      repoOperations: {
        hasConfig: async () => ({
          ok: true,
          present: false,
          verify_script_path: null,
          verify_opted_out: true
        }),
        ensureVerify: async () => {
          events.push('verify');
        }
      }
    });
    const merge = h.gh.mergeSquash.getMockImplementation();
    h.gh.mergeSquash.mockImplementation(async () => {
      events.push('merge');
      return /** @type {any} */ (merge)();
    });

    const result = await h.actions.merge(BEAD);

    expect(result.action).toBe('merged');
    expect(events).toEqual([
      'held',
      'writing',
      'merge',
      'included',
      'released'
    ]);
  });

  test('settles interactive sessions immediately after moving a merged row to done', async () => {
    const h = makeActions();
    h.store.recordInteractiveSession(WS, {
      bead_id: BEAD,
      kind: 'resolve',
      provider: 'claude',
      pane_id: '%1',
      tmux_session: 'interactive',
      tmux_window: 'resolve',
      launched_at: 10,
      state: 'live'
    });
    const moved = vi.spyOn(h.store, 'moveToDone');
    const settled = vi.spyOn(h.store, 'markInteractiveSessionsSettled');
    h.scheduler.reconcileInteractiveSessions.mockImplementation(async () => {
      expect(
        h.store.snapshot(WS).interactive_sessions[`${BEAD}:resolve`].settled_by
      ).toBe('done');
    });

    const result = await h.actions.merge(BEAD);

    expect(result.ok).toBe(true);
    expect(settled).toHaveBeenCalledWith(WS, BEAD, 'done');
    expect(h.scheduler.reconcileInteractiveSessions).toHaveBeenCalledWith(WS);
    expect(moved.mock.invocationCallOrder[0]).toBeLessThan(
      settled.mock.invocationCallOrder[0]
    );
    expect(settled.mock.invocationCallOrder[0]).toBeLessThan(
      h.scheduler.reconcileInteractiveSessions.mock.invocationCallOrder[0]
    );
  });

  test('refuses a deferred mandatory check when the host changes before admission', async () => {
    let probes = 0;
    const h = makeActions({
      details: [prOf({ head_sha: '9'.repeat(40) })],
      landingTurns: /** @type {any} */ ({
        enabled: async () => ++probes === 1
      }),
      repoOperations: {
        hasConfig: async () => ({
          ok: true,
          present: true,
          verify_script_path: 'verify'
        })
      }
    });

    const result = await h.actions.merge(BEAD);

    expect(result.action).toBe('refused');
    expect(h.gh.mergeSquash).not.toHaveBeenCalled();
  });

  test('refuses the write if an opt-out is removed while waiting for the write fence', async () => {
    let enabled = false;
    const h = makeActions({
      details: [prOf({ head_sha: '9'.repeat(40) })],
      landingTurns: /** @type {any} */ ({
        enabled: async () => true,
        acquire: async () => ({
          current: async () => true,
          begin: async () => {
            enabled = true;
          },
          observe: async () => {},
          release: async () => {}
        })
      }),
      repoOperations: {
        hasConfig: async () => ({
          ok: true,
          present: true,
          verify_opted_out: !enabled,
          verify_script_path: enabled ? 'verify' : null
        })
      }
    });

    const result = await h.actions.merge(BEAD);

    expect(result.action).toBe('refused');
    expect(h.gh.mergeSquash).not.toHaveBeenCalled();
  });

  test('keeps merged settlement durable when immediate pane reconciliation fails', async () => {
    const h = makeActions();
    h.scheduler.reconcileInteractiveSessions.mockRejectedValue(
      new Error('tmux unavailable')
    );
    h.store.recordInteractiveSession(WS, {
      bead_id: BEAD,
      kind: 'resolve',
      provider: 'claude',
      pane_id: '%1',
      tmux_session: 'interactive',
      tmux_window: 'resolve',
      launched_at: 10,
      state: 'live'
    });

    const result = await h.actions.merge(BEAD);

    expect(result.ok).toBe(true);
    expect(
      h.store.snapshot(WS).interactive_sessions[`${BEAD}:resolve`].settled_by
    ).toBe('merged');
  });

  test('refuses a BEHIND pull request', async () => {
    const h = makeActions({
      details: [
        prOf({ merge_state_status: 'BEHIND' }),
        prOf({ merge_state_status: 'CLEAN', head_sha: 'sha-bbb' })
      ]
    });

    const r = await h.actions.merge(BEAD);

    expect(r).toMatchObject({
      ok: false,
      action: 'refused',
      reason: 'base_behind'
    });
    expect(h.gh.updateBranch).not.toHaveBeenCalled();
    expect(h.gh.mergeSquash).not.toHaveBeenCalled();
  });

  test('dispatches a conflict-resolution session for a DIRTY pull request without merging', async () => {
    const h = makeActions({
      details: [prOf({ mergeable: 'CONFLICTING', merge_state_status: 'DIRTY' })]
    });

    const r = await h.actions.merge(BEAD);

    expect(r).toMatchObject({
      ok: true,
      action: 'conflict_resolution',
      attempt_id: 'a2'
    });
    // The observed head branch travels to the scheduler so a deleted
    // worktree can be restored rather than refused (UI-p49g §5.2).
    expect(h.scheduler.resolveConflict).toHaveBeenCalledWith(
      WS,
      BEAD,
      null,
      {},
      BEAD
    );
    expect(h.gh.mergeSquash).not.toHaveBeenCalled();
  });

  test('refuses without merging when the click-time gate is red', async () => {
    const h = makeActions({
      repoOperations: failedVerifyOperations()
    });

    const r = await h.actions.merge(BEAD);

    expect(r).toMatchObject({
      ok: false,
      action: 'verify_blocked',
      reason: 'verify_cmd_failed'
    });
    expect(h.gh.mergeSquash).not.toHaveBeenCalled();
  });

  test('merges a spec-backed PR with current review receipts', async () => {
    const head_sha = 'a'.repeat(40);
    const h = makeActions({
      details: [prOf({ head_sha })],
      bdSpecId: 'docs/spec.md',
      bdMetadata: {
        route: 'spec_backed',
        spec_review: `codex@${'b'.repeat(40)}`,
        impl_review: `self@${head_sha}`
      }
    });

    const result = await h.actions.merge(BEAD);

    expect(result).toMatchObject({ ok: true, action: 'merged' });
  });

  test('merges a spec-backed PR whose head descends from the receipt', async () => {
    const head_sha = 'a'.repeat(40);
    const h = makeActions({
      details: [prOf({ head_sha })],
      bdSpecId: 'docs/spec.md',
      bdMetadata: {
        route: 'spec_backed',
        spec_review: `codex@${'b'.repeat(40)}`,
        impl_review: `self@${'c'.repeat(40)}`
      },
      implReviewAncestry: 'ancestor'
    });

    const result = await h.actions.merge(BEAD);

    expect(result).toMatchObject({ ok: true, action: 'merged' });
    expect(h.observations.get(WS, BEAD)?.review_receipt).toEqual({
      state: 'current',
      head_sha
    });
  });

  test('refuses a spec-backed PR whose head does not descend from the receipt', async () => {
    const h = makeActions({
      details: [prOf({ head_sha: 'a'.repeat(40) })],
      bdSpecId: 'docs/spec.md',
      bdMetadata: {
        route: 'spec_backed',
        spec_review: `codex@${'b'.repeat(40)}`,
        impl_review: `self@${'c'.repeat(40)}`
      },
      implReviewAncestry: 'non_ancestor'
    });

    const result = await h.actions.merge(BEAD);

    expect(result).toMatchObject({
      ok: false,
      reason: 'review_receipt_stale'
    });
    expect(h.observations.get(WS, BEAD)?.review_receipt).toEqual({
      state: 'stale',
      head_sha: 'a'.repeat(40)
    });
    expect(h.gh.mergeSquash).not.toHaveBeenCalled();
  });

  test('refuses a merge whose execution receipt is unbacked', async () => {
    const h = makeActions({
      bdMetadata: {
        unit_plan: '한 유닛 | core:server/core.js',
        exec_receipt: `delegated:sol:high@${'e'.repeat(40)}`
      }
    });

    const result = await h.actions.merge(BEAD);

    expect(result).toMatchObject({
      ok: false,
      reason: 'receipt_unbacked:unit_plan_mismatch'
    });
    expect(h.gh.mergeSquash).not.toHaveBeenCalled();
  });

  // 계약이 `badge` 등급으로 확정한 잔여는 머지를 잠그지 않는다 (UI-h6t1 §3.1).
  test('merges a receipt whose only finding is the badge grade', async () => {
    const h = makeActions({
      bdMetadata: { exec_receipt: `main:bead@${'e'.repeat(40)}` }
    });

    const result = await h.actions.merge(BEAD);

    expect(result).toMatchObject({ ok: true, action: 'merged' });
  });

  test('merges an unbacked receipt under a manual authority bound to this head', async () => {
    const head_sha = 'a'.repeat(40);
    const store = seedStore();
    const queued = store.enqueueMergeManual(WS, {
      expected_revision: store.snapshot(WS).revision,
      entries: [
        { bead_id: BEAD, head_sha, target_base: 'main', external: false }
      ]
    });
    expect(queued.ok).toBe(true);
    const h = makeActions({
      store,
      details: [prOf({ head_sha })],
      bdMetadata: {
        unit_plan: '한 유닛 | core:server/core.js',
        exec_receipt: `delegated:sol:high@${'e'.repeat(40)}`
      }
    });

    const result = await h.actions.merge(BEAD);

    expect(result).toMatchObject({ ok: true, action: 'merged' });
  });

  test('keeps holding an unbacked receipt when the manual authority binds another head', async () => {
    const store = seedStore();
    const queued = store.enqueueMergeManual(WS, {
      expected_revision: store.snapshot(WS).revision,
      entries: [
        {
          bead_id: BEAD,
          head_sha: 'b'.repeat(40),
          target_base: 'main',
          external: false
        }
      ]
    });
    expect(queued.ok).toBe(true);
    const h = makeActions({
      store,
      details: [prOf({ head_sha: 'a'.repeat(40) })],
      bdMetadata: {
        unit_plan: '한 유닛 | core:server/core.js',
        exec_receipt: `delegated:sol:high@${'e'.repeat(40)}`
      }
    });

    const result = await h.actions.merge(BEAD);

    expect(result).toMatchObject({
      ok: false,
      reason: 'receipt_unbacked:unit_plan_mismatch'
    });
    expect(h.gh.mergeSquash).not.toHaveBeenCalled();
  });

  test('merges once the receipt names the dispatch that backs it', async () => {
    const h = makeActions({
      bdMetadata: {
        exec_receipt: `main:bead@${'e'.repeat(40)}`,
        impl_dispatch: 'main'
      }
    });

    const result = await h.actions.merge(BEAD);

    expect(result).toMatchObject({ ok: true, action: 'merged' });
  });

  test('judges a candidate with no attempt record on current metadata alone', async () => {
    const h = makeActions({
      bdMetadata: {
        // Baseline-dependent findings are unsayable without a Worker attempt to
        // compare against, so an externally opened PR is judged only by what
        // current metadata can back on its own.
        exec_receipt: `main:bead@${'e'.repeat(40)}`,
        impl_dispatch: 'main'
      }
    });

    const result = await h.actions.merge(BEAD);

    expect(result).toMatchObject({ ok: true, action: 'merged' });
  });

  test('never judges a baseline-less attempt against an older attempt snapshot', async () => {
    const store = seedStore();
    // An OLDER attempt that did snapshot a baseline. The latest attempt (`a1`)
    // has none, so nothing here may be read as "this key appeared".
    store.appendAttempt(WS, {
      expected_revision: store.snapshot(WS).revision,
      attempt: {
        attempt_id: 'a0',
        bead_id: BEAD,
        repo: REPO,
        target_base: 'main',
        base_oid: 'b'.repeat(40),
        runner: 'claude',
        receipt_baseline: {
          exec_receipt: null,
          impl_entry: null,
          plan_approval: null,
          workflow_mode_source: null,
          impl_dispatch: null
        }
      }
    });
    store.updateAttempt(WS, {
      attempt_id: 'a0',
      patch: { finished_at: 1, status: 'done' }
    });
    const h = makeActions({
      store,
      bdMetadata: {
        exec_receipt: `main:bead@${'e'.repeat(40)}`,
        impl_dispatch: 'main'
      }
    });

    const result = await h.actions.merge(BEAD);

    expect(result).toMatchObject({ ok: true, action: 'merged' });
  });

  test('judges the receipt against the implementation attempt, not a review', async () => {
    const store = seedStore();
    store.updateAttempt(WS, {
      attempt_id: 'a1',
      patch: {
        receipt_baseline: {
          exec_receipt: null,
          impl_entry: null,
          plan_approval: null,
          workflow_mode_source: null,
          impl_dispatch: null
        }
      }
    });
    // A LATER review session attempt for the same bead. It carries no
    // baseline, so winning "latest" would silently skip every
    // baseline-dependent check.
    store.upsertReviewSessionAttempt(WS, {
      attempt_id: 'review:authority-1:x',
      patch: {
        bead_id: BEAD,
        kind: 'review_session',
        status: 'done',
        finished_at: 9_999
      }
    });
    const h = makeActions({
      store,
      bdMetadata: {
        exec_receipt: `main:bead@${'e'.repeat(40)}`,
        impl_dispatch: 'main'
      }
    });

    const result = await h.actions.merge(BEAD);

    expect(result).toMatchObject({ ok: false });
    expect(String(result.reason)).toMatch(/^receipt_unbacked:/);
    expect(h.gh.mergeSquash).not.toHaveBeenCalled();
  });

  // 계보를 볼 수 없다는 사실은 이제 관측 실패가 아니라 그 자체가 `badge` 잔여다
  // (UI-h6t1 §3.1) — 머지는 진행하고 코드만 남는다.
  test('merges a takeover receipt whose lineage no attempt can prove', async () => {
    const h = makeActions({
      bdMetadata: { exec_receipt: `main:takeover@${'e'.repeat(40)}` }
    });

    const result = await h.actions.merge(BEAD);

    expect(result).toMatchObject({ ok: true, action: 'merged' });
  });

  test('fails closed when the ancestry probe cannot answer', async () => {
    const h = makeActions({
      details: [prOf({ head_sha: 'a'.repeat(40) })],
      bdSpecId: 'docs/spec.md',
      bdMetadata: {
        route: 'spec_backed',
        spec_review: `codex@${'b'.repeat(40)}`,
        impl_review: `self@${'c'.repeat(40)}`
      },
      implReviewAncestry: 'probe_error'
    });

    const result = await h.actions.merge(BEAD);

    expect(result).toMatchObject({
      ok: false,
      reason: 'review_receipt_undetermined'
    });
    expect(h.gh.mergeSquash).not.toHaveBeenCalled();
  });

  test('waits for GitHub when the ancestry probe cannot fetch the head (UI-aui8 §3.1)', async () => {
    const h = makeActions({
      details: [prOf({ head_sha: 'a'.repeat(40) })],
      bdSpecId: 'docs/spec.md',
      bdMetadata: {
        route: 'spec_backed',
        spec_review: `codex@${'b'.repeat(40)}`,
        impl_review: `self@${'c'.repeat(40)}`
      },
      implReviewAncestry: 'probe_error'
    });
    const answer = /** @type {any} */ (h.gitRun.getMockImplementation());
    h.gitRun.mockImplementation(async (/** @type {string[]} */ args) =>
      args[0] === 'fetch'
        ? {
            code: 128,
            stdout: '',
            stderr:
              'fatal: unable to access https://github.com/o/r/: Could not resolve host: github.com'
          }
        : answer(args)
    );

    const result = await h.actions.merge(BEAD);

    expect(result).toMatchObject({
      ok: false,
      reason: 'github_unreachable',
      failure_class: 'network',
      wait_point: 'gate_read',
      head_sha: 'a'.repeat(40)
    });
  });

  test('waits for GitHub when the verify candidate cannot fetch the PR head (UI-aui8 §3.1)', async () => {
    const operations = failedVerifyOperations();
    operations.ensureVerify = vi.fn(async () => ({
      ok: false,
      code: 'github_unreachable',
      failure_class: 'network'
    }));
    const h = makeActions({ repoOperations: operations });

    const result = await h.actions.merge(BEAD);

    expect(result).toMatchObject({
      ok: false,
      action: 'refused',
      reason: 'github_unreachable',
      failure_class: 'network',
      wait_point: 'gate_read',
      head_sha: 'sha-aaa'
    });
  });

  test('refuses a merge whose gh call fails, and never cleans up', async () => {
    const h = makeActions({ mergeFails: true });

    const r = await h.actions.merge(BEAD);

    expect(r.ok).toBe(false);
    expect(r.reason).toBe('merge_failed:gh_failed');
    expect(h.calls).not.toContain('bd:setStatus:UI-1:closed');
  });
});

describe('merge click — driver-approved latest probe (UI-yup9)', () => {
  test.each([
    ['CLEAN', prOf({ merge_state_status: 'CLEAN' }), 'clean'],
    ['MERGED', prOf({ state: 'MERGED' }), 'merged'],
    [
      'DIRTY',
      prOf({ mergeable: 'CONFLICTING', merge_state_status: 'DIRTY' }),
      'dirty'
    ]
  ])('classifies latest %s without an effect', async (_label, detail, kind) => {
    const h = makeActions({ details: [detail] });

    const result = await h.actions.probeMergeability(BEAD);

    expect(result).toMatchObject({ ok: true, kind, head_sha: 'sha-aaa' });
    expect(h.gh.updateBranch).not.toHaveBeenCalled();
    expect(h.gh.mergeSquash).not.toHaveBeenCalled();
    expect(h.scheduler.resolveConflict).not.toHaveBeenCalled();
  });

  describe('of a draft PR (UI-yvny §1)', () => {
    const DRAFT = prOf({
      mergeable: 'CONFLICTING',
      merge_state_status: 'DIRTY',
      is_draft: true
    });

    test('blocks a conflicting draft as pr_draft', async () => {
      const h = makeActions({ details: [DRAFT] });

      const result = await h.actions.probeMergeability(BEAD);

      expect(result).toMatchObject({
        ok: false,
        kind: 'blocked',
        reason: 'pr_draft',
        head_sha: 'sha-aaa',
        base_ref: 'main'
      });
    });

    test('refuses a merge of a conflicting draft without a resolver', async () => {
      const h = makeActions({ details: [DRAFT] });

      const result = await h.actions.merge(BEAD);

      expect(result).toMatchObject({
        ok: false,
        action: 'refused',
        reason: 'pr_draft'
      });
      expect(h.scheduler.resolveConflict).not.toHaveBeenCalled();
      expect(h.gh.mergeSquash).not.toHaveBeenCalled();
    });

    test('starts no resolver when the approved conflict turned draft', async () => {
      const h = makeActions({ details: [DRAFT] });

      const result = await h.actions.dispatchConflict(BEAD, {
        head_sha: 'sha-aaa',
        base_ref: 'main',
        head_ref: BEAD
      });

      expect(result).toMatchObject({ ok: false, reason: 'pr_draft' });
      expect(h.scheduler.resolveConflict).not.toHaveBeenCalled();
    });

    test('starts no verification', async () => {
      const repoOperations = failedVerifyOperations();
      const h = makeActions({
        details: [prOf({ is_draft: true })],
        repoOperations
      });

      await h.actions.probeMergeability(BEAD);

      expect(repoOperations.ensureVerify).not.toHaveBeenCalled();
    });

    test('sends no merge command when the PR turned draft after the gate', async () => {
      const h = makeActions({ details: [prOf(), prOf({ is_draft: true })] });

      const result = await h.actions.merge(BEAD);

      expect(result).toMatchObject({ action: 'refused', reason: 'pr_draft' });
      expect(h.gh.mergeSquash).not.toHaveBeenCalled();
    });

    test('gives the landing turn back when the PR turned draft while waiting for it', async () => {
      const release = vi.fn(async () => {});
      const pr = prOf({ head_sha: '9'.repeat(40) });
      const h = makeActions({
        details: [pr, { ...DRAFT, head_sha: pr.head_sha }],
        landingTurns: /** @type {any} */ ({
          enabled: async () => true,
          acquire: async () => ({
            current: async () => true,
            begin: async () => {},
            observe: async () => {},
            release
          })
        }),
        repoOperations: {
          hasConfig: async () => ({
            ok: true,
            present: false,
            verify_script_path: null
          })
        }
      });

      const result = await h.actions.merge(BEAD);

      expect(result).toMatchObject({ action: 'refused', reason: 'pr_draft' });
      expect(h.gh.mergeSquash).not.toHaveBeenCalled();
      expect(release).toHaveBeenCalled();
    });
  });

  describe('of a PR whose merge the user decides (UI-yvny §3)', () => {
    const MARKED = { merge_decision: 'user' };
    const CONFLICTING = prOf({
      mergeable: 'CONFLICTING',
      merge_state_status: 'DIRTY',
      is_draft: true
    });

    /**
     * Actions whose issue changes once the gate has judged it: the base is
     * resolved after that, and again right before the command.
     *
     * @param {{ metadata?: Record<string, unknown>, unreadable?: boolean }} later
     */
    function changedAfterGate(later) {
      /** @type {Record<string, unknown>} */
      const metadata = {};
      let failing = false;
      return makeActions({
        bdMetadata: metadata,
        bdFail: (method) => method === 'readIssue' && failing,
        resolveBase: async () => {
          Object.assign(metadata, later.metadata);
          failing = later.unreadable === true;
          return {
            ok: true,
            base: 'main',
            declared: false,
            remote: 'origin',
            remote_ref: 'refs/remotes/origin/main',
            base_oid: 'a'.repeat(40),
            local_only: false
          };
        }
      });
    }

    test('blocks a conflicting draft with the decision ahead of the draft', async () => {
      const h = makeActions({ details: [CONFLICTING], bdMetadata: MARKED });

      const result = await h.actions.probeMergeability(BEAD);

      expect(result).toMatchObject({
        ok: false,
        kind: 'blocked',
        reason: 'merge_decision_pending',
        head_sha: 'sha-aaa',
        base_ref: 'main'
      });
    });

    test('refuses a merge of a conflicting PR without a resolver', async () => {
      const h = makeActions({ details: [CONFLICTING], bdMetadata: MARKED });

      const result = await h.actions.merge(BEAD);

      expect(result).toMatchObject({
        action: 'refused',
        reason: 'merge_decision_pending'
      });
      expect(h.scheduler.resolveConflict).not.toHaveBeenCalled();
    });

    test('starts no verification', async () => {
      const repoOperations = failedVerifyOperations();
      const h = makeActions({ bdMetadata: MARKED, repoOperations });

      await h.actions.probeMergeability(BEAD);

      expect(repoOperations.ensureVerify).not.toHaveBeenCalled();
    });

    test('sends no merge command when the mark comes after the gate', async () => {
      const h = changedAfterGate({ metadata: MARKED });

      const result = await h.actions.merge(BEAD);

      expect(result).toMatchObject({
        action: 'refused',
        reason: 'merge_decision_pending'
      });
      expect(h.gh.mergeSquash).not.toHaveBeenCalled();
    });

    test('sends no merge command when the issue cannot be read right before it', async () => {
      const h = changedAfterGate({ unreadable: true });

      const result = await h.actions.merge(BEAD);

      expect(result).toMatchObject({
        action: 'refused',
        reason: 'review_receipt_undetermined'
      });
      expect(h.gh.mergeSquash).not.toHaveBeenCalled();
    });

    test('sends no merge command when the mark comes between the last two reads of the issue', async () => {
      const head_sha = '9'.repeat(40);
      /** @type {Record<string, unknown>} */
      const metadata = {};
      let bases = 0;
      const h = makeActions({
        details: [prOf({ head_sha })],
        bdMetadata: metadata,
        // The gate resolves the base before and after the turn. The check
        // right before the send does it once more, and only after it read the
        // issue.
        resolveBase: async () => {
          bases += 1;
          if (bases === 3) {
            Object.assign(metadata, MARKED);
          }
          return { ok: true, base: 'main', base_oid: 'a'.repeat(40) };
        },
        landingTurns: /** @type {any} */ ({
          enabled: async () => true,
          acquire: async () => ({
            current: async () => true,
            begin: async () => {},
            observe: async () => {},
            release: async () => {}
          })
        })
      });

      const result = await h.actions.merge(BEAD);

      expect(result).toMatchObject({
        action: 'refused',
        reason: 'merge_decision_pending',
        head_sha
      });
      expect(h.gh.mergeSquash).not.toHaveBeenCalled();
    });

    test('merges a PR the user left to automatic merge', async () => {
      const store = seedStore();
      store.shelveForMergeDecision(WS, { bead_id: BEAD, pr_url: prOf().url });
      store.setMergeShelved(WS, {
        expected_revision: store.snapshot(WS).revision,
        bead_id: BEAD,
        on: false,
        released_pr_url: prOf().url
      });
      const h = makeActions({ store, bdMetadata: MARKED });

      const result = await h.actions.merge(BEAD);

      expect(result.action).toBe('merged');
    });

    test('sends the merge of a PR the user left to automatic merge on a landing turn', async () => {
      const head_sha = '9'.repeat(40);
      const store = seedStore();
      store.shelveForMergeDecision(WS, { bead_id: BEAD, pr_url: prOf().url });
      store.setMergeShelved(WS, {
        expected_revision: store.snapshot(WS).revision,
        bead_id: BEAD,
        on: false,
        released_pr_url: prOf().url
      });
      const h = makeActions({
        store,
        details: [prOf({ head_sha })],
        bdMetadata: MARKED,
        landingTurns: /** @type {any} */ ({
          enabled: async () => true,
          acquire: async () => ({
            current: async () => true,
            begin: async () => {},
            observe: async () => {},
            release: async () => {}
          })
        })
      });

      await h.actions.merge(BEAD);

      expect(h.gh.mergeSquash).toHaveBeenCalledWith(REPO, 304, head_sha);
    });

    test('lets the click of a person past it and records the judgment with the PR', async () => {
      const head_sha = '9'.repeat(40);
      const h = makeActions({
        details: [prOf({ head_sha })],
        bdMetadata: MARKED
      });

      const confirmed = await h.actions.confirmPin(BEAD, {
        pr_number: 304,
        head_sha
      });

      expect(confirmed).toEqual({ ok: true, merged: false });
      expect(h.observations.get(WS, BEAD)?.merge_decision).toEqual({
        pending: true,
        reason: null
      });
    });
  });

  describe('of an open PR whose issue cannot be read (UI-yvny §1, §7)', () => {
    const DIRTY = { mergeable: 'CONFLICTING', merge_state_status: 'DIRTY' };

    /**
     * Actions whose every second read of the issue fails: the first of each
     * step tells whether the PR belongs to another repository.
     *
     * @param {Partial<import('./gh.js').PrDetail>} pr
     */
    function unread(pr) {
      let reads = 0;
      return makeActions({
        details: [prOf({ head_sha: '9'.repeat(40), ...pr })],
        bdFail: (method) => method === 'readIssue' && ++reads % 2 === 0
      });
    }

    test.each([
      { state: 'conflicting', pr: DIRTY },
      { state: 'outdated', pr: { merge_state_status: 'BEHIND' } }
    ])(
      'waits with a $state PR instead of naming its base to anyone',
      async ({ pr }) => {
        const h = unread(pr);

        const result = await h.actions.probeMergeability(BEAD);

        expect(result).toMatchObject({
          ok: false,
          kind: 'blocked',
          reason: 'review_receipt_undetermined',
          head_sha: '9'.repeat(40)
        });
      }
    );

    test('starts no resolver for a conflict', async () => {
      const h = unread(DIRTY);

      const result = await h.actions.merge(BEAD);

      expect(result).toMatchObject({
        action: 'refused',
        reason: 'review_receipt_undetermined'
      });
      expect(h.scheduler.resolveConflict).not.toHaveBeenCalled();
    });

    test('recovers no interrupted conflict', async () => {
      const h = makeActions({
        originSlug: 'o/r',
        details: [
          prOf({
            ...DIRTY,
            head_sha: '9'.repeat(40),
            is_cross_repository: false
          })
        ],
        gitStdout: (args) =>
          args[0] === 'ls-remote'
            ? `${'a'.repeat(40)}\trefs/heads/main\n`
            : undefined
      });
      const readable = await h.actions.observeConflict(
        BEAD,
        prOf().url,
        '9'.repeat(40)
      );
      // The first read still tells that the PR is this repository's.
      const read = /** @type {any} */ (h.bd.readIssue.getMockImplementation());
      h.bd.readIssue
        .mockImplementationOnce(read)
        .mockRejectedValue(new Error('bd down'));

      const observed = await h.actions.observeConflict(
        BEAD,
        prOf().url,
        '9'.repeat(40)
      );

      expect(readable).toMatchObject({ merge_decision: { pending: false } });
      expect(observed).toBeNull();
    });
  });

  test('blocks latest BEHIND without an effect', async () => {
    const h = makeActions({
      details: [prOf({ merge_state_status: 'BEHIND' })]
    });

    const result = await h.actions.probeMergeability(BEAD);

    expect(result).toMatchObject({
      ok: false,
      kind: 'blocked',
      reason: 'base_behind',
      head_sha: 'sha-aaa'
    });
    expect(h.gh.updateBranch).not.toHaveBeenCalled();
  });

  test('refuses DIRTY without dispatch when the driver disallows it', async () => {
    const h = makeActions({
      details: [prOf({ mergeable: 'CONFLICTING', merge_state_status: 'DIRTY' })]
    });

    const result = await h.actions.merge(BEAD, {
      allow_conflict_resolution: false
    });

    expect(result).toMatchObject({
      ok: false,
      action: 'refused',
      reason: 'conflict_resolution_required'
    });
    expect(h.scheduler.resolveConflict).not.toHaveBeenCalled();
  });

  test('prefers the head branch the driver approved over the re-probed one', async () => {
    const h = makeActions({
      details: [prOf({ mergeable: 'CONFLICTING', merge_state_status: 'DIRTY' })]
    });

    await h.actions.dispatchConflict(BEAD, {
      head_sha: 'sha-aaa',
      base_ref: 'main',
      head_ref: 'approved-branch'
    });

    expect(h.scheduler.resolveConflict).toHaveBeenCalledWith(
      WS,
      BEAD,
      null,
      {},
      'approved-branch'
    );
  });

  test('carries head_ref into the attempt-less fallback when no session is resumable', async () => {
    const store = createQueueStore();
    store.appendAttempt(WS, {
      expected_revision: store.snapshot(WS).revision,
      attempt: {
        attempt_id: 'a1',
        bead_id: BEAD,
        repo: REPO,
        target_base: 'main',
        base_oid: 'b'.repeat(40),
        runner: 'claude'
      }
    });
    // A PR-bearing attempt that never captured a session id: the relaunch path
    // has nothing to resume, so the resolver must fall through to the
    // attempt-less dispatch with the observed head branch intact.
    store.updateAttempt(WS, {
      attempt_id: 'a1',
      patch: {
        finished_at: 10,
        verify_result: /** @type {any} */ ({
          ok: true,
          pr_url: 'https://github.com/o/r/pull/304',
          pr_number: 304
        })
      }
    });
    store.moveToPrWait(WS, {
      bead_id: BEAD,
      attempt_id: 'a1',
      patch: { status: 'done' }
    });
    const h = makeActions({
      store,
      details: [prOf({ mergeable: 'CONFLICTING', merge_state_status: 'DIRTY' })]
    });

    await h.actions.merge(BEAD);

    expect(h.scheduler.dispatchExternalConflict).not.toHaveBeenCalled();
    expect(h.scheduler.resolveConflict).toHaveBeenCalledWith(
      WS,
      BEAD,
      null,
      {},
      BEAD
    );
  });

  test('dispatches one resolver for the exact re-probed DIRTY identity', async () => {
    const h = makeActions({
      details: [prOf({ mergeable: 'CONFLICTING', merge_state_status: 'DIRTY' })]
    });
    const resolution_wait = { queue_bead_id: BEAD, wait_ms: 1_800_000 };

    const result = await h.actions.dispatchConflict(
      BEAD,
      {
        head_sha: 'sha-aaa',
        base_ref: 'main'
      },
      resolution_wait
    );

    expect(result).toMatchObject({
      ok: true,
      action: 'conflict_resolution',
      attempt_id: 'a2'
    });
    expect(h.scheduler.resolveConflict).toHaveBeenCalledTimes(1);
    expect(h.scheduler.resolveConflict).toHaveBeenCalledWith(
      WS,
      BEAD,
      resolution_wait,
      {},
      BEAD
    );
    expect(h.gh.mergeSquash).not.toHaveBeenCalled();
  });

  test('dispatches a fresh attempt-less resolver for a reconciled pr_wait row', async () => {
    const store = createQueueStore();
    store.place(WS, {
      expected_revision: 0,
      bead_id: BEAD,
      lane: 's1'
    });
    store.reconcileExternalPrWait(WS, {
      bead_id: BEAD,
      pr_url: 'https://github.com/o/r/pull/304',
      head_ref: BEAD
    });
    const h = makeActions({
      store,
      external: {
        [BEAD]: {
          bead_id: BEAD,
          pr_url: 'https://github.com/o/r/pull/304',
          pr_number: 304,
          added_at: 1
        }
      },
      details: [prOf({ mergeable: 'CONFLICTING', merge_state_status: 'DIRTY' })]
    });
    const resolution_wait = {
      queue_bead_id: BEAD,
      wait_ms: 1_800_000,
      manual_authority: false
    };

    const result = await h.actions.dispatchConflict(
      BEAD,
      { head_sha: 'sha-aaa', base_ref: 'main' },
      resolution_wait
    );

    expect(result).toMatchObject({
      ok: true,
      action: 'conflict_resolution',
      attempt_id: 'x1'
    });
    expect(h.scheduler.resolveConflict).not.toHaveBeenCalled();
    expect(h.scheduler.dispatchExternalConflict).toHaveBeenCalledWith(
      WS,
      BEAD,
      'main',
      resolution_wait,
      {},
      BEAD
    );
  });

  test('refuses a moved DIRTY identity without dispatching', async () => {
    const h = makeActions({
      details: [
        prOf({
          head_sha: 'sha-new',
          mergeable: 'CONFLICTING',
          merge_state_status: 'DIRTY'
        })
      ]
    });

    const result = await h.actions.dispatchConflict(BEAD, {
      head_sha: 'sha-old',
      base_ref: 'main'
    });

    expect(result).toMatchObject({
      ok: false,
      action: 'refused',
      reason: 'mergeability_identity_changed'
    });
    expect(h.scheduler.resolveConflict).not.toHaveBeenCalled();
  });
});

describe('merge click — a zero exit is not a merge (§6)', () => {
  test('leaves the bead in pr_wait when a merge queue only enqueued the PR', async () => {
    // `gh pr merge` returned 0, but GitHub still reports the PR OPEN: a merge
    // queue accepted it and will land it later. Cleaning up here would close the
    // bead and delete both branches out from under a live PR.
    const h = makeActions({ afterMerge: { state: 'ok', data: prOf() } });

    const r = await h.actions.merge(BEAD);

    expect(r).toMatchObject({
      ok: true,
      action: 'merge_unconfirmed',
      reason: 'merge_pending'
    });
    expect(h.gh.mergeSquash).toHaveBeenCalled();
    expect(h.calls).not.toContain('bd:setStatus:UI-1:closed');
    expect(h.worktree.removeByBranch).not.toHaveBeenCalled();
    const q = h.store.snapshot(WS);
    expect(q.pr_wait.map((/** @type {any} */ e) => e.bead_id)).toEqual([BEAD]);
    expect(q.done).toEqual([]);
    // Nothing is recorded as a cleanup FAILURE either — the poller finishes it
    // when it observes the real MERGED.
    expect(q.cleanup_failed[BEAD]).toBeUndefined();
  });

  test('refuses to clean up when the post-merge re-read cannot be completed', async () => {
    const h = makeActions({
      afterMerge: { state: 'error', reason: 'gh_failed' }
    });

    const r = await h.actions.merge(BEAD);

    expect(r).toMatchObject({
      ok: false,
      action: 'merge_unconfirmed',
      reason: 'merge_state_unconfirmed:gh_failed'
    });
    expect(h.calls).not.toContain('bd:setStatus:UI-1:closed');
    expect(
      h.store.snapshot(WS).pr_wait.map((/** @type {any} */ e) => e.bead_id)
    ).toEqual([BEAD]);
  });

  test('cleans up once the re-read observes MERGED', async () => {
    const h = makeActions();

    const r = await h.actions.merge(BEAD);
    expect(r).toMatchObject({ ok: true, action: 'merged' });
    expect(
      h.store.snapshot(WS).done.map((/** @type {any} */ e) => e.bead_id)
    ).toEqual([BEAD]);
  });
});

describe('merge click — the send record (UI-yvny §4)', () => {
  const MINUTE = 60_000;
  const DEADLINE = 1000 + 30 * MINUTE;
  const LOST = /** @type {any} */ ({
    state: 'error',
    reason: 'gh_failed',
    failure_class: 'network'
  });

  /** @param {{ snapshot: (workspace: string) => any }} store */
  const sendOf = (store) => store.snapshot(WS).merge_sends?.[prOf().url];

  test('saves the send before the command leaves', async () => {
    const h = makeActions();
    /** @type {any} */
    let on_disk;
    h.gh.mergeSquash.mockImplementationOnce(async () => {
      on_disk = sendOf(createQueueStore());
      return LOST;
    });

    await h.actions.merge(BEAD);

    expect(on_disk).toMatchObject({
      bead_id: BEAD,
      pr_url: prOf().url,
      head_sha: 'sha-aaa',
      target_base: 'main',
      turn_id: null,
      sent_at: 1000,
      deadline_at: DEADLINE,
      process: null,
      exit: null
    });
  });

  test('adds the process and the exit of the command as each becomes known', async () => {
    const h = makeActions();
    /** @type {any} */
    let running;
    /** @type {any} */ (h.gh).withSpawnReport = (
      /** @type {(pid: number) => void} */ report
    ) => ({
      mergeSquash: async () => {
        report(process.pid);
        running = sendOf(h.store);
        return LOST;
      }
    });

    await h.actions.merge(BEAD);

    expect(running).toMatchObject({
      process: { pid: process.pid, started_at: expect.any(Number) },
      exit: null
    });
    expect(sendOf(h.store).exit).toEqual({
      at: 1000,
      reason: 'merge_failed:network'
    });
  });

  test('sends nothing when the send cannot be saved', async () => {
    const h = makeActions();
    vi.spyOn(h.store, 'recordMergeSend').mockImplementation(() => {
      throw new Error('disk full');
    });

    const result = await h.actions.merge(BEAD);

    expect(result).toMatchObject({ ok: false, action: 'refused' });
    expect(h.gh.mergeSquash).not.toHaveBeenCalled();
  });

  test('sends one command for one request across a lost reply and a restart', async () => {
    const first = makeActions();
    first.gh.mergeSquash.mockResolvedValueOnce(LOST);
    await first.actions.merge(BEAD);
    const next = makeActions({
      store: createQueueStore(),
      now: () => 1000 + 5 * MINUTE
    });

    const result = await next.actions.merge(BEAD);

    expect(result).toMatchObject({
      action: 'merge_unconfirmed',
      confirm_deadline_at: DEADLINE
    });
    expect(first.gh.mergeSquash).toHaveBeenCalledTimes(1);
    expect(next.gh.mergeSquash).not.toHaveBeenCalled();
  });

  test('asks for the outcome of an open send before gating the PR', async () => {
    const first = makeActions();
    first.gh.mergeSquash.mockResolvedValueOnce(LOST);
    await first.actions.merge(BEAD);
    const repoOperations = failedVerifyOperations();
    const next = makeActions({ store: createQueueStore(), repoOperations });

    const result = await next.actions.merge(BEAD);

    expect(result.action).toBe('merge_unconfirmed');
    expect(repoOperations.ensureVerify).not.toHaveBeenCalled();
  });

  test('sends nothing for a merge another look settled during the read', async () => {
    const h = makeActions();
    h.gh.mergeSquash.mockResolvedValueOnce(LOST);
    await h.actions.merge(BEAD);
    h.gh.prDetail.mockImplementationOnce(async () => {
      h.store.settleUnlandedMerge(WS, {
        ...sendOf(h.store),
        reason: 'merge_not_landed'
      });
      return { state: 'ok', data: prOf() };
    });

    const result = await h.actions.merge(BEAD);

    expect(result).toMatchObject({
      action: 'refused',
      reason: 'retry_exhausted:merge_not_landed'
    });
    expect(h.gh.mergeSquash).toHaveBeenCalledTimes(1);
  });

  test('waits for GitHub while the outcome of an open send cannot be read', async () => {
    const first = makeActions();
    first.gh.mergeSquash.mockResolvedValueOnce(LOST);
    await first.actions.merge(BEAD);
    const next = makeActions({ store: createQueueStore(), details: [LOST] });

    const result = await next.actions.merge(BEAD);

    expect(result).toMatchObject({
      reason: 'github_unreachable',
      failure_class: 'network',
      wait_point: 'merge_confirm'
    });
    expect(sendOf(next.store)).toBeDefined();
  });

  test('ends a refused merge whose PR reads draft right after the refusal', async () => {
    const h = makeActions({
      mergeFails: true,
      details: [prOf(), prOf(), prOf({ is_draft: true })]
    });

    const result = await h.actions.merge(BEAD);

    expect(result).toMatchObject({
      ok: false,
      action: 'refused',
      reason: 'retry_exhausted:pr_draft'
    });
    expect(sendOf(h.store)).toBeUndefined();
    expect(h.store.snapshot(WS).auto_merge_skips[BEAD]).toMatchObject({
      head_sha: 'sha-aaa',
      reason: 'retry_exhausted:pr_draft'
    });
  });

  test('closes the send when GitHub names why it refused', async () => {
    const h = makeActions();
    h.gh.mergeSquash.mockResolvedValueOnce(
      /** @type {any} */ ({ state: 'error', reason: 'protected_branch' })
    );

    const result = await h.actions.merge(BEAD);

    expect(result.reason).toBe('retry_exhausted:merge_failed:protected_branch');
    expect(h.gh.mergeSquash).toHaveBeenCalledTimes(1);
    expect(h.store.snapshot(WS)).toMatchObject({ merge_sends: {} });
  });

  test.each([
    { reason: 'gh_missing' },
    { reason: 'origin_unresolvable' },
    { reason: 'protected_branch' },
    { reason: 'gh_failed', failure_class: 'auth' }
  ])(
    'excludes the commit of a sent merge GitHub refused with %j',
    async (refusal) => {
      const h = makeActions();
      h.gh.mergeSquash.mockResolvedValueOnce(
        /** @type {any} */ ({ state: 'error', ...refusal })
      );

      await h.actions.merge(BEAD);

      expect(h.store.snapshot(WS).auto_merge_skips[BEAD]).toMatchObject({
        head_sha: 'sha-aaa',
        reason: `retry_exhausted:merge_failed:${refusal.failure_class ?? refusal.reason}`
      });
    }
  );

  /**
   * A store whose waiting PR is a completion root at `head_sha`.
   *
   * @param {string} head_sha
   */
  function rootedStore(head_sha) {
    const store = seedStore();
    store.toggleAutoMerge(WS, {
      expected_revision: store.snapshot(WS).revision,
      on: true
    });
    store.enqueueCompletionIntent(WS, {
      root_bead_id: BEAD,
      source_attempt_id: 'a1',
      target_base: 'main',
      subject: {
        role: 'root',
        bead_id: BEAD,
        pr_url: prOf().url,
        head_sha,
        base_sha: 'b'.repeat(40),
        merged_sha: null
      }
    });
    return store;
  }

  test('ends a completion root whose sent merge GitHub refused for a known reason', async () => {
    const head_sha = '9'.repeat(40);
    const h = makeActions({
      store: rootedStore(head_sha),
      details: [prOf({ head_sha })]
    });
    h.gh.mergeSquash.mockResolvedValue(
      /** @type {any} */ ({ state: 'error', reason: 'protected_branch' })
    );
    const driver = createCompletionActionDriver({
      workspace: WS,
      store: h.store,
      prActions: h.actions
    });

    await driver.onMergeResult(BEAD, BEAD, await h.actions.merge(BEAD));

    expect(h.store.snapshot(WS)).toMatchObject({
      merge_queue: [],
      completion_intents: {
        [BEAD]: {
          phase: 'needs_human',
          terminal_reason: {
            reason: 'retry_exhausted:merge_failed:protected_branch'
          }
        }
      }
    });
  });

  test('sends nothing for a root whose refusals already used up its deadline', async () => {
    const head_sha = '9'.repeat(40);
    const store = rootedStore(head_sha);
    store.noteMergeRefusal(WS, {
      root_bead_id: BEAD,
      reason: 'landing_owner_changed',
      next_at: 0
    });
    const h = makeActions({
      store,
      details: [prOf({ head_sha })],
      now: () => Date.now() + 31 * MINUTE
    });

    const result = await h.actions.merge(BEAD);

    expect(result).toMatchObject({
      action: 'refused',
      reason: 'retry_exhausted:landing_owner_changed',
      head_sha
    });
    expect(h.gh.mergeSquash).not.toHaveBeenCalled();
  });

  test('closes the send once the PR is observed merged', async () => {
    const first = makeActions();
    first.gh.mergeSquash.mockResolvedValueOnce(LOST);
    await first.actions.merge(BEAD);
    const next = makeActions({
      store: createQueueStore(),
      details: [prOf({ state: 'MERGED', merged_sha: 'c'.repeat(40) })]
    });

    const result = await next.actions.merge(BEAD);

    expect(result.action).toBe('already_merged');
    expect(next.store.snapshot(WS)).toMatchObject({ merge_sends: {} });
  });
});

describe('post-merge cleanup — the pr-finish contract ORDER (§6)', () => {
  test('clears a base containment failure after a successful cleanup retry', async () => {
    let fail_fetch = true;
    const h = makeActions({
      gitFail: (args) => fail_fetch && args[0] === 'fetch'
    });

    await h.actions.merge(BEAD);
    fail_fetch = false;
    const result = await h.actions.retryCleanup(BEAD);

    expect(result).toMatchObject({ ok: true, step: null, reason: null });
    expect(h.store.snapshot(WS).cleanup_failed[BEAD]).toBeUndefined();
  });

  test('refuses a cleanup retry while an active discard owns the bead', async () => {
    const h = makeActions();
    h.store.recordCleanupFailure(WS, {
      bead_id: BEAD,
      step: 'post_merge_verify',
      reason: 'verify_cmd_failed'
    });
    h.store.createDiscardOperation(WS, {
      expected_revision: h.store.snapshot(WS).revision,
      operation: {
        operation_id: 'discard-1',
        bead_id: BEAD,
        attempt_id: 'a1',
        source_snapshot: { repo: REPO, branch: BEAD }
      }
    });

    const result = await h.actions.retryCleanup(BEAD);

    expect(result).toMatchObject({
      ok: false,
      reason: 'discard_in_progress'
    });
    expect(h.calls).toEqual([]);
  });

  test('permits cleanup after the discard is abandoned', async () => {
    const h = makeActions();
    h.store.recordCleanupFailure(WS, {
      bead_id: BEAD,
      step: 'post_merge_verify',
      reason: 'verify_cmd_failed'
    });
    h.store.createDiscardOperation(WS, {
      expected_revision: h.store.snapshot(WS).revision,
      operation: {
        operation_id: 'discard-1',
        bead_id: BEAD,
        attempt_id: 'a1',
        source_snapshot: { repo: REPO, branch: BEAD }
      }
    });
    h.store.failDiscardOperation(WS, {
      operation_id: 'discard-1',
      expected_phase: 'requested',
      reason: 'archive_failed'
    });
    h.store.forceAbandonDiscardOperation(WS, {
      operation_id: 'discard-1',
      resume: null,
      done: []
    });

    const result = await h.actions.retryCleanup(BEAD);

    expect(result.reason).not.toBe('discard_in_progress');
    expect(h.calls.length).toBeGreaterThan(0);
  });

  test('replays the complete cleanup from a prerecorded completion operation', async () => {
    const h = makeActions({
      verify: VERIFY_CFG,
      verifyResults: [{ ok: true, reason: 'ok' }]
    });
    h.store.enqueueCompletionIntent(WS, {
      root_bead_id: BEAD,
      source_attempt_id: 'a1',
      target_base: 'main',
      subject: {
        role: 'root',
        bead_id: BEAD,
        pr_url: 'https://github.com/o/r/pull/304',
        head_sha: 'a'.repeat(40),
        base_sha: 'b'.repeat(40),
        merged_sha: 'b'.repeat(40)
      }
    });
    h.store.setCompletionSubject(WS, {
      root_bead_id: BEAD,
      phase: 'cleaning',
      subject: h.store.snapshot(WS).completion_intents[BEAD].subject
    });
    h.store.prepareCompletionOp(WS, {
      root_bead_id: BEAD,
      phase: 'cleaning',
      op: {
        op_id: 'cleanup-1',
        kind: 'retry_cleanup',
        failure_key: {
          stage: 'post_merge_verify',
          reason: 'verify_cmd_failed',
          subject_sha: 'b'.repeat(40),
          base_sha: 'b'.repeat(40),
          result_digest: 'c'.repeat(64)
        },
        attempt_id: null,
        status: 'prepared'
      }
    });

    const result = await h.actions.resumeCompletionCleanup(BEAD);
    expect(result).toMatchObject({ ok: true, step: null, reason: null });
    const queue = h.store.snapshot(WS);
    expect(
      queue.done.map((/** @type {any} */ entry) => entry.bead_id)
    ).toContain(BEAD);
    expect(queue.completion_intents[BEAD]).toMatchObject({
      phase: 'completed',
      active_op: null
    });
    expect(h.worktree.removeCompleted).toHaveBeenCalledTimes(1);
    expect(h.bd.setStatus).toHaveBeenCalledWith(BEAD, 'closed');
  });
});

describe('post-merge cleanup — the retired child sweep (UI-ruwu §6)', () => {
  const MERGED = 'c'.repeat(40);

  /**
   * The queue a build that still ran the child sweep left behind. Its stop is
   * rewritten in the persisted file because no current code path writes the
   * `child_sweep` spelling any more.
   *
   * @param {{ keep_failure: boolean }} options
   */
  async function storeLeftAtChildSweep({ keep_failure }) {
    const first = makeActions({
      removeByBranchResult: {
        ok: false,
        removed: true,
        reason: 'ref_delete_failed',
        worktree_removed: true,
        branch_removed: false
      }
    });
    await first.actions.merge(BEAD);
    const file = queueFilePath(WS);
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    raw.pr_wait[0].cleanup_cursor = 'child_sweep';
    if (keep_failure) {
      raw.cleanup_failed[BEAD].step = 'child_sweep';
    } else {
      delete raw.cleanup_failed[BEAD];
    }
    fs.writeFileSync(file, JSON.stringify(raw));
    return createQueueStore();
  }

  test('lists the cleanup steps without a child sweep', () => {
    expect(CLEANUP_STEPS).toEqual([
      'base_containment',
      'repo_operations',
      'post_merge_jobs',
      'branch_cleanup',
      'parent_close'
    ]);
  });

  test('retries a stored child_sweep failure from branch_cleanup', async () => {
    const store = await storeLeftAtChildSweep({ keep_failure: true });
    const env = makeActions({
      store,
      details: [prOf({ state: 'MERGED', merged_sha: MERGED })]
    });

    await env.actions.retryCleanup(BEAD);

    expect(env.steps).toEqual(['branch_cleanup', 'parent_close', '(cleared)']);
  });

  test('resumes a stored child_sweep cursor on boot', async () => {
    const store = await storeLeftAtChildSweep({ keep_failure: false });
    const env = makeActions({
      ...ON_BASE,
      store,
      details: [prOf({ state: 'MERGED', merged_sha: MERGED })],
      repoOperations: { hasConfig: async () => ({ ok: true, present: false }) }
    });

    await env.actions.resumeRepoOperations();

    expect(
      env.store.snapshot(WS).pr_wait.map((/** @type {any} */ e) => e.bead_id)
    ).toEqual([]);
  });

  test('converts no deferred child into a carryover when it closes the parent', async () => {
    const env = makeActions({
      bdMetadata: {
        child_disposition: 'deferred',
        plan_path: 'docs/superpowers/plans/2026-09-01-example-plan.md',
        plan_task_anchor: 'Phase 2'
      }
    });
    const bd = /** @type {any} */ (env.bd);
    bd.listChildren = vi.fn(async () => [
      { id: `${BEAD}.2`, status: 'open', parent_child_dep: true }
    ]);
    bd.createTopLevelIssue = vi.fn(async () => 'UI-9');

    await env.actions.merge(BEAD);

    expect(bd.createTopLevelIssue).not.toHaveBeenCalled();
  });
});

describe('post-merge cleanup retry records', () => {
  test.each([false, true])(
    'runs the coordinator through the bounded cleanup retry sequence (recovers=%s)',
    async (recovers) => {
      const failure = { ok: false, removed: false, reason: 'observe_failed' };
      const h = makeActions({ removeByBranchResult: failure });
      await h.actions.merge(BEAD);
      const subject = {
        role: /** @type {const} */ ('root'),
        bead_id: BEAD,
        pr_url: 'https://github.com/o/r/pull/304',
        head_sha: 'a'.repeat(40),
        base_sha: 'b'.repeat(40),
        merged_sha: 'c'.repeat(40)
      };
      h.store.enqueueCompletionIntent(WS, {
        root_bead_id: BEAD,
        source_attempt_id: 'a1',
        target_base: 'main',
        subject
      });
      h.store.setCompletionSubject(WS, {
        root_bead_id: BEAD,
        phase: 'cleaning',
        subject
      });
      const driver = createCompletionActionDriver({
        workspace: WS,
        store: h.store,
        prActions: h.actions
      });

      for (let round = 0; round < 3; round++) {
        const queue = h.store.snapshot(WS);
        const intent = queue.completion_intents[BEAD];
        const fact = await driver.observe(BEAD, intent);
        const action = decideCompletionAction({
          auto_merge: true,
          intent,
          fact,
          now: queue.cleanup_failed[BEAD].next_retry_at
        });
        expect(action).toEqual({ kind: 'retry_cleanup' });
        if (!action) {
          throw new Error('cleanup retry action missing');
        }
        failure.ok = recovers && round === 2;
        await driver.onAction(BEAD, action, intent);
      }
      const after = h.store.snapshot(WS);
      const fact = await driver.observe(BEAD, after.completion_intents[BEAD]);
      const action = decideCompletionAction({
        auto_merge: true,
        intent: after.completion_intents[BEAD],
        fact,
        now: 1_000_000
      });

      expect(h.worktree.removeCompleted).toHaveBeenCalledTimes(4);
      if (recovers) {
        expect(after.completion_intents[BEAD]).toMatchObject({
          phase: 'completed',
          terminal_reason: null
        });
        expect(after.cleanup_failed[BEAD]).toBeUndefined();
        expect(action).toBeNull();
      } else {
        expect(action).toEqual({
          kind: 'needs_human',
          reason: 'retry_exhausted:cleanup_failed:worktree_remove_failed',
          terminal: true
        });
      }
      expect(after).not.toHaveProperty('hold');
    }
  );

  test('ignores a repository operation retry budget when recording a base failure', async () => {
    const h = makeActions({ gitFail: (args) => args[0] === 'fetch' });
    h.store.recordCleanupFailure(WS, {
      bead_id: BEAD,
      step: 'repo_operations',
      reason: 'script_failed',
      retryable: true,
      retry_count: 2
    });

    await h.actions.retryCleanup(BEAD);

    expect(h.store.snapshot(WS).cleanup_failed[BEAD]).toMatchObject({
      step: 'base_containment',
      retry_count: 0,
      next_retry_at: 61_000
    });
  });

  test('persists consecutive observation failures with bounded retry deadlines', async () => {
    const h = makeActions({
      removeByBranchResult: {
        ok: false,
        removed: false,
        reason: 'observe_failed'
      }
    });

    await h.actions.merge(BEAD);

    expect(h.store.snapshot(WS).cleanup_failed[BEAD]).toMatchObject({
      step: 'branch_cleanup',
      retryable: true,
      retry_count: 0,
      next_retry_at: 61_000
    });

    await h.actions.retryCleanup(BEAD);
    expect(h.store.snapshot(WS).cleanup_failed[BEAD]).toMatchObject({
      retry_count: 1,
      next_retry_at: 301_000
    });
    await h.actions.retryCleanup(BEAD);
    expect(h.store.snapshot(WS).cleanup_failed[BEAD]).toMatchObject({
      retry_count: 2,
      next_retry_at: 901_000
    });
    await h.actions.retryCleanup(BEAD);
    expect(h.store.snapshot(WS).cleanup_failed[BEAD]).toMatchObject({
      retryable: true,
      retry_count: 3
    });
    expect(h.store.snapshot(WS).cleanup_failed[BEAD]).not.toHaveProperty(
      'next_retry_at'
    );
  });

  test('records a base observation failure with the first retry deadline', async () => {
    const h = makeActions({ gitFail: (args) => args[0] === 'fetch' });

    await h.actions.merge(BEAD);

    expect(h.store.snapshot(WS).cleanup_failed[BEAD]).toMatchObject({
      step: 'base_containment',
      reason: 'base_fetch_failed',
      retryable: true,
      retry_count: 0,
      next_retry_at: 61_000
    });
  });

  test('drops the retry deadline when an observation failure becomes deterministic', async () => {
    const failure = { ok: false, removed: false, reason: 'observe_failed' };
    const h = makeActions({ removeByBranchResult: failure });
    await h.actions.merge(BEAD);
    failure.reason = 'dirty_unique';

    await h.actions.retryCleanup(BEAD);

    expect(h.store.snapshot(WS).cleanup_failed[BEAD]).toMatchObject({
      retryable: false,
      retry_count: 1
    });
    expect(h.store.snapshot(WS).cleanup_failed[BEAD]).not.toHaveProperty(
      'next_retry_at'
    );
  });

  test('restarts the retry count after a deterministic failure', async () => {
    const failure = { ok: false, removed: false, reason: 'dirty_unique' };
    const h = makeActions({ removeByBranchResult: failure });
    await h.actions.merge(BEAD);
    failure.reason = 'observe_failed';

    await h.actions.retryCleanup(BEAD);

    expect(h.store.snapshot(WS).cleanup_failed[BEAD]).toMatchObject({
      retryable: true,
      retry_count: 0,
      next_retry_at: 61_000
    });
  });

  test('finishes remaining cleanup after a human removes the blocked worktree', async () => {
    const h = makeActions();
    h.worktree.removeCompleted.mockResolvedValueOnce({
      ok: false,
      removed: false,
      reason: 'dirty_unique'
    });
    await h.actions.merge(BEAD);
    h.worktree.removeCompleted.mockResolvedValueOnce({
      ok: true,
      removed: false,
      reason: null
    });
    h.store.enqueueCompletionIntent(WS, {
      root_bead_id: BEAD,
      source_attempt_id: 'a1',
      target_base: 'main',
      subject: {
        role: 'root',
        bead_id: BEAD,
        pr_url: 'https://github.com/o/r/pull/304',
        head_sha: 'a'.repeat(40),
        base_sha: 'b'.repeat(40),
        merged_sha: 'c'.repeat(40)
      }
    });
    h.store.prepareCompletionOp(WS, {
      root_bead_id: BEAD,
      phase: 'cleaning',
      op: {
        op_id: 'cleanup-manual-removal',
        kind: 'retry_cleanup',
        failure_key: {
          stage: 'branch_cleanup',
          reason: 'worktree_remove_failed',
          subject_sha: 'c'.repeat(40),
          base_sha: BASE_SHA,
          result_digest: 'e'.repeat(64)
        },
        attempt_id: null,
        status: 'prepared'
      }
    });

    const result = await h.actions.resumeCompletionCleanup(BEAD);

    expect(result.ok).toBe(true);
    expect(h.store.snapshot(WS).cleanup_failed[BEAD]).toBeUndefined();
    expect(h.store.snapshot(WS).done).toContainEqual(
      expect.objectContaining({ bead_id: BEAD })
    );
    expect(h.calls).toContain('git:push origin');
  });
});

describe('post-merge cleanup — bd status after a LATE failure (§6)', () => {
  test('leaves bd untouched when the branch cleanup fails — it now runs BEFORE the close', async () => {
    const h = makeActions({
      // The local branch delete fails and the confirming `rev-parse --verify`
      // still finds the branch → the cleanup stops at `branch_cleanup`, which
      // in the contract-aligned order is one step BEFORE the parent close.
      removeByBranchResult: {
        ok: false,
        removed: true,
        reason: 'ref_delete_failed',
        worktree_removed: true,
        branch_removed: false
      }
    });
    h.bd.readStatus.mockImplementation(async (/** @type {string} */ id) => {
      h.calls.push(`bd:readStatus:${id}`);
      return h.bd_status.get(id) ?? 'closed';
    });
    h.bd.setStatus.mockImplementation(
      async (/** @type {string} */ id, /** @type {string} */ s) => {
        h.calls.push(`bd:setStatus:${id}:${s}`);
        h.bd_status.set(id, s);
      }
    );

    const requested = await h.actions.merge(BEAD);
    expect(requested).toMatchObject({ ok: false, action: 'merged' });
    expect(h.store.snapshot(WS).cleanup_failed[BEAD]).toMatchObject({
      step: 'branch_cleanup',
      reason: 'local_branch_delete_failed',
      detail:
        'manager_reason=ref_delete_failed worktree_removed=true branch_removed=false'
    });
    // Nothing closed the parent, so there is nothing to restore — `resolved`
    // still holds by itself.
    expect(h.calls).not.toContain('bd:setStatus:UI-1:closed');
    expect(h.calls).not.toContain('bd:setStatus:UI-1:resolved');
    expect(h.store.snapshot(WS).cleanup_failed[BEAD]).toMatchObject({
      step: 'branch_cleanup',
      bd_restore: null
    });
  });

  test('restores the bead when the close WROTE but its readback did not confirm', async () => {
    const h = makeActions();
    // bd took the write and then stopped answering reads: `closed` may well
    // have landed, so the restore must run rather than assume nothing happened.
    h.bd.readStatus.mockImplementation(async (/** @type {string} */ id) => {
      h.calls.push(`bd:readStatus:${id}`);
      throw new Error('bd down');
    });

    const requested = await h.actions.merge(BEAD);
    expect(requested).toMatchObject({ ok: false, action: 'merged' });
    expect(h.store.snapshot(WS).cleanup_failed[BEAD]).toMatchObject({
      step: 'parent_close',
      reason: 'bd_close_failed'
    });
    expect(h.calls).toContain('bd:setStatus:UI-1:resolved');
    // The restore's own readback failed too — recorded, never left silent.
    expect(h.store.snapshot(WS).cleanup_failed[BEAD]).toMatchObject({
      step: 'parent_close',
      bd_restore: 'restore_failed'
    });
    // The parent close is LAST now, so the branch cleanup already ran.
    expect(h.worktree.removeCompleted).toHaveBeenCalled();
  });

  test('does not touch bd when the cleanup stops BEFORE the parent close', async () => {
    const h = makeActions({ gitFail: (args) => args[0] === 'fetch' });

    const r = await h.actions.merge(BEAD);

    expect(r).toMatchObject({ ok: false, cleanup_step: 'base_containment' });
    expect(h.bd.setStatus).not.toHaveBeenCalled();
    expect(h.store.snapshot(WS).cleanup_failed[BEAD].bd_restore).toBeNull();
  });
});

describe('post-merge cleanup — what step 1 did to the LOCAL checkout', () => {
  test.each([
    ['preserved', 'dirty_conflict'],
    ['synced', 'rebased_and_pushed'],
    ['failed', 'sync_failure']
  ])('reports %s:%s without stopping cleanup', async (result, reason) => {
    const h = makeActions({
      gitBranch: 'main',
      baseSyncOutput: JSON.stringify({ result, reason })
    });

    const r = await h.actions.merge(BEAD);

    expect(r).toMatchObject({
      ok: true,
      base_sync: `base_sync:${result}:${reason}`
    });
    expect(h.store.snapshot(WS).cleanup_failed[BEAD]).toBeUndefined();
  });

  test('delegates local checkout changes to the installed helper', async () => {
    const h = makeActions({ gitBranch: 'main' });

    await h.actions.merge(BEAD);

    expect(
      h.git_argv.filter((args) =>
        ['status', 'merge', 'reset', 'rebase'].includes(args[0])
      )
    ).toEqual([]);
    expect(h.runBaseSync).toHaveBeenCalledExactlyOnceWith(
      'python3',
      [
        h.sync_script,
        '--repo',
        REPO,
        '--remote',
        'origin',
        '--base',
        'main',
        '--target-sha',
        BASE_SHA
      ],
      { cwd: REPO, encoding: 'utf8' }
    );
  });

  test('syncs a dirty checkout while preserving the fetched containment SHA', async () => {
    const h = makeActions({
      gitBranch: 'main',
      gitStatus: ' M app/x.js\n',
      baseSyncOutput: JSON.stringify({
        result: 'synced',
        reason: 'fast_forwarded_with_exact_overlay',
        target_sha: 'e'.repeat(40)
      })
    });

    const r = await h.actions.merge(BEAD);

    expect(r).toMatchObject({
      ok: true,
      base_sync: 'base_sync:synced:fast_forwarded_with_exact_overlay'
    });
    expect(h.git_argv).toContainEqual([
      'merge-base',
      '--is-ancestor',
      'c'.repeat(40),
      BASE_SHA
    ]);
    expect(h.store.snapshot(WS).cleanup_failed[BEAD]).toBeUndefined();
  });

  test('uses a Codex-only workflow installation', async () => {
    const h = makeActions({ gitBranch: 'main', baseSyncRunner: 'codex' });

    const r = await h.actions.merge(BEAD);

    expect(r.base_sync).toBe('base_sync:synced:fast_forwarded');
    expect(h.runBaseSync).toHaveBeenCalledWith(
      'python3',
      expect.arrayContaining([h.sync_script]),
      expect.any(Object)
    );
  });

  test('leaves a different branch untouched without invoking the helper', async () => {
    const h = makeActions({ gitBranch: 'feature' });

    const r = await h.actions.merge(BEAD);

    expect(r).toMatchObject({ ok: true, base_sync: 'fetch_only:not_on_base' });
    expect(h.runBaseSync).not.toHaveBeenCalled();
  });

  test('records a missing script without failing cleanup', async () => {
    const h = makeActions({ gitBranch: 'main', baseSyncInstalled: false });

    const r = await h.actions.merge(BEAD);

    expect(r).toMatchObject({
      ok: true,
      base_sync: 'base_sync:failed:script_missing'
    });
    expect(h.runBaseSync).not.toHaveBeenCalled();
  });

  test.each([
    [Object.assign(new Error('nonzero exit'), { code: 1 }), '1'],
    [
      Object.assign(new Error('sync failed'), {
        code: 1,
        stdout: '{"result":"failed","reason":"projectmgr_unavailable"}'
      }),
      'projectmgr_unavailable'
    ],
    [
      Object.assign(new Error('broken output'), {
        code: 1,
        stdout: 'not json'
      }),
      '1'
    ],
    [
      Object.assign(new Error('inconsistent output'), {
        code: 1,
        stdout: '{"result":"synced","reason":"fast_forwarded"}'
      }),
      '1'
    ],
    [
      Object.assign(new Error('python unavailable'), { code: 'ENOENT' }),
      'ENOENT'
    ],
    [new Error('execution failed'), 'script_error']
  ])(
    'records an execution failure without failing cleanup: %s',
    async (error, reason) => {
      const h = makeActions({ gitBranch: 'main', baseSyncError: error });

      const r = await h.actions.merge(BEAD);

      expect(r).toMatchObject({
        ok: true,
        base_sync: `base_sync:failed:${reason}`
      });
      expect(h.runBaseSync).toHaveBeenCalledTimes(1);
    }
  );

  test.each([
    ['not json', 'invalid_json'],
    ['null', 'invalid_response'],
    ['{}', 'invalid_response'],
    ['{"result":"synced","reason":7}', 'invalid_response']
  ])(
    'records invalid helper output without failing cleanup: %s',
    async (stdout, reason) => {
      const h = makeActions({ gitBranch: 'main', baseSyncOutput: stdout });

      const r = await h.actions.merge(BEAD);

      expect(r).toMatchObject({
        ok: true,
        base_sync: `base_sync:failed:${reason}`
      });
    }
  );

  test('still stops when the fetched base does not contain the merge', async () => {
    const h = makeActions({
      gitBranch: 'main',
      gitStatus: '',
      gitResult: (args) => (args[0] === 'merge-base' ? 1 : null)
    });

    const r = await h.actions.merge(BEAD);

    expect(r).toMatchObject({ ok: false, cleanup_step: 'base_containment' });
    expect(h.store.snapshot(WS).cleanup_failed[BEAD]).toMatchObject({
      step: 'base_containment',
      reason: 'deployment_target_not_covering_merge',
      // This step runs no command, so the token's own sentence is the summary
      // the card and the timeline read (UI-8wpb §6 row 4).
      summary: '배포 대상 base가 이 머지 커밋을 포함하지 않습니다.'
    });
  });

  test('records the token sentence as summary for a step that printed nothing', async () => {
    const h = makeActions({
      bdFail: (/** @type {string} */ method) => method === 'setStatus'
    });

    await h.actions.merge(BEAD);

    expect(h.store.snapshot(WS).cleanup_failed[BEAD]).toMatchObject({
      step: 'parent_close',
      reason: 'bd_close_failed',
      summary: 'Bead를 닫지 못했습니다.'
    });
  });

  test('still stops when the base cannot be fetched at all', async () => {
    const h = makeActions({
      gitBranch: 'main',
      gitStatus: '',
      gitFail: (args) => args[0] === 'fetch'
    });

    const r = await h.actions.merge(BEAD);

    expect(r).toMatchObject({ ok: false, cleanup_step: 'base_containment' });
    expect(h.store.snapshot(WS).cleanup_failed[BEAD]).toMatchObject({
      reason: 'base_fetch_failed'
    });
  });
});

describe('post-merge cleanup — the worktree is FOUND, not named (UI-u7hh)', () => {
  test('clears a branch held by a worktree whose name is the collision fallback', async () => {
    const fallback = `${BEAD}-20260804`;
    const h = makeActions({
      // The contract's collision-ladder fallback: branch and worktree share the
      // `<bead-id>-<YYYYMMDD>` name, and neither is the bead id.
      details: [prOf({ head_ref: fallback })],
      worktrees: { [fallback]: fallback }
    });

    const r = await h.actions.merge(BEAD);
    expect(r).toMatchObject({ ok: true, reason: null });
    expect(h.worktree.removeCompleted).toHaveBeenCalledWith(
      expect.objectContaining({
        repo: REPO,
        branch: fallback,
        expected_path: `${REPO}/.worktrees/${fallback}`
      })
    );
    expect(h.calls).toContain('git:push origin');
  });

  test('stops at branch_cleanup when the worktree observation itself fails', async () => {
    const h = makeActions({
      removeByBranchResult: {
        ok: false,
        removed: false,
        reason: 'observe_failed'
      }
    });

    const requested = await h.actions.merge(BEAD);
    expect(requested).toMatchObject({ ok: false, action: 'merged' });
    expect(h.store.snapshot(WS).cleanup_failed[BEAD]).toMatchObject({
      step: 'branch_cleanup',
      reason: 'worktree_remove_failed'
    });
    // A failed observation is never read as "already gone": nothing downstream
    // of it may run.
    expect(h.calls).not.toContain('git:branch -D');
    expect(h.calls).not.toContain('git:push origin');
  });

  test('stops at branch_cleanup when the match falls outside the owned worktree area', async () => {
    const h = makeActions({
      removeByBranchResult: {
        ok: false,
        removed: false,
        reason: 'foreign_worktree'
      }
    });

    const requested = await h.actions.merge(BEAD);
    expect(requested).toMatchObject({ ok: false, action: 'merged' });
    expect(h.store.snapshot(WS).cleanup_failed[BEAD]).toMatchObject({
      step: 'branch_cleanup',
      reason: 'worktree_remove_failed'
    });
    expect(h.calls).not.toContain('git:branch -D');
    expect(h.calls).not.toContain('git:push origin');
  });
});

describe('post-merge cleanup — 자동 진행 rerun of a closure stop (UI-19sj)', () => {
  const MERGED = 'c'.repeat(40);

  /**
   * A row stopped at branch_cleanup whose worktree removal succeeds on the
   * rerun.
   */
  async function branchStop() {
    /** @type {{ removeByBranchResult?: any, bdMetadata?: Record<string, string> }} */
    const options = {
      removeByBranchResult: {
        ok: false,
        removed: false,
        reason: 'observe_failed'
      }
    };
    const h = makeActions(options);
    await h.actions.merge(BEAD);
    delete options.removeByBranchResult;
    return { ...h, options };
  }

  test('resumes the closure when the pin equals the merged commit', async () => {
    const h = await branchStop();

    const result = await h.actions.retryCleanup(BEAD, {
      expected_target_sha: MERGED
    });

    expect(result).toMatchObject({ ok: true });
    expect(h.store.snapshot(WS).cleanup_failed[BEAD]).toBeUndefined();
  });

  test('refuses without a new failure when the merged commit differs from the pin', async () => {
    const h = await branchStop();

    const result = await h.actions.retryCleanup(BEAD, {
      expected_target_sha: '9'.repeat(40)
    });

    expect(result).toEqual({ ok: false, step: null, reason: 'target_moved' });
    expect(h.store.snapshot(WS).cleanup_failed[BEAD]).toMatchObject({
      step: 'branch_cleanup',
      retry_count: 0
    });
  });

  test('refuses without a new failure on a row with a foreign pin', async () => {
    const h = await branchStop();
    h.options.bdMetadata = {
      foreign_repo: 'git@github.com:acme/research-repo-template.git',
      foreign_path: '/targets/research-repo-template',
      foreign_base: 'main'
    };

    const result = await h.actions.retryCleanup(BEAD, {
      expected_target_sha: MERGED
    });

    expect(result).toEqual({
      ok: false,
      step: null,
      reason: 'auto_proceed_foreign'
    });
    expect(h.store.snapshot(WS).cleanup_failed[BEAD]).toMatchObject({
      step: 'branch_cleanup',
      retry_count: 0
    });
  });

  test.each(['post_merge_jobs', 'base_containment'])(
    'refuses a pinned rerun of a %s stop',
    async (step) => {
      const h = await branchStop();
      h.store.clearCleanupFailure(WS, BEAD);
      h.store.recordCleanupFailure(WS, {
        bead_id: BEAD,
        step,
        reason: 'git_failed',
        detail: 'remote hung up'
      });

      const result = await h.actions.retryCleanup(BEAD, {
        expected_target_sha: MERGED
      });

      expect(result).toEqual({
        ok: false,
        step: null,
        reason: 'auto_proceed_step_mismatch'
      });
      expect(h.store.snapshot(WS).cleanup_failed[BEAD]).toMatchObject({ step });
    }
  );
});

describe('post-merge cleanup — ref operations hold the topology lock (§8)', () => {
  test('runs the base sync under the lock, and the branch deletes under a lock taken after the worktree removal', async () => {
    const h = makeActions({ gitBranch: 'main' });

    await h.actions.merge(BEAD);
    const ordered = h.calls.filter(
      (c) =>
        c.startsWith('lock:') ||
        c === 'base-sync:run' ||
        c === 'git:fetch --no-tags' ||
        c === 'wt:removeCompleted' ||
        c === 'git:push origin'
    );
    expect(ordered).toEqual([
      // Fetch and the single helper invocation share the topology lock.
      'lock:acquire',
      'git:fetch --no-tags',
      'base-sync:run',
      'lock:release',
      // Local worktree and ref cleanup is one manager lock; the second visible
      // hold here is only the existing remote branch ownership cleanup.
      'wt:removeCompleted',
      'lock:acquire',
      'git:push origin',
      'lock:release'
    ]);
    expect(h.worktree.withTopologyLock).toHaveBeenCalledWith(
      REPO,
      expect.any(Function)
    );
  });
});

describe('post-merge cleanup — the externally-observed MERGED trigger (§4/§6)', () => {
  test('refuses observed cleanup while an active discard owns the bead', async () => {
    const h = makeActions();
    h.store.createDiscardOperation(WS, {
      expected_revision: h.store.snapshot(WS).revision,
      operation: {
        operation_id: 'discard-1',
        bead_id: BEAD,
        attempt_id: 'a1',
        source_snapshot: { repo: REPO, branch: BEAD }
      }
    });

    const result = await h.actions.cleanupObservedMerge(BEAD);

    expect(result).toMatchObject({
      ok: false,
      reason: 'discard_in_progress'
    });
    expect(h.calls).toEqual([]);
  });

  test('runs the identical cleanup path when a human merged on github.com', async () => {
    const merge_sha = 'c'.repeat(40);
    const h = makeActions({
      details: [prOf({ state: 'MERGED', merge_sha })]
    });
    const close = vi.spyOn(h.bd, 'closeAfterLanding');
    const poller = createPrPoller({
      workspace: WS,
      repo: REPO,
      store: h.store,
      gh: /** @type {any} */ (h.gh),
      observations: h.observations,
      getSubscriberCount: () => 1,
      onMerged: (bead_id, observed_merge_sha) =>
        h.actions.cleanupObservedMerge(bead_id, observed_merge_sha),
      sleep: async () => {}
    });

    await poller.tick();
    // No merge was performed by us — the cleanup ran off the OBSERVATION.
    expect(close).toHaveBeenCalledExactlyOnceWith(BEAD, 'merged', merge_sha);
    expect(h.gh.mergeSquash).not.toHaveBeenCalled();
    expect(
      h.calls.filter(
        (c) =>
          c === 'git:fetch --no-tags' ||
          c === 'bd:setStatus:UI-1:closed' ||
          c === 'wt:removeCompleted'
      )
    ).toEqual([
      'git:fetch --no-tags',
      'wt:removeCompleted',
      'bd:setStatus:UI-1:closed'
    ]);
    expect(
      h.store.snapshot(WS).done.map((/** @type {any} */ e) => e.bead_id)
    ).toEqual([BEAD]);
  });

  test('writes the GitHub hold end line when the observed cleanup takes a held queue row (UI-aui8 §3.9)', async () => {
    const merge_sha = 'c'.repeat(40);
    /** @type {any[]} */
    const lines = [];
    const h = makeActions({
      details: [prOf({ state: 'MERGED', merge_sha })],
      timeline: { append: (/** @type {any} */ line) => lines.push(line) }
    });
    h.store.enqueueMergeManual(WS, {
      expected_revision: h.store.snapshot(WS).revision,
      entries: [
        { bead_id: BEAD, head_sha: 'a'.repeat(40), target_base: 'main' }
      ]
    });
    h.store.setMergeHold(WS, {
      bead_id: BEAD,
      hold: {
        reason: 'github_unreachable',
        head_sha: 'a'.repeat(40),
        failure_class: 'network',
        wait_point: 'gate_read',
        since: 500
      },
      at: 500
    });

    await h.actions.cleanupObservedMerge(BEAD, merge_sha);

    expect(h.store.snapshot(WS).merge_queue).toEqual([]);
    expect(lines.map((line) => line.seq)).toContain(
      'gh-github_unreachable-500-end'
    );
  });

  test('never auto-retries a cleanup that already failed', async () => {
    const store = seedStore({
      cleanup_failed: { [BEAD]: { step: 'branch_cleanup', reason: 'boom' } }
    });
    const h = makeActions({ store, details: [prOf({ state: 'MERGED' })] });

    const r = await h.actions.cleanupObservedMerge(BEAD);

    expect(r).toMatchObject({ ok: false, reason: 'merged_cleanup_failed' });
    expect(h.calls).toEqual([]);
  });

  test('runs no cleanup step while the bead is deferred (UI-0d9i §3.4)', async () => {
    const merge_sha = 'c'.repeat(40);
    const h = makeActions({ details: [prOf({ state: 'MERGED', merge_sha })] });
    h.bd.readStatus.mockImplementation(async (/** @type {string} */ id) => {
      h.calls.push(`bd:readStatus:${id}`);
      return 'deferred';
    });

    const r = await h.actions.cleanupObservedMerge(BEAD, merge_sha);

    expect(r).toMatchObject({ ok: false, reason: 'bead_deferred' });
    expect(h.calls).toEqual([`bd:readStatus:${BEAD}`]);
    expect(
      h.store.snapshot(WS).pr_wait.map((/** @type {any} */ e) => e.bead_id)
    ).toEqual([BEAD]);
    expect(h.store.snapshot(WS).cleanup_failed?.[BEAD]).toBeUndefined();
  });

  test('skips this observation when the bead status cannot be read (UI-0d9i §3.4)', async () => {
    const merge_sha = 'c'.repeat(40);
    const h = makeActions({
      details: [prOf({ state: 'MERGED', merge_sha })],
      bdFail: (/** @type {string} */ op) => op === 'readStatus'
    });

    const r = await h.actions.cleanupObservedMerge(BEAD, merge_sha);

    expect(r).toMatchObject({ ok: false, reason: 'bead_status_unreadable' });
    expect(h.calls).toEqual([`bd:readStatus:${BEAD}`]);
    expect(
      h.store.snapshot(WS).pr_wait.map((/** @type {any} */ e) => e.bead_id)
    ).toEqual([BEAD]);
  });

  test('completes the cleanup on the observation after the revival (UI-0d9i §3.4)', async () => {
    const merge_sha = 'c'.repeat(40);
    const h = makeActions({ details: [prOf({ state: 'MERGED', merge_sha })] });
    let status = 'deferred';
    const closed = vi.fn();
    h.bd.readStatus.mockImplementation(async () => status);
    h.bd.setStatus.mockImplementation(
      async (/** @type {string} */ _id, /** @type {string} */ s) => {
        status = s;
        closed(s);
      }
    );
    await h.actions.cleanupObservedMerge(BEAD, merge_sha);
    status = 'resolved';

    const r = await h.actions.cleanupObservedMerge(BEAD, merge_sha);

    expect(r.ok).toBe(true);
    expect(closed).toHaveBeenCalledWith('closed');
    expect(
      h.store.snapshot(WS).done.map((/** @type {any} */ e) => e.bead_id)
    ).toEqual([BEAD]);
  });
});

describe('post-merge cleanup under the bead defer lock (UI-0d9i §3.4)', () => {
  test('waits for a held defer lock before reading the bead status', async () => {
    const merge_sha = 'c'.repeat(40);
    const locks = createLockManager();
    const h = makeActions({
      details: [prOf({ state: 'MERGED', merge_sha })],
      locks
    });
    const release = await locks.acquire(beadDeferLockKey(WS, BEAD));

    const pending = h.actions.cleanupObservedMerge(BEAD, merge_sha);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(h.bd.readStatus).not.toHaveBeenCalled();
    release();
    await pending;
  });

  test('skips the cleanup when the defer it waited for landed deferred', async () => {
    const merge_sha = 'c'.repeat(40);
    const locks = createLockManager();
    const h = makeActions({
      details: [prOf({ state: 'MERGED', merge_sha })],
      locks
    });
    let status = 'resolved';
    h.bd.readStatus.mockImplementation(async (/** @type {string} */ id) => {
      h.calls.push(`bd:readStatus:${id}`);
      return status;
    });
    const release = await locks.acquire(beadDeferLockKey(WS, BEAD));
    const pending = h.actions.cleanupObservedMerge(BEAD, merge_sha);
    await new Promise((resolve) => setTimeout(resolve, 0));
    status = 'deferred';
    release();

    const r = await pending;

    expect(r).toMatchObject({ ok: false, reason: 'bead_deferred' });
    expect(h.calls).toEqual([`bd:readStatus:${BEAD}`]);
    expect(
      h.store.snapshot(WS).pr_wait.map((/** @type {any} */ e) => e.bead_id)
    ).toEqual([BEAD]);
  });

  test('holds the defer lock until the cleanup settles', async () => {
    const merge_sha = 'c'.repeat(40);
    const locks = createLockManager();
    const h = makeActions({
      details: [prOf({ state: 'MERGED', merge_sha })],
      locks
    });
    /** @type {boolean[]} */
    const held_at_close = [];
    h.bd.setStatus.mockImplementation(async () => {
      held_at_close.push(locks.isLocked(beadDeferLockKey(WS, BEAD)));
    });

    const r = await h.actions.cleanupObservedMerge(BEAD, merge_sha);
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(r.ok).toBe(true);
    expect(held_at_close).toEqual([true]);
    expect(locks.isLocked(beadDeferLockKey(WS, BEAD))).toBe(false);
  });
});

describe('post-merge cleanup — retiring the external row (UI-wwby §1)', () => {
  test('drops the bead from the external registry on a successful cleanup', async () => {
    const h = makeActions();

    await h.actions.merge(BEAD);
    expect(h.external_drop).toHaveBeenCalledWith(WS, BEAD);
  });

  test('drops it before the lane move, so no scan window can outlive it', async () => {
    const h = makeActions();
    /** @type {boolean|null} */
    let in_done_at_drop = null;
    h.external_drop.mockImplementation(() => {
      in_done_at_drop = h.store
        .snapshot(WS)
        .done.some((/** @type {any} */ e) => e.bead_id === BEAD);
      return true;
    });

    await h.actions.merge(BEAD);
    // The registry is the stale surface: retiring it only AFTER the bead lands
    // in `done` is the window this bug came through, so the drop is read
    // against the lane state at the moment it happens.
    expect(in_done_at_drop).toBe(false);
    expect(
      h.store.snapshot(WS).done.map((/** @type {any} */ e) => e.bead_id)
    ).toEqual([BEAD]);
  });

  test('drops the row on the EXTERNAL cleanup path too', async () => {
    const h = makeActions({
      store: createQueueStore(),
      external: {
        'UI-ext2': {
          bead_id: 'UI-ext2',
          pr_url: 'https://github.com/o/r/pull/778',
          pr_number: 778,
          added_at: 1
        }
      },
      bdStatus: { 'UI-ext2': 'resolved' },
      bdPrUrl: 'https://github.com/o/r/pull/778'
    });

    await h.actions.merge('UI-ext2');
    // Promotion makes the provider handoff durable before request submission;
    // covered success retires the registry row and lands the promoted row.
    expect(h.external_drop).toHaveBeenCalledWith(WS, 'UI-ext2');
    expect(h.store.snapshot(WS).done).toEqual(
      expect.arrayContaining([expect.objectContaining({ bead_id: 'UI-ext2' })])
    );
  });

  test('does not drop the row when the cleanup fails before it', async () => {
    // The drop sits after every step that can stop the cleanup — a bead whose
    // close failed is still `resolved` and must
    // stay a registry row so the [정리] retry can find it.
    const h = makeActions({
      bdFail: (/** @type {string} */ method) => method === 'setStatus'
    });

    const requested = await h.actions.merge(BEAD);
    expect(requested).toMatchObject({ ok: false, action: 'merged' });
    expect(h.store.snapshot(WS).cleanup_failed[BEAD]).toMatchObject({
      step: 'parent_close'
    });
    expect(h.external_drop).not.toHaveBeenCalled();
  });
});

describe('[폐기] — the order-sensitive discard transition (discard spec §1)', () => {
  test('refuses the retired discard path while a unified discard is active', async () => {
    const h = makeActions();
    h.store.createDiscardOperation(WS, {
      expected_revision: h.store.snapshot(WS).revision,
      operation: {
        operation_id: 'discard-1',
        bead_id: BEAD,
        attempt_id: 'a1',
        source_snapshot: { repo: REPO, branch: BEAD }
      }
    });

    const result = await h.actions.discard(BEAD);

    expect(result).toEqual({ ok: false, reason: 'discard_in_progress' });
    expect(h.gh.prDetail).not.toHaveBeenCalled();
  });

  test('closes an OPEN pull request, restores bd, discards the worktree, and removes the bead from pr_wait', async () => {
    const h = makeActions();
    h.bd_status.set(BEAD, 'open');

    const r = await h.actions.discard(BEAD);

    expect(r).toEqual({ ok: true, reason: null });
    expect(
      h.calls.filter(
        (c) =>
          c === 'gh:prDetail' ||
          c === 'gh:closePr' ||
          c.startsWith('bd:') ||
          c === 'wt:removeByBranch' ||
          c === 'git:push origin'
      )
    ).toEqual([
      // The click re-reads the PR state before it closes anything.
      'gh:prDetail',
      'gh:closePr',
      'bd:setStatus:UI-1:open',
      'bd:readStatus:UI-1',
      'bd:unsetMetadata:UI-1:pr_url',
      'bd:readMetadata:UI-1:pr_url',
      'wt:removeByBranch',
      'git:push origin'
    ]);
  });

  test('leaves the bead in NO lane so the candidate lane reclaims it', async () => {
    const h = makeActions();
    h.bd_status.set(BEAD, 'open');

    await h.actions.discard(BEAD);

    const q = h.store.snapshot(WS);
    expect(q.pr_wait).toEqual([]);
    // Not requeued: re-running is the 후보 → 대기 drag, which re-passes
    // admission — so nothing is dispatched from here either.
    expect(q.queue).toEqual([]);
    expect(h.scheduler.tick).toHaveBeenCalledWith(WS);
  });

  test('skips the close when the authoritative re-read reports CLOSED-unmerged', async () => {
    const h = makeActions({ details: [prOf({ state: 'CLOSED' })] });
    h.bd_status.set(BEAD, 'open');

    const r = await h.actions.discard(BEAD);

    expect(r).toEqual({ ok: true, reason: null });
    expect(h.gh.closePr).not.toHaveBeenCalled();
    expect(h.store.snapshot(WS).pr_wait).toEqual([]);
  });

  test('closes a PR the cached observation called CLOSED but gh reports OPEN', async () => {
    const h = makeActions({ details: [prOf({ state: 'OPEN' })] });
    h.bd_status.set(BEAD, 'open');
    // A stale cache is advisory only — acting on it would skip the close of a
    // live PR and leave it open forever.
    h.observations.record(WS, BEAD, {
      error: null,
      pr: prOf({ state: 'CLOSED' })
    });

    const r = await h.actions.discard(BEAD);

    expect(r.ok).toBe(true);
    expect(h.gh.closePr).toHaveBeenCalledWith(REPO, 304);
  });

  test('refuses a MERGED pull request without touching bd', async () => {
    const h = makeActions({ details: [prOf({ state: 'MERGED' })] });

    const r = await h.actions.discard(BEAD);

    expect(r).toEqual({ ok: false, reason: 'pr_already_merged' });
    expect(h.gh.closePr).not.toHaveBeenCalled();
    expect(h.bd.setStatus).not.toHaveBeenCalled();
    expect(
      h.store.snapshot(WS).pr_wait.map((/** @type {any} */ e) => e.bead_id)
    ).toEqual([BEAD]);
  });

  test('fails closed when the authoritative re-read cannot be completed', async () => {
    const h = makeActions({
      details: [{ state: 'error', reason: 'gh_failed' }]
    });

    const r = await h.actions.discard(BEAD);

    expect(r).toEqual({ ok: false, reason: 'pr_state_unknown:gh_failed' });
    expect(h.gh.closePr).not.toHaveBeenCalled();
    expect(h.bd.setStatus).not.toHaveBeenCalled();
    expect(
      h.store.snapshot(WS).pr_wait.map((/** @type {any} */ e) => e.bead_id)
    ).toEqual([BEAD]);
  });

  test('stops before touching bd when the close fails', async () => {
    const h = makeActions();
    h.bd_status.set(BEAD, 'open');
    // A merge that landed between the re-read and the close shows up exactly
    // here: `gh pr close` refuses, and the bead is left for the poller's MERGED
    // cleanup.
    h.gh.closePr.mockImplementation(
      async () => /** @type {any} */ ({ state: 'error', reason: 'gh_failed' })
    );

    const r = await h.actions.discard(BEAD);

    expect(r).toEqual({ ok: false, reason: 'pr_close_failed:gh_failed' });
    expect(h.bd.setStatus).not.toHaveBeenCalled();
    expect(h.worktree.removeByBranch).not.toHaveBeenCalled();
    expect(
      h.store.snapshot(WS).pr_wait.map((/** @type {any} */ e) => e.bead_id)
    ).toEqual([BEAD]);
  });

  test('refuses when the bd status readback does not confirm open', async () => {
    const h = makeActions();
    h.bd_status.set(BEAD, 'resolved');

    const r = await h.actions.discard(BEAD);

    expect(r).toMatchObject({ ok: false, reason: 'bd_status_readback_failed' });
    // The bead stays in `pr_wait` — a half-applied transition never leaves the
    // lane the poller and the banners read.
    expect(
      h.store.snapshot(WS).pr_wait.map((/** @type {any} */ e) => e.bead_id)
    ).toEqual([BEAD]);
  });

  test('the poller cannot publish a discard own close as an abandonment', async () => {
    const h = makeActions({
      details: [prOf(), prOf({ state: 'CLOSED' })]
    });
    h.bd_status.set(BEAD, 'open');
    const poller = createPrPoller({
      workspace: WS,
      repo: REPO,
      store: h.store,
      gh: /** @type {any} */ (h.gh),
      observations: h.observations,
      getSubscriberCount: () => 1,
      sleep: async () => {}
    });
    // A poll pass lands INSIDE the discard window: the PR is already closed by
    // the discard, and the bead has not left `pr_wait` yet.
    h.gh.closePr.mockImplementation(async () => {
      h.calls.push('gh:closePr');
      await poller.tick();
      return { state: 'ok', data: true };
    });

    await h.actions.discard(BEAD);

    // The poller really did read the closed PR inside the window (otherwise
    // this test would pass vacuously)…
    expect(h.gh.prDetail.mock.calls.length).toBeGreaterThan(1);
    // …and nothing about that CLOSED reading survives: it was refused at the
    // cache, so no "PR closed — 사람 처분 대기" can ever be published for it.
    expect(h.observations.get(WS, BEAD)).toBeNull();
    expect(h.observations.isDiscarding(WS, BEAD)).toBe(false);
    expect(h.store.snapshot(WS).pr_wait).toEqual([]);
  });

  test('releases the barrier after a refused discard so the real state is observable again', async () => {
    const h = makeActions({ details: [prOf({ state: 'MERGED' })] });

    await h.actions.discard(BEAD);

    expect(h.observations.isDiscarding(WS, BEAD)).toBe(false);
  });
});

describe('worker/pr-actions — merge progress (UI-raqh §4)', () => {
  test('exposes the actual GitHub checks and merge command as they run', async () => {
    const env = makeActions();
    const read = env.gh.prDetail.getMockImplementation();
    const merge = env.gh.mergeSquash.getMockImplementation();
    const displayed = new Set();
    env.gh.prDetail.mockImplementation(async () => {
      const activity = env.activity.get(WS, BEAD);
      displayed.add(activity?.stage || activity?.merge_progress?.step);
      return await /** @type {NonNullable<typeof read>} */ (read)();
    });
    env.gh.mergeSquash.mockImplementation(async () => {
      displayed.add(env.activity.get(WS, BEAD)?.merge_progress?.step);
      return await /** @type {NonNullable<typeof merge>} */ (merge)();
    });

    await env.actions.merge(BEAD);

    expect([...displayed]).toEqual([
      'mergeability',
      'candidate_recheck',
      'merge_request',
      'merge_confirmation'
    ]);
  });

  test('walks request-bound closure steps in contract order', async () => {
    const env = makeActions();

    await env.actions.merge(BEAD);

    expect(env.steps).toEqual([
      'merge_request',
      'merge_confirmation',
      'base_containment',
      'repo_operations',
      'post_merge_jobs',
      'branch_cleanup',
      'parent_close',
      '(cleared)'
    ]);
  });

  test('holds no progress once the merge finished', async () => {
    const env = makeActions();

    await env.actions.merge(BEAD);

    expect(env.activity.get(WS, BEAD)).toBe(null);
  });

  test('releases the progress when a cleanup step fails', async () => {
    const env = makeActions({
      gitFail: (args) => args[0] === 'fetch'
    });

    await env.actions.merge(BEAD);

    expect(env.activity.get(WS, BEAD)).toBe(null);
  });

  test('releases the progress before a conflict resolution is dispatched', async () => {
    const env = makeActions({
      details: [prOf({ mergeable: 'CONFLICTING', merge_state_status: 'DIRTY' })]
    });

    const r = await env.actions.merge(BEAD);

    expect(r.action).toBe('conflict_resolution');
    expect(env.steps.indexOf('(cleared)')).toBeLessThan(env.steps.length);
    expect(env.activity.get(WS, BEAD)).toBe(null);
  });

  test('releases the progress when the gate refuses the click', async () => {
    const env = makeActions({
      repoOperations: failedVerifyOperations()
    });

    const r = await env.actions.merge(BEAD);

    expect(r.ok).toBe(false);
    expect(env.activity.get(WS, BEAD)).toBe(null);
  });

  test('reports progress for an externally observed merge too', async () => {
    const env = makeActions({ details: [prOf({ state: 'MERGED' })] });

    await env.actions.cleanupObservedMerge(BEAD, 'c'.repeat(40));

    expect(env.steps[0]).toBe('base_containment');
    expect(env.steps[env.steps.length - 1]).toBe('(cleared)');

    expect(env.steps).toContain('parent_close');
  });
});

test('retains the closure cursor when membership cannot be read after a restart', async () => {
  const env = makeActions();
  for (const cursor of [
    'base_containment',
    'repo_operations',
    'post_merge_jobs',
    'branch_cleanup',
    'parent_close'
  ]) {
    env.store.setCleanupCursor(WS, {
      bead_id: BEAD,
      cursor,
      merge_sha: 'a'.repeat(40)
    });
  }
  env.store.recordCleanupFailure(WS, {
    bead_id: BEAD,
    step: 'parent_close',
    reason: 'bd_close_failed'
  });
  env.bd.readIssue.mockRejectedValue(new Error('offline'));

  await env.actions.retryCleanup(BEAD);

  expect(env.store.snapshot(WS).pr_wait).toContainEqual(
    expect.objectContaining({ bead_id: BEAD, cleanup_cursor: 'parent_close' })
  );
  expect(env.store.snapshot(WS).cleanup_failed[BEAD]).toMatchObject({
    step: 'parent_close'
  });
});

describe('worker/pr-actions — RepoOperation cleanup lane', () => {
  function repoOperations(overrides = {}) {
    return {
      hasConfig: vi.fn(async () => ({
        ok: true,
        present: true,
        verify_script_path: VERIFY_SCRIPT_PATH
      })),
      ensureVerify: vi.fn(async () => ({ ok: true, inert: true })),
      ensureDeploy: vi.fn(async () => ({ ok: true, inert: true })),
      waitForTerminal: vi.fn(),
      waitForDeployTerminal: vi.fn(async () => ({ state: 'succeeded' })),
      verifyReceipt: vi.fn(),
      findExactDeployOperation: vi.fn(async () => null),
      deploymentEvidence: vi.fn(async () => ({ state: 'succeeded' })),
      ...overrides
    };
  }

  test('uses an absent repo-ops gate without consulting legacy verify hooks', async () => {
    const resolveVerify = vi.fn(async () => ({ state: 'resolved' }));
    const operations = repoOperations({
      hasConfig: vi.fn(async () => ({ ok: true, present: false }))
    });
    const env = makeActions({
      repoOperations: operations,
      resolveVerify,
      details: [prOf({ head_sha: 'a'.repeat(40) })]
    });

    const result = await env.actions.merge(BEAD);

    expect(result).toMatchObject({ ok: true, reason: null });
    expect(resolveVerify).not.toHaveBeenCalled();
    expect(env.runVerify).not.toHaveBeenCalled();
    expect(operations.ensureVerify).not.toHaveBeenCalled();
  });

  test('refuses an invalid repo-ops policy before merge or raw verify', async () => {
    const resolveVerify = vi.fn(async () => ({ state: 'resolved' }));
    const operations = repoOperations({
      hasConfig: vi.fn(async () => ({
        ok: false,
        code: 'repo_ops_config_invalid'
      }))
    });
    const env = makeActions({ repoOperations: operations, resolveVerify });

    const result = await env.actions.merge(BEAD);

    expect(result).toMatchObject({
      ok: false,
      action: 'refused',
      reason: 'repo_ops_config_invalid'
    });
    expect(resolveVerify).not.toHaveBeenCalled();
    expect(env.runVerify).not.toHaveBeenCalled();
    expect(env.gh.mergeSquash).not.toHaveBeenCalled();
  });

  test('uses coordinator and skips legacy verify and deploy for configured repos', async () => {
    const operations = repoOperations();
    const env = makeActions({
      repoOperations: operations,
      details: [prOf({ head_sha: 'a'.repeat(40) })]
    });

    const result = await env.actions.merge(BEAD);

    expect(result).toMatchObject({ ok: true, reason: null });
    expect(operations.hasConfig).toHaveBeenNthCalledWith(1, 'a'.repeat(40), {
      current_target_base: true
    });
    expect(operations.ensureVerify).toHaveBeenCalledWith(
      expect.objectContaining({
        base_sha: 'a'.repeat(40),
        head_sha: 'a'.repeat(40)
      })
    );
    expect(operations.ensureDeploy).toHaveBeenCalledWith(
      expect.objectContaining({ target_sha: BASE_SHA })
    );
    expect(env.runVerify).not.toHaveBeenCalled();
    expect(env.calls).not.toContain('deploy:request');
    expect(env.store.snapshot(WS).done).toEqual(
      expect.arrayContaining([expect.objectContaining({ bead_id: BEAD })])
    );
  });

  test('passes the manual authority grant time to the pre-merge verify for its head', async () => {
    const head_sha = 'a'.repeat(40);
    const store = seedStore();
    store.enqueueMergeManual(WS, {
      expected_revision: store.snapshot(WS).revision,
      entries: [
        { bead_id: BEAD, head_sha, target_base: 'main', external: false }
      ]
    });
    const granted_at = /** @type {any} */ (store.snapshot(WS).merge_queue[0])
      .authority.granted_at;
    const operations = repoOperations();
    const env = makeActions({
      store,
      repoOperations: operations,
      details: [prOf({ head_sha })]
    });

    await env.actions.merge(BEAD);

    expect(operations.ensureVerify).toHaveBeenCalledWith(
      expect.objectContaining({ head_sha, retry_requested_at: granted_at })
    );
  });

  test('passes the click arrival time instead of the grant time when the click recorded one', async () => {
    const head_sha = 'a'.repeat(40);
    const store = seedStore();
    store.enqueueMergeManual(WS, {
      expected_revision: store.snapshot(WS).revision,
      entries: [
        {
          bead_id: BEAD,
          head_sha,
          target_base: 'main',
          external: false,
          clicked_at: 5
        }
      ]
    });
    const operations = repoOperations();
    const env = makeActions({
      store,
      repoOperations: operations,
      details: [prOf({ head_sha })]
    });

    await env.actions.merge(BEAD);

    expect(operations.ensureVerify).toHaveBeenCalledWith(
      expect.objectContaining({ head_sha, retry_requested_at: 5 })
    );
  });

  test('passes no grant time for an automatic authority', async () => {
    const head_sha = 'a'.repeat(40);
    const store = seedStore();
    store.toggleAutoMerge(WS, {
      expected_revision: store.snapshot(WS).revision,
      on: true
    });
    store.enqueueMergeAuto(WS, {
      entries: [
        { bead_id: BEAD, external: true, head_sha, target_base: 'main' }
      ]
    });
    const source = /** @type {any} */ (store.snapshot(WS).merge_queue[0])
      ?.authority?.source;
    const operations = repoOperations();
    const env = makeActions({
      store,
      repoOperations: operations,
      details: [prOf({ head_sha })]
    });

    await env.actions.merge(BEAD);

    expect([
      source,
      operations.ensureVerify.mock.calls.some(
        (/** @type {any[]} */ call) => 'retry_requested_at' in call[0]
      )
    ]).toEqual(['automatic', false]);
  });

  test('passes no grant time when the manual authority binds another head', async () => {
    const store = seedStore();
    store.enqueueMergeManual(WS, {
      expected_revision: store.snapshot(WS).revision,
      entries: [
        {
          bead_id: BEAD,
          head_sha: 'b'.repeat(40),
          target_base: 'main',
          external: false
        }
      ]
    });
    const operations = repoOperations();
    const env = makeActions({
      store,
      repoOperations: operations,
      details: [prOf({ head_sha: 'a'.repeat(40) })]
    });

    await env.actions.merge(BEAD);

    expect(operations.ensureVerify).toHaveBeenCalledWith(
      expect.not.objectContaining({ retry_requested_at: expect.anything() })
    );
  });

  test('returns a durable continuation outcome for pre-merge verify failure', async () => {
    const operations = repoOperations({
      ensureVerify: vi.fn(async () => ({
        ok: true,
        operation_id: 'verify-1',
        timeout_ms: 100
      })),
      waitForTerminal: vi.fn(async () => ({
        operation_id: 'verify-1',
        effective_base_sha: BASE_SHA,
        head_sha: 'a'.repeat(40),
        candidate_tree_sha: 'c'.repeat(40),
        script_object_type: 'blob',
        script_mode: '100755',
        script_blob_sha: 'd'.repeat(40),
        ok: false,
        reason: 'verify_cmd_failed',
        state: 'failed',
        at: 1
      }))
    });
    const env = makeActions({
      repoOperations: operations,
      details: [prOf({ state: 'OPEN', head_sha: 'a'.repeat(40) })]
    });

    const result = await env.actions.merge(BEAD);

    expect(result).toMatchObject({
      ok: false,
      action: 'verify_blocked',
      reason: 'verify_cmd_failed',
      head_sha: 'a'.repeat(40)
    });
    expect(operations.waitForTerminal).toHaveBeenCalledWith('verify-1', {
      gate_bead_id: BEAD,
      head_sha: 'a'.repeat(40),
      timeout_ms: 100
    });
  });

  test('waits for terminal deploy evidence before closing one cleanup', async () => {
    const operations = repoOperations({
      ensureDeploy: vi.fn(async () => ({
        ok: true,
        operation_id: 'deploy-1',
        timeout_ms: 321
      })),
      waitForDeployTerminal: vi.fn(async () => ({ state: 'succeeded' })),
      deploymentEvidence: vi.fn(async () => ({ state: 'running' }))
    });
    const env = makeActions({
      repoOperations: operations,
      details: [prOf({ head_sha: 'a'.repeat(40) })]
    });

    const completed = await env.actions.merge(BEAD);

    expect(operations.waitForDeployTerminal).toHaveBeenCalledWith('deploy-1', {
      target_base: 'main',
      merged_sha: 'c'.repeat(40),
      link_bead_id: BEAD,
      timeout_ms: 321
    });
    expect(completed).toMatchObject({ ok: true, reason: null });
    expect(env.bd.setStatus).toHaveBeenCalledWith(BEAD, 'closed');
    expect(env.store.snapshot(WS).done).toEqual(
      expect.arrayContaining([expect.objectContaining({ bead_id: BEAD })])
    );
  });

  test('keeps cleanup pending when deploy wait reaches its deadline', async () => {
    const operations = repoOperations({
      ensureDeploy: vi.fn(async () => ({
        ok: true,
        operation_id: 'deploy-1',
        timeout_ms: 321
      })),
      waitForDeployTerminal: vi.fn(async () => ({
        state: 'running',
        operation_id: 'deploy-1'
      }))
    });
    const env = makeActions({
      repoOperations: operations,
      details: [prOf({ head_sha: 'a'.repeat(40) })]
    });

    const result = await env.actions.merge(BEAD);

    expect(result).toMatchObject({
      ok: true,
      action: 'cleanup_pending',
      cleanup_step: 'repo_operations',
      reason: null
    });
    expect(env.store.snapshot(WS).cleanup_failed[BEAD]).toBeUndefined();
  });

  test('records terminal deploy failure diagnostics and log', async () => {
    const operations = repoOperations({
      ensureDeploy: vi.fn(async () => ({
        ok: true,
        operation_id: 'deploy-1',
        timeout_ms: 321
      })),
      waitForDeployTerminal: vi.fn(async () => ({
        state: 'failed',
        operation_id: 'deploy-1',
        code: 'repo_ops_fetch_failed',
        fetch_failure: 'nonzero',
        elapsed_ms: 28,
        log_path: '/tmp/deploy.log'
      }))
    });
    const env = makeActions({
      repoOperations: operations,
      details: [prOf({ head_sha: 'a'.repeat(40) })]
    });

    const result = await env.actions.merge(BEAD);

    expect(result).toMatchObject({
      ok: false,
      cleanup_step: 'repo_operations',
      reason: 'repo_ops_fetch_failed'
    });
    expect(env.store.snapshot(WS).cleanup_failed[BEAD]).toMatchObject({
      reason: 'repo_ops_fetch_failed',
      failure_code: 'repo_ops_fetch_failed',
      fetch_failure: 'nonzero',
      elapsed_ms: 28,
      log_path: '/tmp/deploy.log',
      deploy_operation_id: 'deploy-1'
    });
  });

  test('records deploy fetch diagnostics on the durable cleanup failure', async () => {
    const operations = repoOperations({
      ensureDeploy: vi.fn(async () => ({
        ok: false,
        code: 'repo_ops_fetch_failed',
        fetch_failure: 'timeout',
        elapsed_ms: 60_123
      }))
    });
    const env = makeActions({
      repoOperations: operations,
      details: [prOf({ head_sha: 'a'.repeat(40) })]
    });

    const result = await env.actions.merge(BEAD);

    expect(result).toMatchObject({
      ok: false,
      cleanup_step: 'repo_operations',
      reason: 'repo_ops_fetch_failed'
    });
    expect(env.store.snapshot(WS).cleanup_failed[BEAD]).toMatchObject({
      reason: 'repo_ops_fetch_failed',
      fetch_failure: 'timeout',
      elapsed_ms: 60_123
    });
    for (const key of ['retryable', 'retry_count', 'next_retry_at']) {
      expect(env.store.snapshot(WS).cleanup_failed[BEAD]).not.toHaveProperty(
        key
      );
    }
  });
});

describe('post-merge cleanup — verify absent builds no verify stage (§7.2/§8)', () => {
  const NO_VERIFY_BEAD = 'UI-nv';
  const NO_VERIFY_URL = 'https://github.com/o/r/pull/777';

  /**
   * The coordinator interface over a base whose repo-ops config declares
   * `[deploy]` only — `verify_script_path: null` is exactly what `hasConfig`
   * reports for a `[verify]`-less base.
   *
   * @param {string|null} verify_script_path
   * @returns {any}
   */
  function coordinatorFor(verify_script_path) {
    return {
      hasConfig: vi.fn(async () => ({
        ok: true,
        present: true,
        verify_script_path
      })),
      ensureVerify: vi.fn(async () => ({ ok: true, inert: true })),
      ensureDeploy: vi.fn(async () => ({ ok: true, inert: true })),
      waitForTerminal: vi.fn(),
      waitForDeployTerminal: vi.fn(async () => ({ state: 'succeeded' })),
      verifyReceipt: vi.fn(),
      findExactDeployOperation: vi.fn(async () => null),
      deploymentEvidence: vi.fn(async () => ({ state: 'succeeded' }))
    };
  }

  /**
   * The boot-resume shape `resumeRepoOperations` reads back after a restart: a
   * nonterminal `repo_operations` row carrying its merge SHA, and nothing at
   * all in the non-persistent observation cache.
   *
   * @param {any} store
   */
  function seedResumableRow(store) {
    store.setCleanupCursor(WS, {
      bead_id: BEAD,
      cursor: 'base_containment',
      merge_sha: 'c'.repeat(40),
      head_ref: BEAD,
      pr_url: 'https://github.com/o/r/pull/304'
    });
    store.setCleanupCursor(WS, { bead_id: BEAD, cursor: 'repo_operations' });
  }

  /**
   * An external merged row whose PR detail carries no usable head SHA — the
   * [정리] click's only source for one.
   *
   * @param {any} operations
   */
  function externalMergedOptions(operations) {
    return {
      ...ON_BASE,
      store: createQueueStore(),
      external: {
        [NO_VERIFY_BEAD]: {
          bead_id: NO_VERIFY_BEAD,
          pr_url: NO_VERIFY_URL,
          pr_number: 777,
          added_at: 1
        }
      },
      bdStatus: { [NO_VERIFY_BEAD]: 'resolved' },
      bdPrUrl: NO_VERIFY_URL,
      details: [prOf({ state: 'MERGED', merged_sha: 'c'.repeat(40) })],
      repoOperations: operations
    };
  }

  test('runs no verify operation when a boot-resumed base declares none', async () => {
    const operations = coordinatorFor(null);
    const env = makeActions({ ...ON_BASE, repoOperations: operations });
    seedResumableRow(env.store);

    await env.actions.resumeRepoOperations();

    expect(operations.ensureVerify).not.toHaveBeenCalled();
  });

  test('reaches deploy on a boot-resumed base that declares no verify', async () => {
    const operations = coordinatorFor(null);
    const env = makeActions({ ...ON_BASE, repoOperations: operations });
    seedResumableRow(env.store);

    await env.actions.resumeRepoOperations();

    expect(operations.ensureDeploy).toHaveBeenCalledOnce();
  });

  test('records no cleanup failure for a boot-resumed base without verify', async () => {
    const operations = coordinatorFor(null);
    const env = makeActions({ ...ON_BASE, repoOperations: operations });
    seedResumableRow(env.store);

    await env.actions.resumeRepoOperations();

    expect(env.store.snapshot(WS).cleanup_failed[BEAD]).toBeUndefined();
  });

  test('adopts an exact boot-resumed deploy without fetching the base again', async () => {
    const operations = coordinatorFor(null);
    operations.findExactDeployOperation.mockResolvedValue({
      operation_id: 'deploy-1',
      timeout_ms: 4321
    });
    operations.waitForDeployTerminal.mockResolvedValue({
      state: 'succeeded',
      operation_id: 'deploy-1'
    });
    const env = makeActions({ ...ON_BASE, repoOperations: operations });
    seedResumableRow(env.store);

    await env.actions.resumeRepoOperations();

    expect(operations.findExactDeployOperation).toHaveBeenCalledWith({
      target_base: 'main',
      bead_id: BEAD,
      merged_sha: 'c'.repeat(40)
    });
    expect(operations.waitForDeployTerminal).toHaveBeenCalledWith('deploy-1', {
      target_base: 'main',
      merged_sha: 'c'.repeat(40),
      link_bead_id: BEAD,
      timeout_ms: 4321
    });
    expect(env.git_argv.some((args) => args[0] === 'fetch')).toBe(false);
    expect(operations.ensureDeploy).not.toHaveBeenCalled();
    expect(env.store.snapshot(WS).pr_wait).toEqual([]);
  });

  test('keeps an exact boot-resumed deploy pending without a cleanup failure', async () => {
    const operations = coordinatorFor(null);
    operations.findExactDeployOperation.mockResolvedValue({
      operation_id: 'deploy-1',
      timeout_ms: 4321
    });
    operations.waitForDeployTerminal.mockResolvedValue({
      state: 'running',
      operation_id: 'deploy-1'
    });
    const env = makeActions({ ...ON_BASE, repoOperations: operations });
    seedResumableRow(env.store);

    await env.actions.resumeRepoOperations();

    expect(env.store.snapshot(WS).pr_wait[0]).toMatchObject({
      bead_id: BEAD,
      cleanup_cursor: 'repo_operations'
    });
    expect(env.store.snapshot(WS).cleanup_failed[BEAD]).toBeUndefined();
    expect(env.git_argv.some((args) => args[0] === 'fetch')).toBe(false);
  });

  test('preserves exact boot-resumed deploy failure diagnostics and log', async () => {
    const operations = coordinatorFor(null);
    operations.findExactDeployOperation.mockResolvedValue({
      operation_id: 'deploy-1',
      timeout_ms: 4321
    });
    operations.waitForDeployTerminal.mockResolvedValue({
      state: 'failed',
      operation_id: 'deploy-1',
      code: 'repo_ops_fetch_failed',
      fetch_failure: 'timeout',
      elapsed_ms: 99,
      log_path: '/tmp/deploy.log'
    });
    const env = makeActions({ ...ON_BASE, repoOperations: operations });
    seedResumableRow(env.store);

    await env.actions.resumeRepoOperations();

    expect(env.store.snapshot(WS).cleanup_failed[BEAD]).toMatchObject({
      step: 'repo_operations',
      reason: 'repo_ops_fetch_failed',
      failure_code: 'repo_ops_fetch_failed',
      fetch_failure: 'timeout',
      elapsed_ms: 99,
      log_path: '/tmp/deploy.log',
      deploy_operation_id: 'deploy-1'
    });
    expect(env.git_argv.some((args) => args[0] === 'fetch')).toBe(false);
  });

  test('fails closed when exact boot-resumed deploy timeout is unresolved', async () => {
    const operations = coordinatorFor(null);
    operations.findExactDeployOperation.mockResolvedValue({
      operation_id: 'deploy-1',
      code: 'repo_operation_timeout_unresolved'
    });
    const env = makeActions({ ...ON_BASE, repoOperations: operations });
    seedResumableRow(env.store);

    await env.actions.resumeRepoOperations();

    expect(env.store.snapshot(WS).cleanup_failed[BEAD]).toMatchObject({
      step: 'repo_operations',
      reason: 'repo_operation_timeout_unresolved',
      failure_code: 'repo_operation_timeout_unresolved'
    });
    expect(operations.waitForDeployTerminal).not.toHaveBeenCalled();
    expect(env.git_argv.some((args) => args[0] === 'fetch')).toBe(false);
  });

  /**
   * A `repo_operations` cleanup stop that waited on deploy `dep-fail`, which
   * failed and was superseded by `dep-cover` settling `cover_exit`
   * (UI-8ufc). `recorded` is the run the stop names.
   *
   * @param {{ cover_exit?: number, recorded?: string|null, retry_bead?: string, retry_target?: string }} [options]
   */
  function coveredCleanupEnv({
    cover_exit = 0,
    recorded = 'dep-fail',
    retry_bead,
    retry_target = 'b'.repeat(40)
  } = {}) {
    const operations = coordinatorFor(null);
    const env = makeActions({ ...ON_BASE, repoOperations: operations });
    seedResumableRow(env.store);
    for (const [operation_id, code] of /** @type {const} */ ([
      ['dep-fail', 1],
      ['dep-cover', cover_exit]
    ])) {
      const retry = operation_id === 'dep-cover' && retry_bead;
      env.store.ensureRepoOperation(WS, {
        operation_id,
        repo_id: WS,
        kind: 'deploy',
        subjects: [{ bead_id: retry || BEAD, merged_sha: 'c'.repeat(40) }],
        target_sha: retry ? retry_target : 'b'.repeat(40),
        ...(retry ? { retry_of: 'dep-fail' } : {}),
        effective_base_sha: 'b'.repeat(40),
        target_base: 'main',
        script_mode: '100755',
        script_blob_sha: 'd'.repeat(40)
      });
      env.store.settleRepoOperation(WS, {
        operation_id,
        attempt_id:
          env.store.snapshot(WS).repo_operations[operation_id].attempt_id,
        exit_code: code,
        signal: null,
        ...(code === 0
          ? {}
          : {
              failure: {
                code: 'script_failed',
                fingerprint: 'f'.repeat(64),
                detail: '',
                interrupted: false
              }
            })
      });
    }
    env.store.supersedeRepoOperation(WS, {
      operation_id: 'dep-fail',
      successor_id: 'dep-cover'
    });
    env.store.recordCleanupFailure(WS, {
      bead_id: BEAD,
      step: 'repo_operations',
      reason: 'script_failed',
      ...(recorded ? { deploy_operation_id: recorded } : {})
    });
    return { env, operations };
  }

  test('closes a covered cleanup row without starting a deploy', async () => {
    const { env, operations } = coveredCleanupEnv();

    const result = await env.actions.resumeCoveredCleanup(BEAD, 'dep-fail');

    expect(result.ok).toBe(true);
    expect(operations.ensureDeploy).not.toHaveBeenCalled();
    expect(env.store.snapshot(WS).pr_wait).toEqual([]);
  });

  test('closes only once without deploying when another row retries the same target', async () => {
    const { env, operations } = coveredCleanupEnv({ retry_bead: 'UI-other' });

    const first = await env.actions.resumeCoveredCleanup(BEAD, 'dep-fail');
    const duplicate = await env.actions.resumeCoveredCleanup(BEAD, 'dep-fail');

    expect(first.ok).toBe(true);
    expect(duplicate.ok).toBe(false);
    expect(operations.ensureDeploy).not.toHaveBeenCalled();
    expect(env.store.snapshot(WS).pr_wait).toEqual([]);
  });

  test('leaves the claim unspent when another row retries a different target', async () => {
    const { env } = coveredCleanupEnv({
      retry_bead: 'UI-other',
      retry_target: 'e'.repeat(40)
    });

    const result = await env.actions.resumeCoveredCleanup(BEAD, 'dep-fail');

    expect(result.reason).toBe('not_covered');
    expect(
      env.store.snapshot(WS).repo_operations['dep-fail'].coverage_resumed
    ).toBeUndefined();
  });

  test('refuses a cleanup row whose covering deploy did not succeed', async () => {
    const { env, operations } = coveredCleanupEnv({ cover_exit: 1 });

    const result = await env.actions.resumeCoveredCleanup(BEAD, 'dep-fail');

    expect(result).toEqual({ ok: false, step: null, reason: 'not_covered' });
    expect(operations.ensureDeploy).not.toHaveBeenCalled();
    expect(env.store.snapshot(WS).cleanup_failed[BEAD]).toMatchObject({
      step: 'repo_operations'
    });
  });

  test('refuses a cleanup stop that recorded no deploy run', async () => {
    const { env } = coveredCleanupEnv({ recorded: null });

    const result = await env.actions.resumeCoveredCleanup(BEAD, 'dep-fail');

    expect(result).toEqual({ ok: false, step: null, reason: 'not_covered' });
  });

  test('refuses a covered cleanup row under an active discard unspent', async () => {
    const { env } = coveredCleanupEnv();
    env.store.createDiscardOperation(WS, {
      expected_revision: env.store.snapshot(WS).revision,
      operation: {
        operation_id: 'discard-1',
        bead_id: BEAD,
        attempt_id: 'a1',
        source_snapshot: { repo: REPO, branch: BEAD }
      }
    });

    const result = await env.actions.resumeCoveredCleanup(BEAD, 'dep-fail');

    expect(result).toEqual({ ok: false, step: null, reason: 'discard_active' });
    expect(
      env.store.snapshot(WS).repo_operations['dep-fail'].coverage_resumed
    ).toBeUndefined();
  });

  test('refuses a covered cleanup resume while another runs on the row', async () => {
    const { env } = coveredCleanupEnv();
    const first = env.actions.resumeCoveredCleanup(BEAD, 'dep-fail');

    const second = await env.actions.resumeCoveredCleanup(BEAD, 'dep-fail');

    expect(second).toEqual({
      ok: false,
      step: null,
      reason: 'action_in_flight'
    });
    expect((await first).ok).toBe(true);
  });

  /**
   * A row interrupted INSIDE the closure half: the repo operations already
   * reached terminal success (that is the only way the cursor gets this far),
   * and the process died before the step could record success or failure — so
   * there is no `cleanup_failed` entry for the [정리] click to resume from.
   * beads-ui deploys itself by restarting its own service, so this window is
   * reachable on every self-deploy.
   *
   * @param {any} store
   * @param {string} cursor
   */
  function seedInterruptedClosureRow(store, cursor) {
    store.setCleanupCursor(WS, {
      bead_id: BEAD,
      cursor: 'base_containment',
      merge_sha: 'c'.repeat(40),
      head_ref: BEAD,
      pr_url: 'https://github.com/o/r/pull/305'
    });
    // The cursor is monotonic and advances ONE step at a time, exactly as the
    // live closure walks it — a seed that jumps is silently ignored.
    for (const step of [
      'repo_operations',
      'post_merge_jobs',
      'branch_cleanup'
    ]) {
      store.setCleanupCursor(WS, { bead_id: BEAD, cursor: step });
      if (step === cursor) {
        break;
      }
    }
    if (cursor === 'parent_close') {
      store.setCleanupCursor(WS, { bead_id: BEAD, cursor });
    }
    if (store.snapshot(WS).pr_wait[0]?.cleanup_cursor !== cursor) {
      throw new Error(`seed failed to reach ${cursor}`);
    }
  }

  test.each(['branch_cleanup', 'parent_close'])(
    'resumes a row interrupted at %s and takes it out of pr_wait',
    async (cursor) => {
      const env = makeActions({
        ...ON_BASE,
        repoOperations: coordinatorFor(null)
      });
      seedInterruptedClosureRow(env.store, cursor);

      await env.actions.resumeRepoOperations();

      expect(
        env.store.snapshot(WS).pr_wait.map((/** @type {any} */ e) => e.bead_id)
      ).toEqual([]);
    }
  );

  test('runs no repo operation when resuming a row already past them', async () => {
    const operations = coordinatorFor(null);
    const env = makeActions({ ...ON_BASE, repoOperations: operations });
    seedInterruptedClosureRow(env.store, 'branch_cleanup');

    await env.actions.resumeRepoOperations();

    expect(operations.ensureDeploy).not.toHaveBeenCalled();
  });

  test('completes the external merged [정리] click when the base declares no verify', async () => {
    const operations = coordinatorFor(null);
    const env = makeActions(externalMergedOptions(operations));

    const result = await env.actions.merge(NO_VERIFY_BEAD);

    expect(result).toMatchObject({ ok: true, reason: null });
  });

  test('continues the external cleanup when a concurrent promote already made the row durable', async () => {
    const options = externalMergedOptions(coordinatorFor(null));
    const promote = options.store.promoteMergedExternal.bind(options.store);
    let poller_won = false;
    options.store.promoteMergedExternal = (
      /** @type {string} */ workspace,
      /** @type {any} */ input
    ) => {
      if (!poller_won) {
        poller_won = true;
        promote(workspace, input);
      }
      return promote(workspace, input);
    };
    const env = makeActions(options);

    const result = await env.actions.merge(NO_VERIFY_BEAD);

    expect(result).toMatchObject({ ok: true, reason: null });
  });

  test('fails the external cleanup when a refused promote left the row outside the lane', async () => {
    const options = externalMergedOptions(coordinatorFor(null));
    options.store.promoteMergedExternal = () => ({
      ok: false,
      conflict: false,
      queue: options.store.snapshot(WS)
    });
    const env = makeActions(options);

    const result = await env.actions.merge(NO_VERIFY_BEAD);

    expect(result).toMatchObject({
      ok: false,
      cleanup_step: 'repo_operations',
      reason: 'external_deployment_promote_failed'
    });
  });

  test('runs no verify operation on the external merged [정리] click without a head SHA', async () => {
    const operations = coordinatorFor(null);
    const env = makeActions(externalMergedOptions(operations));

    await env.actions.merge(NO_VERIFY_BEAD);

    expect(operations.ensureVerify).not.toHaveBeenCalled();
  });

  test('fails closed with the missing-input reason when verify is declared but no head SHA exists', async () => {
    const operations = coordinatorFor(VERIFY_SCRIPT_PATH);
    const env = makeActions(externalMergedOptions(operations));

    const result = await env.actions.merge(NO_VERIFY_BEAD);

    expect(result).toMatchObject({
      ok: false,
      cleanup_step: 'repo_operations',
      reason: 'verify_head_sha_unobserved'
    });
  });

  test('starts no verify operation when the declared verify has no head SHA', async () => {
    const operations = coordinatorFor(VERIFY_SCRIPT_PATH);
    const env = makeActions(externalMergedOptions(operations));

    await env.actions.merge(NO_VERIFY_BEAD);

    expect(operations.ensureVerify).not.toHaveBeenCalled();
  });

  /**
   * A completion intent already terminalized as `needs_human`: the state a
   * `[정리 재시도]` click starts from.
   *
   * @param {any} store
   */
  function seedTerminalIntent(store) {
    store.enqueueCompletionIntent(WS, {
      root_bead_id: BEAD,
      source_attempt_id: 'a1',
      target_base: 'main',
      subject: {
        role: 'root',
        bead_id: BEAD,
        pr_url: 'https://github.com/o/r/pull/304',
        head_sha: 'a'.repeat(40),
        base_sha: 'b'.repeat(40),
        merged_sha: 'c'.repeat(40)
      }
    });
    store.terminalizeCompletionIntent(WS, {
      root_bead_id: BEAD,
      terminal: {
        reason: 'cleanup_failed:repo_operation_timeout_unresolved',
        stage: 'repo_operations',
        failure_key: null,
        evidence: null,
        log_path: null,
        op_id: 'deploy-0',
        comment_at: 1,
        at: 1
      },
      hold_event: null,
      now: 1
    });
  }

  // UI-jw27 §6 acceptance 6: `decideCompletionAction` answers null for an
  // intent already in `needs_human`, so a retry that fails at the SAME ladder
  // step is never terminalized again. The record write announces there
  // (UI-gske §3.5), or the user's own retry failure reaches nobody.
  test('announces the deploy step again as 정리 중단 once the intent is already terminal', async () => {
    const operations = coordinatorFor(null);
    operations.findExactDeployOperation.mockResolvedValue({
      operation_id: 'deploy-2',
      code: 'repo_operation_timeout_unresolved'
    });
    const env = makeActions({ ...ON_BASE, repoOperations: operations });
    seedResumableRow(env.store);
    seedTerminalIntent(env.store);
    expect(env.store.snapshot(WS).completion_intents[BEAD].phase).toBe(
      'needs_human'
    );

    await env.actions.resumeRepoOperations();
    await settleAnnouncements();

    expect(env.human_notices).toEqual([
      expect.objectContaining({
        bead_id: BEAD,
        failure_class: '정리 중단',
        reason: 'repo_operation_timeout_unresolved'
      })
    ]);
  });

  // UI-gske §3.5: with no completion intent nothing runs the `script_retry`
  // ladder, so the record of the deploy step is itself the terminal.
  test('announces the deploy step record as 정리 중단 without a completion intent', async () => {
    const operations = coordinatorFor(null);
    operations.findExactDeployOperation.mockResolvedValue({
      operation_id: 'deploy-1',
      code: 'repo_operation_timeout_unresolved'
    });
    const env = makeActions({ ...ON_BASE, repoOperations: operations });
    seedResumableRow(env.store);

    await env.actions.resumeRepoOperations();
    await settleAnnouncements();

    expect(env.store.snapshot(WS).cleanup_failed[BEAD]).toMatchObject({
      step: 'repo_operations'
    });
    expect(env.human_notices).toEqual([
      expect.objectContaining({ failure_class: '정리 중단' })
    ]);
  });
});

describe('worker/pr-actions — external PR rows (UI-7agi §4)', () => {
  const EXTERNAL_BEAD = 'UI-ext';
  const EXTERNAL_URL = 'https://github.com/o/r/pull/777';

  /**
   * A registry row for a bead the durable lane never held, plus the bd answers
   * the click-time re-read expects. `bdStatus` defaults to `resolved` because
   * that is what makes the row exist at all.
   *
   * @param {Record<string, any>} [over]
   */
  function externalOptions(over = {}) {
    return {
      store: createQueueStore(),
      external: {
        [EXTERNAL_BEAD]: {
          bead_id: EXTERNAL_BEAD,
          pr_url: EXTERNAL_URL,
          pr_number: 777,
          added_at: 1
        }
      },
      bdStatus: { [EXTERNAL_BEAD]: 'resolved' },
      bdPrUrl: EXTERNAL_URL,
      ...over
    };
  }

  test('merges an external row the durable pr_wait never held', async () => {
    const env = makeActions(externalOptions());

    const r = await env.actions.merge(EXTERNAL_BEAD);

    expect(r.action).toBe('merged');
    expect(env.gh.mergeSquash).toHaveBeenCalled();
  });

  test('resolves the PR number from the registry when no attempt exists', async () => {
    const env = makeActions(externalOptions());

    await env.actions.merge(EXTERNAL_BEAD);

    expect(env.gh.prDetail).toHaveBeenCalledWith(REPO, 777);
  });

  test('refuses when bd no longer reports the bead resolved', async () => {
    const env = makeActions(
      externalOptions({ bdStatus: { [EXTERNAL_BEAD]: 'closed' } })
    );

    const r = await env.actions.merge(EXTERNAL_BEAD);

    expect(r).toEqual({ ok: false, action: 'refused', reason: 'not_resolved' });
    expect(env.gh.mergeSquash).not.toHaveBeenCalled();
  });

  test('refuses when pr_url was removed between render and click', async () => {
    const env = makeActions(externalOptions({ bdPrUrl: null }));

    const r = await env.actions.merge(EXTERNAL_BEAD);

    expect(r).toEqual({
      ok: false,
      action: 'refused',
      reason: 'pr_url_missing'
    });
  });

  test('refuses a bead in neither the lane nor the registry', async () => {
    const env = makeActions(externalOptions({ external: {} }));

    const r = await env.actions.merge(EXTERNAL_BEAD);

    expect(r).toEqual({
      ok: false,
      action: 'refused',
      reason: 'not_in_pr_wait'
    });
  });

  // The registry drops a bead while any attempt of its own runs — the queue's
  // resolution / review / repair attempts included — and the queue re-observes
  // the head before the next scan refills it (UI-w25i). The queue item keeps
  // the row observable; bd still confirms it.
  test('accepts a queue-held external bead the registry has dropped', async () => {
    const store = createQueueStore();
    const snapshot = store.snapshot.bind(store);
    store.snapshot = (/** @type {string} */ ws) => ({
      ...snapshot(ws),
      merge_queue: /** @type {any} */ ([{ bead_id: EXTERNAL_BEAD }])
    });
    const env = makeActions(externalOptions({ store, external: {} }));

    const r = await env.actions.merge(EXTERNAL_BEAD);

    expect(r.action).toBe('merged');
  });

  test('still refuses a queue-held bead bd no longer reports resolved', async () => {
    const store = createQueueStore();
    const snapshot = store.snapshot.bind(store);
    store.snapshot = (/** @type {string} */ ws) => ({
      ...snapshot(ws),
      merge_queue: /** @type {any} */ ([{ bead_id: EXTERNAL_BEAD }])
    });
    const env = makeActions(
      externalOptions({
        store,
        external: {},
        bdStatus: { [EXTERNAL_BEAD]: 'closed' }
      })
    );

    const r = await env.actions.merge(EXTERNAL_BEAD);

    expect(r).toEqual({ ok: false, action: 'refused', reason: 'not_resolved' });
  });

  test('refuses when the click-time bd re-read fails', async () => {
    const env = makeActions(
      externalOptions({
        bdFail: (/** @type {string} */ method) => method === 'readIssue'
      })
    );

    const r = await env.actions.merge(EXTERNAL_BEAD);

    expect(r).toEqual({
      ok: false,
      action: 'refused',
      reason: 'bd_read_failed'
    });
  });

  test('runs cleanup only for an external MERGED row, never a second merge', async () => {
    const env = makeActions(
      externalOptions({
        details: [prOf({ state: 'MERGED', merged_sha: 'c'.repeat(40) })]
      })
    );

    const r = await env.actions.merge(EXTERNAL_BEAD);

    expect(r.action).toBe('already_merged');
    expect(env.gh.mergeSquash).not.toHaveBeenCalled();
    expect(env.calls).toContain('git:fetch --no-tags');
  });

  test('refuses an external CLOSED PR', async () => {
    const env = makeActions(
      externalOptions({ details: [prOf({ state: 'CLOSED' })] })
    );

    const r = await env.actions.merge(EXTERNAL_BEAD);

    expect(r.reason).toBe('pr_closed_unmerged');
  });

  test('dispatches an attempt-less resolution session for an external conflict', async () => {
    const env = makeActions(
      externalOptions({
        details: [
          prOf({ mergeable: 'CONFLICTING', merge_state_status: 'DIRTY' })
        ]
      })
    );

    const r = await env.actions.merge(EXTERNAL_BEAD);

    expect(r).toMatchObject({
      ok: true,
      action: 'conflict_resolution',
      reason: null,
      attempt_id: 'x1'
    });
    // The attempt-less path, never the relaunch one.
    expect(env.scheduler.resolveConflict).not.toHaveBeenCalled();
  });

  test('forwards the base_ref this click observed as the resolution target_base', async () => {
    const env = makeActions(
      externalOptions({
        // The base gate (worker-base-scope-alignment §5) runs first, so the
        // declaration must agree with the observation for the click to get as
        // far as the conflict dispatch.
        declaredBase: 'develop',
        details: [
          prOf({
            mergeable: 'CONFLICTING',
            merge_state_status: 'DIRTY',
            base_ref: 'develop'
          })
        ]
      })
    );

    await env.actions.merge(EXTERNAL_BEAD);

    expect(env.scheduler.dispatchExternalConflict).toHaveBeenCalledWith(
      WS,
      EXTERNAL_BEAD,
      'develop',
      null,
      {},
      BEAD
    );
  });

  test('refuses an external BEHIND row without updating it', async () => {
    const env = makeActions(
      externalOptions({
        declaredBase: 'release',
        details: [
          prOf({ merge_state_status: 'BEHIND', base_ref: 'release' }),
          prOf({
            mergeable: 'CONFLICTING',
            merge_state_status: 'DIRTY',
            base_ref: 'release'
          })
        ]
      })
    );

    const r = await env.actions.merge(EXTERNAL_BEAD);

    expect(env.gh.updateBranch).not.toHaveBeenCalled();
    expect(r).toMatchObject({ ok: false, reason: 'base_behind' });
    expect(env.scheduler.dispatchExternalConflict).not.toHaveBeenCalled();
    expect(env.gh.mergeSquash).not.toHaveBeenCalled();
  });

  test('routes an externally merged row through the coordinator interface', async () => {
    const ensureVerify = vi.fn(async () => ({
      ok: true,
      operation_id: 'verify-final',
      timeout_ms: 100
    }));
    const ensureDeploy = vi.fn(async () => ({ ok: true, inert: true }));
    const env = makeActions(
      externalOptions({
        details: [
          prOf({
            state: 'MERGED',
            head_sha: 'a'.repeat(40),
            merged_sha: 'c'.repeat(40)
          })
        ],
        repoOperations: {
          hasConfig: vi.fn(async () => ({
            ok: true,
            present: true,
            verify_script_path: VERIFY_SCRIPT_PATH
          })),
          ensureVerify,
          ensureDeploy,
          waitForTerminal: vi.fn(async () => ({
            state: 'succeeded',
            ok: true,
            reason: 'ok'
          })),
          waitForDeployTerminal: vi.fn(async () => ({ state: 'succeeded' })),
          verifyReceipt: vi.fn(),
          findExactDeployOperation: vi.fn(async () => null),
          deploymentEvidence: vi.fn()
        }
      })
    );

    const result = await env.actions.merge(EXTERNAL_BEAD);

    expect(result).toMatchObject({ ok: true, action: 'already_merged' });
    expect(ensureVerify).toHaveBeenCalledWith(
      expect.objectContaining({
        final_sha: 'c'.repeat(40),
        receipt_operation_id: null
      })
    );
    expect(ensureDeploy).toHaveBeenCalledOnce();
    expect(env.gh.mergeSquash).not.toHaveBeenCalled();
  });

  test.each([
    'worktree_missing',
    'external_pr_attempt_not_terminal',
    'external_pr_already_done',
    'external_pr_reconcile_failed'
  ])('reports external dispatch refusal %s unchanged', async (reason) => {
    const env = makeActions(
      externalOptions({
        details: [
          prOf({ mergeable: 'CONFLICTING', merge_state_status: 'DIRTY' })
        ],
        externalConflictResult: { ok: false, reason }
      })
    );

    const r = await env.actions.merge(EXTERNAL_BEAD);

    expect(r).toMatchObject({
      ok: false,
      action: 'conflict_resolution',
      reason,
      attempt_id: null
    });
  });

  test('refuses a second click while an external dispatch is in flight', async () => {
    /** @type {() => void} */
    let release = () => {};
    const gate = new Promise((r) => {
      release = () => r(undefined);
    });
    const env = makeActions(
      externalOptions({
        details: [
          prOf({ mergeable: 'CONFLICTING', merge_state_status: 'DIRTY' })
        ]
      })
    );
    env.scheduler.dispatchExternalConflict.mockImplementation(async () => {
      await gate;
      return { ok: true, attempt_id: 'x1' };
    });

    const first = env.actions.merge(EXTERNAL_BEAD);
    const second = await env.actions.merge(EXTERNAL_BEAD);
    release();
    await first;

    expect(second).toEqual({
      ok: false,
      action: 'refused',
      reason: 'action_in_flight'
    });
    expect(env.scheduler.dispatchExternalConflict).toHaveBeenCalledTimes(1);
  });

  test('syncs the DECLARED base, never the one gh reports', async () => {
    const env = makeActions(
      externalOptions({
        declaredBase: 'develop',
        details: [
          prOf({
            state: 'MERGED',
            base_ref: 'develop',
            merged_sha: 'c'.repeat(40)
          })
        ]
      })
    );

    await env.actions.merge(EXTERNAL_BEAD);

    expect(env.git_argv).toContainEqual([
      'fetch',
      '--no-tags',
      'origin',
      'develop'
    ]);
  });

  test('refuses fail-closed when the observed base differs from the declared one', async () => {
    const env = makeActions(
      externalOptions({
        // An external PR opened with no `--base` lands on the GitHub default;
        // the repo declares something else. This is the bug §5 exists for.
        declaredBase: 'ilsun/dev',
        details: [prOf({ state: 'OPEN', base_ref: 'main' })]
      })
    );

    const r = await env.actions.merge(EXTERNAL_BEAD);

    expect(r).toMatchObject({
      ok: false,
      reason: 'base_mismatch:ilsun/dev!=main'
    });
    expect(env.gh.mergeSquash).not.toHaveBeenCalled();
    expect(env.git_argv).toEqual([]);
  });

  test('never auto-retargets a mismatched PR', async () => {
    const env = makeActions(
      externalOptions({
        declaredBase: 'ilsun/dev',
        details: [prOf({ state: 'OPEN', base_ref: 'main' })]
      })
    );

    await env.actions.merge(EXTERNAL_BEAD);

    expect(env.calls.filter((c) => c.includes('edit'))).toEqual([]);
  });

  test('refuses an already-merged PR whose base was wrong instead of cleaning up', async () => {
    const env = makeActions(
      externalOptions({
        declaredBase: 'ilsun/dev',
        details: [prOf({ state: 'MERGED', base_ref: 'main' })]
      })
    );

    const r = await env.actions.merge(EXTERNAL_BEAD);

    expect(r).toMatchObject({
      ok: false,
      reason: 'base_mismatch:ilsun/dev!=main'
    });
    // No sync, no verify, no deploy, no bead close — the landing is REPORTED,
    // not papered over.
    expect(env.git_argv).toEqual([]);
  });

  test('refuses when the declaration itself cannot be resolved', async () => {
    const env = makeActions(
      externalOptions({
        resolveBase: async () => ({
          ok: false,
          step: 'ref',
          base: 'ilsun/dv',
          detail: 'refs/remotes/origin/ilsun/dv'
        }),
        details: [prOf({ state: 'OPEN', base_ref: 'main' })]
      })
    );

    const r = await env.actions.merge(EXTERNAL_BEAD);

    expect(r).toMatchObject({ ok: false, reason: 'base_unresolved:ref' });
    expect(env.gh.mergeSquash).not.toHaveBeenCalled();
  });

  test('ignores a prior resolution attempt when resolving the cleanup base', async () => {
    const env = makeActions(
      externalOptions({
        declaredBase: 'develop',
        details: [
          prOf({
            state: 'MERGED',
            base_ref: 'develop',
            merged_sha: 'c'.repeat(40)
          })
        ]
      })
    );
    // A resolution session ran against the base the CLICK saw back then, and it
    // is not the record that produced the PR (UI-w0hi). It must not outrank the
    // repo DECLARATION either — the expected base has exactly two sources and an
    // external-conflict attempt is neither (worker-base-scope-alignment §5).
    env.store.appendAttempt(WS, {
      expected_revision: env.store.snapshot(WS).revision,
      attempt: { attempt_id: 'ext-conf-1', bead_id: EXTERNAL_BEAD }
    });
    env.store.updateAttempt(WS, {
      attempt_id: 'ext-conf-1',
      patch: {
        status: 'done',
        finished_at: 9999,
        repo: REPO,
        target_base: 'main',
        conflict_resolution: true,
        external_conflict: true
      }
    });

    await env.actions.merge(EXTERNAL_BEAD);

    expect(env.git_argv).toContainEqual([
      'fetch',
      '--no-tags',
      'origin',
      'develop'
    ]);
  });

  test('deletes the head branch gh names when it differs from the bead id', async () => {
    const env = makeActions(
      externalOptions({
        details: [
          prOf({
            state: 'MERGED',
            head_ref: 'feature/from-session',
            merged_sha: 'c'.repeat(40)
          })
        ]
      })
    );

    await env.actions.merge(EXTERNAL_BEAD);
    expect(env.worktree.removeCompleted).toHaveBeenCalledWith(
      expect.objectContaining({ branch: 'feature/from-session' })
    );
  });

  test('refuses [폐기] on an external row — it has no durable lane membership', async () => {
    const env = makeActions(externalOptions());

    const r = await env.actions.discard(EXTERNAL_BEAD);

    expect(r).toEqual({ ok: false, reason: 'not_in_pr_wait' });
  });

  test('re-reads review authority before merging a durable pr_wait row', async () => {
    const env = makeActions();

    const r = await env.actions.merge(BEAD);

    expect(r.action).toBe('merged');
    const click = env.calls.slice(0, env.calls.indexOf('gh:mergeSquash'));
    expect(click).toContain(`bd:readIssue:${BEAD}`);
  });
});

describe('worker/pr-actions — external rows acquire a durable deployment handoff', () => {
  const EXTERNAL_BEAD = 'UI-ext';
  const EXTERNAL_URL = 'https://github.com/o/r/pull/777';

  /**
   * @param {Record<string, any>} [over]
   */
  function externalOptions(over = {}) {
    return {
      store: createQueueStore(),
      external: {
        [EXTERNAL_BEAD]: {
          bead_id: EXTERNAL_BEAD,
          pr_url: EXTERNAL_URL,
          pr_number: 777,
          added_at: 1
        }
      },
      bdStatus: { [EXTERNAL_BEAD]: 'resolved' },
      bdPrUrl: EXTERNAL_URL,
      ...over
    };
  }

  test('a covered external cleanup moves the promoted row into done', async () => {
    const env = makeActions(externalOptions());

    await env.actions.merge(EXTERNAL_BEAD);
    expect(
      env.store.snapshot(WS).done.map((/** @type {any} */ e) => e.bead_id)
    ).toEqual([EXTERNAL_BEAD]);
  });

  test('a completed WORKER cleanup still pushes the bead into done', async () => {
    const env = makeActions();

    await env.actions.merge(BEAD);
    expect(
      env.store.snapshot(WS).done.map((/** @type {any} */ e) => e.bead_id)
    ).toEqual([BEAD]);
  });

  test('a failed external handoff records durable cleanup_failed', async () => {
    const env = makeActions(
      externalOptions({
        gitFail: (/** @type {string[]} */ args) => args[0] === 'fetch'
      })
    );

    const r = await env.actions.merge(EXTERNAL_BEAD);

    expect(r.ok).toBe(false);
    expect(env.store.snapshot(WS).cleanup_failed[EXTERNAL_BEAD]).toMatchObject({
      step: 'base_containment',
      reason: 'base_fetch_failed'
    });
  });

  test('a failed WORKER cleanup still records cleanup_failed', async () => {
    const env = makeActions({
      gitFail: (/** @type {string[]} */ args) => args[0] === 'fetch'
    });

    await env.actions.merge(BEAD);

    expect(env.store.snapshot(WS).cleanup_failed[BEAD]).toMatchObject({
      step: 'base_containment'
    });
  });

  test('reads status and pr_url atomically before the review read', async () => {
    const env = makeActions(externalOptions());

    await env.actions.merge(EXTERNAL_BEAD);

    const click = env.calls.slice(0, env.calls.indexOf('gh:mergeSquash'));
    // The membership, the gate, and the merge decision right before the send
    // (UI-yvny §3).
    expect(click.filter((c) => c.startsWith('bd:readIssue:'))).toHaveLength(3);
  });

  test('refuses when the bd adapter cannot answer atomically', async () => {
    const env = makeActions(externalOptions());
    // @ts-expect-error - modelling a legacy adapter without the atomic read.
    delete env.bd.readIssue;

    const r = await env.actions.merge(EXTERNAL_BEAD);

    expect(r).toEqual({
      ok: false,
      action: 'refused',
      reason: 'bd_read_unsupported'
    });
  });

  test('takes the PR number from the click-time url, not the cached row', async () => {
    const env = makeActions(
      externalOptions({
        // The registry row is one scan stale: the bead has since been
        // re-delivered against PR 778.
        bdPrUrl: 'https://github.com/o/r/pull/778'
      })
    );

    await env.actions.merge(EXTERNAL_BEAD);

    expect(env.gh.prDetail).toHaveBeenCalledWith(REPO, 778);
    expect(env.gh.prDetail).not.toHaveBeenCalledWith(REPO, 777);
  });
});

describe('post-merge cleanup — the merge notification (UI-9rrk)', () => {
  const EXT_BEAD = 'UI-EXT';
  const EXT_URL = 'https://github.com/o/r/pull/777';

  test('announces the merge once on the immediate success path', async () => {
    const h = makeActions({ verify: VERIFY_CFG, ...ON_BASE });

    const r = await h.actions.merge(BEAD);
    expect(r.ok).toBe(true);
    expect(h.notify.mergeCompleted).toHaveBeenCalledTimes(1);
    expect(h.merge_notices[0]).toEqual({
      bead_id: BEAD,
      pr_url: 'https://github.com/o/r/pull/304',
      repo: REPO
    });
  });

  test('announces the externally-observed merge through the same hook', async () => {
    const h = makeActions({ details: [prOf({ state: 'MERGED' })] });

    const r = await h.actions.cleanupObservedMerge(BEAD, 'c'.repeat(40));
    expect(r.ok).toBe(true);
    expect(h.notify.mergeCompleted).toHaveBeenCalledTimes(1);
    // No click resolved a url here, so this is the snapshot fallback: the
    // attempt's own recorded PR.
    expect(h.merge_notices[0]).toEqual({
      bead_id: BEAD,
      pr_url: 'https://github.com/o/r/pull/304',
      repo: REPO
    });
  });

  test('names the PR the click merged, not a stale external registry row', async () => {
    const fresh_url = 'https://github.com/o/r/pull/778';
    const h = makeActions({
      store: createQueueStore(),
      external: {
        // One scan stale: the bead has since been re-delivered against 778.
        [EXT_BEAD]: {
          bead_id: EXT_BEAD,
          pr_url: EXT_URL,
          pr_number: 777,
          added_at: 1
        }
      },
      bdStatus: { [EXT_BEAD]: 'resolved' },
      bdPrUrl: fresh_url,
      details: [prOf({ number: 778, url: fresh_url })]
    });

    await h.actions.merge(EXT_BEAD);
    expect(h.merge_notices[0]).toEqual({
      bead_id: EXT_BEAD,
      pr_url: fresh_url,
      repo: REPO
    });
  });

  test('announces nothing when the cleanup stops mid-sequence', async () => {
    // The merge lands, then the base sync fails: the cleanup stops before the
    // parent close, so nothing may be announced.
    const h = makeActions({
      gitFail: (args) => args[0] === 'fetch',
      ...ON_BASE
    });

    const r = await h.actions.merge(BEAD);

    expect(r).toMatchObject({ ok: false, cleanup_step: 'base_containment' });
    expect(h.notify.mergeCompleted).not.toHaveBeenCalled();
  });

  test('announces nothing when the click-time gate refuses the merge', async () => {
    const h = makeActions({
      repoOperations: failedVerifyOperations()
    });

    const r = await h.actions.merge(BEAD);

    expect(r.ok).toBe(false);
    expect(h.notify.mergeCompleted).not.toHaveBeenCalled();
  });

  test('cleans up normally when no notifier is injected at all', async () => {
    const h = makeActions({ noNotify: true, verify: VERIFY_CFG, ...ON_BASE });

    const r = await h.actions.merge(BEAD);

    expect(r).toMatchObject({ ok: true, reason: null });
    expect(h.notify.mergeCompleted).not.toHaveBeenCalled();
  });
});

describe('worker/pr-actions — base gate operand separation (worker-base-scope-alignment §5)', () => {
  /**
   * A worker attempt PR: the attempt that PRODUCED the PR recorded the base its
   * branch was cut from.
   *
   * @param {string|null} target_base - null models a legacy attempt.
   */
  function attemptStore(target_base) {
    const store = createQueueStore();
    store.appendAttempt(WS, {
      expected_revision: store.snapshot(WS).revision,
      attempt: { attempt_id: 'a1', bead_id: BEAD }
    });
    store.updateAttempt(WS, {
      attempt_id: 'a1',
      patch: {
        repo: REPO,
        ...(target_base === null ? {} : { target_base }),
        session_id: 'sess-1',
        finished_at: 10,
        verify_result: /** @type {any} */ ({
          ok: true,
          pr_url: 'https://github.com/o/r/pull/304',
          pr_number: 304
        })
      }
    });
    store.moveToPrWait(WS, {
      bead_id: BEAD,
      attempt_id: 'a1',
      patch: { status: 'done' }
    });
    return store;
  }

  test('a worker attempt base outranks the declaration', async () => {
    const env = makeActions({
      store: attemptStore('main'),
      declaredBase: 'ilsun/dev',
      details: [prOf({ base_ref: 'main' })]
    });

    const r = await env.actions.merge(BEAD);

    expect(r.action).toBe('merged');
  });

  test('a worker attempt base is compared against the observation, not derived from it', async () => {
    const env = makeActions({
      store: attemptStore('ilsun/dev'),
      details: [prOf({ base_ref: 'main' })]
    });

    const r = await env.actions.merge(BEAD);

    expect(r).toMatchObject({
      ok: false,
      reason: 'base_mismatch:ilsun/dev!=main'
    });
    expect(env.gh.mergeSquash).not.toHaveBeenCalled();
  });

  test('a legacy attempt with no target_base falls to the declaration, never to main', async () => {
    const env = makeActions({
      store: attemptStore(null),
      declaredBase: 'ilsun/dev',
      details: [prOf({ base_ref: 'main' })]
    });

    const r = await env.actions.merge(BEAD);

    expect(r).toMatchObject({
      ok: false,
      reason: 'base_mismatch:ilsun/dev!=main'
    });
  });

  test('a legacy attempt on an undeclared repo still merges into main (no regression)', async () => {
    const env = makeActions({
      store: attemptStore(null),
      details: [prOf({ base_ref: 'main' })]
    });

    const r = await env.actions.merge(BEAD);

    expect(r.action).toBe('merged');
  });

  test('refuses when GitHub reported no base at all', async () => {
    const env = makeActions({
      store: attemptStore('main'),
      details: [prOf({ base_ref: '' })]
    });

    const r = await env.actions.merge(BEAD);

    expect(r).toMatchObject({ ok: false, reason: 'base_ref_unobserved' });
  });

  test('refuses BEHIND before updating or re-comparing the base', async () => {
    const env = makeActions({
      store: attemptStore('main'),
      details: [
        prOf({ merge_state_status: 'BEHIND', base_ref: 'main' }),
        prOf({ base_ref: 'ilsun/dev' })
      ]
    });

    const r = await env.actions.merge(BEAD);

    expect(env.gh.updateBranch).not.toHaveBeenCalled();
    expect(r).toMatchObject({
      ok: false,
      reason: 'base_behind'
    });
    expect(env.gh.mergeSquash).not.toHaveBeenCalled();
  });
});

describe('worker/pr-actions base gate freshness (implementation review 2026-07-30)', () => {
  test('re-resolves the declaration with force before an irreversible merge', async () => {
    /** @type {Array<{ force?: boolean }|undefined>} */
    const calls = [];
    const env = makeActions({
      details: [prOf({ base_ref: 'main' })],
      resolveBase: async (/** @type {any} */ options) => {
        calls.push(options);
        return {
          ok: true,
          base: 'main',
          declared: false,
          remote: 'origin',
          remote_ref: 'refs/remotes/origin/main',
          base_oid: 'a'.repeat(40),
          local_only: false
        };
      },
      store: (() => {
        const store = createQueueStore();
        store.appendAttempt(WS, {
          expected_revision: store.snapshot(WS).revision,
          attempt: { attempt_id: 'a1', bead_id: BEAD }
        });
        store.updateAttempt(WS, {
          attempt_id: 'a1',
          patch: {
            repo: REPO,
            session_id: 'sess-1',
            finished_at: 10,
            verify_result: /** @type {any} */ ({
              ok: true,
              pr_url: 'https://github.com/o/r/pull/304',
              pr_number: 304
            })
          }
        });
        store.moveToPrWait(WS, {
          bead_id: BEAD,
          attempt_id: 'a1',
          patch: { status: 'done' }
        });
        return store;
      })()
    });

    await env.actions.merge(BEAD);

    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every((c) => c && c.force === true)).toBe(true);
  });
});

describe('worker/pr-actions completion base-only verify (UI-ty6k §3 결정 2)', () => {
  const PINNED_BASE = '1'.repeat(40);

  test('hands the base alone to the verify ledger with the declared script', async () => {
    const repoOperations = failedVerifyOperations();
    const env = makeActions({ repoOperations });

    const started = await env.actions.startCompletionBaseVerify(BEAD, {
      target_base: 'main',
      base_sha: PINNED_BASE
    });

    expect(started).toEqual({
      ok: true,
      operation_id: 'verify-failed',
      timeout_ms: 1000
    });
    expect(repoOperations.ensureVerify).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        target_base: 'main',
        base_sha: PINNED_BASE,
        head_sha: PINNED_BASE,
        final_sha: PINNED_BASE,
        base_only: true,
        bead_id: BEAD,
        script_path: VERIFY_SCRIPT_PATH
      })
    );
  });

  test('rejects a completion receipt for another base', async () => {
    const repoOperations = failedVerifyOperations();
    repoOperations.waitForTerminal.mockResolvedValueOnce({
      state: 'succeeded',
      ok: true,
      head_sha: 'a'.repeat(40),
      effective_base_sha: 'a'.repeat(40)
    });
    const env = makeActions({ repoOperations });

    const verdict = await env.actions.awaitCompletionBaseVerify(
      'verify-failed',
      { base_sha: PINNED_BASE }
    );

    expect(verdict).toBeNull();
  });

  test('reads the base-only verify result bound to the base', async () => {
    const repoOperations = failedVerifyOperations();
    const env = makeActions({ repoOperations });
    await env.actions.startCompletionBaseVerify(BEAD, {
      target_base: 'main',
      base_sha: PINNED_BASE
    });

    const verdict = await env.actions.awaitCompletionBaseVerify(
      'verify-failed',
      { base_sha: PINNED_BASE, timeout_ms: 1000 }
    );

    expect(verdict).toEqual({
      operation_id: 'verify-failed',
      state: 'failed',
      reason: 'verify_cmd_failed'
    });
    expect(repoOperations.waitForTerminal).toHaveBeenCalledWith(
      'verify-failed',
      { head_sha: PINNED_BASE, timeout_ms: 1000 }
    );
  });

  test('starts nothing for a base that declares no verify', async () => {
    const repoOperations = failedVerifyOperations();
    repoOperations.hasConfig.mockResolvedValue({
      ok: true,
      present: true,
      verify_script_path: null
    });
    const env = makeActions({ repoOperations });

    const started = await env.actions.startCompletionBaseVerify(BEAD, {
      target_base: 'main',
      base_sha: PINNED_BASE
    });

    expect(started.ok).toBe(false);
    expect(repoOperations.ensureVerify).not.toHaveBeenCalled();
  });
});

describe('worker/pr-actions completion gate evidence', () => {
  /** @param {string} [origin_slug] */
  function sessionGate(origin_slug = 'o/r') {
    const pr = prOf({ head_sha: 'a'.repeat(40) });
    const store = createQueueStore();
    store.toggleAutoMerge(WS, {
      expected_revision: store.snapshot(WS).revision,
      on: true
    });
    store.enqueueMergeAuto(WS, {
      entries: [
        {
          bead_id: BEAD,
          external: true,
          head_sha: pr.head_sha,
          completion: {
            source_attempt_id: null,
            target_base: 'main',
            subject: {
              role: 'root',
              bead_id: BEAD,
              pr_url: pr.url,
              head_sha: pr.head_sha,
              base_sha: 'a'.repeat(40),
              merged_sha: null
            }
          }
        }
      ]
    });
    return {
      pr,
      store,
      options: {
        store,
        originSlug: origin_slug,
        bdStatus: { [BEAD]: 'resolved' },
        bdPrUrl: pr.url
      }
    };
  }

  test('gates a session PR from the re-read Bead URL without a source attempt', async () => {
    const { pr, options } = sessionGate();
    const repoOperations = failedVerifyOperations();
    const env = makeActions({ ...options, details: [pr], repoOperations });

    const result = await env.actions.completionGate(BEAD);

    expect(result).toMatchObject({
      ok: true,
      subject: { pr_url: pr.url, head_sha: pr.head_sha },
      verdict: { reason: 'verify_cmd_failed' }
    });
    expect(repoOperations.ensureVerify).toHaveBeenCalled();
  });

  test('gates a draft on the pinned base without verifying it', async () => {
    const { pr, options } = sessionGate();
    const repoOperations = failedVerifyOperations();
    const env = makeActions({
      ...options,
      details: [{ ...pr, is_draft: true }],
      repoOperations
    });

    const result = await env.actions.completionGate(BEAD);

    expect(result).toMatchObject({
      ok: true,
      subject: { head_sha: pr.head_sha, base_sha: 'a'.repeat(40) },
      verdict: { enabled: false, reason: 'pr_draft' }
    });
    expect(repoOperations.ensureVerify).not.toHaveBeenCalled();
  });

  test('rejects a session PR whose repository differs from origin', async () => {
    const { pr, options } = sessionGate('o/another');
    const env = makeActions({ ...options, details: [pr] });

    const result = await env.actions.completionGate(BEAD);

    expect(result.ok).toBe(false);
    expect(env.gh.prDetail).not.toHaveBeenCalled();
  });

  test('links a merged session intent to its durable external row before cleanup', async () => {
    const { pr, options, store } = sessionGate();
    const merged_sha = 'c'.repeat(40);
    const env = makeActions({
      ...options,
      details: [{ ...pr, state: 'MERGED', merged_sha }]
    });

    const result = await env.actions.completionGate(BEAD);

    expect(result.ok).toBe(true);
    expect(store.snapshot(WS).pr_wait).toMatchObject([
      { bead_id: BEAD, external: true, pr_url: pr.url, merge_sha: merged_sha }
    ]);
    expect(store.snapshot(WS).completion_intents[BEAD].subject.merged_sha).toBe(
      merged_sha
    );
    expect(env.worktree.remove).not.toHaveBeenCalled();
  });

  test('closes the promoted session PR only after deployment succeeds', async () => {
    const { pr, options, store } = sessionGate();
    const merged_sha = 'c'.repeat(40);
    const waitForDeployTerminal = vi
      .fn()
      .mockResolvedValueOnce({ state: 'running' })
      .mockResolvedValueOnce({ state: 'succeeded' });
    const repoOperations = {
      hasConfig: async () => ({
        ok: true,
        present: true,
        verify_script_path: null
      }),
      ensureDeploy: vi.fn(async () => ({
        ok: true,
        operation_id: 'deploy-session'
      })),
      waitForDeployTerminal
    };
    const env = makeActions({
      ...options,
      details: [{ ...pr, state: 'MERGED', merged_sha }],
      repoOperations
    });
    const gate = await env.actions.completionGate(BEAD);
    store.setCompletionSubject(WS, {
      root_bead_id: BEAD,
      phase: 'cleaning',
      subject: gate.subject
    });
    store.prepareCompletionOp(WS, {
      root_bead_id: BEAD,
      phase: 'cleaning',
      op: {
        op_id: 'cleanup-session',
        kind: 'retry_cleanup',
        status: 'prepared',
        attempt_id: null,
        failure_key: {
          stage: 'post_merge_cleanup',
          reason: 'cleanup_pending',
          subject_sha: merged_sha,
          base_sha: gate.base_sha,
          result_digest: 'd'.repeat(64)
        }
      }
    });

    const waiting = await env.actions.resumeCompletionCleanup(BEAD);

    expect(waiting).toMatchObject({ ok: true, pending: true });
    expect(store.snapshot(WS).pr_wait[0]).toMatchObject({
      external: true,
      cleanup_cursor: 'repo_operations'
    });
    expect(env.bd.setStatus).not.toHaveBeenCalled();

    const succeeded = await env.actions.resumeCompletionCleanup(BEAD);

    expect(succeeded.ok).toBe(true);
    expect(env.bd.setStatus).toHaveBeenCalledWith(BEAD, 'closed');
    expect(store.snapshot(WS).completion_intents[BEAD].phase).toBe('completed');
    expect(store.snapshot(WS).attempts).toEqual({});
  });

  test('binds an open completion gate to one exact base pin', async () => {
    const first_base = '1'.repeat(40);
    const second_base = '2'.repeat(40);
    const resolveBase = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        base: 'main',
        base_oid: first_base
      })
      .mockResolvedValue({
        ok: true,
        base: 'main',
        base_oid: second_base
      });
    const repoOperations = failedVerifyOperations();
    const env = makeActions({
      resolveBase,
      repoOperations,
      details: [prOf({ head_sha: 'a'.repeat(40), base_ref: 'main' })]
    });

    const result = await env.actions.completionGate(BEAD);

    expect(resolveBase).toHaveBeenCalledTimes(1);
    expect(repoOperations.ensureVerify).toHaveBeenCalledWith(
      expect.objectContaining({ base_sha: first_base })
    );
    expect(result).toMatchObject({
      ok: true,
      base_sha: first_base,
      subject: { base_sha: first_base },
      verdict: { reason: 'verify_cmd_failed' }
    });
  });

  test('returns a bounded pinned gate result without issuing a merge', async () => {
    const env = makeActions({
      repoOperations: failedVerifyOperations(),
      details: [prOf({ head_sha: 'a'.repeat(40), base_ref: 'main' })]
    });

    const result = await env.actions.completionGate(BEAD);

    expect(result).toMatchObject({
      ok: true,
      target_base: 'main',
      base_sha: 'a'.repeat(40),
      subject: {
        role: 'root',
        bead_id: BEAD,
        pr_url: 'https://github.com/o/r/pull/304',
        head_sha: 'a'.repeat(40),
        base_sha: 'a'.repeat(40),
        merged_sha: null
      },
      verdict: {
        enabled: false,
        tier: 'verify',
        reason: 'verify_cmd_failed'
      },
      evidence: {
        verify: {
          head_sha: 'a'.repeat(40),
          ok: false,
          reason: 'verify_cmd_failed'
        }
      }
    });
    expect(env.gh.mergeSquash).not.toHaveBeenCalled();
  });

  test('uses the authoritative merge commit SHA for a merged subject', async () => {
    const merge_sha = 'c'.repeat(40);
    const env = makeActions({
      details: [
        prOf({
          state: 'MERGED',
          head_sha: 'a'.repeat(40),
          merged_sha: merge_sha
        })
      ]
    });

    const result = await env.actions.completionGate(BEAD);

    expect(result).toMatchObject({
      ok: true,
      subject: {
        head_sha: 'a'.repeat(40),
        merged_sha: merge_sha
      }
    });
  });

  test('fails closed when a merged subject has no merge commit SHA', async () => {
    const env = makeActions({
      details: [
        prOf({ state: 'MERGED', head_sha: 'a'.repeat(40), merged_sha: null })
      ]
    });

    const result = await env.actions.completionGate(BEAD);

    expect(result).toEqual({ ok: false, reason: 'merge_sha_unobserved' });
  });
});

describe('merge head cleanup identity', () => {
  test('cleans the head used by the merge after conflict resolution moves the branch', async () => {
    const final_head = 'd'.repeat(40);
    const env = makeActions({ details: [prOf({ head_sha: final_head })] });
    env.store.enqueueCompletionIntent(WS, {
      root_bead_id: BEAD,
      source_attempt_id: 'a1',
      target_base: 'main',
      subject: {
        role: 'root',
        bead_id: BEAD,
        pr_url: 'https://github.com/o/r/pull/304',
        head_sha: 'a'.repeat(40),
        base_sha: 'b'.repeat(40),
        merged_sha: null
      }
    });
    env.worktree.removeCompleted.mockImplementation(async (input) => ({
      ok: /** @type {any} */ (input).expected_head === final_head,
      removed: true,
      reason: null
    }));

    const observedGet = env.observations.get.bind(env.observations);
    vi.spyOn(env.observations, 'get').mockImplementation(
      (workspace, bead_id) => {
        const observed = observedGet(workspace, bead_id);
        return observed?.pr
          ? { ...observed, pr: { ...observed.pr, head_sha: 'a'.repeat(40) } }
          : observed;
      }
    );

    const result = await env.actions.merge(BEAD);

    expect(result.ok).toBe(true);
    expect(env.gh.mergeSquash).toHaveBeenCalledWith(REPO, 304, final_head);
    expect(env.worktree.removeCompleted).toHaveBeenCalledWith(
      expect.objectContaining({ expected_head: final_head })
    );
    expect(
      env.store.snapshot(WS).completion_intents[BEAD]?.merge_head_sha
    ).toBe(final_head);
  });
});

describe('worker/pr-actions — legacy migration seams (master spec §11)', () => {
  test('reports the expected base and the observed merge SHA for a row', async () => {
    const env = makeActions({
      details: [prOf({ state: 'MERGED', merged_sha: 'c'.repeat(40) })]
    });

    const facts = await env.actions.cleanupFacts(BEAD);

    expect(facts).toMatchObject({
      base: 'main',
      base_reason: null,
      merge_sha: 'c'.repeat(40)
    });
  });

  test('reports the base resolution failure instead of guessing a base', async () => {
    const env = makeActions({
      store: createQueueStore(),
      resolveBase: async () => ({ ok: false, step: 'declaration_missing' })
    });

    const facts = await env.actions.cleanupFacts('UI-unknown');

    expect(facts).toMatchObject({
      base: null,
      base_reason: 'base_unresolved:declaration_missing'
    });
  });

  test('closes a migrated row through the standard closure', async () => {
    const env = makeActions({
      details: [prOf({ state: 'MERGED', merged_sha: 'c'.repeat(40) })]
    });

    const result = await env.actions.resumeMigratedClosure(BEAD);

    expect(result).toMatchObject({ ok: true, reason: null });
    expect(env.store.snapshot(WS).done).toEqual(
      expect.arrayContaining([expect.objectContaining({ bead_id: BEAD })])
    );
  });

  test('resumes a closure the migration already retired the failure for', async () => {
    const store = seedStore({
      cleanup_failed: { [BEAD]: { step: 'branch_cleanup', reason: 'boom' } }
    });
    const env = makeActions({
      store,
      details: [prOf({ state: 'MERGED', merged_sha: 'c'.repeat(40) })]
    });
    store.clearCleanupFailure(WS, BEAD);

    const result = await env.actions.resumeMigratedClosure(BEAD);

    expect(result).toMatchObject({ ok: true, reason: null });
    expect(env.calls).toContain(`bd:setStatus:${BEAD}:closed`);
  });
});

describe('worker/pr-actions — workspace repo-ops opt-out (UI-lsti §2)', () => {
  /**
   * The coordinator's answer for a workspace that opted out of the declared
   * verify lane: the declaration is still `present`, but the script the caller
   * would build a candidate from is gone.
   *
   * @param {Record<string, any>} [overrides]
   */
  function optedOutOperations(overrides = {}) {
    return {
      hasConfig: vi.fn(async () => ({
        ok: true,
        present: true,
        verify_script_path: null,
        verify_timeout_ms: null,
        verify_opted_out: true,
        deploy_opted_out: false
      })),
      ensureVerify: vi.fn(async () => ({
        ok: true,
        inert: true,
        opted_out: true
      })),
      ensureDeploy: vi.fn(async () => ({ ok: true, inert: true })),
      waitForTerminal: vi.fn(),
      waitForDeployTerminal: vi.fn(async () => ({ state: 'succeeded' })),
      verifyReceipt: vi.fn(),
      findExactDeployOperation: vi.fn(async () => null),
      deploymentEvidence: vi.fn(async () => ({ state: 'succeeded' })),
      ...overrides
    };
  }

  test('merges on review receipts alone when verify is opted out', async () => {
    const operations = optedOutOperations();
    const env = makeActions({
      repoOperations: operations,
      details: [prOf({ head_sha: 'a'.repeat(40) })]
    });

    const result = await env.actions.merge(BEAD);

    expect(result).toMatchObject({ ok: true, reason: null });
    expect(operations.ensureVerify).not.toHaveBeenCalled();
    expect(env.runVerify).not.toHaveBeenCalled();
    expect(env.gh.mergeSquash).toHaveBeenCalled();
  });

  test('closes the row without waiting for a deploy that is opted out', async () => {
    const operations = optedOutOperations({
      ensureDeploy: vi.fn(async () => ({
        ok: true,
        inert: true,
        opted_out: true
      }))
    });
    const env = makeActions({
      repoOperations: operations,
      details: [prOf({ head_sha: 'a'.repeat(40) })]
    });

    const result = await env.actions.merge(BEAD);

    expect(result).toMatchObject({ ok: true, reason: null });
    expect(operations.waitForDeployTerminal).not.toHaveBeenCalled();
    expect(env.store.snapshot(WS).done).toEqual(
      expect.arrayContaining([expect.objectContaining({ bead_id: BEAD })])
    );
  });
});

describe('worker/pr-actions — base containment probe (UI-p49g §4.1)', () => {
  /** The head the resolution session pushed, which the probe judges. */
  const PUSHED_HEAD = 'e'.repeat(40);

  test('refuses a verdict when the branches cannot be fetched', async () => {
    const h = makeActions({
      gitResult: (/** @type {string[]} */ args) => (args[0] === 'fetch' ? 1 : 0)
    });

    const result = await h.actions.baseContained(BEAD, {
      base_ref: 'main',
      head_ref: BEAD,
      head_sha: PUSHED_HEAD
    });

    expect(result).toBe(null);
  });

  test('refuses a verdict when the head moved again before the fetch', async () => {
    const h = makeActions({
      gitStdout: (/** @type {string[]} */ args) =>
        args[0] === 'rev-parse' && args[1] === `origin/${BEAD}`
          ? `${'f'.repeat(40)}\n`
          : undefined
    });

    const result = await h.actions.baseContained(BEAD, {
      base_ref: 'main',
      head_ref: BEAD,
      head_sha: PUSHED_HEAD
    });

    expect(result).toBe(null);
  });

  test('reports the base as contained when the head is a descendant of it', async () => {
    const h = makeActions({
      gitStdout: (/** @type {string[]} */ args) =>
        args[0] === 'rev-parse' && args[1] === `origin/${BEAD}`
          ? `${PUSHED_HEAD}\n`
          : undefined
    });

    const result = await h.actions.baseContained(BEAD, {
      base_ref: 'main',
      head_ref: BEAD,
      head_sha: PUSHED_HEAD
    });

    expect(result).toBe('contained');
    expect(h.git_argv).toContainEqual([
      'merge-base',
      '--is-ancestor',
      'origin/main',
      PUSHED_HEAD
    ]);
  });

  test('reports the base as not contained when the ancestry check says no', async () => {
    const h = makeActions({
      gitStdout: (/** @type {string[]} */ args) =>
        args[0] === 'rev-parse' && args[1] === `origin/${BEAD}`
          ? `${PUSHED_HEAD}\n`
          : undefined,
      gitResult: (/** @type {string[]} */ args) =>
        args[0] === 'merge-base' ? 1 : 0
    });

    const result = await h.actions.baseContained(BEAD, {
      base_ref: 'main',
      head_ref: BEAD,
      head_sha: PUSHED_HEAD
    });

    expect(result).toBe('not_contained');
  });
});

describe('post-merge cleanup — the post-merge job step (UI-i60a §1–§3)', () => {
  const MERGE_SHA = 'c'.repeat(40);
  const BLOB_FIRST = '1'.repeat(40);
  const BLOB_SECOND = '2'.repeat(40);
  const BLOB_CHANGED = '3'.repeat(40);
  const KEY_FIRST = `10-first@${BLOB_FIRST}`;
  const KEY_SECOND = `20-second@${BLOB_SECOND}`;

  /**
   * One `git ls-tree -z` listing of `repo-ops/post-merge.d/`.
   *
   * @param {{ name: string, sha: string, mode?: string, type?: string }[]} entries
   */
  function listing(entries) {
    return entries
      .map(
        (entry) =>
          `${entry.mode ?? '100755'} ${entry.type ?? 'blob'} ${entry.sha}\trepo-ops/post-merge.d/${entry.name}`
      )
      .map((record) => `${record}\0`)
      .join('');
  }

  /**
   * @param {{ name: string, sha: string, mode?: string, type?: string }[]} entries
   * @param {Record<string, string>} [sources]
   */
  function gitListing(entries, sources = {}) {
    return (/** @type {string[]} */ args) => {
      if (args[0] === 'ls-tree') {
        return listing(entries);
      }
      return args[0] === 'cat-file' && Object.hasOwn(sources, args[2])
        ? sources[args[2]]
        : undefined;
    };
  }

  /**
   * The coordinator's job lane, recording what each phase was asked to do.
   *
   * @param {any} [overrides]
   */
  function jobCoordinator(overrides = {}) {
    /** @type {string[]} */
    const prepared = [];
    /** @type {string[]} */
    const launched = [];
    let seq = 0;
    const coordinator = {
      hasConfig: vi.fn(async () => ({ ok: true, present: false })),
      // No advanced deploy HEAD: every job keeps the merged commit as target.
      eligibleJobHead: vi.fn(async () => null),
      prepareJob: vi.fn(async (/** @type {any} */ input) => {
        prepared.push(input.script_path);
        seq += 1;
        return { ok: true, operation_id: `job-${seq}`, timeout_ms: 1000 };
      }),
      launchJob: vi.fn(async (/** @type {any} */ input) => {
        launched.push(input.operation_id);
        return { ok: true, operation_id: input.operation_id };
      }),
      reconcileJob: vi.fn(async (/** @type {string} */ operation_id) => ({
        state: 'unknown',
        operation_id
      })),
      waitForJobTerminal: vi.fn(async (/** @type {string} */ operation_id) => ({
        state: 'succeeded',
        operation_id
      })),
      ...overrides
    };
    return { coordinator, prepared, launched };
  }

  /**
   * The durable record a ledger intent already names, so the retry's supersede
   * lineage has a real operation to point back at.
   *
   * @param {any} store
   * @param {string} operation_id
   * @param {string} [blob]
   * @param {string} [target]
   */
  function prerecordJobOperation(
    store,
    operation_id,
    blob = BLOB_FIRST,
    target = MERGE_SHA
  ) {
    store.ensureRepoOperation(WS, {
      operation_id,
      repo_id: REPO,
      kind: 'job',
      subjects: [{ bead_id: BEAD, merged_sha: target }],
      effective_base_sha: target,
      target_base: 'main',
      target_sha: target,
      script_path: 'repo-ops/post-merge.d/10-first',
      script_mode: '100755',
      script_blob_sha: blob
    });
  }

  /**
   * A row whose post-merge job step already failed, waiting to be re-entered.
   *
   * @param {{ reason?: string }} [options]
   */
  function storeAtFailedJob(options = {}) {
    const store = seedStore();
    store.setCleanupCursor(WS, {
      bead_id: BEAD,
      cursor: 'base_containment',
      merge_sha: MERGE_SHA
    });
    prerecordJobOperation(store, 'job-prior');
    const prior = store.snapshot(WS).repo_operations['job-prior'];
    store.startRepoOperation(WS, {
      operation_id: 'job-prior',
      attempt_id: prior.attempt_id,
      process_identity: { pid: 1, pgid: 1, started_at: 1 },
      log_path: '/tmp/job-prior.log'
    });
    store.settleRepoOperation(WS, {
      operation_id: 'job-prior',
      attempt_id: prior.attempt_id,
      exit_code: 1,
      signal: null
    });
    store.recordPostMergeJobIntent(WS, {
      key: KEY_FIRST,
      operation_id: 'job-prior',
      repo_id: REPO
    });
    store.recordCleanupFailure(WS, {
      bead_id: BEAD,
      step: 'post_merge_jobs',
      reason: options.reason ?? `post_merge_job_outcome_unknown:${KEY_FIRST}`
    });
    return store;
  }

  /**
   * Put the row under a prerecorded `retry_cleanup` completion op, which is
   * what {@link resumeCompletionCleanup} requires to own the replay.
   *
   * @param {any} store
   */
  function ownCompletionCleanup(store) {
    store.enqueueCompletionIntent(WS, {
      root_bead_id: BEAD,
      source_attempt_id: 'a1',
      target_base: 'main',
      subject: {
        role: 'root',
        bead_id: BEAD,
        pr_url: 'https://github.com/o/r/pull/304',
        head_sha: 'a'.repeat(40),
        base_sha: 'b'.repeat(40),
        merged_sha: MERGE_SHA
      }
    });
    store.setCompletionSubject(WS, {
      root_bead_id: BEAD,
      phase: 'cleaning',
      subject: store.snapshot(WS).completion_intents[BEAD].subject
    });
    store.prepareCompletionOp(WS, {
      root_bead_id: BEAD,
      phase: 'cleaning',
      op: {
        op_id: 'cleanup-1',
        kind: 'retry_cleanup',
        failure_key: {
          stage: 'post_merge_jobs',
          reason: `post_merge_job_outcome_unknown:${KEY_FIRST}`,
          subject_sha: MERGE_SHA,
          base_sha: 'b'.repeat(40),
          result_digest: 'c'.repeat(64)
        },
        attempt_id: null,
        status: 'prepared'
      }
    });
    return store;
  }

  /**
   * @param {{ entries?: any[], coordinator: any, store?: any, sources?: Record<string, string>, gitFail?: (args: string[]) => boolean }} options
   */
  function jobEnv(options) {
    return makeActions({
      ...ON_BASE,
      ...(options.store ? { store: options.store } : {}),
      ...(options.gitFail ? { gitFail: options.gitFail } : {}),
      gitStdout: gitListing(options.entries ?? [], options.sources),
      repoOperations: options.coordinator
    });
  }

  test('runs no job when the merged tree carries no job directory', async () => {
    const { coordinator } = jobCoordinator();
    const env = jobEnv({ coordinator });

    await env.actions.merge(BEAD);

    expect(coordinator.prepareJob).not.toHaveBeenCalled();
  });

  test('closes the row when the merged tree carries no job directory', async () => {
    const { coordinator } = jobCoordinator();
    const env = jobEnv({ coordinator });

    await env.actions.merge(BEAD);

    expect(env.store.snapshot(WS).pr_wait).toEqual([]);
  });

  test('runs pending jobs in filename order', async () => {
    const { coordinator, prepared } = jobCoordinator();
    const env = jobEnv({
      coordinator,
      entries: [
        { name: '20-second', sha: BLOB_SECOND },
        { name: '10-first', sha: BLOB_FIRST }
      ]
    });

    await env.actions.merge(BEAD);

    expect(prepared).toEqual([
      'repo-ops/post-merge.d/10-first',
      'repo-ops/post-merge.d/20-second'
    ]);
  });

  test('rejects every job before spawn when one replacement declaration is malformed', async () => {
    const { coordinator } = jobCoordinator();
    const env = jobEnv({
      coordinator,
      entries: [
        { name: '10-first', sha: BLOB_FIRST },
        { name: '20-second', sha: BLOB_SECOND }
      ],
      sources: {
        [BLOB_SECOND]: '# repo-ops-replaces: other@' + BLOB_FIRST
      }
    });

    await env.actions.merge(BEAD);

    expect(coordinator.prepareJob).not.toHaveBeenCalled();
    expect(env.store.snapshot(WS).cleanup_failed[BEAD].reason).toBe(
      'post_merge_job_replacement_invalid:20-second'
    );
  });

  test.each([
    [
      'duplicate declaration',
      `# repo-ops-replaces: 20-second@${BLOB_FIRST}\n# repo-ops-replaces: 20-second@${BLOB_CHANGED}`
    ],
    ['self declaration', `# repo-ops-replaces: 20-second@${BLOB_SECOND}`]
  ])('rejects every job before spawn for a %s', async (_label, source) => {
    const { coordinator } = jobCoordinator();
    const env = jobEnv({
      coordinator,
      entries: [
        { name: '10-first', sha: BLOB_FIRST },
        { name: '20-second', sha: BLOB_SECOND }
      ],
      sources: { [BLOB_SECOND]: source }
    });

    await env.actions.merge(BEAD);

    expect(coordinator.prepareJob).not.toHaveBeenCalled();
    expect(env.calls).not.toContain('bd:setStatus:UI-1:closed');
  });

  test('rejects every job before spawn when one blob read fails', async () => {
    const { coordinator } = jobCoordinator();
    const env = jobEnv({
      coordinator,
      entries: [
        { name: '10-first', sha: BLOB_FIRST },
        { name: '20-second', sha: BLOB_SECOND }
      ],
      gitFail: (args) => args[0] === 'cat-file' && args[2] === BLOB_SECOND
    });

    await env.actions.merge(BEAD);

    expect(coordinator.prepareJob).not.toHaveBeenCalled();
    expect(env.store.snapshot(WS).cleanup_failed[BEAD].reason).toBe(
      'post_merge_job_unreadable:20-second'
    );
  });

  test('writes the ledger intent before the job is launched', async () => {
    /** @type {any} */
    let ledger_at_launch = null;
    /** @type {any} */
    let env;
    const { coordinator } = jobCoordinator({
      launchJob: vi.fn(async (/** @type {any} */ input) => {
        ledger_at_launch = env.store.snapshot(WS).post_merge_jobs[KEY_FIRST];
        return { ok: true, operation_id: input.operation_id };
      })
    });
    env = jobEnv({
      coordinator,
      entries: [{ name: '10-first', sha: BLOB_FIRST }]
    });

    await env.actions.merge(BEAD);

    expect(ledger_at_launch).toMatchObject({
      state: 'intent',
      operation_id: 'job-1'
    });
  });

  test('writes applied after the job reaches terminal success', async () => {
    const { coordinator } = jobCoordinator();
    const env = jobEnv({
      coordinator,
      entries: [{ name: '10-first', sha: BLOB_FIRST }]
    });

    await env.actions.merge(BEAD);

    expect(env.store.snapshot(WS).post_merge_jobs[KEY_FIRST]).toMatchObject({
      state: 'applied',
      operation_id: 'job-1'
    });
  });

  test('skips a key the ledger already applied', async () => {
    const store = seedStore();
    store.recordPostMergeJobIntent(WS, {
      key: KEY_FIRST,
      operation_id: 'job-old',
      repo_id: REPO
    });
    store.applyPostMergeJob(WS, { key: KEY_FIRST, operation_id: 'job-old' });
    const { coordinator } = jobCoordinator();
    const env = jobEnv({
      store,
      coordinator,
      entries: [{ name: '10-first', sha: BLOB_FIRST }]
    });

    await env.actions.merge(BEAD);

    expect(coordinator.prepareJob).not.toHaveBeenCalled();
  });

  test('runs a job once more when the file bytes change', async () => {
    const store = seedStore();
    store.recordPostMergeJobIntent(WS, {
      key: KEY_FIRST,
      operation_id: 'job-old',
      repo_id: REPO
    });
    store.applyPostMergeJob(WS, { key: KEY_FIRST, operation_id: 'job-old' });
    const { coordinator, prepared } = jobCoordinator();
    const env = jobEnv({
      store,
      coordinator,
      entries: [{ name: '10-first', sha: BLOB_CHANGED }]
    });

    await env.actions.merge(BEAD);

    expect(prepared).toEqual(['repo-ops/post-merge.d/10-first']);
    expect(
      env.store.snapshot(WS).post_merge_jobs[`10-first@${BLOB_CHANGED}`]
    ).toMatchObject({ state: 'applied' });
  });

  test('re-adopts an exit-zero run instead of spawning it again', async () => {
    const store = seedStore();
    store.recordPostMergeJobIntent(WS, {
      key: KEY_FIRST,
      operation_id: 'job-prior',
      repo_id: REPO
    });
    const { coordinator } = jobCoordinator({
      reconcileJob: vi.fn(async (/** @type {string} */ operation_id) => ({
        state: 'succeeded',
        operation_id
      }))
    });
    const env = jobEnv({
      store,
      coordinator,
      entries: [{ name: '10-first', sha: BLOB_FIRST }]
    });

    await env.actions.merge(BEAD);

    expect(coordinator.launchJob).not.toHaveBeenCalled();
    expect(env.store.snapshot(WS).post_merge_jobs[KEY_FIRST]).toMatchObject({
      state: 'applied',
      operation_id: 'job-prior'
    });
  });

  test('terminates cleanup when an intent has no terminal evidence', async () => {
    const store = seedStore();
    store.recordPostMergeJobIntent(WS, {
      key: KEY_FIRST,
      operation_id: 'job-prior',
      repo_id: REPO
    });
    const { coordinator } = jobCoordinator();
    const env = jobEnv({
      store,
      coordinator,
      entries: [{ name: '10-first', sha: BLOB_FIRST }]
    });

    await env.actions.merge(BEAD);

    expect(env.store.snapshot(WS).cleanup_failed[BEAD]).toMatchObject({
      step: 'post_merge_jobs',
      reason: `post_merge_job_outcome_unknown:${KEY_FIRST}`
    });
    expect(coordinator.prepareJob).not.toHaveBeenCalled();
  });

  test('re-judges the evidence on the cleanup retry click', async () => {
    const store = seedStore();
    store.setCleanupCursor(WS, {
      bead_id: BEAD,
      cursor: 'base_containment',
      merge_sha: MERGE_SHA
    });
    store.recordPostMergeJobIntent(WS, {
      key: KEY_FIRST,
      operation_id: 'job-prior',
      repo_id: REPO
    });
    store.recordCleanupFailure(WS, {
      bead_id: BEAD,
      step: 'post_merge_jobs',
      reason: `post_merge_job_outcome_unknown:${KEY_FIRST}`
    });
    const { coordinator } = jobCoordinator({
      reconcileJob: vi.fn(async (/** @type {string} */ operation_id) => ({
        state: 'succeeded',
        operation_id
      }))
    });
    const env = jobEnv({
      store,
      coordinator,
      entries: [{ name: '10-first', sha: BLOB_FIRST }]
    });

    await env.actions.retryCleanup(BEAD);

    expect(coordinator.launchJob).not.toHaveBeenCalled();
    expect(env.store.snapshot(WS).post_merge_jobs[KEY_FIRST].state).toBe(
      'applied'
    );
  });

  test('refuses a new spawn while the recorded run is still alive', async () => {
    const store = seedStore();
    store.setCleanupCursor(WS, {
      bead_id: BEAD,
      cursor: 'base_containment',
      merge_sha: MERGE_SHA
    });
    store.recordPostMergeJobIntent(WS, {
      key: KEY_FIRST,
      operation_id: 'job-prior',
      repo_id: REPO
    });
    store.recordCleanupFailure(WS, {
      bead_id: BEAD,
      step: 'post_merge_jobs',
      reason: `post_merge_job_outcome_unknown:${KEY_FIRST}`
    });
    const { coordinator } = jobCoordinator({
      reconcileJob: vi.fn(async (/** @type {string} */ operation_id) => ({
        state: 'running',
        operation_id
      }))
    });
    const env = jobEnv({
      store,
      coordinator,
      entries: [{ name: '10-first', sha: BLOB_FIRST }]
    });

    const result = await env.actions.retryCleanup(BEAD);

    expect(result).toMatchObject({ ok: true, pending: true });
    expect(coordinator.prepareJob).not.toHaveBeenCalled();
    expect(env.store.snapshot(WS).post_merge_jobs[KEY_FIRST].state).toBe(
      'intent'
    );
  });

  test('keeps the row in pr_wait while a live run is waited on', async () => {
    const store = seedStore();
    store.setCleanupCursor(WS, {
      bead_id: BEAD,
      cursor: 'base_containment',
      merge_sha: MERGE_SHA
    });
    store.recordPostMergeJobIntent(WS, {
      key: KEY_FIRST,
      operation_id: 'job-prior',
      repo_id: REPO
    });
    store.recordCleanupFailure(WS, {
      bead_id: BEAD,
      step: 'post_merge_jobs',
      reason: `post_merge_job_outcome_unknown:${KEY_FIRST}`
    });
    const { coordinator } = jobCoordinator({
      reconcileJob: vi.fn(async (/** @type {string} */ operation_id) => ({
        state: 'running',
        operation_id
      }))
    });
    const env = jobEnv({
      store,
      coordinator,
      entries: [{ name: '10-first', sha: BLOB_FIRST }]
    });

    await env.actions.retryCleanup(BEAD);

    expect(
      env.store.snapshot(WS).pr_wait.map((/** @type {any} */ e) => e.bead_id)
    ).toEqual([BEAD]);
  });

  test('re-records a new operation when the recorded run failed terminally', async () => {
    const store = storeAtFailedJob({ reason: 'script_failed' });
    const { coordinator } = jobCoordinator({
      reconcileJob: vi.fn(async (/** @type {string} */ operation_id) => ({
        state: 'failed',
        started: true,
        operation_id,
        code: 'script_failed'
      }))
    });
    const env = jobEnv({
      store,
      coordinator,
      entries: [{ name: '10-first', sha: BLOB_FIRST }]
    });

    await env.actions.retryCleanup(BEAD);

    expect(env.store.snapshot(WS).post_merge_jobs[KEY_FIRST]).toMatchObject({
      state: 'applied',
      operation_id: 'job-1'
    });
  });

  test('preserves the superseded operation lineage across the retry swap', async () => {
    const store = storeAtFailedJob({ reason: 'script_failed' });
    const { coordinator } = jobCoordinator({
      reconcileJob: vi.fn(async (/** @type {string} */ operation_id) => ({
        state: 'failed',
        started: true,
        operation_id,
        code: 'script_failed'
      }))
    });
    const env = jobEnv({
      store,
      coordinator,
      entries: [{ name: '10-first', sha: BLOB_FIRST }]
    });

    await env.actions.retryCleanup(BEAD);

    expect(env.store.snapshot(WS).repo_operations['job-prior']).toMatchObject({
      superseded_by: 'job-1'
    });
  });

  test('completes a failed predecessor from the declared corrective success', async () => {
    const store = storeAtFailedJob({ reason: 'script_failed' });
    const corrective_bead = 'UI-repair';
    const repair_merge_sha = 'e'.repeat(40);
    store.appendAttempt(WS, {
      expected_revision: store.snapshot(WS).revision,
      attempt: {
        attempt_id: 'repair-attempt',
        bead_id: corrective_bead,
        repo: REPO,
        target_base: 'main',
        base_oid: 'b'.repeat(40),
        runner: 'codex'
      }
    });
    store.updateAttempt(WS, {
      attempt_id: 'repair-attempt',
      patch: {
        session_id: 'repair-session',
        finished_at: 20,
        verify_result: {
          ok: true,
          pr_url: 'https://github.com/o/r/pull/305',
          pr_number: 305
        }
      }
    });
    store.moveToPrWait(WS, {
      bead_id: corrective_bead,
      attempt_id: 'repair-attempt',
      patch: { status: 'done' }
    });
    let prepared_target = null;
    const { coordinator, launched } = jobCoordinator({
      reconcileJob: vi.fn(async (/** @type {string} */ operation_id) => ({
        state: 'failed',
        started: true,
        operation_id,
        code: 'script_failed'
      })),
      prepareJob: vi.fn(async (/** @type {any} */ input) => {
        prepared_target = input.target_sha;
        prerecordJobOperation(
          store,
          'job-repair',
          BLOB_CHANGED,
          repair_merge_sha
        );
        return { ok: true, operation_id: 'job-repair', timeout_ms: 1000 };
      }),
      waitForJobTerminal: vi.fn(async () => {
        const operation = store.snapshot(WS).repo_operations['job-repair'];
        store.startRepoOperation(WS, {
          operation_id: 'job-repair',
          attempt_id: operation.attempt_id,
          process_identity: { pid: 2, pgid: 2, started_at: 2 },
          log_path: '/tmp/job-repair.log'
        });
        store.settleRepoOperation(WS, {
          operation_id: 'job-repair',
          attempt_id: operation.attempt_id,
          exit_code: 0,
          signal: null
        });
        return { state: 'succeeded', operation_id: 'job-repair' };
      })
    });
    const successor_key = `10-first@${BLOB_CHANGED}`;
    const repair_env = makeActions({
      ...ON_BASE,
      store,
      repoOperations: coordinator,
      details: [prOf({ number: 305, head_ref: corrective_bead })],
      afterMerge: {
        state: 'ok',
        data: prOf({
          number: 305,
          state: 'MERGED',
          head_ref: corrective_bead,
          merged_sha: repair_merge_sha
        })
      },
      gitStdout: gitListing([{ name: '10-first', sha: BLOB_CHANGED }], {
        [BLOB_CHANGED]: `# repo-ops-replaces: 10-first@${BLOB_FIRST}`
      })
    });

    await repair_env.actions.merge(corrective_bead);

    const original_env = jobEnv({
      store,
      coordinator: jobCoordinator().coordinator,
      entries: [{ name: '10-first', sha: BLOB_FIRST }]
    });

    await original_env.actions.retryCleanup(BEAD);

    expect(launched).toEqual(['job-repair']);
    expect(prepared_target).toBe(repair_merge_sha);
    expect(store.snapshot(WS).post_merge_jobs).toMatchObject({
      [KEY_FIRST]: {
        state: 'superseded',
        operation_id: 'job-prior',
        repair: { key: successor_key, operation_id: 'job-repair' }
      },
      [successor_key]: {
        state: 'applied',
        operation_id: 'job-repair',
        replaces: { key: KEY_FIRST, operation_id: 'job-prior' }
      }
    });
    expect(store.snapshot(WS).repo_operations['job-prior']).toMatchObject({
      state: 'failed',
      exit_code: 1,
      log_path: '/tmp/job-prior.log',
      superseded_by: 'job-repair'
    });
    expect(original_env.calls).toContain(`bd:setStatus:${BEAD}:closed`);
    expect(store.snapshot(WS).pr_wait).toEqual([]);
    expect(
      store.snapshot(WS).done.find((entry) => entry.bead_id === BEAD)
    ).toMatchObject({ merge_sha: MERGE_SHA });
  });

  test('follows a reserved corrective operation instead of retrying the old blob', async () => {
    const store = storeAtFailedJob({ reason: 'script_failed' });
    prerecordJobOperation(store, 'job-repair', BLOB_CHANGED);
    store.recordPostMergeJobIntent(WS, {
      key: `10-first@${BLOB_CHANGED}`,
      operation_id: 'job-repair',
      repo_id: REPO,
      replaces: { key: KEY_FIRST, operation_id: 'job-prior' }
    });
    const { coordinator } = jobCoordinator({
      reconcileJob: vi.fn(async (/** @type {string} */ operation_id) => ({
        state: 'running',
        started: true,
        operation_id
      }))
    });
    const env = jobEnv({
      store,
      coordinator,
      entries: [{ name: '10-first', sha: BLOB_FIRST }]
    });

    const result = await env.actions.retryCleanup(BEAD);

    expect(result).toMatchObject({ ok: true, pending: true });
    expect(coordinator.reconcileJob).toHaveBeenCalledWith('job-repair');
    expect(coordinator.prepareJob).not.toHaveBeenCalled();
  });

  test('keeps the predecessor unfinished when the declared corrective job fails', async () => {
    const store = storeAtFailedJob({ reason: 'script_failed' });
    const { coordinator } = jobCoordinator({
      reconcileJob: vi.fn(async (/** @type {string} */ operation_id) => ({
        state: 'failed',
        started: true,
        operation_id,
        code: 'script_failed'
      })),
      prepareJob: vi.fn(async () => {
        prerecordJobOperation(store, 'job-repair', BLOB_CHANGED);
        return { ok: true, operation_id: 'job-repair', timeout_ms: 1000 };
      }),
      waitForJobTerminal: vi.fn(async () => {
        const operation = store.snapshot(WS).repo_operations['job-repair'];
        store.settleRepoOperation(WS, {
          operation_id: 'job-repair',
          attempt_id: operation.attempt_id,
          exit_code: 2,
          signal: null
        });
        return {
          state: 'failed',
          operation_id: 'job-repair',
          code: 'script_failed'
        };
      })
    });
    const successor_key = `10-first@${BLOB_CHANGED}`;
    const env = jobEnv({
      store,
      coordinator,
      entries: [{ name: '10-first', sha: BLOB_CHANGED }],
      sources: {
        [BLOB_CHANGED]: `# repo-ops-replaces: 10-first@${BLOB_FIRST}`
      }
    });

    await env.actions.retryCleanup(BEAD);

    expect(store.snapshot(WS).post_merge_jobs).toMatchObject({
      [KEY_FIRST]: {
        state: 'intent',
        repair: { key: successor_key, operation_id: 'job-repair' }
      },
      [successor_key]: { state: 'intent', operation_id: 'job-repair' }
    });
    expect(store.snapshot(WS).repo_operations['job-prior']).toMatchObject({
      state: 'failed',
      log_path: '/tmp/job-prior.log',
      superseded_by: null
    });
    expect(env.calls).not.toContain(`bd:setStatus:${BEAD}:closed`);
  });

  test.each(['running', 'unknown'])(
    'blocks a corrective launch while predecessor evidence is %s',
    async (state) => {
      const store = storeAtFailedJob({ reason: 'script_failed' });
      const { coordinator } = jobCoordinator({
        reconcileJob: vi.fn(async (/** @type {string} */ operation_id) => ({
          state,
          operation_id
        }))
      });
      const env = jobEnv({
        store,
        coordinator,
        entries: [{ name: '10-first', sha: BLOB_CHANGED }],
        sources: {
          [BLOB_CHANGED]: `# repo-ops-replaces: 10-first@${BLOB_FIRST}`
        }
      });

      await env.actions.retryCleanup(BEAD);

      expect(coordinator.prepareJob).not.toHaveBeenCalled();
      expect(env.calls).not.toContain(`bd:setStatus:${BEAD}:closed`);
    }
  );

  test('blocks a corrective launch when predecessor reconciliation throws', async () => {
    const store = storeAtFailedJob({ reason: 'script_failed' });
    const { coordinator } = jobCoordinator({
      reconcileJob: vi.fn(async () => {
        throw new Error('probe unavailable');
      })
    });
    const env = jobEnv({
      store,
      coordinator,
      entries: [{ name: '10-first', sha: BLOB_CHANGED }],
      sources: {
        [BLOB_CHANGED]: `# repo-ops-replaces: 10-first@${BLOB_FIRST}`
      }
    });

    await env.actions.retryCleanup(BEAD);

    expect(coordinator.prepareJob).not.toHaveBeenCalled();
    expect(env.calls).not.toContain(`bd:setStatus:${BEAD}:closed`);
  });

  test.each(['absent', 'applied', 'successful intent'])(
    'runs a declared corrective job normally when the predecessor is %s',
    async (predecessor_state) => {
      const store = seedStore();
      if (predecessor_state !== 'absent') {
        prerecordJobOperation(store, 'job-prior');
        store.recordPostMergeJobIntent(WS, {
          key: KEY_FIRST,
          operation_id: 'job-prior',
          repo_id: REPO
        });
        if (predecessor_state === 'applied') {
          store.applyPostMergeJob(WS, {
            key: KEY_FIRST,
            operation_id: 'job-prior'
          });
        }
      }
      const { coordinator, prepared } = jobCoordinator({
        reconcileJob: vi.fn(async (/** @type {string} */ operation_id) => ({
          state: 'succeeded',
          operation_id
        }))
      });
      const env = jobEnv({
        store,
        coordinator,
        entries: [{ name: '10-first', sha: BLOB_CHANGED }],
        sources: {
          [BLOB_CHANGED]: `# repo-ops-replaces: 10-first@${BLOB_FIRST}`
        }
      });

      await env.actions.merge(BEAD);

      expect(prepared).toEqual(['repo-ops/post-merge.d/10-first']);
      expect(store.snapshot(WS).post_merge_jobs[KEY_FIRST]?.repair).toBeFalsy();
    }
  );

  test('re-runs a coordinator-refused job the cleanup replay finds pending', async () => {
    const store = seedStore();
    prerecordJobOperation(store, 'job-prior');
    store.recordPostMergeJobIntent(WS, {
      key: KEY_FIRST,
      operation_id: 'job-prior',
      repo_id: REPO
    });
    const { coordinator } = jobCoordinator({
      reconcileJob: vi.fn(async (/** @type {string} */ operation_id) => ({
        state: 'failed',
        started: false,
        operation_id,
        code: 'post_merge_job_target_moved'
      }))
    });
    const env = jobEnv({
      store,
      coordinator,
      entries: [{ name: '10-first', sha: BLOB_FIRST }]
    });

    await env.actions.merge(BEAD);

    expect(env.store.snapshot(WS).post_merge_jobs[KEY_FIRST]).toMatchObject({
      state: 'applied',
      operation_id: 'job-1'
    });
  });

  test('terminates a job that started and then died without terminal evidence', async () => {
    const store = seedStore();
    prerecordJobOperation(store, 'job-prior');
    store.recordPostMergeJobIntent(WS, {
      key: KEY_FIRST,
      operation_id: 'job-prior',
      repo_id: REPO
    });
    const { coordinator } = jobCoordinator({
      reconcileJob: vi.fn(async (/** @type {string} */ operation_id) => ({
        state: 'failed',
        started: true,
        operation_id,
        code: 'interrupted'
      }))
    });
    const env = jobEnv({
      store,
      coordinator,
      entries: [{ name: '10-first', sha: BLOB_FIRST }]
    });

    await env.actions.merge(BEAD);

    expect(env.store.snapshot(WS).cleanup_failed[BEAD]).toMatchObject({
      step: 'post_merge_jobs',
      reason: `post_merge_job_outcome_unknown:${KEY_FIRST}`
    });
    expect(coordinator.prepareJob).not.toHaveBeenCalled();
  });

  test('refuses to re-run an outcome-unknown job on a completion cleanup replay', async () => {
    const store = ownCompletionCleanup(storeAtFailedJob());
    const { coordinator } = jobCoordinator({
      reconcileJob: vi.fn(async (/** @type {string} */ operation_id) => ({
        state: 'failed',
        started: true,
        operation_id,
        code: 'interrupted'
      }))
    });
    const env = jobEnv({
      store,
      coordinator,
      entries: [{ name: '10-first', sha: BLOB_FIRST }]
    });

    await env.actions.resumeCompletionCleanup(BEAD);

    expect(coordinator.prepareJob).not.toHaveBeenCalled();
    expect(env.store.snapshot(WS).post_merge_jobs[KEY_FIRST]).toMatchObject({
      state: 'intent',
      operation_id: 'job-prior'
    });
  });

  test('re-runs the same outcome-unknown job on the cleanup retry click', async () => {
    const store = ownCompletionCleanup(storeAtFailedJob());
    const { coordinator } = jobCoordinator({
      reconcileJob: vi.fn(async (/** @type {string} */ operation_id) => ({
        state: 'failed',
        started: true,
        operation_id,
        code: 'interrupted'
      }))
    });
    const env = jobEnv({
      store,
      coordinator,
      entries: [{ name: '10-first', sha: BLOB_FIRST }]
    });

    await env.actions.retryCleanup(BEAD);

    expect(env.store.snapshot(WS).post_merge_jobs[KEY_FIRST]).toMatchObject({
      state: 'applied',
      operation_id: 'job-1'
    });
  });

  test('stops the cleanup on a job entry that is not a regular file', async () => {
    const { coordinator } = jobCoordinator();
    const env = jobEnv({
      coordinator,
      entries: [
        { name: 'nested', sha: BLOB_FIRST, mode: '040000', type: 'tree' }
      ]
    });

    await env.actions.merge(BEAD);

    expect(env.store.snapshot(WS).cleanup_failed[BEAD]).toMatchObject({
      step: 'post_merge_jobs',
      reason: 'post_merge_job_invalid:nested'
    });
    expect(coordinator.prepareJob).not.toHaveBeenCalled();
  });

  test('stops the cleanup on a symlinked job entry', async () => {
    const { coordinator } = jobCoordinator();
    const env = jobEnv({
      coordinator,
      entries: [{ name: '10-first', sha: BLOB_FIRST, mode: '120000' }]
    });

    await env.actions.merge(BEAD);

    expect(env.store.snapshot(WS).cleanup_failed[BEAD]).toMatchObject({
      reason: 'post_merge_job_invalid:10-first'
    });
  });

  test('blocks the parent close when a job fails', async () => {
    const { coordinator } = jobCoordinator({
      waitForJobTerminal: vi.fn(async (/** @type {string} */ operation_id) => ({
        state: 'failed',
        operation_id,
        code: 'script_failed',
        log_path: '/tmp/job.log'
      }))
    });
    const env = jobEnv({
      coordinator,
      entries: [{ name: '10-first', sha: BLOB_FIRST }]
    });

    await env.actions.merge(BEAD);

    expect(env.store.snapshot(WS).cleanup_failed[BEAD]).toMatchObject({
      step: 'post_merge_jobs',
      reason: 'script_failed',
      log_path: '/tmp/job.log'
    });
    expect(
      env.store.snapshot(WS).pr_wait.map((/** @type {any} */ e) => e.bead_id)
    ).toEqual([BEAD]);
    expect(env.calls).not.toContain(`bd:setStatus:${BEAD}:closed`);
  });

  test('writes no applied key for a failed job', async () => {
    const { coordinator } = jobCoordinator({
      waitForJobTerminal: vi.fn(async (/** @type {string} */ operation_id) => ({
        state: 'failed',
        operation_id,
        code: 'script_failed'
      }))
    });
    const env = jobEnv({
      coordinator,
      entries: [{ name: '10-first', sha: BLOB_FIRST }]
    });

    await env.actions.merge(BEAD);

    expect(env.store.snapshot(WS).post_merge_jobs[KEY_FIRST].state).toBe(
      'intent'
    );
  });

  test('runs no later job once an earlier one failed', async () => {
    const { coordinator, prepared } = jobCoordinator({
      waitForJobTerminal: vi.fn(async (/** @type {string} */ operation_id) => ({
        state: 'failed',
        operation_id,
        code: 'script_failed'
      }))
    });
    const env = jobEnv({
      coordinator,
      entries: [
        { name: '10-first', sha: BLOB_FIRST },
        { name: '20-second', sha: BLOB_SECOND }
      ]
    });

    await env.actions.merge(BEAD);

    expect(prepared).toEqual(['repo-ops/post-merge.d/10-first']);
    expect(env.store.snapshot(WS).post_merge_jobs[KEY_SECOND]).toBeUndefined();
  });

  test('refuses to run a job whose aligned target moved', async () => {
    const { coordinator } = jobCoordinator({
      prepareJob: vi.fn(async () => ({
        ok: false,
        code: 'post_merge_job_target_moved'
      }))
    });
    const env = jobEnv({
      coordinator,
      entries: [{ name: '10-first', sha: BLOB_FIRST }]
    });

    await env.actions.merge(BEAD);

    expect(env.store.snapshot(WS).cleanup_failed[BEAD]).toMatchObject({
      step: 'post_merge_jobs',
      reason: `post_merge_job_target_moved:${KEY_FIRST}`
    });
  });

  test('leaves the ledger untouched when the target moved', async () => {
    const { coordinator } = jobCoordinator({
      prepareJob: vi.fn(async () => ({
        ok: false,
        code: 'post_merge_job_target_moved'
      }))
    });
    const env = jobEnv({
      coordinator,
      entries: [{ name: '10-first', sha: BLOB_FIRST }]
    });

    await env.actions.merge(BEAD);

    expect(env.store.snapshot(WS).post_merge_jobs).toEqual({});
  });

  test('resumes a row parked past the job step without re-running it', async () => {
    const { coordinator } = jobCoordinator();
    const env = jobEnv({ coordinator });
    env.store.setCleanupCursor(WS, {
      bead_id: BEAD,
      cursor: 'base_containment',
      merge_sha: MERGE_SHA
    });
    env.store.setCleanupCursor(WS, {
      bead_id: BEAD,
      cursor: 'repo_operations'
    });
    env.store.setCleanupCursor(WS, {
      bead_id: BEAD,
      cursor: 'post_merge_jobs'
    });
    env.store.setCleanupCursor(WS, { bead_id: BEAD, cursor: 'branch_cleanup' });

    await env.actions.resumeRepoOperations();

    expect(env.store.snapshot(WS).cleanup_failed[BEAD]).toBeUndefined();
  });

  test('stops on an unreadable job listing rather than reading it as empty', async () => {
    const { coordinator } = jobCoordinator();
    const env = makeActions({
      ...ON_BASE,
      gitResult: (/** @type {string[]} */ args) =>
        args[0] === 'ls-tree' ? 128 : 0,
      repoOperations: coordinator
    });

    await env.actions.merge(BEAD);

    expect(env.store.snapshot(WS).cleanup_failed[BEAD]).toMatchObject({
      step: 'post_merge_jobs',
      reason: 'post_merge_jobs_unreadable'
    });
  });

  // UI-gske §3.5: same rule — with no completion intent the job step's record
  // is the terminal.
  test('announces the job step record as 정리 중단 without a completion intent', async () => {
    const { coordinator } = jobCoordinator();
    const env = makeActions({
      ...ON_BASE,
      gitResult: (/** @type {string[]} */ args) =>
        args[0] === 'ls-tree' ? 128 : 0,
      repoOperations: coordinator
    });

    await env.actions.merge(BEAD);
    await settleAnnouncements();

    expect(env.store.snapshot(WS).cleanup_failed[BEAD]).toMatchObject({
      step: 'post_merge_jobs'
    });
    expect(env.human_notices).toEqual([
      expect.objectContaining({
        failure_class: '정리 중단',
        reason: 'post_merge_jobs_unreadable'
      })
    ]);
  });
});

describe('post-merge cleanup — a landed row finishes its jobs at the deployed HEAD (UI-1eag §5)', () => {
  // The 2026-10-16 dotfiles-gqsok shape: the row merged at MERGED, whose
  // Discord job failed there; a later landing deployed DEPLOYED, which carries
  // the Discord revision and the same oracle job.
  const MERGED = '6a59ee4'.padEnd(40, '0');
  const DEPLOYED = 'c50e34c'.padEnd(40, '0');
  const DISCORD = 'dotfiles-79429-retire-discord.py';
  const ORACLE = 'dotfiles-ptx3h-retire-oracle.py';
  const DISCORD_OLD = '32aa369e'.padEnd(40, '0');
  const DISCORD_FIX = '604204c3'.padEnd(40, '0');
  const ORACLE_BLOB = '6d045412'.padEnd(40, '0');
  const KEY_DISCORD_OLD = `${DISCORD}@${DISCORD_OLD}`;
  const KEY_DISCORD_FIX = `${DISCORD}@${DISCORD_FIX}`;
  const KEY_ORACLE = `${ORACLE}@${ORACLE_BLOB}`;
  const OLD_OPERATION = 'f07f5e1f';
  const OLD_LOG = '/tmp/f07f5e1f.log';
  const LANDED_ROWS = ['dotfiles-ptx3h', 'dotfiles-79429', 'dotfiles-41zm2'];

  /** @type {Record<string, { name: string, sha: string }[]>} */
  const TREES = {
    [MERGED]: [
      { name: DISCORD, sha: DISCORD_OLD },
      { name: ORACLE, sha: ORACLE_BLOB }
    ],
    [DEPLOYED]: [
      { name: DISCORD, sha: DISCORD_FIX },
      { name: ORACLE, sha: ORACLE_BLOB }
    ]
  };

  /** @type {Record<string, string>} */
  const SOURCES = {
    [DISCORD_FIX]: `#!/usr/bin/env python3\n# repo-ops-replaces: ${KEY_DISCORD_OLD}\nprint("retire")\n`
  };

  /**
   * @param {string[]} args
   * @returns {string|undefined}
   */
  function repositoryReads(args) {
    if (args[0] === 'ls-tree' && args[1] === '-z') {
      return (TREES[args[2]] ?? [])
        .map(
          (entry) =>
            `100755 blob ${entry.sha}\trepo-ops/post-merge.d/${entry.name}\0`
        )
        .join('');
    }
    if (args[0] === 'ls-tree' && args.at(-1) === 'repo-ops/config.toml') {
      return '';
    }
    if (args[0] === 'cat-file' && args[1] === 'blob') {
      return SOURCES[args[2]] ?? '#!/bin/sh\n';
    }
    return undefined;
  }

  /**
   * DEPLOYED descends from MERGED; no repository declaration exists.
   *
   * @param {string[]} args
   * @returns {number|null}
   */
  function repositoryCodes(args) {
    if (args[0] === 'show') {
      return 128;
    }
    if (
      args[0] === 'merge-base' &&
      args[1] === '--is-ancestor' &&
      args[2] === DEPLOYED &&
      args[3] === MERGED
    ) {
      return 1;
    }
    return null;
  }

  /** The row stopped at its job step with the Discord key's run failed. */
  function storeAtMovedTarget() {
    const store = seedStore();
    store.setCleanupCursor(WS, {
      bead_id: BEAD,
      cursor: 'base_containment',
      merge_sha: MERGED
    });
    store.ensureRepoOperation(WS, {
      operation_id: OLD_OPERATION,
      repo_id: REPO,
      kind: 'job',
      subjects: [{ bead_id: BEAD, merged_sha: MERGED }],
      effective_base_sha: MERGED,
      target_base: 'main',
      target_sha: MERGED,
      script_path: `repo-ops/post-merge.d/${DISCORD}`,
      script_mode: '100755',
      script_blob_sha: DISCORD_OLD
    });
    const old = store.snapshot(WS).repo_operations[OLD_OPERATION];
    store.startRepoOperation(WS, {
      operation_id: OLD_OPERATION,
      attempt_id: old.attempt_id,
      process_identity: { pid: 1, pgid: 1, started_at: 1 },
      log_path: OLD_LOG
    });
    store.settleRepoOperation(WS, {
      operation_id: OLD_OPERATION,
      attempt_id: old.attempt_id,
      exit_code: 1,
      signal: null,
      failure: {
        code: 'script_failed',
        fingerprint: 'f'.repeat(64),
        detail: '',
        interrupted: false
      }
    });
    store.recordPostMergeJobIntent(WS, {
      key: KEY_DISCORD_OLD,
      operation_id: OLD_OPERATION,
      repo_id: REPO
    });
    store.recordCleanupFailure(WS, {
      bead_id: BEAD,
      step: 'post_merge_jobs',
      reason: `post_merge_job_target_moved:${KEY_DISCORD_OLD}`
    });
    for (const bead_id of LANDED_ROWS) {
      store.moveToDone(WS, { bead_id });
    }
    return store;
  }

  /** One human [정리 재시도] of that row over a real coordinator. */
  async function retriedRow() {
    const store = storeAtMovedTarget();
    const world = {
      head: DEPLOYED,
      /** @type {{ blob: string, target_sha: string }[]} */
      spawns: [],
      /** @type {Map<string, { exit_code: number, signal: null }>} */
      markers: new Map()
    };
    /** @type {any} */
    let git = null;
    let clock = 0;
    const coordinator = createRepoOperationCoordinator({
      workspace: WS,
      repo: REPO,
      store,
      locks: createLockManager(),
      gitRun: (args, options) => git(args, options),
      runner: /** @type {never} */ ({
        start: vi.fn(async (/** @type {any} */ input) => {
          world.spawns.push({
            blob: store.snapshot(WS).repo_operations[input.operation_id]
              .script_blob_sha,
            target_sha: input.target_sha
          });
          world.markers.set(input.operation_id, {
            exit_code: 0,
            signal: null
          });
          return {
            ok: true,
            process_identity: { pid: 2, pgid: 2, started_at: 2 },
            log_path: path.join(tmp_state, `${input.operation_id}.log`)
          };
        }),
        readMarker: (
          /** @type {string} */ _workspace,
          /** @type {string} */ operation_id
        ) => world.markers.get(operation_id) ?? null,
        readLaunchMarker: () => null,
        processController: { probe: () => ({ state: 'owned' }) }
      }),
      transition: /** @type {never} */ ({
        materialize: async () => ({
          ok: true,
          path: path.join(tmp_state, 'script')
        }),
        reclaim: () => {}
      }),
      deployWorktree: /** @type {never} */ ({
        bindTarget: async () => ({ ok: true, target_sha: DEPLOYED }),
        readState: async () => ({ ok: true, head: world.head, clean: true }),
        ensureAligned: async (/** @type {any} */ aligned) => {
          world.head = aligned.target_sha;
          return {
            ok: true,
            path: path.join(tmp_state, 'deploy'),
            target_sha: aligned.target_sha
          };
        },
        verifyAligned: async (/** @type {any} */ aligned) => ({
          ok: world.head === aligned.target_sha
        }),
        verifyCovered: async () => ({ ok: true })
      }),
      deployLock: /** @type {never} */ (
        async () => ({ ok: true, release: async () => {} })
      ),
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      }
    });
    const env = makeActions({
      ...ON_BASE,
      store,
      repoOperations: coordinator,
      gitStdout: repositoryReads,
      gitResult: repositoryCodes
    });
    git = env.gitRun;
    const result = await env.actions.retryCleanup(BEAD);
    return { store, world, env, result };
  }

  test('supersedes the failed Discord key through its revision on one human retry', async () => {
    const { store } = await retriedRow();

    const ledger = store.snapshot(WS).post_merge_jobs;
    expect(ledger[KEY_DISCORD_OLD]).toMatchObject({
      state: 'superseded',
      operation_id: OLD_OPERATION,
      repair: {
        key: KEY_DISCORD_FIX,
        operation_id: ledger[KEY_DISCORD_FIX].operation_id
      }
    });
  });

  test('applies the Discord revision and the oracle job on the same retry', async () => {
    const { store } = await retriedRow();

    const ledger = store.snapshot(WS).post_merge_jobs;
    expect({
      revision: ledger[KEY_DISCORD_FIX]?.state,
      oracle: ledger[KEY_ORACLE]?.state
    }).toEqual({ revision: 'applied', oracle: 'applied' });
  });

  test('runs the revision and the oracle job at the deployed HEAD in name order', async () => {
    const { world } = await retriedRow();

    expect(world.spawns).toEqual([
      { blob: DISCORD_FIX, target_sha: DEPLOYED },
      { blob: ORACLE_BLOB, target_sha: DEPLOYED }
    ]);
  });

  test('never spawns the superseded Discord blob', async () => {
    const { world } = await retriedRow();

    expect(world.spawns.filter((spawn) => spawn.blob === DISCORD_OLD)).toEqual(
      []
    );
  });

  test('keeps the old failed operation evidence as it was', async () => {
    const { store } = await retriedRow();

    expect(store.snapshot(WS).repo_operations[OLD_OPERATION]).toMatchObject({
      state: 'failed',
      exit_code: 1,
      log_path: OLD_LOG,
      target_sha: MERGED,
      failure: { code: 'script_failed' }
    });
  });

  test('carries the cleanup past the job step to the close', async () => {
    const { store, env, result } = await retriedRow();

    expect(result).toMatchObject({ ok: true, step: null, reason: null });
    expect(env.calls).toContain(`bd:setStatus:${BEAD}:closed`);
    expect(store.snapshot(WS).pr_wait).toEqual([]);
  });

  test('leaves the landed done rows without a merge sha', async () => {
    const { store } = await retriedRow();

    expect(
      store
        .snapshot(WS)
        .done.filter((/** @type {any} */ entry) =>
          LANDED_ROWS.includes(entry.bead_id)
        )
        .map((/** @type {any} */ entry) => entry.merge_sha)
    ).toEqual([null, null, null]);
  });
});

describe('cleanup stop notification (UI-jw27 §2, UI-gske §3.5)', () => {
  // With no completion intent nothing runs a scheduled cleanup retry, so each
  // recorded stop is announced once as 정리 중단 (UI-gske §3.5).
  test('announces a base containment stop with its cause and PR as 정리 중단', async () => {
    const h = makeActions({ gitFail: (args) => args[0] === 'fetch' });
    h.store.recordCleanupFailure(WS, {
      bead_id: BEAD,
      step: 'base_containment',
      reason: 'base_fetch_failed',
      retryable: true,
      retry_count: 2
    });

    await h.actions.merge(BEAD);
    await settleAnnouncements();

    expect(h.store.snapshot(WS).cleanup_failed[BEAD]).toMatchObject({
      step: 'base_containment',
      retry_count: 3
    });
    expect(h.human_notices).toEqual([
      expect.objectContaining({
        bead_id: BEAD,
        failure_class: '정리 중단',
        reason: 'base_fetch_failed',
        next_action: '[세션에서 해결] 또는 [정리 재시도]',
        repo: REPO
      })
    ]);
  });

  test('announces a base containment stop once even while its retry is scheduled', async () => {
    const h = makeActions({ gitFail: (args) => args[0] === 'fetch' });

    await h.actions.merge(BEAD);
    await settleAnnouncements();

    expect(h.store.snapshot(WS).cleanup_failed[BEAD]).toMatchObject({
      retry_count: 0,
      next_retry_at: 61_000,
      interruption_notified_at: expect.any(Number)
    });
    expect(h.human_notices).toEqual([
      expect.objectContaining({ failure_class: '정리 중단' })
    ]);
  });

  test('sends nothing when the store refuses the failure record', async () => {
    const h = makeActions({ gitFail: (args) => args[0] === 'fetch' });
    vi.spyOn(h.store, 'recordCleanupFailure').mockReturnValue({
      ok: false,
      conflict: false,
      queue: h.store.snapshot(WS)
    });

    await h.actions.merge(BEAD);
    await settleAnnouncements();

    expect(h.human_notices).toEqual([]);
  });

  test('announces a branch cleanup stop a [정리 재시도] click recorded again', async () => {
    const h = makeActions({
      removeByBranchResult: {
        ok: false,
        removed: false,
        reason: 'ref_delete_failed'
      }
    });
    await h.actions.merge(BEAD);
    h.store.recordCleanupFailure(WS, {
      bead_id: BEAD,
      step: 'branch_cleanup',
      reason: 'local_branch_delete_failed',
      detail: 'manager_reason=ref_delete_failed',
      retryable: true,
      retry_count: 2
    });
    await settleAnnouncements();
    h.human_notices.length = 0;

    await h.actions.retryCleanup(BEAD);
    await settleAnnouncements();

    expect(h.store.snapshot(WS).cleanup_failed[BEAD]).toMatchObject({
      step: 'branch_cleanup',
      retry_count: 3
    });
    expect(h.human_notices).toEqual([
      expect.objectContaining({
        failure_class: '정리 중단',
        reason: 'local_branch_delete_failed'
      })
    ]);
  });

  test('announces a branch cleanup stop once even while its retry is scheduled', async () => {
    const h = makeActions({
      removeByBranchResult: {
        ok: false,
        removed: false,
        reason: 'ref_delete_failed'
      }
    });

    await h.actions.merge(BEAD);
    await settleAnnouncements();

    expect(h.store.snapshot(WS).cleanup_failed[BEAD]).toMatchObject({
      retry_count: 0,
      next_retry_at: 61_000
    });
    expect(h.human_notices).toEqual([
      expect.objectContaining({ failure_class: '정리 중단' })
    ]);
  });

  test('announces a parent close stop as 정리 중단', async () => {
    const h = makeActions();
    h.bd.readStatus.mockImplementation(async () => {
      throw new Error('bd down');
    });

    await h.actions.merge(BEAD);
    await settleAnnouncements();

    expect(h.store.snapshot(WS).cleanup_failed[BEAD]).toMatchObject({
      step: 'parent_close'
    });
    expect(h.human_notices).toEqual([
      expect.objectContaining({ failure_class: '정리 중단' })
    ]);
  });

  test('opens the 정리 중단 conversation once before its push', async () => {
    const launchForBead = vi.fn(async () => ({ session: 'launched' }));
    const h = makeActions({
      gitFail: (args) => args[0] === 'fetch',
      failureConversation: { launchForBead }
    });

    await h.actions.merge(BEAD);
    await settleAnnouncements();

    expect(launchForBead).toHaveBeenCalledExactlyOnceWith({
      workspace: WS,
      repo: REPO,
      bead_id: BEAD,
      cleanup_at: h.store.snapshot(WS).cleanup_failed[BEAD].at
    });
    expect(h.human_notices).toEqual([
      expect.objectContaining({ conversation: { session: 'launched' } })
    ]);
  });

  test('sends nothing again when the merged row is observed again', async () => {
    const launchForBead = vi.fn(async () => ({ session: 'launched' }));
    const h = makeActions({
      gitFail: (args) => args[0] === 'fetch',
      failureConversation: { launchForBead }
    });
    await h.actions.merge(BEAD);
    await settleAnnouncements();

    const again = await h.actions.cleanupObservedMerge(BEAD, 'c'.repeat(40));
    await settleAnnouncements();

    expect(again).toMatchObject({ ok: false, reason: 'merged_cleanup_failed' });
    expect(launchForBead).toHaveBeenCalledTimes(1);
    expect(h.human_notices).toHaveLength(1);
  });

  test('sends nothing for a recorded stop after a server restart', async () => {
    const first = makeActions({ gitFail: (args) => args[0] === 'fetch' });
    await first.actions.merge(BEAD);
    await settleAnnouncements();
    const launchForBead = vi.fn(async () => ({ session: 'launched' }));
    const restarted = makeActions({
      store: first.store,
      gitFail: (args) => args[0] === 'fetch',
      failureConversation: { launchForBead }
    });

    await restarted.actions.resumeRepoOperations();
    await settleAnnouncements();

    expect(launchForBead).not.toHaveBeenCalled();
    expect(restarted.human_notices).toEqual([]);
  });

  test('completes the merge normally when the notifier throws', async () => {
    const h = makeActions({ gitFail: (args) => args[0] === 'fetch' });
    h.store.recordCleanupFailure(WS, {
      bead_id: BEAD,
      step: 'base_containment',
      reason: 'base_fetch_failed',
      retryable: true,
      retry_count: 2
    });
    h.notify.needsHuman.mockImplementation(() => {
      throw new Error('notifier broken');
    });

    const r = await h.actions.merge(BEAD);

    expect(r).toMatchObject({ ok: false, cleanup_step: 'base_containment' });
    expect(h.store.snapshot(WS).cleanup_failed[BEAD]).toMatchObject({
      step: 'base_containment'
    });
  });
});

describe('worker/pr-actions — 영수증 detail과 verify 원인 전달 (UI-jxs3 §4.2/§6.2)', () => {
  /**
   * A store whose implementation attempt froze a baseline with no
   * `impl_entry`, so a bead that now carries one reads as `approval_forged`.
   */
  function forgedBaselineStore() {
    const store = seedStore();
    store.updateAttempt(WS, {
      attempt_id: 'a1',
      patch: {
        receipt_baseline: {
          exec_receipt: null,
          impl_entry: null,
          plan_approval: null,
          workflow_mode_source: null,
          impl_dispatch: null
        }
      }
    });
    return store;
  }

  test('carries the moved key from the receipt check to the gate evidence', async () => {
    const env = makeActions({
      store: forgedBaselineStore(),
      details: [prOf({ head_sha: 'a'.repeat(40), base_ref: 'main' })],
      bdMetadata: {
        exec_receipt: `main:bead@${'a'.repeat(40)}`,
        impl_dispatch: 'main',
        impl_entry: `user@${'b'.repeat(40)}`
      }
    });

    const result = await env.actions.completionGate(BEAD);

    expect(result).toMatchObject({
      ok: true,
      verdict: { reason: 'receipt_unbacked:approval_forged' }
    });
    expect(result.evidence.receipt.codes).toEqual([
      'approval_forged',
      'dispatch_forged'
    ]);
    expect(result.evidence.receipt.details[0]).toContain('impl_entry');
    expect(result.evidence.receipt.details[0]).toContain('user@');
    expect(result.evidence.receipt.details[1]).toContain('impl_dispatch');
  });

  test('checks a repaired head against the original implementation receipt evidence', async () => {
    const store = seedStore({
      attempt_evidence: {
        receipt_baseline: {
          exec_receipt: null,
          impl_entry: null,
          plan_approval: null,
          workflow_mode_source: null,
          impl_dispatch: null
        },
        exec_values: { impl_runtime: 'codex', impl_model: 'sol' },
        delegation_sessions: [
          {
            launch_id: 'delegated-impl',
            provider: 'codex',
            role: 'implementation',
            model: 'sol',
            effort: null,
            session_id: 'impl-session',
            turn_id: 'impl-turn',
            status: 'done',
            started_at: 1,
            completed_at: '1970-01-01T00:00:00.002Z',
            last_event_at: 2
          }
        ]
      }
    });
    store.appendAttempt(WS, {
      expected_revision: store.snapshot(WS).revision,
      attempt: {
        attempt_id: 'verify-repair',
        bead_id: BEAD,
        status: 'done',
        finished_at: 9_999,
        conflict_resolution: true,
        verify_repair: true
      }
    });
    const head_sha = 'a'.repeat(40);
    const env = makeActions({
      store,
      details: [prOf({ head_sha })],
      bdMetadata: {
        exec_receipt: `main:takeover@${head_sha}`,
        impl_entry: `user@${'b'.repeat(40)}`
      }
    });
    const check = vi.spyOn(receiptCheck, 'checkReceipts');

    try {
      const result = await env.actions.completionGate(BEAD);

      expect(check).toHaveBeenCalledWith(
        expect.objectContaining({
          head: head_sha,
          baseline: expect.objectContaining({ impl_entry: null }),
          lineage: {
            supported: true,
            resolved_impl_model: 'sol',
            sessions: [expect.objectContaining({ launch_id: 'delegated-impl' })]
          }
        })
      );
      expect(result.verdict.reason).toBe('receipt_unbacked:approval_forged');
    } finally {
      check.mockRestore();
    }
  });

  test('carries no receipt evidence when the receipt backing is clean', async () => {
    const env = makeActions({
      repoOperations: failedVerifyOperations(),
      details: [prOf({ head_sha: 'a'.repeat(40), base_ref: 'main' })]
    });

    const result = await env.actions.completionGate(BEAD);

    expect(result.evidence.receipt).toBeUndefined();
  });

  test.each(['missing', 'changed', 'old-head', 'unbacked-receipt'])(
    'cancels auto reverify when the gate reads %s',
    async (condition) => {
      const real = seedStore();
      const { url } = prOf();
      const head_sha = 'a'.repeat(40);
      const basis = {
        pr_url: url,
        head_sha,
        operation_id: 'verify-one',
        script_path: VERIFY_SCRIPT_PATH,
        script_blob_sha: 'c'.repeat(40),
        comparisons: ['compare-one']
      };
      const snapshot = {
        ...real.snapshot(WS),
        auto_merge: true,
        merge_queue: [
          {
            bead_id: BEAD,
            authority: {
              source: 'auto_reverify',
              requested_head_sha: head_sha,
              target_base: 'main',
              granted_at: 10,
              id: 'auto-1',
              reverify: basis
            }
          }
        ]
      };
      const store = { ...real, snapshot: () => snapshot };
      const repo_operations = failedVerifyOperations();
      if (condition === 'missing') {
        repo_operations.hasConfig.mockResolvedValue({
          ok: true,
          verify_script_path: null
        });
      }
      const env = makeActions({
        store,
        ...(condition === 'unbacked-receipt'
          ? {
              bdMetadata: {
                unit_plan: '한 유닛 | core:server/core.js',
                exec_receipt: `delegated:sol:high@${'e'.repeat(40)}`
              }
            }
          : {}),
        repoOperations: repo_operations,
        resolveRepoOps: async () => ({
          base: 'main',
          verify:
            condition === 'missing'
              ? null
              : {
                  script: VERIFY_SCRIPT_PATH,
                  timeout_ms: 1000,
                  object_type: 'blob',
                  mode: '100755',
                  blob_sha: 'd'.repeat(40)
                },
          deploy: null,
          config_blob_sha: condition === 'missing' ? null : 'e'.repeat(40)
        }),
        details: [
          prOf({
            head_sha: condition === 'old-head' ? 'e'.repeat(40) : head_sha
          })
        ]
      });

      const result = await env.actions.completionGate(BEAD);

      expect(result).toMatchObject({
        ok: false,
        reason:
          condition === 'old-head'
            ? '자동 재검증 취소 · pr_or_head_changed'
            : condition === 'unbacked-receipt'
              ? '자동 재검증 취소 · receipt_unbacked:unit_plan_mismatch'
              : '자동 재검증 취소 · verify_declaration_changed'
      });
      expect(repo_operations.ensureVerify).not.toHaveBeenCalled();
    }
  );

  /**
   * Open the gate of an automatic reverify whose fresh check ended like this.
   *
   * @param {{ state: string, reason: string }} receipt
   * @param {{ state: string, cancellation_reason?: string }} operation
   */
  function reverifyActions(receipt, operation) {
    const base_sha = 'a'.repeat(40);
    const head_sha = 'b'.repeat(40);
    const script_blob_sha = 'c'.repeat(40);
    const candidate_tree_sha = 'd'.repeat(40);
    const granted_at = 10;
    const operation_id = 'verify-fresh';
    const pr = prOf({ head_sha });
    const real = seedStore();
    const repo_operations = failedVerifyOperations();
    repo_operations.ensureVerify.mockResolvedValue({
      ok: true,
      operation_id,
      timeout_ms: 1000
    });
    repo_operations.waitForTerminal.mockResolvedValue({
      operation_id,
      effective_base_sha: base_sha,
      head_sha,
      candidate_tree_sha,
      script_object_type: 'blob',
      script_mode: '100755',
      script_blob_sha,
      ok: receipt.state === 'succeeded',
      reason: receipt.reason,
      state: receipt.state,
      at: 12
    });
    const snapshot = {
      ...real.snapshot(WS),
      auto_merge: true,
      merge_queue: [
        {
          bead_id: BEAD,
          authority: {
            id: 'auto-1',
            source: 'auto_reverify',
            requested_head_sha: head_sha,
            target_base: 'main',
            granted_at,
            reverify_base_sha: base_sha,
            reverify: {
              pr_url: pr.url,
              head_sha,
              operation_id: 'verify-one',
              script_path: VERIFY_SCRIPT_PATH,
              script_blob_sha,
              comparisons: ['compare-one']
            }
          }
        }
      ],
      repo_operations: {
        [operation_id]: {
          ...operation,
          requested_at: 11,
          script_path: VERIFY_SCRIPT_PATH,
          script_blob_sha
        }
      }
    };
    const env = makeActions({
      store: { ...real, snapshot: () => snapshot },
      details: [pr],
      repoOperations: repo_operations,
      resolveRepoOps: async () => ({
        base: 'main',
        verify: {
          script: VERIFY_SCRIPT_PATH,
          timeout_ms: 1000,
          object_type: 'blob',
          mode: '100755',
          blob_sha: script_blob_sha
        },
        deploy: null,
        config_blob_sha: 'e'.repeat(40)
      })
    });
    return {
      env,
      repo_operations,
      operation_id,
      head_sha,
      base_sha,
      granted_at
    };
  }

  test('passes auto reverify with a matching declaration and a fresh success receipt', async () => {
    const {
      env,
      repo_operations,
      operation_id,
      head_sha,
      base_sha,
      granted_at
    } = reverifyActions(
      { state: 'succeeded', reason: 'succeeded' },
      { state: 'succeeded' }
    );

    const result = await env.actions.completionGate(BEAD);

    expect(result).toMatchObject({
      ok: true,
      verdict: { enabled: true },
      evidence: { verify: { operation_id, ok: true } }
    });
    expect(repo_operations.ensureVerify).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        head_sha,
        base_sha,
        retry_requested_at: granted_at
      })
    );
  });

  test('keeps the hold of an auto reverify whose fresh check never got a seat', async () => {
    const { env, operation_id } = reverifyActions(
      { state: 'failed', reason: 'seat_wait_expired' },
      { state: 'cancelled', cancellation_reason: 'seat_wait_expired' }
    );

    const gated = await env.actions.completionGate(BEAD);
    const result = await env.actions.merge(BEAD);

    expect(gated).toMatchObject({
      ok: true,
      verdict: { enabled: false, reason: 'seat_wait_expired' },
      evidence: { verify: { operation_id } }
    });
    expect(result).toMatchObject({
      action: 'verify_blocked',
      reason: 'seat_wait_expired',
      verify_operation_id: operation_id
    });
  });

  test('drops an auto reverify whose fresh check was cancelled', async () => {
    const { env } = reverifyActions(
      { state: 'failed', reason: 'repo_operation_cancelled' },
      { state: 'cancelled', cancellation_reason: 'user_request' }
    );

    const result = await env.actions.completionGate(BEAD);

    expect(result).toMatchObject({
      ok: false,
      reason: '자동 재검증 취소 · verify_not_run'
    });
  });

  test('refuses queue enrolment when the exit reads a moved head', async () => {
    const { url } = prOf();
    const env = makeActions({
      details: [prOf({ head_sha: 'e'.repeat(40) })],
      originSlug: 'o/r'
    });

    const result = await env.actions.enqueueAutoReverify(BEAD, {
      pr_url: url,
      head_sha: 'a'.repeat(40),
      operation_id: 'verify-one',
      script_path: VERIFY_SCRIPT_PATH,
      script_blob_sha: 'c'.repeat(40),
      comparisons: ['compare-one']
    });

    expect(result).toMatchObject({
      ok: false,
      reason: 'reverify_pr_or_head_changed'
    });
    expect(env.store.snapshot(WS).merge_queue).toEqual([]);
  });

  test('names the ensureVerify failure code in the gate reason', async () => {
    const env = makeActions({
      details: [prOf({ head_sha: 'a'.repeat(40), base_ref: 'main' })],
      repoOperations: {
        hasConfig: vi.fn(async () => ({
          ok: true,
          present: true,
          verify_script_path: VERIFY_SCRIPT_PATH
        })),
        ensureVerify: vi.fn(async () => ({
          ok: false,
          code: 'verify_candidate_mismatch'
        })),
        waitForTerminal: vi.fn(),
        verifyReceipt: vi.fn()
      }
    });

    const result = await env.actions.completionGate(BEAD);

    expect(result).toMatchObject({
      ok: true,
      verdict: {
        enabled: false,
        reason: 'verify_config_invalid:verify_candidate_mismatch'
      }
    });
  });

  test('falls back to operation_id_missing when ensureVerify reported no code', async () => {
    const env = makeActions({
      details: [prOf({ head_sha: 'a'.repeat(40), base_ref: 'main' })],
      repoOperations: {
        hasConfig: vi.fn(async () => ({
          ok: true,
          present: true,
          verify_script_path: VERIFY_SCRIPT_PATH
        })),
        ensureVerify: vi.fn(async () => ({ ok: true })),
        waitForTerminal: vi.fn(),
        verifyReceipt: vi.fn()
      }
    });

    const result = await env.actions.completionGate(BEAD);

    expect(result.verdict.reason).toBe(
      'verify_config_invalid:operation_id_missing'
    );
  });
});

describe('post-merge cleanup — completed worktree backup (UI-w2ou §3.4)', () => {
  const RECEIPT = Object.freeze({
    path: '/tmp/example-state/discard-backups/completed-worktree-abc',
    manifest_sha256: 'd'.repeat(64),
    file_count: 3
  });

  test('appends the backup path to the cleanup failure detail', async () => {
    const h = makeActions();
    h.worktree.removeCompleted.mockResolvedValueOnce(
      /** @type {any} */ ({
        ok: false,
        removed: true,
        reason: 'ref_delete_failed',
        worktree_removed: true,
        branch_removed: false,
        backup: RECEIPT
      })
    );

    await h.actions.merge(BEAD);

    expect(h.store.snapshot(WS).cleanup_failed[BEAD].detail).toBe(
      `manager_reason=ref_delete_failed worktree_removed=true branch_removed=false backup=${RECEIPT.path}`
    );
  });

  test('records one timeline line for a cleanup that made a backup', async () => {
    /** @type {any[]} */
    const events = [];
    const h = makeActions({
      timeline: {
        append: (/** @type {any} */ input) => {
          events.push(input);
          return { ok: true };
        }
      }
    });
    h.worktree.removeCompleted.mockResolvedValueOnce(
      /** @type {any} */ ({
        ok: true,
        removed: true,
        reason: null,
        worktree_removed: true,
        branch_removed: true,
        backup: RECEIPT
      })
    );

    await h.actions.merge(BEAD);

    expect(events.filter((event) => event.detail === RECEIPT.path)).toEqual([
      expect.objectContaining({
        bead_id: BEAD,
        kind: 'merge_step',
        seq: 'branch_cleanup:backup:completed-worktree-abc:removed',
        summary: '정리 — 커밋 안 된 변경 3개를 백업하고 워크트리를 지움'
      })
    ]);
  });

  test('records one timeline line for a cleanup that made a backup but kept the worktree', async () => {
    /** @type {any[]} */
    const events = [];
    const h = makeActions({
      timeline: {
        append: (/** @type {any} */ input) => {
          events.push(input);
          return { ok: true };
        }
      }
    });
    h.worktree.removeCompleted.mockResolvedValueOnce(
      /** @type {any} */ ({
        ok: false,
        removed: false,
        reason: 'identity_changed',
        worktree_removed: false,
        branch_removed: false,
        backup: RECEIPT
      })
    );

    await h.actions.merge(BEAD);

    expect(events.filter((event) => event.detail === RECEIPT.path)).toEqual([
      expect.objectContaining({
        bead_id: BEAD,
        kind: 'merge_step',
        seq: 'branch_cleanup:backup:completed-worktree-abc:kept',
        summary: '정리 — 커밋 안 된 변경 3개를 백업함(워크트리는 남김)'
      })
    ]);
  });
});

describe('pinned foreign PR target (UI-k467 §3.4–§3.6)', () => {
  const TARGET_PATH = '/targets/research-repo-template';
  const FOREIGN_URL = 'https://github.com/acme/research-repo-template/pull/304';
  const SLUG = 'acme/research-repo-template';
  const HEAD = 'e'.repeat(40);
  const TIP = 'f'.repeat(40);
  const MERGE = '7'.repeat(40);
  const PARENT = '6'.repeat(40);
  const TREE = '9'.repeat(40);

  /**
   * @param {Partial<import('./gh.js').PrDetail>} [over]
   */
  function foreignPr(over = {}) {
    return prOf({
      url: FOREIGN_URL,
      head_sha: HEAD,
      ...over
    });
  }

  /**
   * A harness whose bd carries the three pins, whose gh answers ONLY through
   * the pinned slug, and whose git models the bound target checkout.
   *
   * @param {{ pr?: Partial<import('./gh.js').PrDetail>, after?: Partial<import('./gh.js').PrDetail>, policy?: (sha: string) => any, containment?: number, post_merge_jobs?: boolean, remote_head?: string|null, repo_ops_receipt?: any, tips?: string[], metadata?: Record<string, string>, fetch_stderr?: string, head_fetch_stderr?: string }} [opts]
   * - `fetch_stderr` fails every `git fetch` in the target with that output.
   * - `head_fetch_stderr` leaves the PR head absent from the target and fails
   *   every fetch of it with that output; the base fetch still succeeds.
   */
  function makeForeign(opts = {}) {
    const store = seedStore();
    // The Worker's own verify recorded the TARGET PR on the attempt.
    store.updateAttempt(WS, {
      attempt_id: 'a1',
      patch: {
        verify_result: /** @type {any} */ ({
          ok: true,
          pr_url: FOREIGN_URL,
          pr_number: 304
        })
      }
    });
    const observations = createPrObservationStore();
    /** @type {string[]} */
    const calls = [];
    /** @type {Record<string, string>} */
    const metadata = {
      route: 'quick_fix',
      pr_url: FOREIGN_URL,
      foreign_repo: 'git@github.com:acme/research-repo-template.git',
      foreign_path: TARGET_PATH,
      foreign_base: 'main',
      ...opts.metadata
    };
    let status = 'resolved';
    let merged = false;
    let tip_reads = 0;
    const foreign = {
      prDetail: vi.fn(async () => ({
        state: 'ok',
        data: merged
          ? foreignPr({
              state: 'MERGED',
              merged_sha: MERGE,
              merge_sha: MERGE,
              ...opts.after
            })
          : foreignPr(opts.pr)
      })),
      mergeSquash: vi.fn(async () => {
        merged = true;
        return { state: 'ok', data: true };
      }),
      updateBranch: vi.fn(async () => ({ state: 'ok', data: 'b'.repeat(40) })),
      closePr: vi.fn(async () => ({ state: 'ok', data: true }))
    };
    const gh = {
      prDetail: vi.fn(async () => ({
        state: 'error',
        reason: 'workspace_read'
      })),
      mergeSquash: vi.fn(async () => ({ state: 'error', reason: 'workspace' })),
      updateBranch: vi.fn(async () => ({
        state: 'error',
        reason: 'workspace'
      })),
      closePr: vi.fn(async () => ({ state: 'error', reason: 'workspace' })),
      forSlug: vi.fn(() => foreign)
    };
    const bd = {
      async closeAfterLanding(/** @type {string} */ id) {
        await this.setStatus(id, 'closed');
      },
      setStatus: vi.fn(async (/** @type {string} */ _id, s) => {
        status = s;
      }),
      readStatus: vi.fn(async () => status),
      unsetMetadata: vi.fn(async () => {}),
      readMetadata: vi.fn(
        async (/** @type {string} */ _id, /** @type {string} */ key) =>
          metadata[key] ?? null
      ),
      readIssue: vi.fn(async (/** @type {string} */ id) => ({
        id,
        status,
        spec_id: null,
        metadata
      }))
    };
    const gitRun = vi.fn(async (/** @type {string[]} */ args, options) => {
      calls.push(`git:${options?.cwd}:${args.join(' ')}`);
      const ok = (/** @type {string} */ stdout = '') => ({
        code: 0,
        stdout,
        stderr: ''
      });
      if (args[0] === 'fetch' && typeof opts.fetch_stderr === 'string') {
        return { code: 1, stdout: '', stderr: opts.fetch_stderr };
      }
      if (typeof opts.head_fetch_stderr === 'string') {
        if (args[0] === 'cat-file' && args.at(-1) === `${HEAD}^{commit}`) {
          return { code: 1, stdout: '', stderr: '' };
        }
        if (args[0] === 'fetch' && !String(args[3]).startsWith('+refs/')) {
          return { code: 128, stdout: '', stderr: opts.head_fetch_stderr };
        }
      }
      if (args[0] === 'rev-parse' && args[1] === '--show-toplevel') {
        return ok(`${TARGET_PATH}\n`);
      }
      if (args[0] === 'remote' && args.length === 1) {
        return ok('upstream\n');
      }
      if (args[0] === 'remote' && args[1] === 'get-url') {
        return ok('git@github.com:acme/research-repo-template.git\n');
      }
      if (args[0] === 'rev-parse' && String(args[1]).endsWith('^1')) {
        return ok(`${PARENT}\n`);
      }
      if (args[0] === 'rev-parse' && args[1] === '--verify') {
        return { code: 1, stdout: '', stderr: '' };
      }
      if (
        args[0] === 'rev-parse' &&
        String(args[1]).startsWith('refs/remotes/') &&
        Array.isArray(opts.tips)
      ) {
        const tip = opts.tips[Math.min(tip_reads, opts.tips.length - 1)];
        tip_reads += 1;
        return ok(`${tip}\n`);
      }
      if (args[0] === 'rev-parse') {
        return ok(`${TIP}\n`);
      }
      if (args[0] === 'merge-tree') {
        return ok(`${TREE}\n`);
      }
      if (args[0] === 'ls-tree') {
        return ok(
          opts.post_merge_jobs ? 'repo-ops/post-merge.d/10-sync\n' : ''
        );
      }
      if (args[0] === 'merge-base') {
        return { code: opts.containment ?? 0, stdout: '', stderr: '' };
      }
      if (args[0] === 'ls-remote') {
        return ok(
          opts.remote_head === null
            ? ''
            : `${opts.remote_head ?? HEAD}\trefs/heads/${BEAD}\n`
        );
      }
      return ok();
    });
    const scheduler = {
      reconcileInteractiveSessions: vi.fn(async () => {}),
      resolveConflict: vi.fn(async () => ({ ok: true, attempt_id: 'r1' })),
      dispatchExternalConflict: vi.fn(async () => ({
        ok: true,
        attempt_id: 'x1'
      })),
      tick: vi.fn(async () => {})
    };
    const repoOperations = {
      ensureVerify: vi.fn(async () => ({
        ok: true,
        operation_id: 'verify-op',
        timeout_ms: 1000
      })),
      waitForTerminal: vi.fn(async () => opts.repo_ops_receipt ?? null),
      verifyReceipt: vi.fn(() => opts.repo_ops_receipt ?? null),
      hasConfig: vi.fn(async () => ({ ok: true, present: false })),
      ensureDeploy: vi.fn(async () => ({ ok: true, inert: true })),
      waitForDeployTerminal: vi.fn(),
      findExactDeployOperation: vi.fn(async () => null),
      deploymentEvidence: vi.fn(),
      sweepForeignCandidates: vi.fn(async () => [])
    };
    const worktree = {
      pathFor: (/** @type {string} */ repo, /** @type {string} */ name) =>
        `${repo}/.worktrees/${name}`,
      remove: vi.fn(),
      removeByBranch: vi.fn(),
      removeCompleted: vi.fn(),
      removeIfDiscardable: vi.fn(async () => ({
        ok: true,
        removed: true,
        reason: null
      })),
      withTopologyLock: vi.fn(
        async (/** @type {string} */ _repo, /** @type {any} */ fn) => fn()
      )
    };
    const announce = vi.fn();
    const actions = createPrActions({
      workspace: WS,
      repo: REPO,
      store,
      gh,
      observations,
      bd,
      worktree: /** @type {any} */ (worktree),
      gitRun,
      scheduler,
      resolveBase: async () => {
        throw new Error('workspace base resolution must not run');
      },
      repoOperations: /** @type {any} */ (repoOperations),
      requeryDelayMs: 0,
      sleep: async () => {},
      announceForeignHandoff: announce,
      resolveRepoOps: async (/** @type {{ sha: string }} */ input) =>
        opts.policy
          ? opts.policy(input.sha)
          : { base: 'main', verify: null, deploy: null, config_blob_sha: null }
    });
    return {
      actions,
      store,
      gh,
      foreign,
      bd,
      calls,
      scheduler,
      repoOperations,
      worktree,
      announce,
      observations,
      status: () => status
    };
  }

  test('blocks a conflicting PR as foreign_conflict_needs_human', async () => {
    const h = makeForeign({
      pr: { mergeable: 'CONFLICTING', merge_state_status: 'DIRTY' }
    });

    const probe = await h.actions.probeMergeability(BEAD);

    expect(probe).toMatchObject({
      ok: false,
      kind: 'blocked',
      reason: 'foreign_handoff:foreign_conflict_needs_human',
      head_sha: HEAD
    });
  });

  test('blocks a conflicting draft as pr_draft without a handoff', async () => {
    const h = makeForeign({
      pr: {
        mergeable: 'CONFLICTING',
        merge_state_status: 'DIRTY',
        is_draft: true
      }
    });

    const probe = await h.actions.probeMergeability(BEAD);

    expect(probe).toMatchObject({
      ok: false,
      kind: 'blocked',
      reason: 'pr_draft',
      head_sha: HEAD
    });
    expect(h.announce).not.toHaveBeenCalled();
  });

  test('gates the completion of a draft on the fetched foreign_base tip', async () => {
    const h = makeForeign({ pr: { is_draft: true } });

    const result = await h.actions.completionGate(BEAD);

    expect(result).toMatchObject({
      ok: true,
      base_sha: TIP,
      verdict: { enabled: false, reason: 'pr_draft' }
    });
  });

  test('waits with a conflicting PR whose issue cannot be read instead of handing it to a person (UI-yvny §1)', async () => {
    const h = makeForeign({
      pr: { mergeable: 'CONFLICTING', merge_state_status: 'DIRTY' }
    });
    const read = /** @type {any} */ (h.bd.readIssue.getMockImplementation());
    // Its first read finds the pinned repository, the gate makes the second.
    h.bd.readIssue
      .mockImplementationOnce(read)
      .mockRejectedValue(new Error('bd down'));

    const result = await h.actions.completionGate(BEAD);

    expect(result).toMatchObject({
      ok: true,
      base_sha: TIP,
      authority_unreadable: true,
      verdict: { enabled: false, reason: 'review_receipt_undetermined' }
    });
    expect(h.announce).not.toHaveBeenCalled();
  });

  test('confirms a landing against the pinned target (UI-sdcc)', async () => {
    const h = makeForeign();
    h.foreign.prDetail.mockImplementation(async () => ({
      state: 'ok',
      data: foreignPr({ state: 'MERGED', merged_sha: MERGE, merge_sha: MERGE })
    }));

    const result = await h.actions.confirmLanding(BEAD);

    expect(result).toEqual({ ok: true, merge_sha: MERGE });
    expect(h.calls).toContain(
      `git:${TARGET_PATH}:merge-base --is-ancestor ${MERGE} ${TIP}`
    );
  });

  test('never dispatches a resolver for a conflicting foreign PR', async () => {
    const h = makeForeign({
      pr: { mergeable: 'CONFLICTING', merge_state_status: 'DIRTY' }
    });

    const clicked = await h.actions.merge(BEAD);
    const dispatched = await h.actions.dispatchConflict(BEAD, {
      head_sha: HEAD,
      base_ref: 'main'
    });

    expect(clicked.reason).toBe('foreign_handoff:foreign_conflict_needs_human');
    expect(dispatched.action).toBe('refused');
    expect(h.scheduler.resolveConflict).not.toHaveBeenCalled();
    expect(h.scheduler.dispatchExternalConflict).not.toHaveBeenCalled();
    expect(h.foreign.mergeSquash).not.toHaveBeenCalled();
  });

  test('refuses a PR whose base is not foreign_base without retargeting', async () => {
    const h = makeForeign({ pr: { base_ref: 'develop' } });

    const r = await h.actions.merge(BEAD);

    expect(r.reason).toBe('foreign_handoff:foreign_pr_base_mismatch');
    expect(h.foreign.mergeSquash).not.toHaveBeenCalled();
  });

  test('refuses a PR whose fetched base tip declares [deploy] before merging', async () => {
    const h = makeForeign({
      policy: () => ({
        base: 'main',
        verify: null,
        deploy: { script: 'repo-ops/script/deploy' },
        config_blob_sha: 'c'.repeat(40)
      })
    });

    const r = await h.actions.merge(BEAD);

    expect(r.reason).toBe('foreign_handoff:foreign_deploy_unsupported');
    expect(h.foreign.mergeSquash).not.toHaveBeenCalled();
  });

  test('announces the handoff it refused with', async () => {
    const h = makeForeign({ pr: { base_ref: 'develop' } });

    await h.actions.merge(BEAD);

    expect(h.announce).toHaveBeenCalledWith(
      expect.objectContaining({
        bead_id: BEAD,
        cause: 'foreign_pr_base_mismatch',
        foreign_path: TARGET_PATH
      })
    );
  });

  test('keeps a manual [머지] authority from releasing a handoff', async () => {
    const h = makeForeign({
      pr: { mergeable: 'CONFLICTING', merge_state_status: 'DIRTY' }
    });
    h.store.enqueueMergeManual(WS, {
      expected_revision: h.store.snapshot(WS).revision,
      entries: [
        { bead_id: BEAD, head_sha: HEAD, target_base: 'main', external: false }
      ]
    });

    const r = await h.actions.merge(BEAD);

    expect(r.reason).toBe('foreign_handoff:foreign_conflict_needs_human');
    expect(h.foreign.mergeSquash).not.toHaveBeenCalled();
  });

  test('merges through the pinned slug pinned to the gated head', async () => {
    const h = makeForeign();

    await h.actions.merge(BEAD);

    expect(h.gh.forSlug).toHaveBeenCalledWith(SLUG);
    expect(h.foreign.mergeSquash).toHaveBeenCalledWith(REPO, 304, HEAD);
  });

  test('never reads or changes the workspace PR of the same number', async () => {
    const h = makeForeign();

    await h.actions.merge(BEAD);

    expect(h.gh.prDetail).not.toHaveBeenCalled();
    expect(h.gh.mergeSquash).not.toHaveBeenCalled();
  });

  test('closes the bead after proving the merge in the target base', async () => {
    const h = makeForeign();

    const r = await h.actions.merge(BEAD);

    expect(r).toMatchObject({ ok: true, action: 'merged' });
    expect(h.calls).toContain(
      `git:${TARGET_PATH}:merge-base --is-ancestor ${MERGE} ${TIP}`
    );
    expect(h.status()).toBe('closed');
    expect(h.store.snapshot(WS).pr_wait).toEqual([]);
  });

  test('closes a PR merged directly on GitHub through the same tail', async () => {
    const h = makeForeign({
      pr: { state: 'MERGED', merged_sha: MERGE, merge_sha: MERGE }
    });

    const r = await h.actions.cleanupObservedMerge(BEAD, MERGE, {
      pr_url: FOREIGN_URL
    });

    expect(r.ok).toBe(true);
    expect(h.status()).toBe('closed');
  });

  test('runs no cleanup of a PR merged on GitHub while the bead is deferred (UI-0d9i §3.4)', async () => {
    const h = makeForeign({
      pr: { state: 'MERGED', merged_sha: MERGE, merge_sha: MERGE }
    });
    await h.bd.setStatus(BEAD, 'deferred');

    const r = await h.actions.cleanupObservedMerge(BEAD, MERGE, {
      pr_url: FOREIGN_URL
    });

    expect(r).toMatchObject({ ok: false, reason: 'bead_deferred' });
    expect(h.status()).toBe('deferred');
    expect(
      h.store.snapshot(WS).pr_wait.map((/** @type {any} */ e) => e.bead_id)
    ).toEqual([BEAD]);
  });

  test('keeps the bead resolved when the target base does not contain the merge', async () => {
    const h = makeForeign({
      pr: { state: 'MERGED', merged_sha: MERGE, merge_sha: MERGE },
      containment: 1
    });

    const r = await h.actions.cleanupObservedMerge(BEAD, MERGE, {
      pr_url: FOREIGN_URL
    });

    expect(r).toMatchObject({
      ok: false,
      step: 'base_containment',
      reason: 'deployment_target_not_covering_merge'
    });
    expect(h.status()).toBe('resolved');
  });

  test('hands a merge whose first parent declares [deploy] to a person', async () => {
    const h = makeForeign({
      pr: { state: 'MERGED', merged_sha: MERGE, merge_sha: MERGE },
      policy: (sha) =>
        sha === PARENT
          ? {
              base: 'main',
              verify: null,
              deploy: { script: 'repo-ops/script/deploy' },
              config_blob_sha: 'c'.repeat(40)
            }
          : { base: 'main', verify: null, deploy: null, config_blob_sha: null }
    });

    const r = await h.actions.cleanupObservedMerge(BEAD, MERGE, {
      pr_url: FOREIGN_URL
    });

    expect(r).toMatchObject({
      ok: false,
      step: 'repo_operations',
      reason: 'foreign_handoff:foreign_deploy_unsupported'
    });
    expect(h.status()).toBe('resolved');
    expect(h.store.snapshot(WS).cleanup_failed[BEAD]?.reason).toBe(
      'foreign_handoff:foreign_deploy_unsupported'
    );
  });

  test('records the post-merge handoff before announcing it', async () => {
    const h = makeForeign({
      pr: { state: 'MERGED', merged_sha: MERGE, merge_sha: MERGE },
      policy: (sha) =>
        sha === PARENT
          ? {
              base: 'main',
              verify: null,
              deploy: { script: 'repo-ops/script/deploy' },
              config_blob_sha: 'c'.repeat(40)
            }
          : { base: 'main', verify: null, deploy: null, config_blob_sha: null }
    });
    /** @type {Array<string|null>} */
    const seen = [];
    h.announce.mockImplementation(() => {
      seen.push(h.store.snapshot(WS).cleanup_failed[BEAD]?.reason ?? null);
    });

    await h.actions.cleanupObservedMerge(BEAD, MERGE, { pr_url: FOREIGN_URL });

    expect(seen).toEqual(['foreign_handoff:foreign_deploy_unsupported']);
  });

  test('runs the first-parent [verify] bound to PR head and first parent before closing', async () => {
    const h = makeForeign({
      pr: { state: 'MERGED', merged_sha: MERGE, merge_sha: MERGE },
      policy: (sha) => ({
        base: 'main',
        verify: sha === PARENT ? { script: 'repo-ops/script/verify' } : null,
        deploy: null,
        config_blob_sha: 'c'.repeat(40)
      }),
      repo_ops_receipt: { state: 'succeeded', ok: true, head_sha: HEAD }
    });
    h.observations.record(WS, BEAD, {
      error: null,
      pr: /** @type {any} */ (foreignPr({ state: 'MERGED', merge_sha: MERGE }))
    });

    await h.actions.cleanupObservedMerge(BEAD, MERGE, { pr_url: FOREIGN_URL });

    expect(h.repoOperations.ensureVerify).toHaveBeenCalledWith(
      expect.objectContaining({
        repo: TARGET_PATH,
        origin: 'upstream',
        base_sha: PARENT,
        head_sha: HEAD,
        final_sha: MERGE
      })
    );
    expect(h.status()).toBe('closed');
  });

  test('removes only the owned remote head branch that still points at the head', async () => {
    const h = makeForeign({
      pr: { state: 'MERGED', merged_sha: MERGE, merge_sha: MERGE }
    });
    h.observations.record(WS, BEAD, {
      error: null,
      pr: /** @type {any} */ (foreignPr({ state: 'MERGED', merge_sha: MERGE }))
    });

    await h.actions.cleanupObservedMerge(BEAD, MERGE, { pr_url: FOREIGN_URL });

    expect(h.calls).toContain(
      `git:${TARGET_PATH}:push --force-with-lease=refs/heads/${BEAD}:${HEAD} upstream --delete ${BEAD}`
    );
    expect(h.calls.some((call) => call.includes('push origin'))).toBe(false);
  });

  test('keeps a remote head branch that moved past the pinned head and still closes', async () => {
    const h = makeForeign({
      pr: { state: 'MERGED', merged_sha: MERGE, merge_sha: MERGE },
      remote_head: '5'.repeat(40)
    });
    h.observations.record(WS, BEAD, {
      error: null,
      pr: /** @type {any} */ (foreignPr({ state: 'MERGED', merge_sha: MERGE }))
    });

    await h.actions.cleanupObservedMerge(BEAD, MERGE, { pr_url: FOREIGN_URL });

    expect(h.calls.some((call) => call.includes('--delete'))).toBe(false);
    expect(h.status()).toBe('closed');
  });

  test('never runs the target post-merge jobs', async () => {
    const h = makeForeign({
      pr: { state: 'MERGED', merged_sha: MERGE, merge_sha: MERGE }
    });

    await h.actions.cleanupObservedMerge(BEAD, MERGE, { pr_url: FOREIGN_URL });

    expect(
      h.calls.filter((call) => call.includes('repo-ops/post-merge.d/'))
    ).toEqual([
      `git:${TARGET_PATH}:ls-tree -r --name-only ${MERGE} -- repo-ops/post-merge.d/`
    ]);
  });

  test('runs the target [verify] in the pinned checkout bound to head and base tip', async () => {
    const receipt = {
      state: 'succeeded',
      ok: true,
      reason: 'ok',
      head_sha: HEAD,
      effective_base_sha: TIP,
      candidate_tree_sha: TREE,
      script_object_type: 'blob',
      script_mode: '100755',
      script_blob_sha: '4'.repeat(40)
    };
    const h = makeForeign({
      policy: () => ({
        base: 'main',
        verify: { script: 'repo-ops/script/verify' },
        deploy: null,
        config_blob_sha: 'c'.repeat(40)
      }),
      repo_ops_receipt: receipt
    });

    const r = await h.actions.merge(BEAD);

    expect(h.repoOperations.ensureVerify).toHaveBeenCalledWith(
      expect.objectContaining({
        repo: TARGET_PATH,
        origin: 'upstream',
        target_base: 'main',
        base_sha: TIP,
        head_sha: HEAD,
        foreign: expect.objectContaining({ slug: SLUG })
      })
    );
    expect(r.action).toBe('merged');
  });

  test('closes a merged row past the verification a person let this merge pass', async () => {
    const h = makeForeign({
      policy: () => ({
        base: 'main',
        verify: { script: 'repo-ops/script/verify' },
        deploy: null,
        config_blob_sha: 'c'.repeat(40)
      })
    });
    // The verification ran on the commit the row had recorded wrong.
    h.store.ensureRepoOperation(WS, {
      operation_id: 'ver',
      repo_id: TARGET_PATH,
      kind: 'verify',
      subjects: [{ bead_id: BEAD, merged_sha: PARENT }],
      effective_base_sha: TIP,
      target_base: 'main',
      target_sha: PARENT,
      verify_stage: 'post_merge',
      script_mode: '100755',
      script_blob_sha: '4'.repeat(40)
    });
    h.store.forceRepoOperationResult(WS, {
      operation_id: 'ver',
      forced: {
        request_id: 'pass-foreign-verify',
        action: 'pass',
        actor: { kind: 'click' },
        reason: null,
        skipped_checks: []
      },
      merged_shas: { [BEAD]: MERGE }
    });

    await h.actions.cleanupObservedMerge(BEAD, MERGE, { pr_url: FOREIGN_URL });

    expect(h.repoOperations.ensureVerify).not.toHaveBeenCalled();
    expect(h.status()).toBe('closed');
  });

  test('refuses the merge when the base tip moved after the verify', async () => {
    const h = makeForeign({
      policy: () => ({
        base: 'main',
        verify: { script: 'repo-ops/script/verify' },
        deploy: null,
        config_blob_sha: 'c'.repeat(40)
      }),
      repo_ops_receipt: {
        state: 'succeeded',
        ok: true,
        reason: 'ok',
        head_sha: HEAD,
        effective_base_sha: TIP,
        candidate_tree_sha: TREE,
        script_object_type: 'blob',
        script_mode: '100755',
        script_blob_sha: '4'.repeat(40)
      },
      tips: [TIP, '8'.repeat(40)]
    });

    const r = await h.actions.merge(BEAD);

    expect(r.reason).toBe('verify_candidate_moved');
    expect(h.foreign.mergeSquash).not.toHaveBeenCalled();
  });

  test('refuses with the connection wait when the foreign base fetch cannot reach GitHub (UI-aui8 §3.2)', async () => {
    const h = makeForeign({
      fetch_stderr:
        'fatal: unable to access https://github.com/acme/research-repo-template/: Could not resolve host: github.com'
    });

    const r = await h.actions.merge(BEAD);

    expect(r).toMatchObject({
      ok: false,
      reason: 'github_unreachable',
      failure_class: 'network',
      wait_point: 'gate_read'
    });
    expect(h.foreign.mergeSquash).not.toHaveBeenCalled();
  });

  test('refuses with the connection wait when the foreign head fetch cannot reach GitHub (UI-aui8 §3.1)', async () => {
    const h = makeForeign({
      head_fetch_stderr:
        'fatal: unable to access https://github.com/acme/research-repo-template/: Could not resolve host: github.com'
    });

    const r = await h.actions.merge(BEAD);

    expect(r).toMatchObject({
      ok: false,
      reason: 'github_unreachable',
      failure_class: 'network',
      wait_point: 'gate_read',
      head_sha: HEAD
    });
  });

  test('names the class when the foreign base fetch fails with auth (UI-aui8 §3.6)', async () => {
    const h = makeForeign({
      fetch_stderr:
        'fatal: Authentication failed for https://github.com/acme/research-repo-template/'
    });

    const r = await h.actions.merge(BEAD);

    expect(r).toMatchObject({
      ok: false,
      reason: 'base_fetch_failed:auth',
      failure_class: 'auth'
    });
  });

  /**
   * Enrol the foreign row the way the auto-merge enroller does with the
   * global switch on: a completion-owned queue entry.
   *
   * @param {ReturnType<typeof makeForeign>} h
   */
  function enrolAuto(h) {
    h.store.toggleAutoMerge(WS, {
      expected_revision: h.store.snapshot(WS).revision,
      on: true
    });
    h.store.enqueueMergeAuto(WS, {
      entries: [
        {
          bead_id: BEAD,
          external: false,
          head_sha: HEAD,
          completion: {
            source_attempt_id: 'a1',
            target_base: 'main',
            subject: {
              role: 'root',
              bead_id: BEAD,
              pr_url: FOREIGN_URL,
              head_sha: HEAD,
              base_sha: 'b'.repeat(40),
              merged_sha: null
            }
          }
        }
      ],
      present_ids: [BEAD]
    });
  }

  /**
   * Run the completion driver's own decisions until the intent leaves
   * `gating` (or nothing more is decided).
   *
   * @param {ReturnType<typeof makeForeign>} h
   * @param {ReturnType<typeof createCompletionActionDriver>} driver
   */
  async function driveCompletion(h, driver) {
    for (let round = 0; round < 5; round++) {
      const intent = h.store.snapshot(WS).completion_intents[BEAD];
      if (!intent || intent.phase !== 'gating') {
        return;
      }
      const fact = await driver.observe(BEAD, intent);
      const action = decideCompletionAction({
        auto_merge: true,
        intent,
        fact,
        now: 0
      });
      if (!action) {
        return;
      }
      await driver.onAction(BEAD, action, intent);
    }
  }

  test('gates a pinned foreign PR for the completion saga against foreign_base', async () => {
    const h = makeForeign();

    const gated = await h.actions.completionGate(BEAD);

    expect(gated).toMatchObject({
      ok: true,
      target_base: 'main',
      base_sha: TIP,
      subject: { pr_url: FOREIGN_URL, head_sha: HEAD, base_sha: TIP }
    });
  });

  test('merges an auto-enrolled pinned foreign PR through the queue with the pinned slug', async () => {
    const h = makeForeign();
    enrolAuto(h);
    const driver = createCompletionActionDriver({
      workspace: WS,
      store: h.store,
      prActions: h.actions
    });
    await driveCompletion(h, driver);
    const mq = createMergeQueue({
      workspace: WS,
      store: h.store,
      merge: (/** @type {string} */ id) => h.actions.merge(id),
      probeMergeability: (/** @type {string} */ id) =>
        h.actions.probeMergeability(id),
      observePr: (/** @type {string} */ id) => h.actions.prState(id),
      headSha: () => HEAD,
      onCompletionResult: (root, subject, result) =>
        driver.onMergeResult(root, subject, result)
    });

    await mq.kick();

    expect(h.gh.forSlug).toHaveBeenCalledWith(SLUG);
    expect(h.foreign.mergeSquash).toHaveBeenCalledWith(REPO, 304, HEAD);
    expect(h.gh.mergeSquash).not.toHaveBeenCalled();
    expect(h.status()).toBe('closed');
    expect(h.store.snapshot(WS).completion_intents[BEAD]?.phase).not.toBe(
      'needs_human'
    );
  });

  test('holds a pinned foreign PR whose target [verify] failed as pre_merge_hold', async () => {
    const h = makeForeign({
      policy: () => ({
        base: 'main',
        verify: { script: 'repo-ops/script/verify' },
        deploy: null,
        config_blob_sha: 'c'.repeat(40)
      }),
      repo_ops_receipt: {
        state: 'failed',
        ok: false,
        reason: 'verify_cmd_failed',
        head_sha: HEAD,
        effective_base_sha: TIP,
        candidate_tree_sha: TREE,
        script_object_type: 'blob',
        script_mode: '100755',
        script_blob_sha: '4'.repeat(40),
        output_tail: 'boom'
      }
    });
    enrolAuto(h);
    const driver = createCompletionActionDriver({
      workspace: WS,
      store: h.store,
      prActions: h.actions
    });

    await driveCompletion(h, driver);

    const intent = h.store.snapshot(WS).completion_intents[BEAD];
    expect(intent.phase).toBe('holding');
    expect(intent.hold).toMatchObject({
      class: 'pre_merge_hold',
      cause: 'verify_failure',
      head_sha: HEAD,
      base_sha: TIP
    });
    expect(h.foreign.mergeSquash).not.toHaveBeenCalled();
  });

  test('stops an auto-enrolled saga on a foreign handoff without merging', async () => {
    const h = makeForeign({ pr: { base_ref: 'develop' } });
    enrolAuto(h);
    const driver = createCompletionActionDriver({
      workspace: WS,
      store: h.store,
      prActions: h.actions
    });

    await driveCompletion(h, driver);

    const after = h.store.snapshot(WS);
    const intent = /** @type {any} */ (after.completion_intents[BEAD]);
    expect(intent.phase).toBe('needs_human');
    expect(intent.terminal_reason.reason).toContain(
      'foreign_handoff:foreign_pr_base_mismatch'
    );
    expect(after.merge_queue).toEqual([]);
    expect(h.announce).toHaveBeenCalledTimes(1);
    expect(h.foreign.mergeSquash).not.toHaveBeenCalled();
  });

  test('refuses a merge before any gh call when the pins moved to another PR than the attempt records', async () => {
    const h = makeForeign({
      metadata: {
        foreign_repo: 'git@github.com:acme/other.git',
        pr_url: 'https://github.com/acme/other/pull/8'
      }
    });

    const r = await h.actions.merge(BEAD);

    expect(r.reason).toBe('foreign_pr_ref_mismatch');
    expect(h.gh.forSlug).not.toHaveBeenCalled();
    expect(h.gh.prDetail).not.toHaveBeenCalled();
    expect(h.foreign.mergeSquash).not.toHaveBeenCalled();
  });

  test('aligns a behind base through the pinned slug', async () => {
    const h = makeForeign();

    const r = await h.actions.updateBase(BEAD);

    expect(r.ok).toBe(true);
    expect(h.foreign.updateBranch).toHaveBeenCalledWith(REPO, 304);
    expect(h.gh.updateBranch).not.toHaveBeenCalled();
  });
});

describe('cleanup retry reruns the failed repo operation (UI-btsr §3.1–§3.3)', () => {
  const MERGED = 'c'.repeat(40);
  const PREVIOUS = 'e'.repeat(40);
  const PR_HEAD = '9'.repeat(40);
  const DEPLOY_ONLY =
    '[deploy]\nscript = "repo-ops/script/deploy"\ntimeout_ms = 1000';
  const VERIFY_ONLY = '[verify]\nscript = "repo-ops/script/verify"';

  /**
   * The one repo-ops declaration every SHA of this repository carries, read
   * by the real coordinator through the harness git.
   *
   * @param {string} config
   * @returns {(args: string[]) => string|undefined}
   */
  function declaring(config) {
    return (args) => {
      if (args.join(' ') === 'rev-parse --verify ' + MERGED + '^1') {
        return PREVIOUS;
      }
      if (
        args[0] === 'show' &&
        String(args[1]).endsWith(':repo-ops/config.toml')
      ) {
        return config;
      }
      if (args[0] !== 'ls-tree') {
        return undefined;
      }
      const requested = args.at(-1);
      if (requested === 'repo-ops/config.toml') {
        return `100644 blob ${'4'.repeat(40)}\trepo-ops/config.toml`;
      }
      if (requested === 'repo-ops/script/deploy') {
        return `100755 blob ${'5'.repeat(40)}\trepo-ops/script/deploy`;
      }
      if (requested === 'repo-ops/script/verify') {
        return `100755 blob ${'6'.repeat(40)}\trepo-ops/script/verify`;
      }
      return undefined;
    };
  }

  /**
   * The previous successful deploy, so the automatic run reads its policy
   * from a declared base. Its target does not contain the merge: only a new
   * run can deliver it.
   *
   * @param {any} store
   * @param {string} repo
   */
  function seedPreviousDeploy(store, repo) {
    store.ensureRepoOperation(WS, {
      operation_id: 'previous-deploy',
      repo_id: repo,
      kind: 'deploy',
      subjects: [{ bead_id: 'UI-0', merged_sha: PREVIOUS }],
      effective_base_sha: PREVIOUS,
      target_base: 'main',
      script_path: 'repo-ops/script/deploy',
      script_mode: '100755',
      script_blob_sha: '5'.repeat(40)
    });
    const seeded = store.snapshot(WS).repo_operations['previous-deploy'];
    store.startRepoOperation(WS, {
      operation_id: 'previous-deploy',
      attempt_id: seeded.attempt_id,
      process_identity: { pid: 9, pgid: 9, started_at: 1 },
      log_path: path.join(tmp_state, 'previous.log'),
      target_sha: PREVIOUS
    });
    store.settleRepoOperation(WS, {
      operation_id: 'previous-deploy',
      attempt_id: seeded.attempt_id,
      exit_code: 0,
      signal: null
    });
  }

  /**
   * The runner, marker and deploy worktree HEAD shared across a restart: the
   * script and the shared worktree outlive the Worker process.
   */
  function processWorld() {
    return {
      start: vi.fn(() => ({
        ok: true,
        process_identity: { pid: 1, pgid: 1, started_at: 1 },
        log_path: path.join(tmp_state, 'operation.log')
      })),
      /** @type {{ current: { exit_code: number, signal: null }|null }} */
      marker: { current: null },
      deploy: { head: /** @type {string|null} */ (null) }
    };
  }

  /**
   * The cleanup actions over a REAL coordinator and queue store, so the
   * retry's identity, chain and launch are the production code. The base tip
   * (`origin/main`) and the deploy worktree HEAD both sit at `BASE_SHA` once
   * the first run aligned it.
   *
   * @param {{ store: any, config: string, world: ReturnType<typeof processWorld>, repo?: string, gitResult?: (args: string[]) => number|null }} input
   */
  function cleanupRig(input) {
    /** @type {any} */
    let git = null;
    let clock = 0;
    const repo = input.repo ?? REPO;
    const world = input.world;
    const materialize = vi.fn(async () => ({
      ok: true,
      path: tmp_state,
      tree_sha: '7'.repeat(40)
    }));
    const coordinator = createRepoOperationCoordinator({
      workspace: WS,
      repo,
      store: input.store,
      locks: createLockManager(),
      gitRun: (args, options) => git(args, options),
      runner: /** @type {never} */ ({
        start: world.start,
        readMarker: () => world.marker.current,
        readLaunchMarker: () => null,
        processController: { probe: () => ({ state: 'owned' }) }
      }),
      transition: /** @type {never} */ ({
        materialize: async () => ({
          ok: true,
          path: path.join(tmp_state, 'script')
        }),
        reclaim: () => {}
      }),
      deployWorktree: /** @type {never} */ ({
        bindTarget: async () => ({ ok: true, target_sha: BASE_SHA }),
        readState: async () => ({
          ok: true,
          head: world.deploy.head,
          clean: true
        }),
        ensureAligned: async (/** @type {any} */ aligned) => {
          world.deploy.head = aligned.target_sha;
          return {
            ok: true,
            path: path.join(tmp_state, 'deploy'),
            target_sha: aligned.target_sha
          };
        },
        verifyCovered: async () => ({ ok: true })
      }),
      deployLock: /** @type {never} */ (
        async () => ({ ok: true, release: async () => {} })
      ),
      verifyCheckout: /** @type {never} */ ({
        materialize,
        verify: async () => ({ ok: true }),
        cleanup: async () => {}
      }),
      now: () => clock,
      sleep: async (ms) => {
        clock += ms;
      }
    });
    const env = makeActions({
      ...ON_BASE,
      store: input.store,
      repo,
      repoOperations: coordinator,
      details: [
        prOf({ state: 'MERGED', merged_sha: MERGED, head_sha: PR_HEAD })
      ],
      gitStdout: declaring(input.config),
      // The previous deploy's target does not contain the merge.
      gitResult: (args) =>
        input.gitResult?.(args) ??
        (args[0] === 'merge-base' && args[2] === MERGED && args[3] === PREVIOUS
          ? 1
          : null)
    });
    git = env.gitRun;
    return { env, coordinator, materialize };
  }

  /**
   * A row whose cleanup stopped at a deploy that failed after its alignment
   * left the deploy worktree HEAD at the target.
   */
  async function deployFailedRow() {
    const world = processWorld();
    const store = seedStore({
      cleanup_failed: {
        [BEAD]: { step: 'repo_operations', reason: 'script_failed' }
      }
    });
    seedPreviousDeploy(store, REPO);
    const rig = cleanupRig({ store, config: DEPLOY_ONLY, world });
    world.start.mockReturnValueOnce(
      /** @type {any} */ ({ ok: false, code: 'repo_operation_spawn_failed' })
    );
    await rig.env.actions.retryCleanup(BEAD);
    return { world, store, rig };
  }

  test.each([
    { exit_code: 1, reason: 'script_failed', phase: 'needs_human', runs: 2 },
    { exit_code: 75, reason: 'condition_wait', phase: 'cleaning', runs: 1 }
  ])(
    'settles a restored merge on $reason without launching a successor',
    async ({ exit_code, reason, phase, runs }) => {
      const world = processWorld();
      const store = seedStore();
      seedPreviousDeploy(store, REPO);
      const first = cleanupRig({ store, config: DEPLOY_ONLY, world });
      store.enqueueCompletionIntent(WS, {
        root_bead_id: BEAD,
        source_attempt_id: 'a1',
        target_base: 'main',
        subject: {
          role: 'root',
          bead_id: BEAD,
          pr_url: prOf().url,
          head_sha: PR_HEAD,
          base_sha: 'b'.repeat(40),
          merged_sha: null
        }
      });
      const driver = createCompletionActionDriver({
        workspace: WS,
        store,
        prActions: first.env.actions
      });
      await driver.onAction(
        BEAD,
        { kind: 'merge_subject' },
        store.snapshot(WS).completion_intents[BEAD]
      );
      world.marker.current = { exit_code, signal: null };
      await first.env.actions.merge(BEAD);
      // The deploy outlives its caller. Boot must restore the cleanup failure
      // from the settled operation before the merge queue resumes.
      store.clearCleanupFailure(WS, BEAD);
      const restored = createQueueStore();
      const { env } = cleanupRig({
        store: restored,
        config: DEPLOY_ONLY,
        world
      });
      const completion = createCompletionActionDriver({
        workspace: WS,
        store: restored,
        prActions: env.actions
      });
      const mq = createMergeQueue({
        workspace: WS,
        store: restored,
        merge: (id, options) => env.actions.merge(id, options),
        observePr: (id) => env.actions.prState(id),
        headSha: () => PR_HEAD,
        onCompletionResult: (root, subject, result) =>
          completion.onMergeResult(root, subject, result)
      });

      await env.actions.resumeRepoOperations();
      const before = restored.snapshot(WS);
      expect(before.cleanup_failed[BEAD]).toMatchObject({
        step: 'repo_operations',
        reason
      });

      await mq.kick();

      const after = restored.snapshot(WS);
      expect(after.repo_operations).toEqual(before.repo_operations);
      expect(after.cleanup_failed[BEAD]).toEqual(before.cleanup_failed[BEAD]);
      expect(world.start).toHaveBeenCalledTimes(runs);
      expect(after.completion_intents[BEAD]).toMatchObject({
        phase,
        active_op: null
      });
      expect(after.merge_queue.map((row) => row.bead_id)).toEqual(
        phase === 'cleaning' ? [BEAD] : []
      );
    }
  );

  async function cancelledDeployCleanup() {
    const world = processWorld();
    const store = seedStore();
    seedPreviousDeploy(store, REPO);
    store.setCleanupCursor(WS, {
      bead_id: BEAD,
      cursor: 'base_containment',
      merge_sha: MERGED,
      head_ref: BEAD,
      pr_url: prOf().url
    });
    store.setCleanupCursor(WS, { bead_id: BEAD, cursor: 'repo_operations' });
    const { coordinator } = cleanupRig({ store, config: DEPLOY_ONLY, world });
    const queued = await coordinator.ensureDeploy({
      target_base: 'main',
      target_sha: BASE_SHA,
      enqueue_only: true,
      subjects: [{ bead_id: BEAD, merged_sha: MERGED }]
    });
    await coordinator.cancel(
      String(queued.operation_id),
      store.snapshot(WS).revision
    );

    const restored = createQueueStore();
    const { env } = cleanupRig({ store: restored, config: DEPLOY_ONLY, world });
    return { restored, world, env };
  }

  test('stops restored post-merge cleanup on deploy cancellation without closing the Bead', async () => {
    const { restored, world, env } = await cancelledDeployCleanup();

    await env.actions.resumeRepoOperations();

    expect(restored.snapshot(WS).cleanup_failed[BEAD]).toMatchObject({
      step: 'repo_operations',
      reason: 'repo_operation_cancelled'
    });
    expect(restored.snapshot(WS).done).toEqual([]);
    expect(world.start).not.toHaveBeenCalled();
  });

  test('admits a new cleanup click after cancellation but refuses an automatic repair', async () => {
    const { env, world } = await cancelledDeployCleanup();
    await env.actions.resumeRepoOperations();
    world.marker.current = { exit_code: 0, signal: null };

    const automatic = await env.actions.retryCleanup(BEAD, {
      automatic_retry: true
    });
    const manual = await env.actions.retryCleanup(BEAD);

    expect(automatic).toMatchObject({
      ok: false,
      reason: 'repo_operation_cancelled'
    });
    expect(manual.ok).toBe(true);
    expect(world.start).toHaveBeenCalledTimes(1);
  });

  /**
   * Let the row go on without `operation_id`, the way a forced `skip` does:
   * the skip is recorded first, then the cleanup continues past it.
   *
   * @param {ReturnType<typeof cleanupRig>} rig
   * @param {ReturnType<typeof createQueueStore>} store
   * @param {string} operation_id
   */
  async function skipStoppedRun(rig, store, operation_id) {
    store.forceRepoOperationResult(WS, {
      operation_id,
      forced: {
        request_id: 'skip-0001',
        action: 'skip',
        actor: { kind: 'click' },
        reason: null,
        skipped_checks: []
      }
    });
    return rig.env.actions.forceCleanup(BEAD);
  }

  test('skips only the stopped deployment and retains its failed run across restart', async () => {
    const world = processWorld();
    const store = seedStore();
    const rig = cleanupRig({ store, config: DEPLOY_ONLY, world });
    world.marker.current = { exit_code: 1, signal: null };
    await rig.env.actions.merge(BEAD);
    const operation_id =
      store.snapshot(WS).cleanup_failed[BEAD].deploy_operation_id;
    if (!operation_id) {
      throw new Error('missing failed deploy');
    }
    const runs = world.start.mock.calls.length;

    const skipped = await skipStoppedRun(rig, store, operation_id);
    const restored = createQueueStore().snapshot(WS);

    expect(skipped).toMatchObject({ ok: true });
    expect(restored.done.map((row) => row.bead_id)).toEqual([BEAD]);
    expect(restored.repo_operations[operation_id]).toMatchObject({
      state: 'failed',
      pr_skips: { [BEAD]: { stage: 'deploy', merge_sha: MERGED } }
    });
    expect(world.start).toHaveBeenCalledTimes(runs);
  });

  /**
   * A shared-spec row whose Bead is closed and whose deployment failed, with
   * the deployment evidence the shared acceptance is given.
   */
  async function sharedDeployFailedRow() {
    const world = processWorld();
    const store = seedStore();
    const rig = cleanupRig({ store, config: DEPLOY_ONLY, world });
    world.marker.current = { exit_code: 1, signal: null };
    await rig.env.actions.merge(BEAD);
    const pin = cleanupSkip(store.snapshot(WS), BEAD, REPO);
    if (!pin) {
      throw new Error('missing deployment skip');
    }
    /** @param {ReturnType<typeof cleanupRig>} on */
    const closeShared = (on) =>
      on.env.bd.readIssue.mockResolvedValue(
        /** @type {any} */ ({
          id: BEAD,
          status: 'closed',
          metadata: { route: 'spec_backed', shared_spec: { version: 1 } }
        })
      );
    closeShared(rig);
    /** @type {unknown[]} */
    const accepted = [];
    const finish = vi
      .spyOn(sharedFinish, 'finishSharedSpec')
      .mockImplementation(async (root, row, source) => {
        const proof =
          typeof source === 'function'
            ? await source(root, 'main', false)
            : source;
        accepted.push(proof.deploy);
        return true;
      });
    onTestFinished(() => finish.mockRestore());
    return { world, store, rig, pin, closeShared, accepted };
  }

  test('finishes the row on a forced skip and leaves its shared acceptance unconfirmed', async () => {
    const { world, store, rig, pin, accepted } = await sharedDeployFailedRow();
    const runs = world.start.mock.calls.length;

    const result = await skipStoppedRun(rig, store, pin.operation_id);

    const queue = store.snapshot(WS);
    expect(result.ok).toBe(true);
    expect(queue.done.map((row) => row.bead_id)).toEqual([BEAD]);
    expect(accepted).toEqual([]);
    expect(queue.unconfirmed_acceptances).toMatchObject({
      [BEAD]: { landing: MERGED }
    });
    expect(world.start).toHaveBeenCalledTimes(runs);
  });

  test('resumes the shared acceptance of a row an earlier version skipped a deployment for', async () => {
    const { world, pin, closeShared, accepted } = await sharedDeployFailedRow();
    const runs = world.start.mock.calls.length;
    const raw = JSON.parse(fs.readFileSync(queueFilePath(WS), 'utf8'));
    raw.repo_operations[pin.operation_id].pr_skips = {
      [BEAD]: { ...pin, at: 1 }
    };
    raw.pr_wait[0].cleanup_cursor = 'parent_close';
    raw.cleanup_failed[BEAD] = {
      step: 'parent_close',
      reason: 'shared_spec_result',
      at: 1
    };
    fs.writeFileSync(queueFilePath(WS), JSON.stringify(raw));
    const retry = cleanupRig({
      store: createQueueStore(),
      config: DEPLOY_ONLY,
      world
    });
    closeShared(retry);

    const result = await retry.env.actions.retryCleanup(BEAD);

    expect(result.ok).toBe(true);
    expect(accepted).toEqual(['pr-skip:deploy:' + pin.operation_id]);
    expect(retry.env.bd.setStatus).not.toHaveBeenCalled();
    expect(world.start).toHaveBeenCalledTimes(runs);
  });

  test('stops on a separate deploy failure after skipping a failed cleanup verification', async () => {
    const world = processWorld();
    const store = seedStore();
    const config = VERIFY_ONLY + '\n' + DEPLOY_ONLY;
    const rig = cleanupRig({ store, config, world, repo: tmp_state });
    world.marker.current = { exit_code: 1, signal: null };
    await rig.env.actions.merge(BEAD);
    const queue = store.snapshot(WS);
    const pin = cleanupSkip(queue, BEAD, tmp_state);
    if (!pin) {
      throw new Error('missing failed verification');
    }
    expect(queue.cleanup_failed[BEAD]).toMatchObject({
      verify_operation_id: pin.operation_id
    });

    const result = await skipStoppedRun(rig, store, pin.operation_id);
    const restored = createQueueStore().snapshot(WS);

    expect(result.ok).toBe(false);
    expect(restored.cleanup_failed[BEAD].deploy_operation_id).toBeTruthy();
    expect(
      restored.repo_operations[pin.operation_id].pr_skips?.[BEAD]?.stage
    ).toBe('post_merge');
    expect(
      Object.values(restored.repo_operations)
        .map((op) => op.kind)
        .sort()
    ).toEqual(['deploy', 'verify']);
  });

  test('deploys after skipping a cancelled cleanup check without restarting it', async () => {
    const world = processWorld();
    const config = VERIFY_ONLY + '\n' + DEPLOY_ONLY;
    const rig = cleanupRig({
      store: seedStore(),
      config,
      world,
      repo: tmp_state
    });
    world.marker.current = { exit_code: 1, signal: null };
    await rig.env.actions.merge(BEAD);
    const raw = JSON.parse(fs.readFileSync(queueFilePath(WS), 'utf8'));
    const stop = raw.cleanup_failed[BEAD];
    stop.reason = 'repo_operation_cancelled';
    const operation = raw.repo_operations[stop.verify_operation_id];
    operation.state = 'cancelled';
    operation.cancellation_reason = 'user_request';
    delete operation.failure;
    fs.writeFileSync(queueFilePath(WS), JSON.stringify(raw));
    const store = createQueueStore();
    const next = cleanupRig({ store, config, world, repo: tmp_state });
    const pin = cleanupSkip(store.snapshot(WS), BEAD, tmp_state);
    if (!pin) {
      throw new Error('missing skip');
    }
    world.marker.current = { exit_code: 0, signal: null };

    await skipStoppedRun(next, store, pin.operation_id);

    expect(
      Object.values(store.snapshot(WS).repo_operations)
        .map((op) => op.kind)
        .sort()
    ).toEqual(['deploy', 'verify']);
    expect(
      store.snapshot(WS).repo_operations[pin.operation_id].pr_skips?.[BEAD]
        ?.stage
    ).toBe('post_merge');
  });

  async function queuedFailedCandidate() {
    const world = processWorld();
    const store = seedStore();
    const config = VERIFY_ONLY;
    const rig = cleanupRig({ store, config, world, repo: tmp_state });
    const pr = prOf({ head_sha: PR_HEAD });
    world.marker.current = { exit_code: 1, signal: null };
    const env = makeActions({
      ...ON_BASE,
      store,
      repo: tmp_state,
      repoOperations: rig.coordinator,
      details: [pr]
    });
    const failed = await env.actions.merge(BEAD);
    expect(failed.action).toBe('verify_blocked');
    const queue = store.snapshot(WS);
    const operation_id = Object.keys(queue.repo_operations)[0];
    const runs = world.start.mock.calls.length;
    store.forceDirectMerge(WS, {
      bead_id: BEAD,
      pr_url: pr.url,
      pr_number: 304,
      target_base: 'main',
      head_sha: PR_HEAD
    });
    const restored = createQueueStore();
    const restarted = cleanupRig({
      store: restored,
      config,
      world,
      repo: tmp_state
    });
    return {
      restored,
      world,
      runs,
      operation_id,
      pr,
      options: {
        ...ON_BASE,
        store: restored,
        repo: tmp_state,
        repoOperations: restarted.coordinator,
        details: [pr]
      }
    };
  }

  test.each(['moved_head', 'moved_pr', 'conflict', 'closed', 'base'])(
    'rejects a changed direct target (%s)',
    async (reason) => {
      const { options, pr, world, runs } = await queuedFailedCandidate();
      const detail =
        reason === 'moved_head'
          ? { head_sha: PREVIOUS }
          : reason === 'moved_pr'
            ? { url: 'https://github.com/o/other/pull/304' }
            : reason === 'conflict'
              ? { mergeable: 'CONFLICTING' }
              : reason === 'closed'
                ? { state: 'CLOSED' }
                : { base_ref: 'other' };
      const current = makeActions({
        ...options,
        details: [prOf({ ...pr, ...detail })]
      });

      await current.actions.merge(BEAD);

      expect(current.gh.mergeSquash).not.toHaveBeenCalled();
      expect(world.start).toHaveBeenCalledTimes(runs);
    }
  );

  test('observes an uncertain direct merge across restart without issuing it again', async () => {
    const { options } = await queuedFailedCandidate();
    const first = makeActions(options);
    first.gh.mergeSquash.mockResolvedValueOnce(
      /** @type {any} */ ({
        state: 'error',
        reason: 'gh_failed',
        failure_class: 'network'
      })
    );

    const result = await first.actions.merge(BEAD);
    const next = makeActions({ ...options, store: createQueueStore() });
    await next.actions.merge(BEAD);

    expect(result.action).toBe('merge_unconfirmed');
    expect(first.gh.mergeSquash).toHaveBeenCalledTimes(1);
    expect(next.gh.mergeSquash).not.toHaveBeenCalled();
  });

  test('starts the post-merge successor when the poller observes an uncertain direct merge first', async () => {
    const { options, restored, world, runs, operation_id, pr } =
      await queuedFailedCandidate();
    const first = makeActions(options);
    first.gh.mergeSquash.mockResolvedValueOnce(
      /** @type {any} */ ({
        state: 'error',
        reason: 'gh_failed',
        failure_class: 'network'
      })
    );
    await first.actions.merge(BEAD);
    world.marker.current = { exit_code: 0, signal: null };
    const merged = prOf({ ...pr, state: 'MERGED', merged_sha: MERGED });
    const observer = makeActions({
      ...options,
      bdMetadata: { route: 'spec_backed' },
      details: [merged]
    });

    await observer.actions.cleanupObservedMerge(BEAD, MERGED, {
      pr_url: pr.url,
      head_ref: pr.head_ref
    });

    expect(restored.snapshot(WS).direct_merges?.[BEAD]).toMatchObject({
      state: 'merged',
      merge_sha: MERGED
    });
    expect(world.start).toHaveBeenCalledTimes(runs + 1);
    expect(Object.values(restored.snapshot(WS).repo_operations)).toContainEqual(
      expect.objectContaining({
        retry_of: operation_id,
        verify_stage: 'post_merge'
      })
    );
  });

  test.each(['base_behind', 'conflict'])(
    'records GitHub rejection %s against the selected commit',
    async (reason) => {
      const { options, restored } = await queuedFailedCandidate();
      const env = makeActions(options);
      env.gh.mergeSquash.mockResolvedValueOnce(
        /** @type {any} */ ({ state: 'error', reason })
      );

      await env.actions.merge(BEAD);

      expect(restored.snapshot(WS).direct_merges?.[BEAD]).toMatchObject({
        head_sha: PR_HEAD,
        state: reason
      });
    }
  );

  test('pins a BEHIND direct merge and starts one post-merge successor to the failed candidate', async () => {
    const { options, restored, world, runs, operation_id, pr } =
      await queuedFailedCandidate();
    world.marker.current = { exit_code: 0, signal: null };
    const current = makeActions({
      ...options,
      bdMetadata: { route: 'spec_backed' },
      details: [prOf({ ...pr, merge_state_status: 'BEHIND' })],
      afterMerge: {
        state: 'ok',
        data: prOf({ ...pr, state: 'MERGED', merged_sha: MERGED })
      }
    });

    await current.actions.merge(BEAD);

    expect(current.gh.mergeSquash).toHaveBeenCalledWith(
      tmp_state,
      304,
      PR_HEAD
    );
    expect(current.gh.mergeSquash).toHaveBeenCalledTimes(1);
    expect(world.start).toHaveBeenCalledTimes(runs + 1);
    expect(Object.values(restored.snapshot(WS).repo_operations)).toContainEqual(
      expect.objectContaining({
        retry_of: operation_id,
        verify_stage: 'post_merge'
      })
    );
  });

  test('keeps a shared failed deployment available to the other PR only', async () => {
    const world = processWorld();
    const store = seedStore();
    const rig = cleanupRig({ store, config: DEPLOY_ONLY, world });
    world.marker.current = { exit_code: 1, signal: null };
    await rig.env.actions.merge(BEAD);
    const q = structuredClone(store.snapshot(WS));
    const pin = cleanupSkip(q, BEAD, REPO);
    if (!pin) {
      throw new Error('missing failed deploy');
    }
    const op = q.repo_operations[pin.operation_id];
    const other = 'UI-2';
    op.subjects.push({ bead_id: other, merged_sha: PREVIOUS });
    q.pr_wait.push({
      ...q.pr_wait[0],
      bead_id: other,
      merge_sha: PREVIOUS,
      pr_url: 'https://github.com/o/r/pull/305'
    });
    q.cleanup_failed[other] = { ...q.cleanup_failed[BEAD] };
    op.pr_skips = { [BEAD]: { ...pin, at: 1 } };

    const next = cleanupSkip(q, other, REPO);

    expect(next).toMatchObject({
      bead_id: other,
      merge_sha: PREVIOUS,
      operation_id: pin.operation_id
    });
    expect(cleanupSkip(q, BEAD, REPO)).toBeNull();
  });

  test.each([
    'running',
    'uncertain',
    'later_retry',
    'new_target',
    'conflicting_stop'
  ])('withholds a skip for %s evidence', async (reason) => {
    const world = processWorld();
    const store = seedStore();
    const rig = cleanupRig({ store, config: DEPLOY_ONLY, world });
    world.marker.current = { exit_code: 1, signal: null };
    await rig.env.actions.merge(BEAD);
    const q = structuredClone(store.snapshot(WS));
    const id = q.cleanup_failed[BEAD].deploy_operation_id;
    if (!id) {
      throw new Error('missing failed deploy');
    }
    const op = q.repo_operations[id];
    if (reason === 'running') {
      op.state = 'running';
    }
    if (reason === 'uncertain') {
      op.execution_hold = 'deployment_unconfirmed';
    }
    if (reason === 'later_retry') {
      q.repo_operations.next = { ...op, retry_of: id };
    }
    if (reason === 'new_target') {
      q.pr_wait[0].cleanup_target_sha = PREVIOUS;
    }
    if (reason === 'conflicting_stop') {
      q.cleanup_failed[BEAD].verify_operation_id = 'another';
    }

    const pin = cleanupSkip(q, BEAD, REPO);

    expect(pin).toBeNull();
  });

  test('resumes only cleanup when a newer deployment already succeeded', async () => {
    const world = processWorld();
    const store = seedStore();
    const rig = cleanupRig({ store, config: DEPLOY_ONLY, world });
    world.marker.current = { exit_code: 75, signal: null };
    await rig.env.actions.merge(BEAD);
    const operation_id = String(
      store.snapshot(WS).cleanup_failed[BEAD].deploy_operation_id
    );
    world.marker.current = { exit_code: 0, signal: null };
    await rig.coordinator.ensureDeploy({
      target_base: 'main',
      target_sha: BASE_SHA,
      subjects: [{ bead_id: BEAD, merged_sha: MERGED }],
      retry_authorized: true
    });
    await rig.coordinator.reconcile(WS);

    const result = await rig.env.actions.retryCleanup(BEAD);

    expect(result.ok).toBe(true);
    expect(store.snapshot(WS).done).toContainEqual(
      expect.objectContaining({ bead_id: BEAD })
    );
    expect(world.start).toHaveBeenCalledTimes(2);
    expect(store.snapshot(WS).repo_operations[operation_id].state).toBe(
      'failed'
    );
  });

  test('reruns the failed deploy once on a human retry and closes the bead', async () => {
    const { world, store, rig } = await deployFailedRow();
    world.marker.current = { exit_code: 0, signal: null };

    const result = await rig.env.actions.retryCleanup(BEAD);

    expect(result).toMatchObject({ ok: true, step: null });
    expect(world.start).toHaveBeenCalledTimes(2);
    expect(store.snapshot(WS).done).toContainEqual(
      expect.objectContaining({ bead_id: BEAD })
    );
  });

  test('reruns the failed deploy once when two retries meet on the row', async () => {
    const { world, rig } = await deployFailedRow();
    world.marker.current = { exit_code: 0, signal: null };

    const [first, duplicate] = await Promise.all([
      rig.env.actions.retryCleanup(BEAD),
      rig.env.actions.retryCleanup(BEAD)
    ]);

    expect(first.ok).toBe(true);
    expect(duplicate.reason).toBe('action_in_flight');
    expect(world.start).toHaveBeenCalledTimes(2);
  });

  test('clears the cleanup failure and keeps the cursor at repo_operations once the retry is prerecorded', async () => {
    const { store, rig } = await deployFailedRow();

    await rig.env.actions.retryCleanup(BEAD);

    const queue = store.snapshot(WS);
    expect(queue.cleanup_failed[BEAD]).toBeUndefined();
    expect(queue.pr_wait[0]).toMatchObject({
      bead_id: BEAD,
      cleanup_cursor: 'repo_operations'
    });
  });

  test('drops the stop record before the retry deploy run is spawned', async () => {
    const { world, store, rig } = await deployFailedRow();
    /** @type {unknown} */
    let stop_at_spawn = 'not spawned';
    world.start.mockImplementation(() => {
      stop_at_spawn = store.snapshot(WS).cleanup_failed[BEAD] ?? null;
      return {
        ok: true,
        process_identity: { pid: 1, pgid: 1, started_at: 1 },
        log_path: path.join(tmp_state, 'operation.log')
      };
    });

    await rig.env.actions.retryCleanup(BEAD);

    expect(stop_at_spawn).toBeNull();
  });

  test('drops the stop record before the retry verify run is spawned', async () => {
    const world = processWorld();
    const store = seedStore({
      cleanup_failed: {
        [BEAD]: { step: 'repo_operations', reason: 'script_failed' }
      }
    });
    const rig = cleanupRig({
      store,
      config: VERIFY_ONLY,
      world,
      repo: tmp_state
    });
    rig.env.observations.record(WS, BEAD, {
      error: null,
      pr: prOf({ state: 'MERGED', merged_sha: MERGED, head_sha: PR_HEAD })
    });
    world.start.mockReturnValueOnce(
      /** @type {any} */ ({ ok: false, code: 'repo_operation_spawn_failed' })
    );
    await rig.env.actions.retryCleanup(BEAD);
    /** @type {unknown} */
    let stop_at_spawn = 'not spawned';
    world.start.mockImplementation(() => {
      stop_at_spawn = store.snapshot(WS).cleanup_failed[BEAD] ?? null;
      return {
        ok: true,
        process_identity: { pid: 1, pgid: 1, started_at: 1 },
        log_path: path.join(tmp_state, 'operation.log')
      };
    });
    world.marker.current = { exit_code: 0, signal: null };

    await rig.env.actions.retryCleanup(BEAD);

    expect(stop_at_spawn).toBeNull();
  });

  test('waits on the running retry after a restart instead of recording the old failure', async () => {
    const { world, rig } = await deployFailedRow();
    await rig.env.actions.retryCleanup(BEAD);
    const restarted_store = createQueueStore();
    const restarted = cleanupRig({
      store: restarted_store,
      config: DEPLOY_ONLY,
      world
    });
    world.marker.current = { exit_code: 0, signal: null };

    await restarted.env.actions.resumeRepoOperations();

    const queue = restarted_store.snapshot(WS);
    expect(queue.cleanup_failed[BEAD]).toBeUndefined();
    expect(queue.done).toContainEqual(
      expect.objectContaining({ bead_id: BEAD })
    );
  });

  test('reruns a failed post-merge verify with its stored PR head after a restart and closes the bead', async () => {
    const world = processWorld();
    const store = seedStore({
      cleanup_failed: {
        [BEAD]: { step: 'repo_operations', reason: 'script_failed' }
      }
    });
    const first = cleanupRig({
      store,
      config: VERIFY_ONLY,
      world,
      repo: tmp_state
    });
    first.env.observations.record(WS, BEAD, {
      error: null,
      pr: prOf({ state: 'MERGED', merged_sha: MERGED, head_sha: PR_HEAD })
    });
    world.start.mockReturnValueOnce(
      /** @type {any} */ ({ ok: false, code: 'repo_operation_spawn_failed' })
    );
    await first.env.actions.retryCleanup(BEAD);
    const restarted_store = createQueueStore();
    const restarted = cleanupRig({
      store: restarted_store,
      config: VERIFY_ONLY,
      world,
      repo: tmp_state
    });
    world.marker.current = { exit_code: 0, signal: null };

    const result = await restarted.env.actions.retryCleanup(BEAD);

    expect(result).toMatchObject({ ok: true, step: null });
    expect(world.start).toHaveBeenCalledTimes(2);
    expect(restarted_store.snapshot(WS).done).toContainEqual(
      expect.objectContaining({ bead_id: BEAD })
    );
  });

  test('waits on a running verify retry after a restart and then goes on to the deploy step', async () => {
    const world = processWorld();
    const store = seedStore({
      cleanup_failed: {
        [BEAD]: { step: 'repo_operations', reason: 'script_failed' }
      }
    });
    const first = cleanupRig({
      store,
      config: VERIFY_ONLY,
      world,
      repo: tmp_state
    });
    first.env.observations.record(WS, BEAD, {
      error: null,
      pr: prOf({ state: 'MERGED', merged_sha: MERGED, head_sha: PR_HEAD })
    });
    world.start.mockReturnValueOnce(
      /** @type {any} */ ({ ok: false, code: 'repo_operation_spawn_failed' })
    );
    await first.env.actions.retryCleanup(BEAD);
    // The retry recorded its verify run and the server died before it ended.
    const retry = await first.coordinator.ensureVerify({
      repo: tmp_state,
      origin: 'origin',
      target_base: 'main',
      base_sha: 'a'.repeat(40),
      head_sha: PR_HEAD,
      final_sha: MERGED,
      bead_id: BEAD,
      pr_number: 304,
      script_path: 'repo-ops/script/verify',
      retry_chain: true,
      retry_authorized: true,
      on_retry_recorded: () => store.clearCleanupFailure(WS, BEAD)
    });
    const restarted_store = createQueueStore();
    const restarted = cleanupRig({
      store: restarted_store,
      config: VERIFY_ONLY,
      world,
      repo: tmp_state,
      // The base fetch is down for as long as that verify has not settled:
      // replaying the cleanup in front of it would stop the row.
      gitResult: (args) =>
        args[0] === 'fetch' &&
        restarted_store.snapshot(WS).repo_operations[String(retry.operation_id)]
          ?.state !== 'succeeded'
          ? 1
          : null
    });
    world.marker.current = { exit_code: 0, signal: null };

    await restarted.env.actions.resumeRepoOperations();

    const queue = restarted_store.snapshot(WS);
    expect(queue.cleanup_failed[BEAD]).toBeUndefined();
    expect(queue.done).toContainEqual(
      expect.objectContaining({ bead_id: BEAD })
    );
    expect(restarted.materialize).not.toHaveBeenCalled();
    expect(world.start).toHaveBeenCalledTimes(2);
  });

  test.each([
    ['boot resume', 'resume'],
    ['the first cleanup run', 'merge']
  ])('passes no retry authority from %s', async (_name, entry) => {
    const operations = {
      hasConfig: vi.fn(async () => ({
        ok: true,
        present: true,
        verify_script_path: null
      })),
      ensureVerify: vi.fn(async () => ({ ok: true, inert: true })),
      ensureDeploy: vi.fn(async () => ({ ok: true, inert: true })),
      waitForTerminal: vi.fn(),
      waitForDeployTerminal: vi.fn(async () => ({ state: 'succeeded' })),
      verifyReceipt: vi.fn(),
      findExactDeployOperation: vi.fn(async () => null),
      deploymentEvidence: vi.fn(async () => ({ state: 'succeeded' }))
    };
    const env = makeActions({
      ...ON_BASE,
      repoOperations: operations,
      details: [prOf({ head_sha: 'a'.repeat(40) })]
    });
    if (entry === 'resume') {
      env.store.setCleanupCursor(WS, {
        bead_id: BEAD,
        cursor: 'base_containment',
        merge_sha: MERGED,
        head_ref: BEAD,
        pr_url: 'https://github.com/o/r/pull/304'
      });
      env.store.setCleanupCursor(WS, {
        bead_id: BEAD,
        cursor: 'repo_operations'
      });
    }

    if (entry === 'resume') {
      await env.actions.resumeRepoOperations();
    } else {
      await env.actions.merge(BEAD);
    }

    expect(operations.ensureDeploy).toHaveBeenCalledOnce();
    expect(operations.ensureDeploy.mock.calls[0]).not.toContainEqual(
      expect.objectContaining({ retry_authorized: true })
    );
  });
});

describe('worker/pr-actions — deploy condition wait recheck (dotfiles-rnyd9)', () => {
  const POLICY = {
    failure_code: 'condition_wait',
    interval_ms: 1_000,
    deadline_ms: 10_000
  };
  const MERGED = 'c'.repeat(40);
  const MOVED_BASE = '9'.repeat(40);

  /**
   * One settled `condition_wait` deploy of the row's Bead.
   *
   * @param {any} store
   * @param {number} finished_at
   */
  function seedConditionWait(store, finished_at) {
    store.ensureRepoOperation(WS, {
      operation_id: 'wait-head',
      repo_id: REPO,
      kind: 'deploy',
      subjects: [{ bead_id: BEAD, merged_sha: MERGED }],
      effective_base_sha: BASE_SHA,
      target_base: 'main',
      script_mode: '100755',
      script_blob_sha: 'd'.repeat(40),
      target_sha: BASE_SHA
    });
    const operation = store.snapshot(WS).repo_operations['wait-head'];
    store.settleRepoOperation(WS, {
      operation_id: 'wait-head',
      attempt_id: operation.attempt_id,
      exit_code: 75,
      signal: null,
      finished_at,
      conversation_target: true,
      failure: {
        code: 'condition_wait',
        fingerprint: 'f',
        detail: '',
        interrupted: false,
        summary: 'live checkout has uncommitted edits'
      }
    });
  }

  /**
   * A row stopped at the deploy step on a condition wait, over a fake
   * coordinator whose deploy settles on `evidence`.
   *
   * `intent` stands a completion intent on the row in every snapshot the
   * actions read.
   *
   * `base_moved` makes the fetched base tip a newer SHA than the waiting
   * tip's target.
   *
   * @param {{ finished_at: number, evidence?: any, now?: number, intent?: Record<string, any>, base_moved?: boolean }} input
   */
  function waitRow(input) {
    const seeded = seedStore({
      cleanup_failed: {
        [BEAD]: { step: 'repo_operations', reason: 'condition_wait' }
      }
    });
    const store = input.intent
      ? Object.assign(Object.create(seeded), {
          snapshot: (/** @type {string} */ workspace) => ({
            ...seeded.snapshot(workspace),
            completion_intents: { [BEAD]: input.intent }
          })
        })
      : seeded;
    store.setCleanupCursor(WS, {
      bead_id: BEAD,
      cursor: 'repo_operations',
      merge_sha: MERGED,
      head_ref: BEAD,
      pr_url: 'https://github.com/o/r/pull/304'
    });
    seedConditionWait(store, input.finished_at);
    const operations = {
      hasConfig: vi.fn(async () => ({
        ok: true,
        present: true,
        verify_script_path: null
      })),
      ensureVerify: vi.fn(async () => ({ ok: true, inert: true })),
      ensureDeploy: vi.fn(async (/** @type {any} */ subject) => {
        subject.on_retry_recorded?.();
        return { ok: true, operation_id: 'wait-next', timeout_ms: 1000 };
      }),
      waitForTerminal: vi.fn(),
      waitForDeployTerminal: vi.fn(
        async () => input.evidence ?? { state: 'succeeded' }
      ),
      verifyReceipt: vi.fn(),
      findExactDeployOperation: vi.fn(async () => null),
      deploymentEvidence: vi.fn(async () => ({ state: 'succeeded' }))
    };
    const env = makeActions({
      ...ON_BASE,
      store,
      repoOperations: operations,
      details: [prOf({ state: 'MERGED', merged_sha: MERGED })],
      now: () => input.now ?? 1_000,
      conditionWaitPolicy: () => POLICY,
      ...(input.base_moved
        ? {
            gitStdout: (/** @type {string[]} */ args) =>
              args[0] === 'rev-parse' && args[1] === 'origin/main'
                ? `${MOVED_BASE}\n`
                : undefined
          }
        : {})
    });
    const recheck = () =>
      Promise.all(
        env.scheduler.condition_listeners.map((listener) => listener(WS))
      );
    return { ...env, operations, recheck };
  }

  test('registers its row scan on the scheduler pass', () => {
    const env = waitRow({ finished_at: 0 });

    expect(env.scheduler.condition_listeners).toHaveLength(1);
  });

  test('replays the cleanup without person authority once the recheck time came', async () => {
    const env = waitRow({ finished_at: 0 });

    await env.recheck();

    expect(env.operations.ensureDeploy).toHaveBeenCalledOnce();
    expect(env.operations.ensureDeploy.mock.calls[0][0]).not.toHaveProperty(
      'retry_authorized'
    );
  });

  test('deploys the waiting tip target when the base moved during the wait', async () => {
    const env = waitRow({ finished_at: 0, base_moved: true });

    await env.recheck();

    expect(env.operations.ensureDeploy.mock.calls[0][0]).toMatchObject({
      target_sha: BASE_SHA
    });
  });

  test('deploys the waiting tip target on the completion intent replay after the base moved', async () => {
    const env = waitRow({
      finished_at: 0,
      base_moved: true,
      intent: {
        phase: 'cleaning',
        subject: { role: 'root' },
        active_op: { kind: 'retry_cleanup' }
      }
    });

    await env.actions.resumeCompletionCleanup(BEAD);

    expect(env.operations.ensureDeploy.mock.calls[0][0]).toMatchObject({
      target_sha: BASE_SHA
    });
  });

  test('deploys the moved base for a person retry', async () => {
    const env = waitRow({ finished_at: 0, base_moved: true });

    await env.actions.retryCleanup(BEAD);

    expect(env.operations.ensureDeploy.mock.calls[0][0]).toMatchObject({
      retry_authorized: true,
      target_sha: MOVED_BASE
    });
  });

  describe('자동 진행 rerun pin (UI-19sj)', () => {
    test('hands the pinned target to the deploy step', async () => {
      const env = waitRow({ finished_at: 0 });

      await env.actions.retryCleanup(BEAD, { expected_target_sha: BASE_SHA });

      expect(env.operations.ensureDeploy.mock.calls[0][0]).toMatchObject({
        expected_target_sha: BASE_SHA
      });
    });

    test('stops without a new failure when the synced tip moved', async () => {
      const env = waitRow({ finished_at: 0, base_moved: true });

      const result = await env.actions.retryCleanup(BEAD, {
        expected_target_sha: BASE_SHA
      });

      expect(result).toMatchObject({
        ok: false,
        step: 'repo_operations',
        reason: 'target_moved'
      });
      expect(env.operations.ensureDeploy).not.toHaveBeenCalled();
      expect(env.store.snapshot(WS).cleanup_failed[BEAD]).toMatchObject({
        reason: 'condition_wait'
      });
    });

    test('stops without a new failure when the coordinator refuses the launch', async () => {
      const env = waitRow({ finished_at: 0 });
      env.operations.ensureDeploy.mockResolvedValueOnce(
        /** @type {any} */ ({ ok: false, code: 'repo_operation_busy' })
      );

      const result = await env.actions.retryCleanup(BEAD, {
        expected_target_sha: BASE_SHA
      });

      expect(result).toMatchObject({
        ok: false,
        step: 'repo_operations',
        reason: 'repo_operation_busy'
      });
      expect(env.store.snapshot(WS).cleanup_failed[BEAD]).toMatchObject({
        reason: 'condition_wait'
      });
    });
  });

  test('deploys the moved base on an automatic replay past the chain deadline', async () => {
    const env = waitRow({
      finished_at: 0,
      base_moved: true,
      now: 20_000,
      intent: {
        phase: 'cleaning',
        subject: { role: 'root' },
        active_op: { kind: 'retry_cleanup' }
      }
    });

    await env.actions.resumeCompletionCleanup(BEAD);

    expect(env.operations.ensureDeploy.mock.calls[0][0]).toMatchObject({
      target_sha: MOVED_BASE
    });
  });

  test('closes the Bead after the recheck deploy succeeds', async () => {
    const env = waitRow({ finished_at: 0 });

    await env.recheck();

    expect(env.store.snapshot(WS).done).toContainEqual(
      expect.objectContaining({ bead_id: BEAD })
    );
  });

  test('leaves the row alone before the recheck time', async () => {
    const env = waitRow({ finished_at: 500 });

    await env.recheck();

    expect(env.operations.ensureDeploy).not.toHaveBeenCalled();
  });

  test('leaves a row its completion intent drives to that lane', async () => {
    const env = waitRow({ finished_at: 0, intent: { phase: 'cleaning' } });

    await env.recheck();

    expect(env.operations.ensureDeploy).not.toHaveBeenCalled();
  });

  test('ignores the pass of another workspace', async () => {
    const env = waitRow({ finished_at: 0 });

    await env.scheduler.condition_listeners[0]('/tmp/other-workspace');

    expect(env.operations.ensureDeploy).not.toHaveBeenCalled();
  });

  test('keeps a repeated condition-wait stop unannounced inside the deadline', async () => {
    const env = waitRow({
      finished_at: 0,
      evidence: { state: 'failed', code: 'condition_wait' }
    });

    await env.recheck();

    expect(env.store.snapshot(WS).cleanup_failed[BEAD]).toMatchObject({
      step: 'repo_operations',
      reason: 'condition_wait'
    });
    expect(env.notify.needsHuman).not.toHaveBeenCalled();
  });

  test('announces the deadline once instead of rechecking', async () => {
    const env = waitRow({ finished_at: 0, now: 20_000 });

    await env.recheck();
    await env.recheck();

    expect(env.operations.ensureDeploy).not.toHaveBeenCalled();
    expect(env.notify.needsHuman).toHaveBeenCalledOnce();
  });
});

describe('worker/pr-actions — GitHub failures at merge time (UI-aui8 §3.2, §3.6)', () => {
  const BASE_OK = {
    ok: /** @type {const} */ (true),
    base: 'main',
    declared: false,
    remote: 'origin',
    remote_ref: 'refs/remotes/origin/main',
    base_oid: 'a'.repeat(40),
    local_only: false
  };

  /**
   * A base fetch that failed with the given GitHub class.
   *
   * @param {string} failure_class
   */
  function baseDown(failure_class) {
    return {
      ok: /** @type {const} */ (false),
      step: 'fetch',
      base: 'main',
      detail: 'remote:origin;attempts:3;exit:128;category:network',
      failure_class
    };
  }

  /**
   * A base resolver answering the given results in order, the last repeated.
   *
   * @param {...any} results
   */
  function baseReads(...results) {
    let i = 0;
    return async () => results[Math.min(i++, results.length - 1)];
  }

  /**
   * A failed `gh` read of the given class.
   *
   * @param {string} failure_class
   */
  function ghDown(failure_class) {
    return { state: 'error', reason: 'gh_failed', failure_class };
  }

  test('refuses with the connection wait at gate_read when the first PR read fails with network', async () => {
    const h = makeActions({ details: [ghDown('network')] });

    const r = await h.actions.merge(BEAD);

    expect(r).toMatchObject({
      ok: false,
      action: 'refused',
      reason: 'github_unreachable',
      failure_class: 'network',
      wait_point: 'gate_read'
    });
    expect(r.head_unread).toBeUndefined();
  });

  test('carries the GitHub class when the conflict dispatch re-probe cannot reach GitHub', async () => {
    const h = makeActions({ details: [ghDown('rate_limit')] });

    const r = await h.actions.dispatchConflict(BEAD, {
      head_sha: 'sha-aaa',
      base_ref: 'main'
    });

    expect(r).toMatchObject({
      ok: false,
      action: 'refused',
      reason: 'github_unreachable',
      failure_class: 'rate_limit'
    });
    expect(h.scheduler.resolveConflict).not.toHaveBeenCalled();
  });

  test('consumes the caller resolution before the resolver starts', async () => {
    const h = makeActions({
      details: [prOf({ mergeable: 'CONFLICTING', merge_state_status: 'DIRTY' })]
    });
    const decided = vi.fn(() => true);

    await h.actions.dispatchConflict(
      BEAD,
      { head_sha: 'sha-aaa', base_ref: 'main' },
      null,
      undefined,
      decided
    );

    expect(decided).toHaveBeenCalledTimes(1);
    expect(h.scheduler.resolveConflict).toHaveBeenCalledTimes(1);
    expect(decided.mock.invocationCallOrder[0]).toBeLessThan(
      h.scheduler.resolveConflict.mock.invocationCallOrder[0]
    );
  });

  test('starts no resolver when the caller resolution cannot be consumed', async () => {
    const h = makeActions({
      details: [prOf({ mergeable: 'CONFLICTING', merge_state_status: 'DIRTY' })]
    });

    const r = await h.actions.dispatchConflict(
      BEAD,
      { head_sha: 'sha-aaa', base_ref: 'main' },
      null,
      undefined,
      () => false
    );

    expect(r).toMatchObject({ ok: false, action: 'refused' });
    expect(h.scheduler.resolveConflict).not.toHaveBeenCalled();
  });

  test('refuses with the connection wait when the UNKNOWN re-query fails with rate_limit', async () => {
    const h = makeActions({
      details: [prOf({ mergeable: 'UNKNOWN' }), ghDown('rate_limit')]
    });

    const r = await h.actions.merge(BEAD);

    expect(r).toMatchObject({
      reason: 'github_unreachable',
      failure_class: 'rate_limit',
      wait_point: 'gate_read'
    });
  });

  test('keeps the first-read head and base when the UNKNOWN re-query fails with network', async () => {
    const h = makeActions({
      details: [prOf({ mergeable: 'UNKNOWN' }), ghDown('network')]
    });

    const probe = await h.actions.probeMergeability(BEAD);

    expect(probe).toMatchObject({
      reason: 'github_unreachable',
      head_sha: 'sha-aaa',
      base_ref: 'main'
    });
    expect(probe.head_unread).toBeUndefined();
  });

  test('names the class of an UNKNOWN re-query that fails with auth', async () => {
    const h = makeActions({
      details: [prOf({ mergeable: 'UNKNOWN' }), ghDown('auth')]
    });

    const r = await h.actions.merge(BEAD);

    expect(r).toMatchObject({
      ok: false,
      reason: 'gh_failed:auth',
      failure_class: 'auth',
      head_sha: 'sha-aaa'
    });
    expect(r.head_unread).toBeUndefined();
  });

  test('classifies a missing gh binary on the gate read as unknown', async () => {
    const h = makeActions({
      details: [{ state: 'error', reason: 'gh_missing' }]
    });

    const r = await h.actions.merge(BEAD);

    expect(r).toMatchObject({
      reason: 'gh_missing',
      failure_class: 'unknown',
      head_unread: true
    });
  });

  test('refuses with the connection wait when the gate base fetch fails with network', async () => {
    const h = makeActions({ resolveBase: baseReads(baseDown('network')) });

    const r = await h.actions.merge(BEAD);

    expect(r).toMatchObject({
      reason: 'github_unreachable',
      failure_class: 'network',
      wait_point: 'gate_read'
    });
    expect(h.gh.mergeSquash).not.toHaveBeenCalled();
  });

  test('names the auth class and the unread head when the first PR read fails with auth', async () => {
    const h = makeActions({ details: [ghDown('auth')] });

    const r = await h.actions.merge(BEAD);

    expect(r).toMatchObject({
      ok: false,
      reason: 'gh_failed:auth',
      failure_class: 'auth',
      head_unread: true
    });
    expect(r.wait_point).toBeUndefined();
  });

  test('reports the connection wait from the mergeability probe when the PR read fails with rate_limit', async () => {
    const h = makeActions({ details: [ghDown('rate_limit')] });

    const probe = await h.actions.probeMergeability(BEAD);

    expect(probe).toMatchObject({
      ok: false,
      kind: 'blocked',
      reason: 'github_unreachable',
      failure_class: 'rate_limit',
      wait_point: 'gate_read'
    });
  });

  /**
   * A worker attempt that recorded no `target_base`, so the base gate reads
   * the declaration with one more base fetch after the gate's own.
   */
  function declarationStore() {
    const store = createQueueStore();
    store.appendAttempt(WS, {
      expected_revision: store.snapshot(WS).revision,
      attempt: { attempt_id: 'a1', bead_id: BEAD }
    });
    store.updateAttempt(WS, {
      attempt_id: 'a1',
      patch: {
        repo: REPO,
        session_id: 'sess-1',
        finished_at: 10,
        verify_result: /** @type {any} */ ({
          ok: true,
          pr_url: 'https://github.com/o/r/pull/304',
          pr_number: 304
        })
      }
    });
    store.moveToPrWait(WS, {
      bead_id: BEAD,
      attempt_id: 'a1',
      patch: { status: 'done' }
    });
    return store;
  }

  test('refuses with the connection wait when the expected-base fetch after the gate read fails with network', async () => {
    const h = makeActions({
      store: declarationStore(),
      resolveBase: baseReads(BASE_OK, baseDown('network'))
    });

    const r = await h.actions.merge(BEAD);

    expect(r).toMatchObject({
      ok: false,
      reason: 'github_unreachable',
      failure_class: 'network',
      wait_point: 'gate_read',
      head_sha: 'sha-aaa'
    });
  });

  test('holds a MERGED PR for the connection when the expected-base fetch fails with rate_limit', async () => {
    const h = makeActions({
      store: declarationStore(),
      details: [prOf({ state: 'MERGED', merged_sha: 'c'.repeat(40) })],
      resolveBase: baseReads(baseDown('rate_limit'))
    });

    const r = await h.actions.merge(BEAD);

    expect(r).toMatchObject({
      reason: 'github_unreachable',
      failure_class: 'rate_limit',
      head_sha: 'sha-aaa'
    });
  });

  test('reports the connection wait from the mergeability probe when the expected-base fetch fails with network', async () => {
    const h = makeActions({
      store: declarationStore(),
      resolveBase: baseReads(BASE_OK, baseDown('network'))
    });

    const probe = await h.actions.probeMergeability(BEAD);

    expect(probe).toMatchObject({
      ok: false,
      kind: 'blocked',
      reason: 'github_unreachable',
      failure_class: 'network',
      head_sha: 'sha-aaa',
      base_ref: 'main'
    });
  });

  test('names the class of a permanent gate base fetch failure in the refusal', async () => {
    const h = makeActions({ resolveBase: baseReads(baseDown('auth')) });

    const r = await h.actions.merge(BEAD);

    expect(r).toMatchObject({
      ok: false,
      reason: 'base_unresolved:fetch:auth',
      failure_class: 'auth'
    });
  });

  test('names the class of a permanent expected-base fetch failure in the refusal', async () => {
    const h = makeActions({
      store: declarationStore(),
      resolveBase: baseReads(BASE_OK, baseDown('auth'))
    });

    const r = await h.actions.merge(BEAD);

    expect(r).toMatchObject({
      ok: false,
      reason: 'base_unresolved:fetch:auth',
      failure_class: 'auth',
      head_sha: 'sha-aaa'
    });
  });

  test('names the class of a permanent base update failure', async () => {
    const h = makeActions({ updateBranchResult: ghDown('auth') });

    const result = await h.actions.updateBase(BEAD);

    expect(result).toEqual({
      ok: false,
      reason: 'update_branch_failed:auth',
      result_head_sha: null,
      failure_class: 'auth'
    });
  });

  test('refuses with the connection wait at verify_recheck when the pre-merge PR re-read fails with network', async () => {
    const h = makeActions({ details: [prOf(), ghDown('network')] });

    const r = await h.actions.merge(BEAD);

    expect(r).toMatchObject({
      reason: 'github_unreachable',
      failure_class: 'network',
      wait_point: 'verify_recheck',
      head_sha: 'sha-aaa'
    });
    expect(h.gh.mergeSquash).not.toHaveBeenCalled();
  });

  test('refuses with the connection wait at verify_recheck when the pre-merge base re-read fails with network', async () => {
    const h = makeActions({
      resolveBase: baseReads(BASE_OK, baseDown('network'))
    });

    const r = await h.actions.merge(BEAD);

    expect(r).toMatchObject({
      reason: 'github_unreachable',
      wait_point: 'verify_recheck'
    });
    expect(h.gh.mergeSquash).not.toHaveBeenCalled();
  });

  test('holds for the connection when one re-read is transient and the other saw a moved head', async () => {
    const h = makeActions({
      details: [prOf(), prOf({ head_sha: 'sha-bbb' })],
      resolveBase: baseReads(BASE_OK, baseDown('rate_limit'))
    });

    const r = await h.actions.merge(BEAD);

    expect(r).toMatchObject({
      reason: 'github_unreachable',
      failure_class: 'rate_limit',
      wait_point: 'verify_recheck'
    });
  });

  test('names the permanent class when one re-read is permanent and the other transient', async () => {
    const h = makeActions({
      details: [prOf(), ghDown('auth')],
      resolveBase: baseReads(BASE_OK, baseDown('network'))
    });

    const r = await h.actions.merge(BEAD);

    expect(r).toMatchObject({
      reason: 'verify_candidate_unreadable:auth',
      failure_class: 'auth',
      head_sha: 'sha-aaa'
    });
    expect(r.wait_point).toBeUndefined();
  });

  test('refuses as verify_candidate_moved with the new head when the head moved before the merge command', async () => {
    const h = makeActions({ details: [prOf(), prOf({ head_sha: 'sha-bbb' })] });

    const r = await h.actions.merge(BEAD);

    expect(r).toMatchObject({
      reason: 'verify_candidate_moved',
      head_sha: 'sha-bbb'
    });
    expect(h.gh.mergeSquash).not.toHaveBeenCalled();
  });

  test('refuses as verify_candidate_moved when the base tip moved before the merge command', async () => {
    const h = makeActions({
      resolveBase: baseReads(BASE_OK, { ...BASE_OK, base_oid: 'e'.repeat(40) })
    });

    const r = await h.actions.merge(BEAD);

    expect(r).toMatchObject({
      reason: 'verify_candidate_moved',
      head_sha: 'sha-aaa'
    });
    expect(h.gh.mergeSquash).not.toHaveBeenCalled();
  });

  test('refuses as verify_candidate_moved when the PR base branch was renamed before the merge command', async () => {
    const h = makeActions({
      details: [prOf(), prOf({ base_ref: 'develop' })]
    });

    const r = await h.actions.merge(BEAD);

    expect(r.reason).toBe('verify_candidate_moved');
    expect(h.gh.mergeSquash).not.toHaveBeenCalled();
  });

  test('refuses with the connection wait at merge_command when the merge command fails with rate_limit', async () => {
    const h = makeActions();
    h.gh.mergeSquash.mockResolvedValueOnce(
      /** @type {any} */ (ghDown('rate_limit'))
    );

    const r = await h.actions.merge(BEAD);

    expect(r).toMatchObject({
      ok: false,
      reason: 'github_unreachable',
      failure_class: 'rate_limit',
      wait_point: 'merge_command',
      head_sha: 'sha-aaa'
    });
  });

  test('names the class in merge_failed when the merge command fails with unknown', async () => {
    const h = makeActions();
    h.gh.mergeSquash.mockResolvedValueOnce(
      /** @type {any} */ (ghDown('unknown'))
    );

    const r = await h.actions.merge(BEAD);

    expect(r).toMatchObject({
      reason: 'merge_failed:unknown',
      failure_class: 'unknown',
      head_sha: 'sha-aaa'
    });
  });

  test('cleans up without a second merge when the rejudge after a failed merge command sees MERGED', async () => {
    const h = makeActions({
      details: [
        prOf(),
        prOf(),
        prOf({ state: 'MERGED', merged_sha: 'c'.repeat(40) })
      ]
    });
    h.gh.mergeSquash.mockResolvedValueOnce(
      /** @type {any} */ (ghDown('network'))
    );
    await h.actions.merge(BEAD);

    const r = await h.actions.merge(BEAD);

    expect(r).toMatchObject({ ok: true, action: 'already_merged' });
    expect(h.gh.mergeSquash).toHaveBeenCalledOnce();
    expect(
      h.store.snapshot(WS).done.map((/** @type {any} */ e) => e.bead_id)
    ).toEqual([BEAD]);
  });

  test('reports a failed cleanup without retrying it when the rejudge passes retry_failed_cleanup false', async () => {
    const store = seedStore({
      cleanup_failed: { [BEAD]: { step: 'branch_cleanup', reason: 'boom' } }
    });
    const h = makeActions({
      store,
      details: [prOf({ state: 'MERGED', merged_sha: 'c'.repeat(40) })]
    });

    const r = await h.actions.merge(BEAD, { retry_failed_cleanup: false });

    expect(r).toMatchObject({
      ok: false,
      action: 'already_merged',
      reason: 'boom',
      cleanup_step: 'branch_cleanup'
    });
    expect(
      h.calls.filter((c) => !c.startsWith('gh:') && !c.startsWith('bd:read'))
    ).toEqual([]);
  });

  test('marks the reported cleanup failure as the earlier one when the rejudge does not rerun it', async () => {
    const store = seedStore({
      cleanup_failed: { [BEAD]: { step: 'branch_cleanup', reason: 'boom' } }
    });
    const h = makeActions({
      store,
      details: [prOf({ state: 'MERGED', merged_sha: 'c'.repeat(40) })]
    });

    const r = await h.actions.merge(BEAD, { retry_failed_cleanup: false });

    expect(r.prior_cleanup_failure).toBe(true);
  });

  test('answers unreachable when the containment fetch cannot reach GitHub', async () => {
    const h = makeActions();
    h.gitRun.mockImplementationOnce(async () => ({
      code: 128,
      stdout: '',
      stderr:
        'fatal: unable to access https://github.com/o/r/: Could not resolve host: github.com'
    }));

    const r = await h.actions.baseContained(BEAD, {
      base_ref: 'main',
      head_ref: BEAD,
      head_sha: 'a'.repeat(40)
    });

    expect(r).toBe('unreachable');
  });

  test('answers null when the containment fetch fails with auth', async () => {
    const h = makeActions();
    h.gitRun.mockImplementationOnce(async () => ({
      code: 128,
      stdout: '',
      stderr: 'git@github.com: Permission denied (publickey).'
    }));

    const r = await h.actions.baseContained(BEAD, {
      base_ref: 'main',
      head_ref: BEAD,
      head_sha: 'a'.repeat(40)
    });

    expect(r).toBeNull();
  });

  test('answers the connection wait when the completion gate PR read fails with network (§3.7)', async () => {
    const h = makeActions({ details: [ghDown('network')] });

    const r = await h.actions.completionGate(BEAD);

    expect(r).toEqual({
      ok: false,
      reason: 'github_unreachable',
      failure_class: 'network',
      wait_point: 'gate_read'
    });
  });

  test('answers the connection wait when the completion gate base pin fails with rate_limit (§3.7)', async () => {
    const h = makeActions({ resolveBase: baseReads(baseDown('rate_limit')) });

    const r = await h.actions.completionGate(BEAD);

    expect(r).toMatchObject({
      ok: false,
      reason: 'github_unreachable',
      failure_class: 'rate_limit',
      wait_point: 'gate_read'
    });
  });

  test('names the class of a completion gate PR read that fails with auth (§3.7)', async () => {
    const h = makeActions({ details: [ghDown('auth')] });

    const r = await h.actions.completionGate(BEAD);

    expect(r).toMatchObject({
      ok: false,
      reason: 'gh_failed:auth',
      failure_class: 'auth'
    });
  });
});

describe('merge queue — GitHub unreachable while merging (UI-aui8)', () => {
  const HEAD = 'a'.repeat(40);
  const OTHER = 'UI-2';

  /** A repo-ops coordinator whose `[verify]` is satisfied without a run. */
  function configuredOperations() {
    return {
      hasConfig: vi.fn(async () => ({
        ok: true,
        present: true,
        verify_script_path: VERIFY_SCRIPT_PATH
      })),
      ensureVerify: vi.fn(async () => ({ ok: true, inert: true })),
      ensureDeploy: vi.fn(async () => ({ ok: true, inert: true })),
      waitForTerminal: vi.fn(),
      waitForDeployTerminal: vi.fn(async () => ({ state: 'succeeded' })),
      verifyReceipt: vi.fn(),
      findExactDeployOperation: vi.fn(async () => null),
      deploymentEvidence: vi.fn(async () => ({ state: 'succeeded' }))
    };
  }

  /**
   * Put a second `pr_wait` bead behind the harness bead and queue both.
   *
   * @param {any} store
   */
  function queueBoth(store) {
    store.appendAttempt(WS, {
      expected_revision: store.snapshot(WS).revision,
      attempt: {
        attempt_id: 'a2',
        bead_id: OTHER,
        repo: REPO,
        target_base: 'main',
        base_oid: 'b'.repeat(40),
        runner: 'claude'
      }
    });
    store.moveToPrWait(WS, {
      bead_id: OTHER,
      attempt_id: 'a2',
      patch: { status: 'done' }
    });
    store.enqueueMerge(WS, {
      expected_revision: store.snapshot(WS).revision,
      entries: [{ bead_id: BEAD }, { bead_id: OTHER }]
    });
  }

  test('holds the item in its slot when the pre-merge PR re-read fails with network', async () => {
    const env = makeActions({
      repoOperations: configuredOperations(),
      details: [
        prOf({ head_sha: HEAD }),
        { state: 'error', reason: 'gh_failed', failure_class: 'network' }
      ]
    });
    queueBoth(env.store);
    const mergeOther = vi.fn(async (/** @type {string} */ bead_id) => {
      env.store.moveToDone(WS, { bead_id, attempt_id: 'a2' });
      return /** @type {const} */ ({
        ok: true,
        action: 'merged',
        reason: null
      });
    });
    const mq = createMergeQueue({
      workspace: WS,
      store: env.store,
      merge: (/** @type {string} */ id) =>
        id === BEAD ? env.actions.merge(id) : mergeOther(id),
      observePr: async () => ({ state: 'OPEN', error: null }),
      headSha: () => HEAD
    });

    await mq.kick();

    const after = env.store.snapshot(WS);
    expect(after.merge_queue.map((/** @type {any} */ e) => e.bead_id)).toEqual([
      BEAD
    ]);
    expect(after.merge_queue[0].hold).toMatchObject({
      reason: 'github_unreachable'
    });
    expect(after.auto_merge_skips[BEAD]).toBeUndefined();
    expect(mq.state().failures[BEAD]).toBeUndefined();
    expect(mergeOther).toHaveBeenCalledWith(OTHER);
    expect(env.gh.mergeSquash).not.toHaveBeenCalled();
  });
});

describe('[완료로 내리기] — a merged row ends on a person’s confirmation (UI-sdcc)', () => {
  const MERGED = 'c'.repeat(40);

  function makeSettle() {
    return makeActions({
      details: [prOf({ state: 'MERGED', merged_sha: MERGED })],
      gitStdout: (/** @type {string[]} */ args) =>
        args[0] === 'rev-parse' &&
        args[1] === 'refs/remotes/origin/main^{commit}'
          ? `${BASE_SHA}\n`
          : undefined
    });
  }

  test('fetches the base through an explicit refspec', async () => {
    const h = makeSettle();

    await h.actions.confirmLanding(BEAD);

    expect(h.git_argv).toContainEqual([
      'fetch',
      '--no-tags',
      'origin',
      '+refs/heads/main:refs/remotes/origin/main'
    ]);
  });

  test('closes a bead that is still open', async () => {
    const h = makeSettle();
    h.bd.readStatus.mockResolvedValueOnce('resolved');
    const close = vi.spyOn(h.bd, 'closeAfterLanding');

    const closed = await h.actions.closeLanded(BEAD, undefined, 'b'.repeat(40));

    expect(close).toHaveBeenCalledExactlyOnceWith(
      BEAD,
      'merged',
      'b'.repeat(40)
    );
    expect(closed).toEqual({
      ok: true,
      wrote: true,
      prior_status: 'resolved'
    });
    expect(h.calls).toContain(`bd:setStatus:${BEAD}:closed`);
  });

  test('returns a failed manual close readback without rolling back the write', async () => {
    const h = makeSettle();
    h.bd.readStatus
      .mockResolvedValueOnce('resolved')
      .mockRejectedValueOnce(new Error('unavailable'));

    const result = await h.actions.closeLanded(BEAD);

    expect(result).toEqual({ ok: false, reason: 'bd_close_failed' });
    expect(h.bd.setStatus).toHaveBeenCalledExactlyOnceWith(BEAD, 'closed');
  });

  test('leaves the worktree and branch untouched', async () => {
    const h = makeSettle();

    const result = h.actions.settleLanded(BEAD, MERGED);

    expect(result).toEqual({ ok: true });
    expect(
      h.calls.filter((call) => call.startsWith('wt:') || call === 'git:push')
    ).toEqual([]);
  });
});

describe('shared acceptance failures at the parent close (UI-laef)', () => {
  const MERGED = 'c'.repeat(40);
  const HEAD = 'a'.repeat(40);
  const RETRY_WAIT_MS = 5000;

  /**
   * A merged row whose shared Bead is closed, in the lane its delivery uses:
   * `lane` from a Worker attempt, `external` from a session's own PR.
   *
   * @param {'lane'|'external'} kind
   * @param {Array<Error|(() => Promise<boolean>)>} outcomes - What each shared
   * acceptance does.
   */
  function sharedRow(kind, outcomes) {
    const external = kind === 'external';
    const pr = prOf({ state: 'MERGED', head_sha: HEAD, merged_sha: MERGED });
    const subject = {
      role: /** @type {const} */ ('root'),
      bead_id: BEAD,
      pr_url: pr.url,
      head_sha: HEAD,
      base_sha: 'b'.repeat(40),
      merged_sha: null
    };
    const store = external ? createQueueStore() : seedStore();
    store.toggleAutoMerge(WS, {
      expected_revision: store.snapshot(WS).revision,
      on: true
    });
    if (external) {
      store.enqueueMergeAuto(WS, {
        entries: [
          {
            bead_id: BEAD,
            external: true,
            head_sha: HEAD,
            completion: {
              source_attempt_id: null,
              target_base: 'main',
              subject
            }
          }
        ]
      });
      store.promoteMergedExternal(WS, {
        bead_id: BEAD,
        merge_sha: MERGED,
        head_ref: BEAD,
        pr_url: pr.url,
        link_completion: true
      });
    } else {
      store.enqueueCompletionIntent(WS, {
        root_bead_id: BEAD,
        source_attempt_id: 'a1',
        target_base: 'main',
        subject
      });
    }
    store.setCompletionSubject(WS, {
      root_bead_id: BEAD,
      phase: 'cleaning',
      subject: { ...subject, merged_sha: MERGED }
    });
    /** @type {number[]} */
    const waits = [];
    const env = makeActions({
      ...ON_BASE,
      store,
      details: [pr],
      originSlug: 'o/r',
      bdPrUrl: pr.url,
      bdMetadata: { route: 'spec_backed', shared_spec: { version: 1 } },
      sleep: async (ms) => {
        waits.push(ms);
      }
    });
    env.bd_status.set(BEAD, 'resolved');
    env.bd.setStatus.mockImplementation(async (id, status) => {
      env.bd_status.set(id, status);
    });
    const finish = vi.spyOn(sharedFinish, 'finishSharedSpec');
    for (const outcome of outcomes) {
      if (outcome instanceof Error) {
        finish.mockRejectedValueOnce(outcome);
      } else {
        finish.mockImplementationOnce(outcome);
      }
    }
    finish.mockRejectedValue(new Error('unexpected shared acceptance'));
    onTestFinished(() => finish.mockRestore());
    const driver = createCompletionActionDriver({
      workspace: WS,
      store,
      prActions: env.actions
    });
    /** One coordinator pass: judge the row, then run what it decided. */
    async function pass() {
      const queue = store.snapshot(WS);
      const intent = queue.completion_intents[BEAD];
      const action = decideCompletionAction({
        auto_merge: true,
        intent,
        fact: await driver.observe(BEAD, intent),
        now: 1000
      });
      if (action) {
        await driver.onAction(BEAD, action, intent);
      }
      return action?.kind ?? null;
    }
    return { store, env, finish, waits, pass };
  }

  test('keeps the shared issue closed when its readback fails', async () => {
    const row = sharedRow('lane', []);
    row.env.bd.readStatus.mockRejectedValueOnce(new Error('unavailable'));

    await row.pass();

    expect(row.env.bd.setStatus).toHaveBeenCalledExactlyOnceWith(
      BEAD,
      'closed'
    );
    expect(row.store.snapshot(WS).cleanup_failed[BEAD]).toMatchObject({
      reason: 'bd_close_failed'
    });
  });

  /**
   * The real acceptance over a real shared design whose first `fault` fails,
   * as a busy owner or an unanswered Bead read makes it.
   *
   * @param {'write'|'read'} fault
   */
  function sharedDesign(fault) {
    const accept = sharedFinish.finishSharedSpec;
    const design = sharedFixture();
    const issue = design.rows[design.ids[0]];
    issue.status = 'closed';
    let faults = 1;
    /** @param {string} name */
    const failOnce = (name) => {
      if (name === fault && faults > 0) {
        faults -= 1;
        throw new Error('shared_spec_unavailable');
      }
    };
    return {
      result: () => issue.metadata.shared_result,
      landing: design.members.provider.base_sha,
      accept: () =>
        accept(
          design.owner,
          issue,
          {
            landing: design.members.provider.base_sha,
            verify: 'verify-a',
            deploy: 'deploy-a'
          },
          {
            ...design.options,
            read: async (root, id) => {
              failOnce('read');
              return design.options.read(root, id);
            },
            write: async (_root, id, key, value) => {
              failOnce('write');
              design.rows[id].metadata[key] = structuredClone(value);
            }
          }
        )
    };
  }

  test.each(
    /** @type {const} */ ([
      ['lane', 'write'],
      ['external', 'write'],
      ['external', 'read']
    ])
  )(
    'records the shared result of the %s row in the same cleanup after one failed %s',
    async (kind, fault) => {
      const design = sharedDesign(fault);
      const row = sharedRow(kind, [design.accept, design.accept]);

      await row.pass();

      const queue = row.store.snapshot(WS);
      expect(design.result()).toMatchObject({
        landing: design.landing,
        verified: true,
        deployed: true
      });
      expect(queue.done.map((entry) => entry.bead_id)).toEqual([BEAD]);
      expect(queue.cleanup_failed).toEqual({});
      expect(row.waits).toEqual([RETRY_WAIT_MS]);
    }
  );

  test.each(/** @type {const} */ (['lane', 'external']))(
    'records the last error on the %s row after both acceptances fail',
    async (kind) => {
      const row = sharedRow(kind, [
        new Error('shared_spec_unavailable'),
        new Error('shared_spec_write')
      ]);

      await row.pass();

      // A second store reads the file again, as a restart would.
      const queue = createQueueStore().snapshot(WS);
      expect(queue.completion_intents[BEAD].cleanup_failure).toEqual({
        step: 'parent_close',
        reason: 'shared_spec_result',
        detail: 'shared_spec_write',
        at: expect.any(Number)
      });
      expect(queue.cleanup_failed[BEAD].detail).toBe('shared_spec_write');
      expect(row.finish).toHaveBeenCalledTimes(2);
    }
  );

  test.each(/** @type {const} */ (['lane', 'external']))(
    'leaves the %s row to the existing judgment after both acceptances fail',
    async (kind) => {
      const row = sharedRow(kind, [
        new Error('shared_spec_write'),
        new Error('shared_spec_write')
      ]);
      await row.pass();

      const next = await row.pass();

      expect(next).toBe('needs_human');
      expect(row.waits).toEqual([RETRY_WAIT_MS]);
      expect(row.finish).toHaveBeenCalledTimes(2);
    }
  );

  test('keeps the last failure on the intent after a later cleanup finishes', async () => {
    const row = sharedRow('external', [
      new Error('shared_spec_write'),
      new Error('shared_spec_write'),
      async () => true
    ]);
    await row.pass();

    await row.env.actions.retryCleanup(BEAD);

    const queue = row.store.snapshot(WS);
    expect(queue.done.map((entry) => entry.bead_id)).toEqual([BEAD]);
    expect(queue.completion_intents[BEAD]).toMatchObject({
      phase: 'completed',
      cleanup_failure: { step: 'parent_close', detail: 'shared_spec_write' }
    });
  });

  test.each(['shared_spec_result', 'Cannot read properties of undefined'])(
    'does not repeat an acceptance that ended on "%s"',
    async (message) => {
      const row = sharedRow('lane', [new Error(message)]);

      await row.pass();

      expect(row.finish).toHaveBeenCalledTimes(1);
      expect(row.waits).toEqual([]);
      expect(row.store.snapshot(WS).cleanup_failed[BEAD].detail).toBe(message);
    }
  );

  test('records a stop of an external PR the lane does not hold on its intent', async () => {
    const pr = prOf({ state: 'MERGED', head_sha: HEAD, merged_sha: MERGED });
    const store = createQueueStore();
    store.toggleAutoMerge(WS, {
      expected_revision: store.snapshot(WS).revision,
      on: true
    });
    store.enqueueMergeAuto(WS, {
      entries: [
        {
          bead_id: BEAD,
          external: true,
          head_sha: HEAD,
          completion: {
            source_attempt_id: null,
            target_base: 'main',
            subject: {
              role: 'root',
              bead_id: BEAD,
              pr_url: pr.url,
              head_sha: HEAD,
              base_sha: 'b'.repeat(40),
              merged_sha: null
            }
          }
        }
      ]
    });
    const env = makeActions({
      ...ON_BASE,
      store,
      details: [pr],
      bdPrUrl: pr.url,
      bdStatus: { [BEAD]: 'resolved' },
      external: {
        [BEAD]: { bead_id: BEAD, pr_url: pr.url, pr_number: 304, added_at: 1 }
      },
      resolveBase: async () => ({ ok: false, reason: 'base_undeclared' })
    });

    const stopped = await env.actions.cleanupObservedMerge(BEAD, MERGED);

    const queue = store.snapshot(WS);
    expect(stopped.ok).toBe(false);
    expect(queue.cleanup_failed).toEqual({});
    expect(queue.completion_intents[BEAD].cleanup_failure).toMatchObject({
      step: stopped.step,
      reason: stopped.reason
    });
  });
});
