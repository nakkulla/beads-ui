/**
 * Worker quick_fix landing settlement (UI-7tme §6/§11).
 *
 * Every repository, git, worktree, Beads, and RepoOperation contact is faked.
 * The suite therefore exercises the complete judgment without a checkout or a
 * live service, while one queue-store test separately holds down persistence.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { removeTempDir } from '../../test/remove-temp-dir.js';
import { createBeadTimeline } from './bead-timeline.js';
import { createQueueStore, makeAttempt } from './queue-store.js';
import { createQuickfixLanding } from './quickfix-landing.js';
import { attemptRecordPath } from './state-paths.js';

const WORKSPACE = '/tmp/example-workspace/quickfix';
const REPO = '/tmp/example-workspace/quickfix';
const BEAD = 'UI-quick';
const ATTEMPT = 'attempt-quick';
const HEAD_SHA = 'a'.repeat(40);
const FETCHED_SHA = 'f'.repeat(40);
const FOREIGN_PATH = '/tmp/example-workspace/foreign-target';
const FOREIGN_URL = 'git@github.com:example/foreign-target.git';
const FOREIGN_TIP = 'b'.repeat(40);
const FOREIGN_PINS = {
  foreign_repo: FOREIGN_URL,
  foreign_path: FOREIGN_PATH,
  foreign_base: 'main'
};

/** @type {string[]} */
const temp_dirs = [];

afterEach(() => {
  // Only the timeline tests set it; deleting it unconditionally keeps a failed
  // one from leaking a temp state root into the rest of the file.
  delete process.env.XDG_STATE_HOME;
  for (const dir of temp_dirs.splice(0)) {
    removeTempDir(dir);
  }
});

/**
 * Build one landing module over minimal fakes and one shared ordered call log.
 *
 * @param {{
 *   status?: string,
 *   closeReason?: string,
 *   receipt?: string|null,
 *   worktreeExists?: boolean,
 *   worktreeHead?: string,
 *   fetchCode?: number,
 *   revCode?: number,
 *   containmentCode?: number,
 *   config?: any,
 *   deploy?: any,
 *   wakeDeploy?: (operation_id: string) => Promise<void>,
 *   evidence?: any,
 *   lookupDeploy?: string,
 *   attemptStatus?: string,
 *   attemptCause?: string,
 *   repoOperations?: boolean,
 *   removeResult?: { ok: boolean, removed: boolean, reason: string|null },
 *   discardResult?: { ok: boolean, removed: boolean, reason: string|null, worktree_removed?: boolean, branch_removed?: boolean, backup?: { path: string, manifest_sha256: string, file_count: number }|null },
 *   exactDeploy?: any,
 *   branchDeleteCode?: number,
 *   branchVerifyCode?: number,
 *   landingProgress?: { cursor: string, head_sha: string|null, reason: string|null, [key: string]: unknown },
 *   pushLog?: { ok: true, entries: Record<string, unknown>[] } | { ok: false, reason: string } | null,
 *   resolveWriteSticks?: boolean,
 *   readIssueThrows?: boolean,
 *   timeline?: any,
 *   now?: () => number,
 *   notifier?: { quickfixLanded: (input: any) => Promise<void> }|null,
 *   baseSync?: { syncBase: (target_base: string, candidate_sha?: string|null) => Promise<any> },
 *   readMetadataThrows?: boolean,
 *   tier?: string,
 *   hygieneKind?: string,
 *   checkProtectedPaths?: (input: { paths: string[], rig: string }) => Promise<any>,
 *   diffByRange?: Record<string, { code?: number, stdout?: string }>,
 *   foreign?: {
 *     pins: Record<string, string>,
 *     remotes?: Record<string, string>,
 *     toplevelCode?: number,
 *     fetchCode?: number,
 *     containmentCode?: number,
 *     configToml?: string|null
 *   }
 * }} [options]
 */
function makeLanding(options = {}) {
  /** @type {string[]} */
  const calls = [];
  let bead_status = options.status || 'resolved';
  const receipt = Object.hasOwn(options, 'receipt')
    ? options.receipt
    : `reviewer@${HEAD_SHA}`;
  // The attempt's own pre-push record (guard-hook record mode). `null` stands
  // for a landing wired without the dep at all, which must read exactly like a
  // missing log rather than like an innocent one.
  const push_log = Object.hasOwn(options, 'pushLog')
    ? options.pushLog
    : {
        ok: /** @type {const} */ (true),
        entries: [
          {
            local_ref: 'HEAD',
            local_oid: HEAD_SHA,
            remote_ref: 'refs/heads/main',
            remote_oid: 'e'.repeat(40)
          }
        ]
      };
  const readPushLog =
    push_log === null || push_log === undefined
      ? undefined
      : vi.fn(() => {
          calls.push('pushlog:read');
          return push_log;
        });

  const foreign = options.foreign;
  /**
   * The pinned foreign checkout's git, keyed by cwd — the same fake never
   * answers for both repositories, which is what proves the judgment moved.
   *
   * @param {string[]} args
   */
  function foreignGit(args) {
    calls.push(`foreign-git:${args.join(' ')}`);
    const remotes = foreign?.remotes || { upstream: FOREIGN_URL };
    if (args[0] === 'rev-parse' && args[1] === '--show-toplevel') {
      return {
        code: foreign?.toplevelCode ?? 0,
        stdout: `${FOREIGN_PATH}\n`,
        stderr: ''
      };
    }
    if (args[0] === 'remote' && args.length === 1) {
      return {
        code: 0,
        stdout: `${Object.keys(remotes).join('\n')}\n`,
        stderr: ''
      };
    }
    if (args[0] === 'remote' && args[1] === 'get-url') {
      const url = remotes[args[2]];
      return url
        ? { code: 0, stdout: `${url}\n`, stderr: '' }
        : { code: 2, stdout: '', stderr: 'no such remote' };
    }
    if (args[0] === 'fetch') {
      return { code: foreign?.fetchCode ?? 0, stdout: '', stderr: '' };
    }
    if (args[0] === 'rev-parse' && args[1] === 'FETCH_HEAD') {
      return { code: 0, stdout: `${FOREIGN_TIP}\n`, stderr: '' };
    }
    if (args[0] === 'merge-base') {
      return { code: foreign?.containmentCode ?? 0, stdout: '', stderr: '' };
    }
    const toml = foreign?.configToml;
    if (args[0] === 'show') {
      return toml === null || toml === undefined
        ? { code: 128, stdout: '', stderr: 'fatal: path does not exist' }
        : { code: 0, stdout: toml, stderr: '' };
    }
    if (args[0] === 'ls-tree') {
      // `ls-tree <sha> -- <path>`: the config blob is regular, scripts are
      // executable — exactly what the resolver's identity check wants.
      const wanted = args[args.length - 1];
      if (toml === null || toml === undefined) {
        return { code: 0, stdout: '', stderr: '' };
      }
      const mode = wanted === 'repo-ops/config.toml' ? '100644' : '100755';
      return {
        code: 0,
        stdout: `${mode} blob ${'c'.repeat(40)}\t${wanted}\n`,
        stderr: ''
      };
    }
    throw new Error(`unexpected foreign git call: ${args.join(' ')}`);
  }

  const store = {
    updateAttempt: vi.fn((workspace, input) => {
      if (workspace !== WORKSPACE) {
        throw new Error(`unexpected workspace: ${workspace}`);
      }
      const progress = input.patch.quickfix_landing;
      calls.push(`store:update:${progress.cursor}:${progress.reason}`);
      return { ok: true };
    }),
    moveToDone: vi.fn(() => {
      calls.push('store:moveToDone');
      return { ok: true };
    }),
    snapshot: vi.fn(() => ({
      attempts: {
        [ATTEMPT]: {
          bead_id: BEAD,
          status: options.attemptStatus,
          cause: options.attemptCause,
          ...(options.landingProgress
            ? { quickfix_landing: options.landingProgress }
            : {})
        }
      }
    }))
  };
  const bd = {
    listDeps: async () => [],
    async closeForced(/** @type {string} */ id) {
      await this.setStatus(id, 'closed');
    },
    readStatus: vi.fn(async () => {
      calls.push(`bd:readStatus:${bead_status}`);
      return bead_status;
    }),
    readIssue: vi.fn(async () => {
      if (options.readIssueThrows) {
        calls.push('bd:readIssue:threw');
        throw new Error('bd unreachable');
      }
      calls.push(`bd:readIssue:${bead_status}`);
      return {
        status: bead_status,
        ...(Object.hasOwn(options, 'closeReason')
          ? { close_reason: options.closeReason }
          : {}),
        ...(options.tier === undefined && options.hygieneKind === undefined
          ? {}
          : {
              metadata: {
                ...(options.tier === undefined
                  ? {}
                  : { self_improvement_tier: options.tier }),
                ...(options.hygieneKind === undefined
                  ? {}
                  : { hygiene_kind: options.hygieneKind })
              }
            })
      };
    }),
    setStatus: vi.fn(async (bead_id, status) => {
      calls.push(`bd:setStatus:${status}`);
      // `resolveWriteSticks: false` is the write that RETURNS but does not
      // land — the readback is what catches it.
      if (status === 'resolved' && options.resolveWriteSticks === false) {
        return;
      }
      bead_status = status;
    }),
    readMetadata: vi.fn(async (bead_id, key) => {
      if (options.readMetadataThrows && key === 'impl_review') {
        calls.push('bd:readMetadata:threw');
        throw new Error('bd unreachable');
      }
      calls.push(`bd:readMetadata:${key}`);
      if (key === 'impl_review') {
        return receipt ?? null;
      }
      return options.foreign?.pins[key] ?? null;
    })
  };
  const gitRun = vi.fn(async (args, run_options) => {
    if (run_options?.cwd === FOREIGN_PATH) {
      return foreignGit(args);
    }
    calls.push(`git:${args.join(' ')}`);
    if (args[0] === 'cat-file') {
      return { code: 1, stdout: '', stderr: '' };
    }
    if (args[0] === 'ls-remote') {
      return {
        code: 0,
        stdout: FETCHED_SHA + '\trefs/heads/main\n',
        stderr: ''
      };
    }
    if (args[0] === 'fetch') {
      return { code: options.fetchCode ?? 0, stdout: '', stderr: '' };
    }
    if (args[0] === 'diff') {
      const range = options.diffByRange?.[args.slice(-2).join('..')];
      return { code: 0, stdout: '', stderr: '', ...range };
    }
    if (args[0] === 'rev-parse' && args[1] === 'HEAD') {
      return {
        code: 0,
        stdout: `${options.worktreeHead || HEAD_SHA}\n`,
        stderr: ''
      };
    }
    if (args[0] === 'rev-parse' && args[1] === 'origin/main') {
      return {
        code: options.revCode ?? 0,
        stdout: `${FETCHED_SHA}\n`,
        stderr: ''
      };
    }
    if (args[0] === 'merge-base') {
      return { code: options.containmentCode ?? 0, stdout: '', stderr: '' };
    }
    if (args[0] === 'ls-tree' && args[1] === '-z') {
      // The landed tree carries no `repo-ops/post-merge.d/`: an empty listing.
      return { code: 0, stdout: '', stderr: '' };
    }
    if (args[0] === 'branch') {
      return {
        code: options.branchDeleteCode ?? 0,
        stdout: '',
        stderr: ''
      };
    }
    if (args[0] === 'rev-parse' && args[1] === '--verify') {
      return {
        code: options.branchVerifyCode ?? 1,
        stdout: '',
        stderr: ''
      };
    }
    if (args[0] === 'check-ref-format') {
      const name = args[1].slice('refs/heads/'.length);
      const bad =
        name.includes('..') ||
        name.startsWith('.') ||
        name.endsWith('.lock') ||
        name.includes('/.');
      return { code: bad ? 1 : 0, stdout: '', stderr: '' };
    }
    throw new Error(`unexpected git call: ${args.join(' ')}`);
  });
  const worktree = {
    pathFor: vi.fn(() => `${REPO}/.worktrees/${BEAD}`),
    exists: vi.fn(() => options.worktreeExists !== false),
    removeByBranch: vi.fn(async () => {
      calls.push('worktree:removeByBranch');
      return options.removeResult || { ok: true, removed: true, reason: null };
    }),
    removeIfDiscardable: vi.fn(async () => {
      calls.push('worktree:removeIfDiscardable');
      return options.discardResult || { ok: true, removed: true, reason: null };
    }),
    removeCompleted: vi.fn(async () => {
      calls.push('worktree:removeCompleted');
      return options.discardResult || { ok: true, removed: true, reason: null };
    }),
    withTopologyLock: vi.fn(async (repo, fn) => {
      calls.push('topology:enter');
      try {
        return await fn();
      } finally {
        calls.push('topology:exit');
      }
    })
  };
  const repoOperations = {
    hasConfig: vi.fn(async () => {
      calls.push('repoOperations:hasConfig');
      return options.config || { ok: true, present: false };
    }),
    ensureDeploy: vi.fn(
      /** @type {(subject: any) => Promise<any>} */ (
        async () => {
          calls.push('repoOperations:ensureDeploy');
          return options.deploy || { ok: true, inert: true };
        }
      )
    ),
    waitForDeployTerminal: vi.fn(async () => {
      calls.push('repoOperations:waitForDeployTerminal');
      return options.evidence || { state: 'succeeded' };
    }),
    findExactDeployOperation: vi.fn(async () => {
      calls.push('repoOperations:findExactDeployOperation');
      return options.exactDeploy ?? null;
    }),
    findDeployForSubject: vi.fn(() => options.lookupDeploy ?? null),
    deploymentEvidence: vi.fn(async () => {
      calls.push('repoOperations:deploymentEvidence');
      return options.evidence || { state: 'succeeded' };
    })
  };
  const landing = createQuickfixLanding({
    workspace: WORKSPACE,
    repo: REPO,
    store,
    bd,
    gitRun,
    worktree,
    repoOperations: options.repoOperations === false ? null : repoOperations,
    wakeDeploy: options.wakeDeploy,
    readPushLog,
    checkProtectedPaths: options.checkProtectedPaths,
    timeline: options.timeline,
    notifier: options.notifier,
    baseSync: options.baseSync,
    notifyChanged: () => calls.push('notify'),
    now: options.now || (() => 1234)
  });

  return {
    landing,
    calls,
    store,
    bd,
    gitRun,
    worktree,
    repoOperations,
    readPushLog
  };
}

/**
 * Run the standard settlement input.
 *
 * @param {ReturnType<typeof createQuickfixLanding>} landing
 */
function settle(landing) {
  return landing.settle({
    attempt_id: ATTEMPT,
    bead_id: BEAD,
    target_base: 'main'
  });
}

/**
 * A timeline that records what it was asked to append, standing in for the one
 * instance `attach.js` injects (record-timeline-retention §5).
 */
function timelineRecorder() {
  /** @type {any[]} */
  const events = [];
  return {
    events,
    append: (/** @type {any} */ input) => {
      events.push(input);
      return { ok: true };
    }
  };
}

test.each([0, 1, 128])(
  'observes a reviewed base push with containment exit %i',
  async (code) => {
    const { landing, bd, store } = makeLanding({
      containmentCode: code,
      receipt: 'reviewer@' + HEAD_SHA,
      pushLog: {
        ok: true,
        entries: [{ remote_ref: 'refs/heads/main', local_oid: HEAD_SHA }]
      }
    });

    const result = await landing.observeDelivery({
      attempt_id: ATTEMPT,
      bead_id: BEAD,
      target_base: 'main'
    });

    expect(result).toBe(code === 0 ? HEAD_SHA : null);
    expect(bd.setStatus).not.toHaveBeenCalled();
    expect(store.moveToDone).not.toHaveBeenCalled();
  }
);

test.each([
  { source: 'record', code: 0, reason: null },
  { source: 'absent', code: 0, reason: null },
  { source: 'malformed', code: 0, reason: 'push_unknown' },
  { source: 'previous', code: 0, reason: 'previous_result' },
  { source: 'old-base', code: 0, reason: 'previous_result' },
  { source: 'receipt', code: 0, reason: 'receipt_mismatch' },
  { source: 'history', code: 0, reason: 'history_mismatch' },
  { source: 'duplicate', code: 0, reason: 'history_mismatch' },
  { source: 'branch', code: 0, reason: 'push_mismatch' },
  { source: 'owner', code: 0, reason: 'session_mismatch' },
  { source: 'absent', code: 1, reason: 'not_contained' },
  { source: 'record', code: 128, reason: 'remote_unknown' }
])(
  'late delivery verifies $source against the advertised descendant (exit $code)',
  async ({ source, code, reason }) => {
    const base = 'c'.repeat(40);
    const { landing, gitRun } = makeLanding({
      worktreeHead: base,
      containmentCode: code,
      ...(source === 'record'
        ? {}
        : {
            pushLog:
              source === 'branch'
                ? {
                    ok: true,
                    entries: [
                      { remote_ref: 'refs/heads/other', local_oid: HEAD_SHA }
                    ]
                  }
                : {
                    ok: false,
                    reason: source === 'malformed' ? 'invalid' : 'absent'
                  }
          })
    });
    const git = gitRun.getMockImplementation();
    if (!git) {
      throw new Error('missing isolated git');
    }
    gitRun.mockImplementation(async (args, opts) =>
      args[0] === 'merge-base' && args.at(-1) === base
        ? { code: source === 'old-base' ? 0 : 1, stdout: '', stderr: '' }
        : git(args, opts)
    );
    const attempt = makeAttempt({
      bead_id: BEAD,
      attempt_id: ATTEMPT,
      repo: REPO,
      target_base: 'main',
      base_oid: base,
      quickfix_lane: true,
      transport: 'hub',
      runner: 'claude',
      session_id: 'thread',
      hub_initial_delivery: {
        target: null,
        receipt_sha: source === 'previous' ? HEAD_SHA : null
      },
      receipt_baseline: { exec_receipt: null }
    });
    const first = {
      gate: 'implementation',
      base,
      previous: null,
      anchor: 'd'.repeat(40)
    };
    const metadata = {
      route: 'quick_fix',
      impl_review: 'reviewer@' + HEAD_SHA,
      exec_receipt: 'main:owner@' + (source === 'receipt' ? base : HEAD_SHA),
      session_ref:
        'claude:' + (source === 'owner' ? 'other' : 'thread') + '@host',
      review_authorship: {
        version: 1,
        implementation: [
          first,
          ...(source === 'duplicate'
            ? [{ ...first, previous: first.anchor }]
            : []),
          {
            ...first,
            previous: source === 'history' ? base : first.anchor,
            anchor: HEAD_SHA
          }
        ]
      }
    };

    const result = await landing.observeLateDelivery(attempt, metadata);

    expect(result).toMatchObject(
      reason ? { reason } : { sha: HEAD_SHA, target: null }
    );
  }
);

test.each(['branch_cleanup', 'parent_close'])(
  'late delivery resumes a saved %s without replaying a completed step',
  async (cursor) => {
    const { landing, repoOperations, worktree, bd } = makeLanding({
      config: { ok: true, present: true },
      worktreeExists: true,
      landingProgress: /** @type {any} */ ({
        cursor,
        head_sha: HEAD_SHA,
        reason: null
      })
    });

    const result = await landing.settle({
      attempt_id: ATTEMPT,
      bead_id: BEAD,
      target_base: 'main',
      ended_attempt: makeAttempt({ attempt_id: ATTEMPT, bead_id: BEAD }),
      confirmed_push: { sha: HEAD_SHA, target: null },
      before_effect: async () => true
    });

    expect(result.ok).toBe(true);
    expect(repoOperations.ensureDeploy).not.toHaveBeenCalled();
    expect(worktree.removeCompleted).toHaveBeenCalledTimes(
      cursor === 'parent_close' ? 0 : 1
    );
    expect(bd.setStatus).toHaveBeenCalledTimes(1);
  }
);

test('records each landing step it reaches on the bead timeline', async () => {
  const timeline = timelineRecorder();
  const { landing } = makeLanding({ timeline });

  await settle(landing);

  expect(timeline.events.map((event) => event.seq)).toEqual([
    'base_containment',
    'repo_operations',
    'post_merge_jobs',
    'branch_cleanup',
    'parent_close'
  ]);
  expect(timeline.events[0]).toMatchObject({
    bead_id: BEAD,
    attempt_id: ATTEMPT,
    kind: 'landing_step',
    summary: '착지 단계: base 포함 확인'
  });
});

test('names the step a landing failure stopped at', async () => {
  const timeline = timelineRecorder();
  const { landing } = makeLanding({ timeline, containmentCode: 1 });

  await settle(landing);

  expect(timeline.events.at(-1)).toMatchObject({
    bead_id: BEAD,
    kind: 'landing_step',
    seq: expect.stringMatching(/^base_containment:failed:/)
  });
  expect(timeline.events.at(-1).summary).toContain('착지 실패');
});

test('says a landing failure in words and carries its code and incident', async () => {
  const timeline = timelineRecorder();
  const { landing } = makeLanding({ timeline, containmentCode: 1 });

  const result = await settle(landing);

  const event = timeline.events.at(-1);
  expect(event).toMatchObject({
    code: 'push_not_contained',
    incident: /** @type {any} */ (result).incident
  });
  expect(event.summary).not.toContain('push_not_contained');
});

test('gives each failed settlement run of one attempt its own incident line', async () => {
  const timeline = timelineRecorder();
  let clock = 1000;
  const { landing } = makeLanding({
    timeline,
    containmentCode: 1,
    now: () => clock
  });
  const first = /** @type {any} */ (await settle(landing));
  clock = 2000;

  const second = /** @type {any} */ (await settle(landing));

  const failed = timeline.events.filter((event) =>
    String(event.seq).startsWith('base_containment:failed')
  );
  expect(first.incident).not.toBe(second.incident);
  expect(new Set(failed.map((event) => event.seq)).size).toBe(2);
});

test('reads one event back when a restart replays the same landing', async () => {
  const state_root = fs.mkdtempSync(path.join(os.tmpdir(), 'bdui-qf-tl-'));
  temp_dirs.push(state_root);
  process.env.XDG_STATE_HOME = state_root;
  const timeline = createBeadTimeline({ workspace_root: WORKSPACE });

  await settle(makeLanding({ timeline }).landing);
  await settle(makeLanding({ timeline }).landing);

  expect(timeline.readTimeline(BEAD).map((event) => event.event_id)).toEqual([
    `landing_step:${ATTEMPT}:base_containment`,
    `landing_step:${ATTEMPT}:repo_operations`,
    `landing_step:${ATTEMPT}:post_merge_jobs`,
    `landing_step:${ATTEMPT}:branch_cleanup`,
    `landing_step:${ATTEMPT}:parent_close`
  ]);
});

test('lands when no timeline is injected', async () => {
  const { landing } = makeLanding();

  const result = await settle(landing);

  expect(result).toEqual({ ok: true });
});

test('announces a delta landing once with the landed head', async () => {
  const quickfixLanded = vi.fn(async () => {});
  const { landing } = makeLanding({ notifier: { quickfixLanded } });

  const result = await settle(landing);

  expect(result).toEqual({ ok: true });
  expect(quickfixLanded).toHaveBeenCalledTimes(1);
  expect(quickfixLanded).toHaveBeenCalledWith({
    repo: REPO,
    bead_id: BEAD,
    head_sha: HEAD_SHA
  });
});

test.each([
  ['refuted: premise disproved', 'refuted'],
  ['no-delta: already correct', 'no-delta']
])('announces a %s close once', async (closeReason, close_kind) => {
  const quickfixLanded = vi.fn(async () => {});
  const { landing } = makeLanding({
    status: 'closed',
    closeReason,
    notifier: { quickfixLanded }
  });

  const result = await settle(landing);

  expect(result).toEqual({ ok: true });
  expect(quickfixLanded).toHaveBeenCalledTimes(1);
  expect(quickfixLanded).toHaveBeenCalledWith({
    repo: REPO,
    bead_id: BEAD,
    close_kind
  });
});

test('hands a hygiene close its reason for the notifier to judge', async () => {
  const quickfixLanded = vi.fn(async () => {});
  const { landing } = makeLanding({
    status: 'closed',
    closeReason: 'no-delta: 자동 마감 — 실행 항목 없음 (관찰 3·수정 실패 0)',
    hygieneKind: 'inspection',
    notifier: { quickfixLanded }
  });

  const result = await settle(landing);

  expect(result).toEqual({ ok: true });
  expect(quickfixLanded).toHaveBeenCalledWith({
    repo: REPO,
    bead_id: BEAD,
    close_kind: 'no-delta',
    hygiene: true,
    close_reason: 'no-delta: 자동 마감 — 실행 항목 없음 (관찰 3·수정 실패 0)'
  });
});

test.each([
  ['delta landing', {}],
  ['refuted close', { status: 'closed', closeReason: 'refuted: no bug' }],
  ['no-delta close', { status: 'closed', closeReason: 'no-delta: no work' }]
])('lands %s without a notifier', async (description, options) => {
  const { landing } = makeLanding(options);

  const result = await settle(landing);

  expect(result).toEqual({ ok: true });
});

test('does not announce a failed landing', async () => {
  const quickfixLanded = vi.fn(async () => {});
  const { landing } = makeLanding({
    containmentCode: 1,
    notifier: { quickfixLanded }
  });

  const result = await settle(landing);

  expect(result).toEqual({
    ok: false,
    incident: expect.any(String),
    reason: 'push_not_contained',
    step: 'base_containment'
  });
  expect(quickfixLanded).not.toHaveBeenCalled();
});

test('keeps settlement successful when landing notification rejects', async () => {
  const quickfixLanded = vi.fn(async () => {
    throw new Error('notify failed');
  });
  const { landing } = makeLanding({ notifier: { quickfixLanded } });

  const result = await settle(landing);

  expect(result).toEqual({ ok: true });
  expect(quickfixLanded).toHaveBeenCalledTimes(1);
});

describe('self-improvement auto landing notice (UI-jlov)', () => {
  const OLD_TIP = 'e'.repeat(40);
  const MID_SHA = 'd'.repeat(40);
  const DEFAULT_RANGE = `${OLD_TIP}..${HEAD_SHA}`;

  /** @param {Record<string, unknown>[]} entries */
  function pushLogOf(entries) {
    return { ok: /** @type {const} */ (true), entries };
  }

  test('sends the checker verdict for paths gathered from the push record', async () => {
    const quickfixLanded = vi.fn(async () => {});
    const checkProtectedPaths = vi.fn(async () => ({
      ok: true,
      protected: ['hooks/a.py']
    }));
    const { landing } = makeLanding({
      tier: 'auto',
      notifier: { quickfixLanded },
      checkProtectedPaths,
      diffByRange: { [DEFAULT_RANGE]: { stdout: 'hooks/a.py\0docs/b.md\0' } }
    });

    const result = await settle(landing);

    expect(result).toEqual({ ok: true });
    expect(checkProtectedPaths).toHaveBeenCalledWith({
      paths: ['hooks/a.py', 'docs/b.md'],
      rig: 'quickfix'
    });
    expect(quickfixLanded).toHaveBeenCalledTimes(1);
    expect(quickfixLanded).toHaveBeenCalledWith({
      repo: REPO,
      bead_id: BEAD,
      head_sha: HEAD_SHA,
      self_improvement: {
        changed: true,
        changed_count: 2,
        protected: ['hooks/a.py'],
        reason: null
      }
    });
  });

  test('runs git diff in the repo root after the worktree is gone', async () => {
    const { landing, gitRun } = makeLanding({
      tier: 'auto',
      checkProtectedPaths: async () => ({ ok: true, protected: [] })
    });

    await settle(landing);

    const diff_call = gitRun.mock.calls.find((call) => call[0][0] === 'diff');
    expect(diff_call?.[0]).toEqual([
      'diff',
      '--name-only',
      '--no-renames',
      '-z',
      OLD_TIP,
      HEAD_SHA
    ]);
    expect(diff_call?.[1]).toEqual({ cwd: REPO });
  });

  test('unions the paths of several base lines', async () => {
    const checkProtectedPaths = vi.fn(async () => ({
      ok: true,
      protected: []
    }));
    const { landing } = makeLanding({
      tier: 'auto',
      checkProtectedPaths,
      pushLog: pushLogOf([
        {
          local_oid: MID_SHA,
          remote_ref: 'refs/heads/main',
          remote_oid: OLD_TIP
        },
        {
          local_oid: HEAD_SHA,
          remote_ref: 'refs/heads/main',
          remote_oid: MID_SHA
        },
        {
          local_oid: HEAD_SHA,
          remote_ref: 'refs/heads/topic',
          remote_oid: OLD_TIP
        }
      ]),
      diffByRange: {
        [`${OLD_TIP}..${MID_SHA}`]: { stdout: 'a.js\0b.js\0' },
        [`${MID_SHA}..${HEAD_SHA}`]: { stdout: 'b.js\0c.js\0' }
      }
    });

    await settle(landing);

    expect(checkProtectedPaths).toHaveBeenCalledWith({
      paths: ['a.js', 'b.js', 'c.js'],
      rig: 'quickfix'
    });
  });

  test('reports range_unknown without the checker when remote_oid is zeros', async () => {
    const quickfixLanded = vi.fn(async () => {});
    const checkProtectedPaths = vi.fn(async () => ({
      ok: true,
      protected: []
    }));
    const { landing } = makeLanding({
      tier: 'auto',
      notifier: { quickfixLanded },
      checkProtectedPaths,
      pushLog: pushLogOf([
        {
          local_oid: HEAD_SHA,
          remote_ref: 'refs/heads/main',
          remote_oid: '0'.repeat(40)
        }
      ])
    });

    await settle(landing);

    expect(checkProtectedPaths).not.toHaveBeenCalled();
    expect(quickfixLanded).toHaveBeenCalledWith({
      repo: REPO,
      bead_id: BEAD,
      head_sha: HEAD_SHA,
      self_improvement: {
        changed: true,
        changed_count: null,
        protected: null,
        reason: 'range_unknown'
      }
    });
  });

  test('reports git_error when the diff fails', async () => {
    const quickfixLanded = vi.fn(async () => {});
    const { landing } = makeLanding({
      tier: 'auto',
      notifier: { quickfixLanded },
      checkProtectedPaths: async () => ({ ok: true, protected: [] }),
      diffByRange: { [DEFAULT_RANGE]: { code: 128 } }
    });

    await settle(landing);

    expect(quickfixLanded).toHaveBeenCalledWith(
      expect.objectContaining({
        self_improvement: expect.objectContaining({ reason: 'git_error' })
      })
    );
  });

  test('keeps the settlement and names the reason when the checker times out', async () => {
    const quickfixLanded = vi.fn(async () => {});
    const { landing, calls } = makeLanding({
      tier: 'auto',
      notifier: { quickfixLanded },
      checkProtectedPaths: async () => ({ ok: false, reason: 'timeout' }),
      diffByRange: { [DEFAULT_RANGE]: { stdout: 'a.js\0' } }
    });

    const result = await settle(landing);

    expect(result).toEqual({ ok: true });
    expect(calls).toContain('store:moveToDone');
    expect(quickfixLanded).toHaveBeenCalledWith({
      repo: REPO,
      bead_id: BEAD,
      head_sha: HEAD_SHA,
      self_improvement: {
        changed: true,
        changed_count: 1,
        protected: null,
        reason: 'timeout'
      }
    });
  });

  test('reports checker_missing when the checker dep is absent', async () => {
    const quickfixLanded = vi.fn(async () => {});
    const { landing } = makeLanding({
      tier: 'auto',
      notifier: { quickfixLanded },
      diffByRange: { [DEFAULT_RANGE]: { stdout: 'a.js\0' } }
    });

    await settle(landing);

    expect(quickfixLanded).toHaveBeenCalledWith(
      expect.objectContaining({
        self_improvement: {
          changed: true,
          changed_count: 1,
          protected: null,
          reason: 'checker_missing'
        }
      })
    );
  });

  test('keeps the notice and settlement when the checker dep throws', async () => {
    const quickfixLanded = vi.fn(async () => {});
    const { landing, calls } = makeLanding({
      tier: 'auto',
      notifier: { quickfixLanded },
      checkProtectedPaths: async () => {
        throw new Error('boom');
      },
      diffByRange: { [DEFAULT_RANGE]: { stdout: 'a.js\0' } }
    });

    const result = await settle(landing);

    expect(result).toEqual({ ok: true });
    expect(calls).toContain('store:moveToDone');
    expect(quickfixLanded).toHaveBeenCalledWith(
      expect.objectContaining({
        self_improvement: {
          changed: true,
          changed_count: 1,
          protected: null,
          reason: 'checker_missing'
        }
      })
    );
  });

  test('reports range_unknown for a foreign landing despite a same-named base line', async () => {
    const quickfixLanded = vi.fn(async () => {});
    const checkProtectedPaths = vi.fn(async () => ({
      ok: true,
      protected: []
    }));
    const { landing, readPushLog } = makeLanding({
      tier: 'auto',
      notifier: { quickfixLanded },
      checkProtectedPaths,
      foreign: { pins: FOREIGN_PINS }
    });

    const result = await settle(landing);

    expect(result).toEqual({ ok: true });
    expect(readPushLog).not.toHaveBeenCalled();
    expect(checkProtectedPaths).not.toHaveBeenCalled();
    expect(quickfixLanded).toHaveBeenCalledWith({
      repo: REPO,
      bead_id: BEAD,
      head_sha: HEAD_SHA,
      self_improvement: {
        changed: true,
        changed_count: null,
        protected: null,
        reason: 'range_unknown'
      }
    });
  });

  test.each([
    ['another value', { tier: 'review' }],
    ['no tier', {}]
  ])('leaves the notice untouched for %s', async (description, options) => {
    const quickfixLanded = vi.fn(async () => {});
    const checkProtectedPaths = vi.fn(async () => ({
      ok: true,
      protected: []
    }));
    const { landing, readPushLog } = makeLanding({
      ...options,
      notifier: { quickfixLanded },
      checkProtectedPaths
    });

    await settle(landing);

    expect(quickfixLanded).toHaveBeenCalledWith({
      repo: REPO,
      bead_id: BEAD,
      head_sha: HEAD_SHA
    });
    expect(checkProtectedPaths).not.toHaveBeenCalled();
    expect(readPushLog).not.toHaveBeenCalled();
  });

  test('reads the tier from the issue and never from a metadata read', async () => {
    const { landing, bd } = makeLanding({
      tier: 'auto',
      checkProtectedPaths: async () => ({ ok: true, protected: [] })
    });

    await settle(landing);

    expect(bd.readIssue).toHaveBeenCalledTimes(1);
    const keys = bd.readMetadata.mock.calls.map((call) => call[1]);
    expect(keys).not.toContain('self_improvement_tier');
  });

  test.each([
    ['refuted: premise disproved', 'refuted'],
    ['no-delta: already correct', 'no-delta']
  ])(
    'marks a %s close as an auto fix without a file count',
    async (closeReason, close_kind) => {
      const quickfixLanded = vi.fn(async () => {});
      const checkProtectedPaths = vi.fn(async () => ({
        ok: true,
        protected: []
      }));
      const { landing } = makeLanding({
        tier: 'auto',
        status: 'closed',
        closeReason,
        notifier: { quickfixLanded },
        checkProtectedPaths
      });

      await settle(landing);

      expect(quickfixLanded).toHaveBeenCalledWith({
        repo: REPO,
        bead_id: BEAD,
        close_kind,
        self_improvement: { changed: false }
      });
      expect(checkProtectedPaths).not.toHaveBeenCalled();
    }
  );

  test('sends no notice when resuming an already closed parent_close', async () => {
    const quickfixLanded = vi.fn(async () => {});
    const { landing } = makeLanding({
      tier: 'auto',
      status: 'closed',
      landingProgress: {
        cursor: 'parent_close',
        head_sha: HEAD_SHA,
        reason: 'bd_close_failed'
      },
      notifier: { quickfixLanded }
    });

    const result = await settle(landing);

    expect(result).toEqual({ ok: true });
    expect(quickfixLanded).not.toHaveBeenCalled();
  });
});

test('lands when the timeline append fails', async () => {
  const { landing } = makeLanding({
    timeline: {
      append: () => ({ ok: false, reason: 'write_failed', detail: 'nope' })
    }
  });

  const result = await settle(landing);

  expect(result).toEqual({ ok: true });
});

test('parses valid review receipt and completes landing', async () => {
  const { landing, bd } = makeLanding();

  const result = await settle(landing);

  expect(result).toEqual({ ok: true });
  expect(bd.readMetadata).toHaveBeenCalledWith(BEAD, 'impl_review');
});

test.each([
  ['short hex', `reviewer@${'a'.repeat(39)}`],
  ['non-hex', `reviewer@${'z'.repeat(40)}`],
  ['missing separator', `reviewer${HEAD_SHA}`]
])('rejects malformed review receipt with %s', async (description, value) => {
  const { landing } = makeLanding({ receipt: value });

  const result = await settle(landing);

  expect(result).toEqual({
    ok: false,
    incident: expect.any(String),
    reason: 'invalid_impl_review',
    step: null
  });
});

test('rejects absent review receipt', async () => {
  const { landing } = makeLanding({ receipt: null });

  const result = await settle(landing);

  expect(result).toEqual({
    ok: false,
    incident: expect.any(String),
    reason: 'invalid_impl_review',
    step: null
  });
});

test('records an impl_review read outage as bd_read_failed, not as a malformed receipt', async () => {
  const { landing, store, calls } = makeLanding({ readMetadataThrows: true });

  const result = await settle(landing);

  expect(result).toEqual({
    ok: false,
    reason: 'bd_read_failed',
    step: null,
    incident: expect.any(String)
  });
  expect(calls).toContain('store:update:null:bd_read_failed');
  expect(store.updateAttempt).toHaveBeenCalledWith(WORKSPACE, {
    attempt_id: ATTEMPT,
    patch: {
      quickfix_landing: {
        cursor: null,
        head_sha: null,
        reason: 'bd_read_failed',
        incident: expect.any(String)
      }
    }
  });
});

test('records an impl_review read outage on the evidence path as bd_read_failed', async () => {
  const { landing } = makeLanding({
    status: 'in_progress',
    readMetadataThrows: true
  });

  const result = await settle(landing);

  expect(result).toEqual({
    ok: false,
    reason: 'bd_read_failed',
    step: null,
    incident: expect.any(String)
  });
});

test('accepts a skipped review receipt without a feature flag', async () => {
  const { landing } = makeLanding({
    receipt: `skipped@${HEAD_SHA}`
  });

  const result = await settle(landing);

  expect(result).toEqual({ ok: true });
});

test('reports an unreadable Bead as a read failure, not as an unresolved one', async () => {
  const { landing } = makeLanding({ readIssueThrows: true });

  const result = await settle(landing);

  expect(result).toEqual({
    ok: false,
    reason: 'bd_read_failed',
    step: null,
    incident: expect.any(String)
  });
});

test('resolves an unresolved Bead from push evidence and completes landing', async () => {
  const { landing, bd, store, calls } = makeLanding({ status: 'in_progress' });

  const result = await settle(landing);

  expect(result).toEqual({ ok: true });
  expect(bd.setStatus).toHaveBeenCalledWith(BEAD, 'resolved');
  expect(calls.indexOf('bd:setStatus:resolved')).toBeLessThan(
    calls.indexOf('store:update:base_containment:null')
  );
  expect(store.updateAttempt).toHaveBeenCalledWith(WORKSPACE, {
    attempt_id: ATTEMPT,
    patch: {
      quickfix_landing: {
        cursor: null,
        head_sha: HEAD_SHA,
        reason: null,
        resolved_by: 'worker:evidence'
      }
    }
  });
});

test('keeps the evidence resolve on every later landing record', async () => {
  const { landing, store } = makeLanding({ status: 'in_progress' });

  await settle(landing);

  expect(store.moveToDone).toHaveBeenCalledWith(WORKSPACE, {
    bead_id: BEAD,
    attempt_id: ATTEMPT,
    patch: {
      status: 'done',
      finished_at: 1234,
      quickfix_landing: {
        cursor: 'parent_close',
        head_sha: HEAD_SHA,
        reason: null,
        resolved_by: 'worker:evidence'
      }
    }
  });
});

test('leaves the resolved path untouched by the evidence dep', async () => {
  const { landing, readPushLog, store } = makeLanding();

  const result = await settle(landing);

  expect(result).toEqual({ ok: true });
  expect(readPushLog).not.toHaveBeenCalled();
  expect(store.moveToDone).toHaveBeenCalledWith(
    WORKSPACE,
    expect.objectContaining({
      patch: expect.objectContaining({
        quickfix_landing: {
          cursor: 'parent_close',
          head_sha: HEAD_SHA,
          reason: null
        }
      })
    })
  );
});

test.each([
  [
    'an absent log',
    { pushLog: { ok: /** @type {const} */ (false), reason: 'absent' } }
  ],
  [
    'a log with no base push',
    { pushLog: { ok: /** @type {const} */ (true), entries: [] } }
  ],
  [
    'a log holding only a topic push',
    {
      pushLog: {
        ok: /** @type {const} */ (true),
        entries: [
          {
            local_ref: 'HEAD',
            local_oid: HEAD_SHA,
            remote_ref: 'refs/heads/UI-quick',
            remote_oid: '0'.repeat(40)
          }
        ]
      }
    }
  ],
  ['no push log dep at all', { pushLog: null }]
])('reports delivery unproven for %s', async (description, over) => {
  const { landing, bd } = makeLanding({ status: 'in_progress', ...over });

  const result = await settle(landing);

  expect(result).toEqual({
    ok: false,
    incident: expect.any(String),
    reason: 'delivery_unproven:push_log_absent',
    step: null
  });
  expect(bd.setStatus).not.toHaveBeenCalled();
});

test('reports delivery unproven when the review receipt is absent', async () => {
  const { landing, bd } = makeLanding({ status: 'in_progress', receipt: null });

  const result = await settle(landing);

  expect(result).toEqual({
    ok: false,
    incident: expect.any(String),
    reason: 'delivery_unproven:impl_review_missing',
    step: null
  });
  expect(bd.setStatus).not.toHaveBeenCalled();
});

test.each(['reviewer', 'skipped'])(
  'reports delivery unproven when the %s receipt does not bind the pushed head',
  async (reviewer) => {
    const { landing, bd } = makeLanding({
      status: 'in_progress',
      receipt: `${reviewer}@${'b'.repeat(40)}`
    });

    const result = await settle(landing);

    expect(result).toEqual({
      ok: false,
      incident: expect.any(String),
      reason: 'delivery_unproven:impl_review_sha_mismatch',
      step: null
    });
    expect(bd.setStatus).not.toHaveBeenCalled();
  }
);

test('binds the receipt to the LAST base push of the attempt', async () => {
  const { landing } = makeLanding({
    status: 'in_progress',
    pushLog: {
      ok: true,
      entries: [
        {
          local_ref: 'HEAD',
          local_oid: 'c'.repeat(40),
          remote_ref: 'refs/heads/main',
          remote_oid: 'e'.repeat(40)
        },
        {
          local_ref: 'HEAD',
          local_oid: HEAD_SHA,
          remote_ref: 'refs/heads/main',
          remote_oid: 'c'.repeat(40)
        }
      ]
    }
  });

  const result = await settle(landing);

  expect(result).toEqual({ ok: true });
});

test('accepts a skipped receipt on the evidence path without a feature flag', async () => {
  const { landing, bd } = makeLanding({
    status: 'in_progress',
    receipt: `skipped@${HEAD_SHA}`
  });

  const result = await settle(landing);

  expect(result).toEqual({ ok: true });
  expect(bd.setStatus).toHaveBeenCalledWith(BEAD, 'resolved');
});

test('reports a record failure when the Worker resolve does not read back', async () => {
  const { landing } = makeLanding({
    status: 'in_progress',
    resolveWriteSticks: false
  });

  const result = await settle(landing);

  expect(result).toEqual({
    ok: false,
    incident: expect.any(String),
    reason: 'bd_record_failed',
    step: null
  });
});

test('never reads the owned worktree HEAD to judge the landed head', async () => {
  const { landing, gitRun } = makeLanding({ worktreeHead: HEAD_SHA });

  const result = await settle(landing);

  expect(result).toEqual({ ok: true });
  expect(gitRun).not.toHaveBeenCalledWith(['rev-parse', 'HEAD'], {
    cwd: `${REPO}/.worktrees/${BEAD}`
  });
});

test('accepts a worktree left at the dispatch base when the receipt head is contained', async () => {
  const { landing, gitRun } = makeLanding({
    worktreeHead: 'b'.repeat(40),
    containmentCode: 0
  });

  const result = await settle(landing);

  expect(result).toEqual({ ok: true });
  expect(gitRun).toHaveBeenCalledWith(
    ['merge-base', '--is-ancestor', HEAD_SHA, FETCHED_SHA],
    { cwd: REPO }
  );
});

test('accepts a missing worktree when the receipt head is contained', async () => {
  const { landing } = makeLanding({ worktreeExists: false });

  const result = await settle(landing);

  expect(result).toEqual({ ok: true });
});

test('accepts contained reviewed head', async () => {
  const { landing, gitRun } = makeLanding({ containmentCode: 0 });

  const result = await settle(landing);

  expect(result).toEqual({ ok: true });
  expect(gitRun).toHaveBeenCalledWith(
    ['merge-base', '--is-ancestor', HEAD_SHA, FETCHED_SHA],
    { cwd: REPO }
  );
});

test('rejects reviewed head absent from fetched base', async () => {
  const { landing } = makeLanding({ containmentCode: 1 });

  const result = await settle(landing);

  expect(result).toEqual({
    ok: false,
    incident: expect.any(String),
    reason: 'push_not_contained',
    step: 'base_containment'
  });
});

test('delegates deployment with reviewed target and subject', async () => {
  const { landing, repoOperations } = makeLanding({
    config: { ok: true, present: true },
    deploy: { ok: true, inert: true }
  });

  await settle(landing);

  expect(repoOperations.hasConfig).toHaveBeenCalledWith(HEAD_SHA, {
    current_target_base: true
  });
  expect(repoOperations.ensureDeploy).toHaveBeenCalledWith({
    target_base: 'main',
    target_sha: HEAD_SHA,
    subjects: [{ bead_id: BEAD, merged_sha: HEAD_SHA }],
    enqueue_only: true
  });
});

test('pins deployment target when fetched base is ahead of reviewed head', async () => {
  const { landing, gitRun, repoOperations } = makeLanding({
    config: { ok: true, present: true },
    deploy: { ok: true, inert: true },
    containmentCode: 0
  });

  await settle(landing);

  expect(gitRun).toHaveBeenCalledWith(
    ['merge-base', '--is-ancestor', HEAD_SHA, FETCHED_SHA],
    { cwd: REPO }
  );
  expect(repoOperations.ensureDeploy).toHaveBeenCalledWith(
    expect.objectContaining({ target_sha: HEAD_SHA })
  );
});

test('skips deployment when repository config is absent', async () => {
  const { landing, repoOperations } = makeLanding({
    config: { ok: true, present: false }
  });

  const result = await settle(landing);

  expect(result).toEqual({ ok: true });
  expect(repoOperations.ensureDeploy).not.toHaveBeenCalled();
});

test('wakes the queued deploy after saving the wait and returns without polling', async () => {
  const wakeDeploy = vi.fn(async (/** @type {string} */ operation_id) => {
    calls.push(`wake:${operation_id}`);
  });
  const { landing, store, calls, repoOperations } = makeLanding({
    wakeDeploy,
    config: { ok: true, present: true },
    deploy: { ok: true, operation_id: 'deploy-1' },
    evidence: { state: 'queued', operation_id: 'deploy-1' }
  });

  const result = await settle(landing);

  expect(result).toEqual({ ok: true, pending: true });
  expect(store.updateAttempt).toHaveBeenLastCalledWith(WORKSPACE, {
    attempt_id: ATTEMPT,
    patch: expect.objectContaining({
      status: 'waiting',
      cause: 'landing_deploy_wait',
      quickfix_landing: expect.objectContaining({
        cursor: 'repo_operations',
        head_sha: HEAD_SHA,
        reason: null,
        deploy_wait: expect.objectContaining({
          operation_id: 'deploy-1',
          repo: REPO,
          target_base: 'main',
          state: 'queued',
          started_at: null
        })
      })
    })
  });
  expect(calls.indexOf('wake:deploy-1')).toBeGreaterThan(
    calls.lastIndexOf('store:update:repo_operations:null')
  );
  expect(repoOperations.waitForDeployTerminal).not.toHaveBeenCalled();
  expect(calls).not.toContain('worktree:removeCompleted');
  expect(calls).not.toContain('bd:setStatus:closed');
});

test('keeps the saved wait when waking the executor fails', async () => {
  const { landing, store } = makeLanding({
    config: { ok: true, present: true },
    deploy: { ok: true, operation_id: 'deploy-1' },
    evidence: { state: 'queued' },
    wakeDeploy: () => {
      throw new Error('executor unavailable');
    }
  });

  const result = await settle(landing);

  expect(result).toEqual({ ok: true, pending: true });
  expect(store.updateAttempt.mock.lastCall?.[1].patch).toMatchObject({
    cause: 'landing_deploy_wait',
    quickfix_landing: { deploy_wait: { operation_id: 'deploy-1' } }
  });
});

const SAVED_DEPLOY = Object.freeze({
  bead_id: BEAD,
  attempt_id: ATTEMPT,
  target_base: 'main',
  merged_sha: HEAD_SHA,
  repo: REPO,
  operation_id: 'deploy-1',
  state: /** @type {const} */ ('queued'),
  started_at: null
});

const SAVED_WAIT = Object.freeze({
  cursor: 'repo_operations',
  head_sha: HEAD_SHA,
  reason: null,
  deploy_wait: SAVED_DEPLOY
});

test.each(['branch', 'close', 'done'])(
  'rechecks the window before %s after an asynchronous read',
  async (boundary) => {
    const { landing, calls, repoOperations } = makeLanding({
      attemptStatus: 'waiting',
      attemptCause: 'landing_deploy_wait',
      landingProgress: {
        ...SAVED_WAIT,
        cursor: 'post_merge_jobs',
        deploy_wait: { ...SAVED_DEPLOY, state: 'succeeded' }
      }
    });
    const blocked = () =>
      boundary === 'branch'
        ? calls.some((line) => line.includes('rev-parse --verify'))
        : calls.includes(
            boundary === 'close'
              ? 'worktree:removeCompleted'
              : 'bd:readStatus:closed'
          );

    const result = await landing.settle({
      attempt_id: ATTEMPT,
      bead_id: BEAD,
      target_base: 'main',
      observe_current: () => !blocked()
    });

    expect(result).toEqual({ ok: true, pending: true });
    expect(calls).not.toContain(
      boundary === 'branch'
        ? 'worktree:removeCompleted'
        : boundary === 'close'
          ? 'bd:setStatus:closed'
          : 'store:moveToDone'
    );
    expect(repoOperations.ensureDeploy).not.toHaveBeenCalled();
  }
);

test('late delivery observes a lost deploy reply across restart without submitting twice', async () => {
  const retry = {
    cause: 'network',
    next_at: null,
    origin_attempt_id: ATTEMPT,
    attempts: 1,
    max: 3
  };
  const attempt = makeAttempt({
    attempt_id: ATTEMPT,
    bead_id: BEAD,
    repo: REPO,
    quickfix_lane: true,
    status: 'retry_wait',
    retry,
    late_delivery: {
      kind: 'push',
      state: 'adopted',
      target: HEAD_SHA,
      reason: null,
      notified: false,
      at: 100,
      origin_attempt_id: ATTEMPT,
      attempts: 1
    }
  });
  const input = {
    attempt_id: ATTEMPT,
    bead_id: BEAD,
    target_base: 'main',
    ended_attempt: attempt,
    confirmed_push: { sha: HEAD_SHA, target: null },
    before_effect: async () => true
  };
  const first = makeLanding({ config: { ok: true, present: true } });
  first.store.snapshot.mockImplementation(
    () => /** @type {any} */ ({ attempts: { [ATTEMPT]: attempt } })
  );
  first.store.updateAttempt.mockImplementation((_ws, change) => {
    Object.assign(attempt, change.patch);
    return { ok: true };
  });
  first.repoOperations.ensureDeploy.mockRejectedValueOnce(
    new Error('response lost')
  );

  const lost = await first.landing.settle(input);
  const restored = makeLanding({
    config: { ok: true, present: true },
    lookupDeploy: 'replacement-job',
    evidence: { state: 'succeeded' }
  });
  restored.store.snapshot.mockImplementation(
    () => /** @type {any} */ ({ attempts: { [ATTEMPT]: attempt } })
  );
  const result = await restored.landing.settle(input);

  expect(lost).toEqual({ ok: true, pending: true });
  expect(attempt.quickfix_landing?.deploy_submitting).toBe(true);
  expect(first.repoOperations.ensureDeploy).toHaveBeenCalledOnce();
  expect(restored.repoOperations.ensureDeploy).not.toHaveBeenCalled();
  expect(restored.repoOperations.deploymentEvidence).toHaveBeenCalledWith(
    'replacement-job',
    expect.objectContaining({ merged_sha: HEAD_SHA })
  );
  expect(result).toEqual({ ok: true });
  expect(restored.store.moveToDone).toHaveBeenCalledOnce();
});

test('adopts a deploy already admitted before the attempt wait was saved', async () => {
  const { landing, repoOperations } = makeLanding({
    landingProgress: {
      cursor: 'repo_operations',
      head_sha: HEAD_SHA,
      reason: null,
      deploy_submitting: true
    },
    lookupDeploy: 'deploy-1',
    evidence: { state: 'running' }
  });

  const result = await settle(landing);

  expect(result).toEqual({ ok: true, pending: true });
  expect(repoOperations.ensureDeploy).not.toHaveBeenCalled();
});

test('keeps an admitted deployment waiting when the evidence is temporarily unavailable', async () => {
  const { landing, store, repoOperations } = makeLanding({
    landingProgress: SAVED_WAIT,
    attemptStatus: 'waiting',
    attemptCause: 'landing_deploy_wait'
  });
  repoOperations.deploymentEvidence.mockRejectedValueOnce(
    new Error('temporary read error')
  );

  const result = await settle(landing);

  expect(result).toEqual({ ok: true, pending: true });
  expect(store.updateAttempt).not.toHaveBeenCalled();
  expect(repoOperations.ensureDeploy).not.toHaveBeenCalled();
});

test('retains confirmed deployment progress when the Bead read fails', async () => {
  const { landing, store } = makeLanding({
    landingProgress: SAVED_WAIT,
    attemptStatus: 'waiting',
    attemptCause: 'landing_deploy_wait',
    evidence: { state: 'succeeded' },
    readIssueThrows: true
  });

  const result = await settle(landing);

  expect(result).toMatchObject({ ok: false, reason: 'bd_read_failed' });
  expect(store.updateAttempt.mock.lastCall?.[1].patch).toMatchObject({
    quickfix_landing: {
      cursor: 'post_merge_jobs',
      head_sha: HEAD_SHA,
      reason: 'bd_read_failed',
      deploy_wait: { ...SAVED_DEPLOY, state: 'succeeded' }
    }
  });
});

test.each([
  [
    'lost operation',
    SAVED_WAIT,
    { state: 'failed', code: 'repo_operation_missing' },
    'repo_operation_missing'
  ],
  [
    'changed branch',
    { ...SAVED_WAIT, deploy_wait: { ...SAVED_DEPLOY, target_base: 'other' } },
    { state: 'succeeded' },
    'repo_operation_subject_not_contained'
  ]
])(
  'stops an admitted deployment on %s',
  async (_name, progress, evidence, reason) => {
    const { landing, repoOperations, bd } = makeLanding({
      landingProgress: progress,
      evidence
    });

    const result = await settle(landing);

    expect(result).toMatchObject({
      ok: false,
      reason,
      step: 'repo_operations'
    });
    expect(repoOperations.ensureDeploy).not.toHaveBeenCalled();
    expect(bd.setStatus).not.toHaveBeenCalled();
  }
);

test('refuses to acknowledge a deploy wait the queue could not save', async () => {
  const { landing, store, bd } = makeLanding({
    landingProgress: SAVED_WAIT,
    evidence: { state: 'running' }
  });
  store.updateAttempt.mockReturnValueOnce({ ok: false });

  await expect(settle(landing)).rejects.toThrow(
    'landing progress could not be saved'
  );

  expect(bd.setStatus).not.toHaveBeenCalled();
});

test('skips deploy success when the implementation attempt changed during observation', async () => {
  const { landing, store, bd } = makeLanding({
    landingProgress: SAVED_WAIT,
    evidence: { state: 'succeeded' }
  });

  const result = await landing.settle({
    attempt_id: ATTEMPT,
    bead_id: BEAD,
    target_base: 'main',
    observe_current: () => false
  });

  expect(result).toEqual({ ok: true, pending: true });
  expect(store.updateAttempt).not.toHaveBeenCalled();
  expect(bd.setStatus).not.toHaveBeenCalled();
});

test('continues at parent close after restoring a confirmed deploy and completed cleanup', async () => {
  const { landing, repoOperations, worktree, bd } = makeLanding({
    attemptStatus: 'waiting',
    attemptCause: 'landing_deploy_wait',
    landingProgress: {
      ...SAVED_WAIT,
      cursor: 'parent_close',
      deploy_wait: { ...SAVED_DEPLOY, state: 'succeeded' }
    }
  });

  const close = vi.spyOn(bd, 'closeForced');

  expect(await settle(landing)).toEqual({ ok: true });

  expect(close).toHaveBeenCalledExactlyOnceWith(BEAD, 'landed: ' + HEAD_SHA);
  expect(repoOperations.deploymentEvidence).not.toHaveBeenCalled();
  expect(worktree.removeCompleted).not.toHaveBeenCalled();
  expect(bd.setStatus).toHaveBeenCalledExactlyOnceWith(BEAD, 'closed');
});

test('restores resolved after a direct landing close loses readback', async () => {
  const { landing, bd } = makeLanding();
  bd.readStatus.mockRejectedValueOnce(new Error('unavailable'));

  await settle(landing);

  expect(bd.setStatus.mock.calls).toEqual([
    [BEAD, 'closed'],
    [BEAD, 'resolved']
  ]);
});

test('propagates terminal deployment failure', async () => {
  const { landing } = makeLanding({
    config: { ok: true, present: true },
    deploy: {
      ok: true,
      inert: false,
      operation_id: 'deploy-1',
      timeout_ms: 500
    },
    evidence: { state: 'failed', code: 'deploy_script_failed' }
  });

  const result = await settle(landing);

  expect(result).toEqual({
    ok: false,
    incident: expect.any(String),
    reason: 'deploy_script_failed',
    step: 'repo_operations'
  });
});

test('records the failed deploy run on the landing failure', async () => {
  const { landing, store } = makeLanding({
    config: { ok: true, present: true },
    deploy: {
      ok: true,
      inert: false,
      operation_id: 'deploy-1',
      timeout_ms: 500
    },
    evidence: {
      state: 'failed',
      operation_id: 'deploy-2',
      code: 'deploy_script_failed'
    }
  });

  await settle(landing);

  expect(
    store.updateAttempt.mock.calls.at(-1)?.[1].patch.quickfix_landing
  ).toMatchObject({
    cursor: 'repo_operations',
    reason: 'deploy_script_failed',
    deploy_operation_id: 'deploy-2'
  });
});

test('ties a deploy landing failure to its repo operation as the incident', async () => {
  const timeline = timelineRecorder();
  const { landing, store } = makeLanding({
    timeline,
    config: { ok: true, present: true },
    deploy: {
      ok: true,
      inert: false,
      operation_id: 'deploy-1',
      timeout_ms: 500
    },
    evidence: {
      state: 'failed',
      operation_id: 'deploy-2',
      code: 'script_failed'
    }
  });

  const result = /** @type {any} */ (await settle(landing));

  expect(result.incident).toBe('deploy-2');
  expect(
    store.updateAttempt.mock.calls.at(-1)?.[1].patch.quickfix_landing
  ).toMatchObject({ incident: 'deploy-2' });
  expect(timeline.events.at(-1)).toMatchObject({
    seq: 'repo_operations:failed:deploy-2',
    code: 'script_failed',
    incident: 'deploy-2',
    summary: '착지 실패 — 스크립트가 0이 아닌 코드로 끝났습니다 (배포 실행)'
  });
});

test('records the deploy run a pre-spawn failure settled on the landing failure', async () => {
  const { landing, store } = makeLanding({
    config: { ok: true, present: true },
    deploy: {
      ok: false,
      code: 'repo_ops_worktree_align_failed',
      operation_id: 'deploy-1'
    }
  });

  await settle(landing);

  expect(
    store.updateAttempt.mock.calls.at(-1)?.[1].patch.quickfix_landing
  ).toMatchObject({
    cursor: 'repo_operations',
    reason: 'repo_ops_worktree_align_failed',
    deploy_operation_id: 'deploy-1'
  });
});

const FAILED_DEPLOY_PROGRESS = Object.freeze({
  cursor: 'repo_operations',
  head_sha: HEAD_SHA,
  reason: 'deploy_script_failed'
});

/**
 * Run the standard settlement input as the person's resume click.
 *
 * @param {ReturnType<typeof createQuickfixLanding>} landing
 */
function settleRetry(landing) {
  return landing.settle({
    attempt_id: ATTEMPT,
    bead_id: BEAD,
    target_base: 'main',
    job_retry: true
  });
}

test('authorizes one deploy retry when a person resumes a repo_operations failure', async () => {
  const { landing, repoOperations } = makeLanding({
    landingProgress: FAILED_DEPLOY_PROGRESS,
    config: { ok: true, present: true },
    deploy: { ok: true, inert: false, operation_id: 'deploy-2' }
  });

  await settleRetry(landing);

  expect(repoOperations.ensureDeploy).toHaveBeenCalledWith({
    target_base: 'main',
    target_sha: HEAD_SHA,
    subjects: [{ bead_id: BEAD, merged_sha: HEAD_SHA }],
    enqueue_only: true,
    retry_authorized: true
  });
});

test.each([
  { reason: 'deploy_script_failed', deploy_operation_id: 'deploy-1' },
  { reason: 'condition_wait' }
])(
  'refuses a changed review head on deploy recovery ($reason)',
  async (failure) => {
    const { landing, repoOperations, store } = makeLanding({
      landingProgress: { ...FAILED_DEPLOY_PROGRESS, ...failure },
      attemptStatus: 'failed',
      receipt: `reviewer@${'f'.repeat(40)}`,
      config: { ok: true, present: true },
      deploy: { ok: true, inert: true }
    });

    const result = await settleRetry(landing);

    expect(result).toMatchObject({ ok: false, reason: 'head_mismatch' });
    expect(store.updateAttempt.mock.lastCall?.[1].patch).toMatchObject({
      quickfix_landing: { cursor: 'repo_operations', head_sha: HEAD_SHA }
    });
    expect(repoOperations.ensureDeploy).not.toHaveBeenCalled();
  }
);

test('keeps a retried deploy row waiting while the new run is out', async () => {
  const { landing, store } = makeLanding({
    landingProgress: FAILED_DEPLOY_PROGRESS,
    config: { ok: true, present: true },
    deploy: { ok: true, inert: false, operation_id: 'deploy-2' },
    evidence: { state: 'running', started_at: 432 }
  });

  await settleRetry(landing);
  expect(store.updateAttempt.mock.lastCall?.[1].patch).toMatchObject({
    status: 'waiting',
    quickfix_landing: {
      cursor: 'repo_operations',
      head_sha: HEAD_SHA,
      reason: null,
      deploy_wait: {
        operation_id: 'deploy-2',
        state: 'running',
        started_at: 432
      }
    }
  });
});

test('adopts a legacy pending deployment without issuing another retry', async () => {
  const { landing, repoOperations } = makeLanding({
    landingProgress: {
      ...FAILED_DEPLOY_PROGRESS,
      reason: 'repo_operation_pending'
    },
    lookupDeploy: 'deploy-2',
    evidence: { state: 'queued' }
  });

  const result = await settleRetry(landing);

  expect(result).toEqual({ ok: true, pending: true });
  expect(repoOperations.ensureDeploy).not.toHaveBeenCalled();
});

test('reports a legacy pending deploy whose operation record is missing', async () => {
  const { landing, repoOperations } = makeLanding({
    landingProgress: {
      ...FAILED_DEPLOY_PROGRESS,
      reason: 'repo_operation_pending'
    },
    attemptStatus: 'failed'
  });

  const result = await landing.settle({
    attempt_id: ATTEMPT,
    bead_id: BEAD,
    target_base: 'main',
    observe_current: () => true
  });

  expect(result).toMatchObject({
    ok: false,
    reason: 'repo_operation_missing',
    step: 'repo_operations'
  });
  expect(repoOperations.ensureDeploy).not.toHaveBeenCalled();
});

test('closes the Bead after an authorized deploy retry succeeds', async () => {
  const { landing, calls } = makeLanding({
    landingProgress: FAILED_DEPLOY_PROGRESS,
    config: { ok: true, present: true },
    deploy: { ok: true, inert: false, operation_id: 'deploy-2' },
    evidence: { state: 'succeeded' }
  });

  const result = await settleRetry(landing);

  expect(result).toEqual({ ok: true });
  expect(calls).toContain('worktree:removeCompleted');
  expect(calls).toContain('bd:setStatus:closed');
});

test('withholds deploy retry authority from a resume without the person click', async () => {
  const { landing, repoOperations } = makeLanding({
    landingProgress: FAILED_DEPLOY_PROGRESS,
    config: { ok: true, present: true },
    deploy: { ok: true, inert: true }
  });

  await settle(landing);

  expect(repoOperations.ensureDeploy).toHaveBeenCalledWith({
    target_base: 'main',
    target_sha: HEAD_SHA,
    subjects: [{ bead_id: BEAD, merged_sha: HEAD_SHA }],
    enqueue_only: true
  });
});

test('withholds deploy retry authority when the person resumes an earlier step', async () => {
  const { landing, repoOperations } = makeLanding({
    landingProgress: {
      cursor: 'base_containment',
      head_sha: HEAD_SHA,
      reason: 'containment_unobservable'
    },
    config: { ok: true, present: true },
    deploy: { ok: true, inert: true }
  });

  await settleRetry(landing);

  expect(repoOperations.ensureDeploy).toHaveBeenCalledWith({
    target_base: 'main',
    target_sha: HEAD_SHA,
    subjects: [{ bead_id: BEAD, merged_sha: HEAD_SHA }],
    enqueue_only: true
  });
});

describe('deploy condition wait recheck (dotfiles-rnyd9)', () => {
  const CONDITION_WAIT_PROGRESS = Object.freeze({
    cursor: 'repo_operations',
    head_sha: HEAD_SHA,
    reason: 'condition_wait'
  });

  test('stops the landing on the condition wait the deploy settled on', async () => {
    const { landing } = makeLanding({
      config: { ok: true, present: true },
      deploy: { ok: true, inert: false, operation_id: 'deploy-1' },
      evidence: { state: 'failed', code: 'condition_wait' }
    });

    const result = await settle(landing);

    expect(result).toEqual({
      ok: false,
      incident: expect.any(String),
      reason: 'condition_wait',
      step: 'repo_operations'
    });
  });

  test('names a condition wait on the history as a wait', async () => {
    const timeline = timelineRecorder();
    const { landing } = makeLanding({
      timeline,
      config: { ok: true, present: true },
      deploy: { ok: true, inert: false, operation_id: 'deploy-1' },
      evidence: { state: 'failed', code: 'condition_wait' }
    });

    await settle(landing);

    const stop = timeline.events.find(
      (event) => event.seq === 'repo_operations:failed'
    );
    expect(stop?.summary).toMatch(/^배포 조건 대기 — /);
  });

  test('keeps one history line for a repeated condition wait', async () => {
    const timeline = timelineRecorder();
    const { landing } = makeLanding({
      timeline,
      landingProgress: CONDITION_WAIT_PROGRESS,
      config: { ok: true, present: true },
      deploy: { ok: true, inert: false, operation_id: 'deploy-2' },
      evidence: { state: 'failed', code: 'condition_wait' }
    });

    await settle(landing);
    await settle(landing);

    const stops = new Set(
      timeline.events
        .filter((event) => String(event.seq).endsWith(':failed'))
        .map((event) => event.seq)
    );
    expect([...stops]).toEqual(['repo_operations:failed']);
  });

  test('passes no person authority on the automatic recheck', async () => {
    const { landing, repoOperations } = makeLanding({
      landingProgress: CONDITION_WAIT_PROGRESS,
      config: { ok: true, present: true },
      deploy: { ok: true, inert: true }
    });

    await settle(landing);

    expect(repoOperations.ensureDeploy.mock.calls[0][0]).not.toHaveProperty(
      'retry_authorized'
    );
  });

  test('keeps the rechecked row on the settlement resume while the new run is out', async () => {
    const { landing, store } = makeLanding({
      landingProgress: CONDITION_WAIT_PROGRESS,
      config: { ok: true, present: true },
      deploy: { ok: true, inert: false, operation_id: 'deploy-2' },
      evidence: { state: 'running' }
    });

    await settle(landing);
    expect(store.updateAttempt.mock.lastCall?.[1].patch).toMatchObject({
      status: 'waiting',
      quickfix_landing: {
        cursor: 'repo_operations',
        head_sha: HEAD_SHA,
        reason: null,
        deploy_wait: { operation_id: 'deploy-2', state: 'running' }
      }
    });
  });

  test('continues the recheck that succeeded through cleanup and the close', async () => {
    const { landing, calls } = makeLanding({
      landingProgress: CONDITION_WAIT_PROGRESS,
      config: { ok: true, present: true },
      deploy: { ok: true, inert: false, operation_id: 'deploy-2' },
      evidence: { state: 'succeeded' }
    });

    const result = await settle(landing);

    expect(result).toEqual({ ok: true });
    expect(calls).toContain('worktree:removeCompleted');
    expect(calls).toContain('bd:setStatus:closed');
  });
});

test('cleans branch before closing parent', async () => {
  const { landing, calls } = makeLanding();

  await settle(landing);

  expect(calls.indexOf('store:update:branch_cleanup:null')).toBeLessThan(
    calls.indexOf('worktree:removeCompleted')
  );
  expect(calls.indexOf('worktree:removeCompleted')).toBeLessThan(
    calls.indexOf('store:update:parent_close:null')
  );
  expect(calls.indexOf('store:update:parent_close:null')).toBeLessThan(
    calls.indexOf('bd:setStatus:closed')
  );
});

test('removes the owned worktree against the fetched base that contains the head', async () => {
  const { landing, worktree } = makeLanding();

  await settle(landing);

  expect(worktree.removeCompleted).toHaveBeenCalledWith({
    repo: REPO,
    branch: BEAD,
    expected_path: `${REPO}/.worktrees/${BEAD}`,
    expected_head: '0'.repeat(40),
    delivered_sha: FETCHED_SHA
  });
  expect(worktree.removeByBranch).not.toHaveBeenCalled();
});

test('fails closed when the owned worktree holds unique work', async () => {
  const { landing } = makeLanding({
    discardResult: { ok: false, removed: false, reason: 'unique' }
  });

  const result = await settle(landing);

  expect(result).toEqual({
    ok: false,
    incident: expect.any(String),
    reason: 'worktree_remove_failed',
    step: 'branch_cleanup',
    detail: {
      manager_reason: 'unique',
      worktree_removed: false,
      branch_removed: false
    }
  });
});

test('records premature close without rewriting Bead status', async () => {
  const { landing, bd } = makeLanding({ status: 'closed' });

  const result = await settle(landing);

  expect(result).toEqual({
    ok: false,
    incident: expect.any(String),
    reason: 'premature_close',
    step: null
  });
  expect(bd.setStatus).not.toHaveBeenCalled();
});

test('settles a refuted no-change close by removing residue only', async () => {
  const { landing, calls, bd, store, worktree, repoOperations } = makeLanding({
    status: 'closed',
    closeReason: 'refuted: 대상 파일이 base에서 이미 timeout을 선언한다'
  });

  const result = await settle(landing);

  expect(result).toEqual({ ok: true });
  expect(worktree.removeCompleted).toHaveBeenCalledWith({
    repo: REPO,
    branch: BEAD,
    expected_path: `${REPO}/.worktrees/${BEAD}`,
    expected_head: '0'.repeat(40),
    delivered_sha: FETCHED_SHA
  });
  expect(store.moveToDone).toHaveBeenCalledWith(
    WORKSPACE,
    expect.objectContaining({
      patch: expect.objectContaining({
        done_kind: 'refuted',
        quickfix_landing: {
          cursor: 'no_change_close',
          head_sha: null,
          reason: null
        }
      })
    })
  );
  expect(bd.readMetadata).not.toHaveBeenCalled();
  expect(bd.setStatus).not.toHaveBeenCalled();
  expect(repoOperations.ensureDeploy).not.toHaveBeenCalled();
  expect(calls).not.toContain('worktree:removeByBranch');
  expect(worktree.removeIfDiscardable).not.toHaveBeenCalled();
});

test('settles a no-delta no-change close without deploying or writing status', async () => {
  const { landing, bd, store, repoOperations } = makeLanding({
    status: 'closed',
    closeReason: 'no-delta: 두 rig 집계가 readback으로 확인됐다'
  });

  const result = await settle(landing);

  expect(result).toEqual({ ok: true });
  expect(store.moveToDone).toHaveBeenCalledWith(
    WORKSPACE,
    expect.objectContaining({
      patch: expect.objectContaining({
        done_kind: 'no_delta',
        quickfix_landing: {
          cursor: 'no_change_close',
          head_sha: null,
          reason: null
        }
      })
    })
  );
  expect(repoOperations.ensureDeploy).not.toHaveBeenCalled();
  expect(bd.setStatus).not.toHaveBeenCalled();
});

test.each([true, false])(
  'W3 moves only the unchanged archived attempt after input (matching %s)',
  async (matching) => {
    const state = fs.mkdtempSync(path.join(os.tmpdir(), 'bdui-qf-archive-'));
    temp_dirs.push(state);
    process.env.XDG_STATE_HOME = state;
    const store = createQueueStore();
    const file = attemptRecordPath(WORKSPACE, BEAD, ATTEMPT);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const ended_attempt = makeAttempt({
      attempt_id: ATTEMPT,
      bead_id: BEAD,
      transport: 'hub',
      session_id: 'restored',
      hub_phase: 'closed',
      status: 'done'
    });
    fs.writeFileSync(
      file,
      JSON.stringify({
        ...ended_attempt,
        session_id: matching ? ended_attempt.session_id : 'different'
      })
    );
    const { bd, gitRun, worktree } = makeLanding();
    const quickfixLanded = vi.fn(async () => {});
    const landing = createQuickfixLanding({
      workspace: WORKSPACE,
      repo: REPO,
      store,
      bd,
      gitRun,
      worktree,
      repoOperations: null,
      notifier: { quickfixLanded }
    });

    const result = await landing.settle({
      attempt_id: ATTEMPT,
      bead_id: BEAD,
      target_base: 'main',
      ended_attempt,
      before_effect: async () => true
    });

    expect(result).toEqual(
      matching ? { ok: true } : { ok: true, pending: true }
    );
    expect(store.snapshot(WORKSPACE).done.map((row) => row.bead_id)).toEqual(
      matching ? [BEAD] : []
    );
    expect(quickfixLanded).toHaveBeenCalledTimes(matching ? 1 : 0);
  }
);

test('W3 rechecks a no-change close before removing the restored worktree', async () => {
  const { landing, worktree } = makeLanding({
    status: 'closed',
    closeReason: 'refuted: already covered'
  });
  const before_effect = vi.fn(async () => false).mockResolvedValueOnce(true);

  const result = await landing.settle({
    attempt_id: ATTEMPT,
    bead_id: BEAD,
    target_base: 'main',
    before_effect,
    ended_attempt: makeAttempt({
      attempt_id: ATTEMPT,
      bead_id: BEAD,
      transport: 'hub',
      hub_phase: 'closed'
    })
  });

  expect(result).toEqual({ ok: true, pending: true });
  expect(worktree.removeCompleted).not.toHaveBeenCalled();
});

test('rejects a no-delta close_reason without a space after the prefix', async () => {
  const { landing } = makeLanding({
    status: 'closed',
    closeReason: 'no-delta:근거'
  });

  const result = await settle(landing);

  expect(result).toEqual({
    ok: false,
    reason: 'premature_close',
    step: null,
    incident: expect.any(String)
  });
});

test('rejects multi-line no-delta close_reason', async () => {
  const { landing } = makeLanding({
    status: 'closed',
    closeReason: 'no-delta: 첫 줄\n둘째 줄'
  });

  const result = await settle(landing);

  expect(result).toEqual({
    ok: false,
    reason: 'premature_close',
    step: null,
    incident: expect.any(String)
  });
});

test('rejects closed Bead whose close_reason is not the contract refuted form', async () => {
  const { landing, worktree, store } = makeLanding({
    status: 'closed',
    closeReason: 'done: landed manually'
  });

  const result = await settle(landing);

  expect(result).toEqual({
    ok: false,
    incident: expect.any(String),
    reason: 'premature_close',
    step: null
  });
  expect(worktree.removeIfDiscardable).not.toHaveBeenCalled();
  expect(store.moveToDone).not.toHaveBeenCalled();
});

test('rejects multi-line refuted close_reason', async () => {
  const { landing } = makeLanding({
    status: 'closed',
    closeReason: 'refuted: 첫 줄\n둘째 줄'
  });

  const result = await settle(landing);

  expect(result).toEqual({
    ok: false,
    reason: 'premature_close',
    step: null,
    incident: expect.any(String)
  });
});

test('preserves non-discardable residue on a refuted close', async () => {
  const { landing, store } = makeLanding({
    status: 'closed',
    closeReason: 'refuted: 근거',
    discardResult: { ok: false, removed: false, reason: 'unique' }
  });

  const result = await settle(landing);

  expect(result).toEqual({
    ok: false,
    incident: expect.any(String),
    reason: 'worktree_remove_failed',
    step: 'no_change_close',
    detail: {
      manager_reason: 'unique',
      worktree_removed: false,
      branch_removed: false
    }
  });
  expect(store.updateAttempt).toHaveBeenLastCalledWith(WORKSPACE, {
    attempt_id: ATTEMPT,
    patch: {
      quickfix_landing: {
        cursor: 'no_change_close',
        head_sha: null,
        reason: 'worktree_remove_failed',
        incident: expect.any(String),
        failed_step: 'no_change_close',
        cleanup_detail: {
          manager_reason: 'unique',
          worktree_removed: false,
          branch_removed: false
        }
      }
    }
  });
  expect(store.moveToDone).not.toHaveBeenCalled();
});

test('preserves partial no-change cleanup progress when branch deletion fails', async () => {
  const { landing, store } = makeLanding({
    status: 'closed',
    closeReason: 'no-delta: 이미 base에 반영됐다',
    discardResult: {
      ok: false,
      removed: true,
      reason: 'ref_delete_failed',
      worktree_removed: true,
      branch_removed: false
    }
  });

  const result = await settle(landing);

  expect(result).toEqual({
    ok: false,
    incident: expect.any(String),
    reason: 'local_branch_delete_failed',
    step: 'no_change_close',
    detail: {
      manager_reason: 'ref_delete_failed',
      worktree_removed: true,
      branch_removed: false
    }
  });
  expect(
    store.updateAttempt.mock.calls.at(-1)?.[1].patch.quickfix_landing
  ).toMatchObject({
    reason: 'local_branch_delete_failed',
    cleanup_detail: {
      manager_reason: 'ref_delete_failed',
      worktree_removed: true,
      branch_removed: false
    }
  });
});

test('fails refuted close observably when base cannot be fetched', async () => {
  const { landing, worktree } = makeLanding({
    status: 'closed',
    closeReason: 'refuted: 근거',
    fetchCode: 1
  });

  const result = await settle(landing);

  expect(result).toEqual({
    ok: false,
    incident: expect.any(String),
    reason: 'containment_unobservable',
    step: 'no_change_close'
  });
  expect(worktree.removeCompleted).not.toHaveBeenCalled();
});

test('observes landed failure facts without starting deployment or resolving', async () => {
  const { landing, bd, repoOperations } = makeLanding({
    config: { ok: true, present: true },
    exactDeploy: { operation_id: 'deploy-1', timeout_ms: 500 },
    evidence: { state: 'succeeded', operation_id: 'deploy-1' }
  });

  const facts = await landing.observeFailureFacts({
    attempt_id: ATTEMPT,
    bead_id: BEAD,
    target_base: 'main'
  });

  expect(facts).toEqual({
    push: { observed: true, head_sha: HEAD_SHA },
    verification: {
      observed: true,
      head_sha: HEAD_SHA,
      matches_push: true
    },
    remote: { state: 'contained', base_sha: FETCHED_SHA },
    deployment: { state: 'succeeded', operation_id: 'deploy-1' }
  });
  expect(repoOperations.ensureDeploy).not.toHaveBeenCalled();
  expect(repoOperations.findExactDeployOperation).toHaveBeenCalledWith({
    target_base: 'main',
    bead_id: BEAD,
    merged_sha: HEAD_SHA
  });
  expect(bd.setStatus).not.toHaveBeenCalled();
});

test('preserves the covering deployment identity in reported failure facts', async () => {
  const { landing } = makeLanding({
    config: { ok: true, present: true },
    exactDeploy: { operation_id: 'deploy-1', timeout_ms: 500 },
    evidence: {
      state: 'succeeded',
      operation_id: 'deploy-covering',
      covered_operation_id: 'deploy-1'
    }
  });

  const facts = await landing.observeFailureFacts({
    attempt_id: ATTEMPT,
    bead_id: BEAD,
    target_base: 'main'
  });

  expect(facts.deployment).toEqual({
    state: 'succeeded',
    operation_id: 'deploy-covering',
    covered_operation_id: 'deploy-1'
  });
});

test('resumes completed parent close without rewriting Bead status', async () => {
  const quickfixLanded = vi.fn(async () => {});
  const { landing, bd, store } = makeLanding({
    status: 'closed',
    landingProgress: {
      cursor: 'parent_close',
      head_sha: HEAD_SHA,
      reason: null
    },
    notifier: { quickfixLanded }
  });

  const result = await settle(landing);

  expect(result).toEqual({ ok: true });
  expect(store.moveToDone).toHaveBeenCalled();
  expect(bd.setStatus).not.toHaveBeenCalled();
  expect(quickfixLanded).not.toHaveBeenCalled();
});

test('resumes branch cleanup without a worktree', async () => {
  const { landing, gitRun, worktree } = makeLanding({
    worktreeExists: false,
    landingProgress: {
      cursor: 'branch_cleanup',
      head_sha: HEAD_SHA,
      reason: null
    }
  });

  const result = await settle(landing);

  expect(result).toEqual({ ok: true });
  expect(gitRun).not.toHaveBeenCalledWith(['rev-parse', 'HEAD'], {
    cwd: `${REPO}/.worktrees/${BEAD}`
  });
  expect(worktree.removeCompleted).toHaveBeenCalledWith({
    repo: REPO,
    branch: BEAD,
    expected_path: `${REPO}/.worktrees/${BEAD}`,
    expected_head: '0'.repeat(40),
    delivered_sha: FETCHED_SHA
  });
});

test('rejects receipt mismatch against durable branch cleanup head', async () => {
  const durable_head_sha = 'b'.repeat(40);
  const { landing } = makeLanding({
    worktreeExists: false,
    landingProgress: {
      cursor: 'branch_cleanup',
      head_sha: durable_head_sha,
      reason: null
    }
  });

  const result = await settle(landing);

  expect(result).toEqual({
    ok: false,
    incident: expect.any(String),
    reason: 'head_mismatch',
    step: null
  });
});

test('keeps the branch_cleanup cursor and stored head when a resume fails its base fetch', async () => {
  const { landing, store } = makeLanding({
    fetchCode: 1,
    landingProgress: {
      cursor: 'branch_cleanup',
      head_sha: HEAD_SHA,
      reason: 'local_branch_delete_failed'
    }
  });

  const result = await settle(landing);

  expect(result).toEqual({
    ok: false,
    incident: expect.any(String),
    reason: 'containment_unobservable',
    step: 'base_containment'
  });
  expect(store.updateAttempt).toHaveBeenLastCalledWith(WORKSPACE, {
    attempt_id: ATTEMPT,
    patch: {
      quickfix_landing: {
        cursor: 'branch_cleanup',
        head_sha: HEAD_SHA,
        reason: 'containment_unobservable',
        incident: expect.any(String),
        failed_step: 'base_containment'
      }
    }
  });
});

test('names the step a resumed landing failed at apart from its resume cursor', async () => {
  const { landing, store } = makeLanding({
    fetchCode: 1,
    landingProgress: {
      cursor: 'branch_cleanup',
      head_sha: HEAD_SHA,
      reason: 'local_branch_delete_failed'
    }
  });

  await settle(landing);

  expect(
    store.updateAttempt.mock.calls.at(-1)?.[1].patch.quickfix_landing
  ).toMatchObject({
    cursor: 'branch_cleanup',
    failed_step: 'base_containment'
  });
});

test('keeps the branch_cleanup cursor and stored head on the evidence resolve of a resume', async () => {
  const { landing, store } = makeLanding({
    status: 'in_progress',
    landingProgress: {
      cursor: 'branch_cleanup',
      head_sha: HEAD_SHA,
      reason: 'local_branch_delete_failed'
    }
  });

  await settle(landing);

  expect(store.updateAttempt.mock.calls[0]?.[1].patch.quickfix_landing).toEqual(
    {
      cursor: 'branch_cleanup',
      head_sha: HEAD_SHA,
      reason: null,
      resolved_by: 'worker:evidence'
    }
  );
});

test('keeps the branch_cleanup cursor and stored head on a head_mismatch stop', async () => {
  const { landing, store } = makeLanding({
    landingProgress: {
      cursor: 'branch_cleanup',
      head_sha: 'b'.repeat(40),
      reason: 'local_branch_delete_failed'
    }
  });

  await settle(landing);

  expect(store.updateAttempt).toHaveBeenLastCalledWith(WORKSPACE, {
    attempt_id: ATTEMPT,
    patch: {
      quickfix_landing: {
        cursor: 'branch_cleanup',
        head_sha: 'b'.repeat(40),
        reason: 'head_mismatch',
        incident: expect.any(String)
      }
    }
  });
});

test('moves successful attempt to done', async () => {
  const { landing, store } = makeLanding();

  await settle(landing);

  expect(store.moveToDone).toHaveBeenCalledWith(WORKSPACE, {
    bead_id: BEAD,
    attempt_id: ATTEMPT,
    patch: {
      status: 'done',
      finished_at: 1234,
      quickfix_landing: {
        cursor: 'parent_close',
        head_sha: HEAD_SHA,
        reason: null
      }
    }
  });
});

test('records failure reason without moving attempt to done', async () => {
  const { landing, store } = makeLanding({ containmentCode: 1 });

  await settle(landing);

  expect(store.moveToDone).not.toHaveBeenCalled();
  expect(store.updateAttempt).toHaveBeenLastCalledWith(WORKSPACE, {
    attempt_id: ATTEMPT,
    patch: {
      quickfix_landing: {
        cursor: 'base_containment',
        head_sha: HEAD_SHA,
        reason: 'push_not_contained',
        incident: expect.any(String),
        failed_step: 'base_containment'
      }
    }
  });
});

const BACKUP_RECEIPT = Object.freeze({
  path: '/tmp/example-state/discard-backups/completed-worktree-abc',
  manifest_sha256: 'd'.repeat(64),
  file_count: 2
});

const BACKED_UP_CLEANUP = Object.freeze({
  ok: true,
  removed: true,
  reason: null,
  worktree_removed: true,
  branch_removed: true,
  backup: BACKUP_RECEIPT
});

/**
 * The `quickfix_landing` record of the last store write for one cursor.
 *
 * @param {any} store
 * @param {string} cursor
 */
function lastLandingAt(store, cursor) {
  const writes = store.updateAttempt.mock.calls
    .map((/** @type {any[]} */ call) => call[1].patch.quickfix_landing)
    .filter((/** @type {any} */ landing) => landing.cursor === cursor);
  return writes.at(-1);
}

test('carries a cleanup backup receipt into the parent close step record', async () => {
  const { landing, store } = makeLanding({ discardResult: BACKED_UP_CLEANUP });

  await settle(landing);

  expect(lastLandingAt(store, 'parent_close').cleanup_backup).toEqual(
    BACKUP_RECEIPT
  );
});

test('keeps a cleanup backup receipt on the done record', async () => {
  const { landing, store } = makeLanding({ discardResult: BACKED_UP_CLEANUP });

  await settle(landing);

  expect(
    /** @type {any} */ (store.moveToDone.mock.calls.at(-1))[1].patch
      .quickfix_landing
  ).toMatchObject({ cursor: 'parent_close', cleanup_backup: BACKUP_RECEIPT });
});

test('puts the backup receipt in the cleanup failure detail', async () => {
  const { landing, store } = makeLanding({
    discardResult: {
      ok: false,
      removed: true,
      reason: 'ref_delete_failed',
      worktree_removed: true,
      branch_removed: false,
      backup: BACKUP_RECEIPT
    }
  });

  await settle(landing);

  expect(
    store.updateAttempt.mock.calls.at(-1)?.[1].patch.quickfix_landing
      .cleanup_detail
  ).toEqual({
    manager_reason: 'ref_delete_failed',
    worktree_removed: true,
    branch_removed: false,
    backup: BACKUP_RECEIPT
  });
});

test('restores a failed cleanup backup receipt on the rerun that completes', async () => {
  const { landing, store } = makeLanding({
    landingProgress: {
      cursor: 'branch_cleanup',
      head_sha: HEAD_SHA,
      reason: 'local_branch_delete_failed',
      cleanup_detail: {
        manager_reason: 'ref_delete_failed',
        worktree_removed: true,
        branch_removed: false,
        backup: BACKUP_RECEIPT
      }
    }
  });

  await settle(landing);

  expect(
    /** @type {any} */ (store.moveToDone.mock.calls.at(-1))[1].patch
      .quickfix_landing
  ).toMatchObject({ cursor: 'parent_close', cleanup_backup: BACKUP_RECEIPT });
});

test('keeps the backup receipt through the parent close restart shortcut', async () => {
  const { landing, store } = makeLanding({
    status: 'closed',
    landingProgress: {
      cursor: 'parent_close',
      head_sha: HEAD_SHA,
      reason: null,
      cleanup_backup: BACKUP_RECEIPT
    }
  });

  await settle(landing);

  expect(
    /** @type {any} */ (store.moveToDone.mock.calls.at(-1))[1].patch
      .quickfix_landing
  ).toEqual({
    cursor: 'parent_close',
    head_sha: HEAD_SHA,
    reason: null,
    cleanup_backup: BACKUP_RECEIPT
  });
});

test('keeps a no-change cleanup backup receipt on the done record', async () => {
  const { landing, store } = makeLanding({
    status: 'closed',
    closeReason: 'refuted: 근거',
    discardResult: BACKED_UP_CLEANUP
  });

  await settle(landing);

  expect(
    /** @type {any} */ (store.moveToDone.mock.calls.at(-1))[1].patch
      .quickfix_landing
  ).toEqual({
    cursor: 'no_change_close',
    head_sha: null,
    reason: null,
    cleanup_backup: BACKUP_RECEIPT
  });
});

test('records one timeline line for a cleanup that made a backup', async () => {
  const timeline = timelineRecorder();
  const { landing } = makeLanding({
    timeline,
    discardResult: BACKED_UP_CLEANUP
  });

  await settle(landing);

  expect(
    timeline.events.filter((event) => event.detail === BACKUP_RECEIPT.path)
  ).toEqual([
    expect.objectContaining({
      bead_id: BEAD,
      attempt_id: ATTEMPT,
      kind: 'landing_step',
      seq: 'branch_cleanup:backup:completed-worktree-abc:removed',
      summary: '정리 — 커밋 안 된 변경 2개를 백업하고 워크트리를 지움'
    })
  ]);
});

test('records one timeline line for a cleanup that made a backup but kept the worktree', async () => {
  const timeline = timelineRecorder();
  const { landing } = makeLanding({
    timeline,
    discardResult: {
      ok: false,
      removed: false,
      reason: 'identity_changed',
      worktree_removed: false,
      branch_removed: false,
      backup: BACKUP_RECEIPT
    }
  });

  await settle(landing);

  expect(
    timeline.events.filter((event) => event.detail === BACKUP_RECEIPT.path)
  ).toEqual([
    expect.objectContaining({
      bead_id: BEAD,
      attempt_id: ATTEMPT,
      kind: 'landing_step',
      seq: 'branch_cleanup:backup:completed-worktree-abc:kept',
      summary: '정리 — 커밋 안 된 변경 2개를 백업함(워크트리는 남김)'
    })
  ]);
});

test.each(['resolved', 'in_progress', 'changed receipt', 'changed pin'])(
  'settles a confirmed foreign push with %s and no rig log',
  async (scenario) => {
    const { landing, store } = makeLanding({
      status: scenario === 'in_progress' ? scenario : 'resolved',
      receipt:
        'reviewer@' + (scenario === 'changed receipt' ? FETCHED_SHA : HEAD_SHA),
      foreign: { pins: FOREIGN_PINS },
      pushLog: { ok: false, reason: 'absent' }
    });
    const target = {
      repo: FOREIGN_URL,
      path: FOREIGN_PATH,
      base: scenario === 'changed pin' ? 'release' : 'main'
    };

    const result = await landing.settle({
      attempt_id: ATTEMPT,
      bead_id: BEAD,
      target_base: 'main',
      confirmed_push: { sha: HEAD_SHA, target }
    });

    expect(result.ok).toBe(scenario === 'resolved');
    expect(store.moveToDone.mock.calls.length).toBe(
      scenario === 'resolved' ? 1 : 0
    );
  }
);

test('judges a foreign landing in the pinned checkout, not the rig', async () => {
  const { landing, calls } = makeLanding({ foreign: { pins: FOREIGN_PINS } });

  const result = await settle(landing);

  expect(result).toEqual({ ok: true });
  expect(calls).toContain(`foreign-git:fetch --no-tags upstream main`);
  expect(calls).toContain(
    `foreign-git:merge-base --is-ancestor ${HEAD_SHA} ${FOREIGN_TIP}`
  );
  expect(calls.some((call) => call.startsWith('git:merge-base'))).toBe(false);
  expect(calls).not.toContain('repoOperations:hasConfig');
  expect(calls).toContain('worktree:removeCompleted');
  expect(calls).toContain('bd:setStatus:closed');
});

test('reports an unpinned foreign key by name instead of an unobservable containment', async () => {
  const { landing } = makeLanding({
    foreign: { pins: { foreign_repo: FOREIGN_URL, foreign_base: 'main' } }
  });

  const result = await settle(landing);

  expect(result).toEqual({
    ok: false,
    incident: expect.any(String),
    reason: 'foreign_landing_unpinned:foreign_path',
    step: 'base_containment'
  });
});

test.each([
  [
    'relative path',
    { ...FOREIGN_PINS, foreign_path: 'relative/dir' },
    'foreign_path'
  ],
  [
    'base with parent segment',
    { ...FOREIGN_PINS, foreign_base: '../main' },
    'foreign_base'
  ],
  [
    'base with .lock suffix',
    { ...FOREIGN_PINS, foreign_base: 'main.lock' },
    'foreign_base'
  ],
  [
    'base with whitespace',
    { ...FOREIGN_PINS, foreign_base: 'ma in' },
    'foreign_base'
  ],
  ['empty repo', { ...FOREIGN_PINS, foreign_repo: ' ' }, 'foreign_repo']
])('rejects a malformed foreign pin: %s', async (description, pins, key) => {
  const { landing } = makeLanding({ foreign: { pins } });

  const result = await settle(landing);

  expect(result).toEqual({
    ok: false,
    incident: expect.any(String),
    reason: `foreign_landing_unpinned:${key}`,
    step: 'base_containment'
  });
});

test('fails when no remote of the foreign checkout carries the pinned URL', async () => {
  const { landing } = makeLanding({
    foreign: {
      pins: FOREIGN_PINS,
      remotes: { origin: 'git@github.com:other/repo.git' }
    }
  });

  const result = await settle(landing);

  expect(result).toEqual({
    ok: false,
    incident: expect.any(String),
    reason: 'foreign_checkout_unavailable',
    step: 'base_containment'
  });
});

test('fails when the pinned foreign path is not a git checkout', async () => {
  const { landing } = makeLanding({
    foreign: { pins: FOREIGN_PINS, toplevelCode: 128 }
  });

  const result = await settle(landing);

  expect(result).toEqual({
    ok: false,
    incident: expect.any(String),
    reason: 'foreign_checkout_unavailable',
    step: 'base_containment'
  });
});

test('reports push_not_contained from the foreign checkout', async () => {
  const { landing } = makeLanding({
    foreign: { pins: FOREIGN_PINS, containmentCode: 1 }
  });

  const result = await settle(landing);

  expect(result).toEqual({
    ok: false,
    incident: expect.any(String),
    reason: 'push_not_contained',
    step: 'base_containment'
  });
});

test('fails closed when the foreign target declares a deploy handler', async () => {
  const { landing, calls } = makeLanding({
    foreign: {
      pins: FOREIGN_PINS,
      configToml:
        '[verify]\nscript = "repo-ops/script/verify"\n\n[deploy] # declared\nscript = "repo-ops/script/deploy"\n'
    }
  });

  const result = await settle(landing);

  expect(result).toEqual({
    ok: false,
    incident: expect.any(String),
    reason: 'foreign_deploy_unsupported',
    step: 'repo_operations'
  });
  expect(calls).not.toContain('bd:setStatus:closed');
});

test('treats a foreign config without [deploy] as undeclared', async () => {
  const { landing } = makeLanding({
    foreign: {
      pins: FOREIGN_PINS,
      configToml: '[verify]\nscript = "repo-ops/script/verify"\n'
    }
  });

  const result = await settle(landing);

  expect(result).toEqual({ ok: true });
});

test('reports an unparsable foreign config as invalid, never as undeclared', async () => {
  const { landing } = makeLanding({
    foreign: { pins: FOREIGN_PINS, configToml: '[deploy\nscript = 1' }
  });

  const result = await settle(landing);

  expect(result).toEqual({
    ok: false,
    incident: expect.any(String),
    reason: 'repo_ops_config_invalid',
    step: 'repo_operations'
  });
});

test('expands a ~ foreign path against the home directory', async () => {
  const { landing, gitRun } = makeLanding({
    foreign: { pins: { ...FOREIGN_PINS, foreign_path: '~/foreign-target' } }
  });
  gitRun.mockImplementation(async (args, run_options) => {
    if (run_options?.cwd === path.join(os.homedir(), 'foreign-target')) {
      return args[0] === 'rev-parse' && args[1] === '--show-toplevel'
        ? { code: 0, stdout: 'x\n', stderr: '' }
        : args[0] === 'remote' && args.length === 1
          ? { code: 0, stdout: 'origin\n', stderr: '' }
          : args[0] === 'remote'
            ? { code: 0, stdout: `${FOREIGN_URL}\n`, stderr: '' }
            : args[0] === 'fetch'
              ? { code: 0, stdout: '', stderr: '' }
              : args[0] === 'rev-parse'
                ? { code: 0, stdout: `${FOREIGN_TIP}\n`, stderr: '' }
                : args[0] === 'show'
                  ? { code: 128, stdout: '', stderr: 'does not exist' }
                  : { code: 0, stdout: '', stderr: '' };
    }
    if (args[0] === 'fetch') {
      return { code: 0, stdout: '', stderr: '' };
    }
    if (args[0] === 'rev-parse') {
      return { code: 0, stdout: `${FETCHED_SHA}\n`, stderr: '' };
    }
    return { code: 0, stdout: '', stderr: '' };
  });

  const result = await settle(landing);

  expect(result).toEqual({ ok: true });
});

test('restores a deploy wait and its confirmed start from the persisted queue', () => {
  const state_dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bdui-qfl-'));
  temp_dirs.push(state_dir);
  const options = {
    filePathFor: () => path.join(state_dir, 'queue.json')
  };
  const store = createQueueStore(options);
  const progress = {
    cursor: /** @type {const} */ ('repo_operations'),
    head_sha: HEAD_SHA,
    reason: null,
    deploy_wait: {
      ...SAVED_DEPLOY,
      state: /** @type {const} */ ('running'),
      started_at: 123
    }
  };

  store.appendAttempt(WORKSPACE, {
    expected_revision: store.snapshot(WORKSPACE).revision,
    attempt: {
      attempt_id: ATTEMPT,
      bead_id: BEAD,
      quickfix_lane: true,
      status: 'waiting',
      cause: 'landing_deploy_wait',
      quickfix_landing: progress
    }
  });
  const restored = createQueueStore(options);
  const attempt = restored.snapshot(WORKSPACE).attempts[ATTEMPT];

  expect(attempt.quickfix_lane).toBe(true);
  expect(attempt.status).toBe('waiting');
  expect(attempt.quickfix_landing).toEqual(progress);
});

describe('post_merge_jobs step (UI-1eag §3.1)', () => {
  const JOB_NAME = '10-reindex';
  const JOB_BLOB = '1'.repeat(40);
  const JOB_KEY = `${JOB_NAME}@${JOB_BLOB}`;
  const MOVED_HEAD = 'c'.repeat(40);

  /**
   * Build one landing over a REAL queue store, so the job ledger's first
   * claim, its retry swap and its `applied` write are production code. Git,
   * Beads, the worktree and the coordinator's job lane are fakes; the landed
   * tree carries `options.jobs` under `repo-ops/post-merge.d/`.
   *
   * @param {{
   *   jobs?: Array<{ name: string, sha: string }>,
   *   landing?: { cursor: string, head_sha: string|null, reason: string|null },
   *   receipt?: string,
   *   prior?: boolean,
   *   reconcile?: any,
   *   terminal?: any,
   *   jobLane?: boolean
   * }} [options]
   */
  function makeJobLanding(options = {}) {
    const state_dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bdui-qfl-jobs-'));
    temp_dirs.push(state_dir);
    process.env.XDG_STATE_HOME = state_dir;
    const store = createQueueStore({
      filePathFor: () => path.join(state_dir, 'queue.json')
    });
    store.appendAttempt(WORKSPACE, {
      expected_revision: store.snapshot(WORKSPACE).revision,
      attempt: {
        attempt_id: ATTEMPT,
        bead_id: BEAD,
        quickfix_lane: true,
        ...(options.landing
          ? { quickfix_landing: /** @type {any} */ (options.landing) }
          : {})
      }
    });
    if (options.prior) {
      // An earlier run of this key whose outcome nobody recorded: the intent
      // names a real operation, so a retry's supersede lineage has a target.
      store.ensureRepoOperation(WORKSPACE, {
        operation_id: 'job-prior',
        repo_id: REPO,
        kind: 'job',
        subjects: [{ bead_id: BEAD, merged_sha: HEAD_SHA }],
        effective_base_sha: HEAD_SHA,
        target_base: 'main',
        target_sha: HEAD_SHA,
        script_path: `repo-ops/post-merge.d/${JOB_NAME}`,
        script_mode: '100755',
        script_blob_sha: JOB_BLOB
      });
      store.recordPostMergeJobIntent(WORKSPACE, {
        key: JOB_KEY,
        operation_id: 'job-prior',
        repo_id: REPO
      });
    }
    // What a later settlement pass sees changes between passes: the base
    // fetch and the receipt are read here, at each call.
    const world = {
      cleanup_ok: true,
      fetch_ok: true,
      receipt: options.receipt ?? `reviewer@${HEAD_SHA}`
    };
    /** @type {string[]} */
    const calls = [];
    let bead_status = 'resolved';
    const listing = (options.jobs ?? [])
      .map(
        (job) => `100755 blob ${job.sha}\trepo-ops/post-merge.d/${job.name}\0`
      )
      .join('');
    const gitRun = vi.fn(async (/** @type {string[]} */ args) => {
      calls.push(`git:${args.join(' ')}`);
      if (args[0] === 'fetch') {
        return { code: world.fetch_ok ? 0 : 1, stdout: '', stderr: '' };
      }
      if (args[0] === 'merge-base') {
        return { code: 0, stdout: '', stderr: '' };
      }
      if (args[0] === 'rev-parse' && args[1] === 'origin/main') {
        return { code: 0, stdout: `${FETCHED_SHA}\n`, stderr: '' };
      }
      if (args[0] === 'rev-parse' && args[1] === '--verify') {
        return { code: 1, stdout: '', stderr: '' };
      }
      if (args[0] === 'ls-tree' && args[1] === '-z') {
        return { code: 0, stdout: listing, stderr: '' };
      }
      if (args[0] === 'cat-file' && args[1] === 'blob') {
        return { code: 0, stdout: '#!/bin/sh\necho reindex\n', stderr: '' };
      }
      throw new Error(`unexpected git call: ${args.join(' ')}`);
    });
    const bd = {
      readIssue: vi.fn(async () => ({ status: bead_status })),
      readStatus: vi.fn(async () => bead_status),
      setStatus: vi.fn(async (/** @type {string} */ _id, status) => {
        bead_status = status;
      }),
      readMetadata: vi.fn(async (/** @type {string} */ _id, key) =>
        key === 'impl_review' ? world.receipt : null
      )
    };
    const worktree = {
      pathFor: vi.fn(() => `${REPO}/.worktrees/${BEAD}`),
      removeIfDiscardable: vi.fn(async () => ({
        ok: true,
        removed: true,
        reason: null
      })),
      removeCompleted: vi.fn(async () =>
        world.cleanup_ok
          ? { ok: true, removed: true, reason: null }
          : { ok: false, removed: false, reason: 'unique' }
      ),
      withTopologyLock: vi.fn(
        async (/** @type {string} */ _repo, /** @type {() => any} */ fn) => fn()
      )
    };
    let seq = 0;
    /** @type {Record<string, any>} */
    const repoOperations = {
      hasConfig: vi.fn(async () => ({ ok: true, present: false })),
      ensureDeploy: vi.fn(async () => ({ ok: true, inert: true })),
      waitForDeployTerminal: vi.fn(async () => ({ state: 'succeeded' })),
      ...(options.jobLane === false
        ? {}
        : {
            // No advanced deploy HEAD: the landed head is the job target.
            eligibleJobHead: vi.fn(async () => null),
            prepareJob: vi.fn(async () => {
              seq += 1;
              return { ok: true, operation_id: `job-${seq}`, timeout_ms: 1000 };
            }),
            launchJob: vi.fn(async (/** @type {any} */ input) => ({
              ok: true,
              operation_id: input.operation_id
            })),
            reconcileJob: vi.fn(
              async (/** @type {string} */ operation_id) =>
                options.reconcile ?? { state: 'unknown', operation_id }
            ),
            waitForJobTerminal: vi.fn(
              async (/** @type {string} */ operation_id) =>
                options.terminal ?? { state: 'succeeded', operation_id }
            )
          })
    };
    const landing = createQuickfixLanding({
      workspace: WORKSPACE,
      repo: REPO,
      store,
      bd,
      gitRun,
      worktree,
      repoOperations: /** @type {any} */ (repoOperations),
      readPushLog: () => ({ ok: true, entries: [] }),
      now: () => 1234
    });
    return { landing, store, calls, world, worktree, repoOperations, bd };
  }

  /**
   * @param {ReturnType<typeof createQuickfixLanding>} landing
   * @param {boolean} [job_retry]
   */
  function settleJobs(landing, job_retry = false) {
    return landing.settle({
      attempt_id: ATTEMPT,
      bead_id: BEAD,
      target_base: 'main',
      ...(job_retry ? { job_retry: true } : {})
    });
  }

  test.each(['job', 'cleanup', 'close'])(
    'recovers from an interruption just after %s without repeating an effect',
    async (step) => {
      const { landing, store, worktree, repoOperations, bd } = makeJobLanding({
        jobs: [{ name: JOB_NAME, sha: JOB_BLOB }]
      });
      store.updateAttempt(WORKSPACE, {
        attempt_id: ATTEMPT,
        patch: {
          status: 'waiting',
          cause: 'landing_deploy_wait',
          quickfix_landing: {
            cursor: 'post_merge_jobs',
            head_sha: HEAD_SHA,
            reason: null,
            deploy_wait: { ...SAVED_DEPLOY, state: 'succeeded' }
          }
        }
      });
      const input = { attempt_id: ATTEMPT, bead_id: BEAD, target_base: 'main' };
      const allowed = async () =>
        step === 'job'
          ? store.snapshot(WORKSPACE).post_merge_jobs[JOB_KEY]?.state !==
            'applied'
          : step === 'cleanup'
            ? !worktree.removeCompleted.mock.calls.length
            : !bd.setStatus.mock.calls.length;

      const interrupted = await landing.settle({
        ...input,
        before_effect: allowed
      });
      const checkpoint =
        store.snapshot(WORKSPACE).attempts[ATTEMPT].quickfix_landing;
      const recovered = await landing.settle({
        ...input,
        before_effect: async () => true
      });

      expect(interrupted).toEqual({ ok: true, pending: true });
      expect(checkpoint?.cursor).toBe(
        step === 'job' ? 'branch_cleanup' : 'parent_close'
      );
      expect(recovered.ok).toBe(true);
      expect(repoOperations.launchJob).toHaveBeenCalledOnce();
      expect(worktree.removeCompleted).toHaveBeenCalledOnce();
      expect(bd.setStatus).toHaveBeenCalledExactlyOnceWith(BEAD, 'closed');
      expect(repoOperations.ensureDeploy).not.toHaveBeenCalled();
    }
  );

  test('keeps the new failure at cleanup after a linked success', async () => {
    const { landing, store, world, repoOperations, bd } = makeJobLanding();
    world.cleanup_ok = false;
    store.updateAttempt(WORKSPACE, {
      attempt_id: ATTEMPT,
      patch: {
        status: 'waiting',
        cause: 'landing_deploy_wait',
        quickfix_landing: {
          cursor: 'post_merge_jobs',
          head_sha: HEAD_SHA,
          reason: null,
          deploy_wait: { ...SAVED_DEPLOY, state: 'succeeded' }
        }
      }
    });

    const result = await landing.settle({
      attempt_id: ATTEMPT,
      bead_id: BEAD,
      target_base: 'main',
      before_effect: async () => true
    });

    expect(result).toMatchObject({
      ok: false,
      step: 'branch_cleanup',
      reason: 'worktree_remove_failed'
    });
    expect(
      store.snapshot(WORKSPACE).attempts[ATTEMPT].quickfix_landing
    ).toMatchObject({
      failed_step: 'branch_cleanup',
      deploy_wait: { state: 'succeeded' }
    });
    expect(repoOperations.ensureDeploy).not.toHaveBeenCalled();
    expect(bd.setStatus).not.toHaveBeenCalled();
  });

  test('reads the job directory at the receipt-bound landing head', async () => {
    const { landing, calls } = makeLanding();

    await settle(landing);

    expect(calls).toContain(
      `git:ls-tree -z ${HEAD_SHA} -- repo-ops/post-merge.d/`
    );
  });

  test('lands with no job lane when the landed tree has no job directory', async () => {
    const { landing } = makeLanding();

    const result = await settle(landing);

    expect(result).toEqual({ ok: true });
  });

  test('applies a pending job at the receipt-bound landing head', async () => {
    const { landing, repoOperations } = makeJobLanding({
      jobs: [{ name: JOB_NAME, sha: JOB_BLOB }]
    });

    await settleJobs(landing);

    expect(repoOperations.prepareJob).toHaveBeenCalledExactlyOnceWith({
      target_base: 'main',
      target_sha: HEAD_SHA,
      bead_id: BEAD,
      script_path: `repo-ops/post-merge.d/${JOB_NAME}`,
      script_mode: '100755',
      script_blob_sha: JOB_BLOB
    });
  });

  test('records the applied job key in the ledger', async () => {
    const { landing, store } = makeJobLanding({
      jobs: [{ name: JOB_NAME, sha: JOB_BLOB }]
    });

    const result = await settleJobs(landing);

    expect(result).toEqual({ ok: true });
    expect(store.snapshot(WORKSPACE).post_merge_jobs[JOB_KEY]).toMatchObject({
      state: 'applied',
      operation_id: 'job-1'
    });
  });

  test('writes no merge sha on the landed attempt or its done row', async () => {
    const { landing, store } = makeJobLanding({
      jobs: [{ name: JOB_NAME, sha: JOB_BLOB }]
    });

    await settleJobs(landing);

    const snapshot = store.snapshot(WORKSPACE);
    expect(snapshot.attempts[ATTEMPT].merge_sha).toBeNull();
    expect(
      snapshot.done.find((entry) => entry.bead_id === BEAD)?.merge_sha
    ).toBeNull();
  });

  test('records a failed job at the post_merge_jobs step with the runner token', async () => {
    const { landing, store } = makeJobLanding({
      jobs: [{ name: JOB_NAME, sha: JOB_BLOB }],
      terminal: {
        state: 'failed',
        code: 'script_failed',
        log_path: '/tmp/job-1.log'
      }
    });

    const result = await settleJobs(landing);

    expect(result).toEqual({
      ok: false,
      incident: expect.any(String),
      reason: 'script_failed',
      step: 'post_merge_jobs'
    });
    expect(
      store.snapshot(WORKSPACE).attempts[ATTEMPT].quickfix_landing
    ).toEqual({
      cursor: 'post_merge_jobs',
      head_sha: HEAD_SHA,
      reason: 'script_failed',
      incident: expect.any(String),
      failed_step: 'post_merge_jobs'
    });
  });

  test('ties a failed job landing to the job run as the incident', async () => {
    const { landing, store } = makeJobLanding({
      jobs: [{ name: JOB_NAME, sha: JOB_BLOB }],
      terminal: { state: 'failed', code: 'script_failed' }
    });

    const result = /** @type {any} */ (await settleJobs(landing));

    expect(result.incident).toBe('job-1');
    expect(
      store.snapshot(WORKSPACE).attempts[ATTEMPT].quickfix_landing
    ).toMatchObject({ incident: 'job-1' });
  });

  test('stops before branch cleanup when a job fails', async () => {
    const { landing, worktree } = makeJobLanding({
      jobs: [{ name: JOB_NAME, sha: JOB_BLOB }],
      terminal: { state: 'failed', code: 'script_failed' }
    });

    await settleJobs(landing);

    expect(worktree.removeCompleted).not.toHaveBeenCalled();
  });

  test('reports a live job run with the deploy pending token', async () => {
    const { landing } = makeJobLanding({
      jobs: [{ name: JOB_NAME, sha: JOB_BLOB }],
      terminal: { state: 'running' }
    });

    const result = await settleJobs(landing);

    expect(result).toEqual({
      ok: false,
      incident: expect.any(String),
      reason: 'repo_operation_pending',
      step: 'post_merge_jobs'
    });
  });

  test('stops a job landing whose coordinator has no job lane', async () => {
    const { landing } = makeJobLanding({
      jobs: [{ name: JOB_NAME, sha: JOB_BLOB }],
      jobLane: false
    });

    const result = await settleJobs(landing);

    expect(result).toEqual({
      ok: false,
      incident: expect.any(String),
      reason: 'repo_operations_unavailable',
      step: 'post_merge_jobs'
    });
  });

  test('passes an applied job without running it again on a settlement re-run', async () => {
    const { landing, world, repoOperations } = makeJobLanding({
      jobs: [{ name: JOB_NAME, sha: JOB_BLOB }]
    });
    world.cleanup_ok = false;
    await settleJobs(landing);
    world.cleanup_ok = true;

    const result = await settleJobs(landing);

    expect(result).toEqual({ ok: true });
    expect(repoOperations.prepareJob).toHaveBeenCalledOnce();
  });

  test('stops an outcome-unknown job without the person authority', async () => {
    const { landing, repoOperations } = makeJobLanding({
      jobs: [{ name: JOB_NAME, sha: JOB_BLOB }],
      landing: {
        cursor: 'post_merge_jobs',
        head_sha: HEAD_SHA,
        reason: `post_merge_job_outcome_unknown:${JOB_KEY}`
      },
      prior: true,
      reconcile: { state: 'failed', started: true, operation_id: 'job-prior' }
    });

    const result = await settleJobs(landing);

    expect(result).toEqual({
      ok: false,
      incident: expect.any(String),
      reason: `post_merge_job_outcome_unknown:${JOB_KEY}`,
      step: 'post_merge_jobs'
    });
    expect(repoOperations.prepareJob).not.toHaveBeenCalled();
  });

  test('reruns an outcome-unknown job under the person authority at the post_merge_jobs cursor', async () => {
    const { landing, store, repoOperations } = makeJobLanding({
      jobs: [{ name: JOB_NAME, sha: JOB_BLOB }],
      landing: {
        cursor: 'post_merge_jobs',
        head_sha: HEAD_SHA,
        reason: `post_merge_job_outcome_unknown:${JOB_KEY}`
      },
      prior: true,
      reconcile: { state: 'failed', started: true, operation_id: 'job-prior' }
    });

    const result = await settleJobs(landing, true);

    expect(result).toEqual({ ok: true });
    expect(repoOperations.prepareJob).toHaveBeenCalledOnce();
    expect(store.snapshot(WORKSPACE).post_merge_jobs[JOB_KEY]).toMatchObject({
      state: 'applied',
      operation_id: 'job-1'
    });
  });

  test('ignores the person authority when the landing resumes an earlier step', async () => {
    const { landing, repoOperations } = makeJobLanding({
      jobs: [{ name: JOB_NAME, sha: JOB_BLOB }],
      landing: {
        cursor: 'repo_operations',
        head_sha: HEAD_SHA,
        reason: 'deploy_script_failed'
      },
      prior: true,
      reconcile: { state: 'failed', started: true, operation_id: 'job-prior' }
    });

    const result = await settleJobs(landing, true);

    expect(result).toEqual({
      ok: false,
      incident: expect.any(String),
      reason: `post_merge_job_outcome_unknown:${JOB_KEY}`,
      step: 'post_merge_jobs'
    });
    expect(repoOperations.prepareJob).not.toHaveBeenCalled();
  });

  test('runs the jobs of the stored head when a landing resumes at post_merge_jobs', async () => {
    const { landing, calls } = makeJobLanding({
      jobs: [{ name: JOB_NAME, sha: JOB_BLOB }],
      landing: {
        cursor: 'post_merge_jobs',
        head_sha: HEAD_SHA,
        reason: 'repo_operation_pending'
      }
    });

    await settleJobs(landing);

    expect(calls).toContain(
      `git:ls-tree -z ${HEAD_SHA} -- repo-ops/post-merge.d/`
    );
  });

  test('stops on head_mismatch before any job runs when the receipt moved off the stored head', async () => {
    const { landing, calls, repoOperations } = makeJobLanding({
      jobs: [{ name: JOB_NAME, sha: JOB_BLOB }],
      landing: {
        cursor: 'post_merge_jobs',
        head_sha: HEAD_SHA,
        reason: 'repo_operation_pending'
      },
      receipt: `reviewer@${MOVED_HEAD}`
    });

    const result = await settleJobs(landing, true);

    expect(result).toEqual({
      ok: false,
      reason: 'head_mismatch',
      step: null,
      incident: expect.any(String)
    });
    expect(calls.some((call) => call.startsWith('git:ls-tree'))).toBe(false);
    expect(repoOperations.prepareJob).not.toHaveBeenCalled();
  });

  test('keeps the post_merge_jobs cursor and stored head when a resume fails its base fetch', async () => {
    const { landing, store, world } = makeJobLanding({
      jobs: [{ name: JOB_NAME, sha: JOB_BLOB }],
      terminal: { state: 'failed', code: 'script_failed' }
    });
    await settleJobs(landing);
    world.fetch_ok = false;

    const result = await settleJobs(landing);

    expect(result).toEqual({
      ok: false,
      incident: expect.any(String),
      reason: 'containment_unobservable',
      step: 'base_containment'
    });
    expect(
      store.snapshot(WORKSPACE).attempts[ATTEMPT].quickfix_landing
    ).toEqual({
      cursor: 'post_merge_jobs',
      head_sha: HEAD_SHA,
      reason: 'containment_unobservable',
      incident: expect.any(String),
      failed_step: 'base_containment'
    });
  });

  test('stops on head_mismatch before listing jobs when the receipt moves after a failed base fetch', async () => {
    const { landing, store, calls, world, repoOperations } = makeJobLanding({
      jobs: [{ name: JOB_NAME, sha: JOB_BLOB }],
      terminal: { state: 'failed', code: 'script_failed' }
    });
    await settleJobs(landing);
    world.fetch_ok = false;
    await settleJobs(landing);
    world.fetch_ok = true;
    world.receipt = `reviewer@${MOVED_HEAD}`;
    calls.length = 0;
    repoOperations.prepareJob.mockClear();

    const result = await settleJobs(landing, true);

    expect(result).toEqual({
      ok: false,
      reason: 'head_mismatch',
      step: null,
      incident: expect.any(String)
    });
    expect(calls.some((call) => call.startsWith('git:ls-tree'))).toBe(false);
    expect(repoOperations.prepareJob).not.toHaveBeenCalled();
    expect(
      store.snapshot(WORKSPACE).attempts[ATTEMPT].quickfix_landing
    ).toEqual({
      cursor: 'post_merge_jobs',
      head_sha: HEAD_SHA,
      reason: 'head_mismatch',
      incident: expect.any(String)
    });
  });

  test('stops on head_mismatch again on every later resume while the receipt stays moved', async () => {
    const { landing, calls, world, repoOperations } = makeJobLanding({
      jobs: [{ name: JOB_NAME, sha: JOB_BLOB }],
      landing: {
        cursor: 'post_merge_jobs',
        head_sha: HEAD_SHA,
        reason: 'script_failed'
      }
    });
    world.receipt = `reviewer@${MOVED_HEAD}`;
    await settleJobs(landing);

    const result = await settleJobs(landing);

    expect(result).toEqual({
      ok: false,
      reason: 'head_mismatch',
      step: null,
      incident: expect.any(String)
    });
    expect(calls.some((call) => call.startsWith('git:ls-tree'))).toBe(false);
    expect(repoOperations.prepareJob).not.toHaveBeenCalled();
  });

  test('records a job stop of a branch_cleanup-bound resume at the post_merge_jobs cursor', async () => {
    const { landing, store } = makeJobLanding({
      jobs: [{ name: JOB_NAME, sha: JOB_BLOB }],
      landing: {
        cursor: 'branch_cleanup',
        head_sha: HEAD_SHA,
        reason: 'worktree_remove_failed'
      },
      prior: true,
      reconcile: { state: 'failed', started: true, operation_id: 'job-prior' }
    });

    await settleJobs(landing);

    expect(
      store.snapshot(WORKSPACE).attempts[ATTEMPT].quickfix_landing
    ).toEqual({
      cursor: 'post_merge_jobs',
      head_sha: HEAD_SHA,
      reason: `post_merge_job_outcome_unknown:${JOB_KEY}`,
      incident: expect.any(String),
      failed_step: 'post_merge_jobs'
    });
  });

  test('reruns the job under the person authority after a branch_cleanup-bound resume stopped on it', async () => {
    const { landing, repoOperations } = makeJobLanding({
      jobs: [{ name: JOB_NAME, sha: JOB_BLOB }],
      landing: {
        cursor: 'branch_cleanup',
        head_sha: HEAD_SHA,
        reason: 'worktree_remove_failed'
      },
      prior: true,
      reconcile: { state: 'failed', started: true, operation_id: 'job-prior' }
    });
    await settleJobs(landing);

    const result = await settleJobs(landing, true);

    expect(result).toEqual({ ok: true });
    expect(repoOperations.prepareJob).toHaveBeenCalledOnce();
  });

  test('names the re-checked step on the timeline of a resumed post_merge_jobs landing', async () => {
    const timeline = timelineRecorder();
    const { landing } = makeLanding({
      timeline,
      fetchCode: 1,
      landingProgress: {
        cursor: 'post_merge_jobs',
        head_sha: HEAD_SHA,
        reason: 'script_failed'
      }
    });

    await settle(landing);

    expect(timeline.events.at(-1)).toMatchObject({
      kind: 'landing_step',
      seq: expect.stringMatching(/^base_containment:failed:/)
    });
  });

  test('runs no job on a foreign landing', async () => {
    const { landing, calls } = makeLanding({ foreign: { pins: FOREIGN_PINS } });

    await settle(landing);

    expect(calls.some((call) => call.startsWith('git:ls-tree'))).toBe(false);
  });

  test('records no job step on a foreign landing timeline', async () => {
    const timeline = timelineRecorder();
    const { landing } = makeLanding({
      foreign: { pins: FOREIGN_PINS },
      timeline
    });

    await settle(landing);

    expect(timeline.events.map((event) => event.seq)).toEqual([
      'base_containment',
      'repo_operations',
      'branch_cleanup',
      'parent_close'
    ]);
  });
});

describe('local base sync after the close', () => {
  /**
   * A base sync stand-in that logs into the landing's own call order.
   *
   * @param {string[]} calls
   * @param {() => Promise<any>} result
   */
  function baseSyncInto(calls, result) {
    return {
      syncBase: vi.fn(async (target_base, candidate_sha) => {
        calls.push(`baseSync:${target_base}:${candidate_sha}`);
        return result();
      })
    };
  }

  test('runs base sync once with the landed head after the close', async () => {
    const baseSync = baseSyncInto([], async () => ({
      ok: true,
      sha: HEAD_SHA,
      outcome: 'base_sync:synced:fast_forward'
    }));
    const { landing, bd } = makeLanding({ baseSync });

    const result = await settle(landing);

    expect(result).toEqual({ ok: true });
    expect(baseSync.syncBase).toHaveBeenCalledTimes(1);
    expect(baseSync.syncBase).toHaveBeenCalledWith('main', HEAD_SHA);
    expect(bd.setStatus.mock.calls.at(-1)?.[1]).toBe('closed');
    expect(bd.readStatus.mock.invocationCallOrder.at(-1)).toBeLessThan(
      baseSync.syncBase.mock.invocationCallOrder[0]
    );
  });

  test('records the base sync outcome on the bead timeline', async () => {
    const timeline = timelineRecorder();
    const baseSync = baseSyncInto([], async () => ({
      ok: true,
      sha: HEAD_SHA,
      outcome: 'fetch_only:not_on_base'
    }));
    const { landing } = makeLanding({ baseSync, timeline });

    await settle(landing);

    expect(timeline.events.at(-1)).toMatchObject({
      bead_id: BEAD,
      attempt_id: ATTEMPT,
      kind: 'landing_step',
      seq: 'base_sync',
      summary: '로컬 base 동기화 — fetch_only:not_on_base'
    });
  });

  test('keeps the close and its announcement when base sync fails', async () => {
    const quickfixLanded = vi.fn(async () => {});
    const timeline = timelineRecorder();
    const baseSync = baseSyncInto([], async () => {
      throw new Error('helper crashed');
    });
    const { landing, store } = makeLanding({
      baseSync,
      timeline,
      notifier: { quickfixLanded }
    });

    const result = await settle(landing);

    expect(result).toEqual({ ok: true });
    expect(store.moveToDone).toHaveBeenCalledTimes(1);
    expect(quickfixLanded).toHaveBeenCalledTimes(1);
    expect(timeline.events.at(-1).summary).toBe(
      '로컬 base 동기화 — failed:sync_error'
    );
  });

  test.each([
    ['refuted close', { status: 'closed', closeReason: 'refuted: no bug' }],
    ['no-delta close', { status: 'closed', closeReason: 'no-delta: no work' }]
  ])('skips base sync on a %s', async (_name, options) => {
    const baseSync = baseSyncInto([], async () => ({
      ok: true,
      sha: HEAD_SHA,
      outcome: 'fetch_only:not_on_base'
    }));
    const { landing } = makeLanding({ ...options, baseSync });

    const result = await settle(landing);

    expect(result).toEqual({ ok: true });
    expect(baseSync.syncBase).not.toHaveBeenCalled();
  });

  test('skips base sync on a foreign landing', async () => {
    const baseSync = baseSyncInto([], async () => ({
      ok: true,
      sha: HEAD_SHA,
      outcome: 'fetch_only:not_on_base'
    }));
    const { landing } = makeLanding({
      foreign: { pins: FOREIGN_PINS },
      baseSync
    });

    const result = await settle(landing);

    expect(result).toEqual({ ok: true });
    expect(baseSync.syncBase).not.toHaveBeenCalled();
  });

  test('skips base sync when the landing stops before the close', async () => {
    const baseSync = baseSyncInto([], async () => ({
      ok: true,
      sha: HEAD_SHA,
      outcome: 'fetch_only:not_on_base'
    }));
    const { landing } = makeLanding({ containmentCode: 1, baseSync });

    await settle(landing);

    expect(baseSync.syncBase).not.toHaveBeenCalled();
  });
});
