import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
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
import { hubCommand, hubReply } from '../../test/session-hub.js';
import { conversationLaunchFlags } from '../conversation-settings.js';
import { CONVERSATION_ENTRY_BLOCK } from './direction-inquiry.js';
import { createQueueStore } from './queue-store.js';
import {
  manualVerifyOperationId,
  operationIncidentFingerprint,
  selfRepairFailureIdentity
} from './resolution-ladder.js';
import {
  LANDING_FAILURE_EXIT_LINE,
  autoProceedBasis,
  autoProceedClosureStop,
  buildFailureEntry,
  createFailureConversationLauncher,
  createResolveSession,
  failureHandoffTarget,
  failureSituation,
  repoOperationFailureContext,
  resolveFailureContext
} from './resolve-session.js';
import { manualReviewGate } from './session-review.js';
import { queueFilePath } from './state-paths.js';
import { digest } from './verification-queue.js';
import { loadWorkRecoveryPolicy } from './work-recovery-policy.js';

const BEAD = 'UI-jw27';
const REPO = '/tmp/example-workspace/project-a';
const HOST = 'test-host';
const SESSION_ID = 'ff11a2b3-4c5d-6e7f-8091-a2b3c4d5e6f7';
const HOME = '/tmp/fake-home';

let codex_home = '';
beforeEach(() => {
  codex_home = fs.mkdtempSync(path.join(os.tmpdir(), 'bdui-resolve-codex-'));
  vi.stubEnv('CODEX_HOME', codex_home);
  vi.stubEnv('XDG_STATE_HOME', codex_home);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  removeTempDir(codex_home);
});

/**
 * Hub JSON fixture that distinguishes the callers' marker namespaces.
 *
 * @param {{ panes?: Array<{ session?: string, pane?: string, marker?: string, key?: string, dead?: string }>, open_error?: string, identity?: () => string, screen?: string, windows?: 'gone'|'refused'|'hung' }} [script]
 */
function makeHub(script = {}) {
  /** @type {string[][]} */
  const calls = [];
  const panes = (script.panes ?? []).map((row) => ({
    session: row.session ?? 'bdui-inquiry',
    pane: row.pane ?? '%1',
    marker: row.marker ?? '',
    key: row.key ?? '',
    dead: row.dead ?? '0'
  }));
  /** @param {string[]} args */
  const runSessionHub = async (args) => {
    calls.push(args);
    const marker = args[args.indexOf('--marker-option') + 1];
    const key = args[args.indexOf('--marker-value') + 1];
    if (args[0] === 'find') {
      const row = panes.find(
        (row) => row.marker === marker && row.key === key && row.dead === '0'
      );
      return hubReply(
        row
          ? {
              found: true,
              tmux_session: row.session,
              pane: row.pane,
              window: `resolve-${BEAD}`
            }
          : { found: false }
      );
    }
    if (args[0] === 'alive') {
      return hubReply({ alive: 'alive' });
    }
    if (args[0] === 'windows') {
      if (script.windows === 'hung') {
        return new Promise(() => {});
      }
      if (script.windows === 'refused') {
        return hubReply({ code: 'tmux_unavailable' }, 3);
      }
      const asked = args.filter((_arg, i) => args[i - 1] === '--marker');
      return hubReply({
        windows:
          script.windows === 'gone'
            ? []
            : panes
                .filter((row) => asked.includes(row.marker))
                .map((row) => ({
                  marker: row.marker,
                  value: row.key,
                  markers: { [row.marker]: row.key },
                  pane: row.pane,
                  window: `resolve-${BEAD}`,
                  window_name: `resolve-${BEAD}`,
                  tmux_session: row.session,
                  dead: row.dead === '1',
                  cwd: '',
                  running: false,
                  attention: null,
                  runtime: 'codex',
                  session_id: script.identity?.() || null,
                  mux: 'tmux'
                }))
      });
    }
    if (args[0] === 'focus') {
      return hubReply({
        focused: true,
        pane: args[args.indexOf('--pane') + 1]
      });
    }
    if (args[0] === 'window-screen') {
      return hubReply({ found: true, screen: script.screen ?? '' });
    }
    if (script.open_error) {
      return hubReply({ code: script.open_error }, 2);
    }
    const session = args[args.indexOf('--session') + 1];
    panes.push({ session, pane: '%9', marker, key, dead: '0' });
    return hubReply({
      status: 'launched',
      tmux_session: session,
      pane: '%9',
      window: args[args.indexOf('--window-name') + 1]
    });
  };
  return { calls, runSessionHub, names: () => calls.map((c) => c[0]) };
}

const CODEX_ROLLOUT = `rollout-2026-09-08T00-00-00-${SESSION_ID}.jsonl`;

/**
 * A file system that knows about exactly one Claude transcript, and — when
 * `codex` is asked for — one codex rollout for the same id.
 *
 * @param {{ present?: boolean, codex?: boolean }} [options]
 */
function makeFs(options = {}) {
  const dir = path.join(HOME, '.claude', 'projects', 'proj');
  const file = path.join(dir, `${SESSION_ID}.jsonl`);
  const codex_root = path.join(HOME, '.codex', 'sessions');
  return {
    /** @param {string} p */
    readdirSync(p) {
      if (p === path.join(HOME, '.claude', 'projects')) {
        return ['proj'];
      }
      if (options.codex === true && p.startsWith(codex_root)) {
        return [CODEX_ROLLOUT];
      }
      throw new Error(`ENOENT ${p}`);
    },
    /** @param {string} p */
    statSync(p) {
      if (p === '/tmp/original-attempt') {
        return { isDirectory: () => true };
      }
      if (options.present !== false && p === file) {
        return { mtimeMs: 1_700_000_000_000 };
      }
      if (options.codex === true && path.basename(p) === CODEX_ROLLOUT) {
        return { mtimeMs: 1_700_000_000_000 };
      }
      throw new Error(`ENOENT ${p}`);
    },
    openSync() {
      return 42;
    },
    /**
     * @param {number} _fd
     * @param {Buffer} buffer
     */
    readSync(_fd, buffer) {
      return buffer.write(
        JSON.stringify({
          type: 'session_meta',
          payload: { cwd: '/tmp/original-attempt' }
        }) + '\n'
      );
    },
    closeSync() {}
  };
}

const FAILURE = {
  failure_class: '배포 실패',
  reason: 'deploy_script_failure',
  stage: 'repo_operations',
  detail: null
};

/**
 * Conversation settings that keep every launch's provider and add no flag.
 *
 * @type {import('../conversation-settings.js').ConversationSettingValues}
 */
const INHERIT_SETTINGS = {
  auto_launch: true,
  fresh_runtime: 'inherit',
  claude_model: null,
  claude_effort: null,
  codex_model: null,
  codex_effort: null
};

/** A catalog slice the flag builder resolves model ids through. */
/** A ready agy model list that holds the default model. */
const AGY_MODELS = {
  checkCredentials: () => false,
  ready: () => true,
  names: () => ['gemini-4-neon-high']
};

const FLAG_CATALOG = {
  runners: {
    claude: { models: { sonnet: { id: 'sonnet' } }, efforts: ['high'] },
    codex: { models: { sol: { id: 'gpt-6-sol' } }, efforts: ['xhigh'] }
  }
};

/**
 * @param {{ publisherHome?: string, resolveSessionAccounts?: () => Promise<import('./session-launch-accounts.js').SessionAccounts>, tmux?: ReturnType<typeof makeHub>, metadata?: any, present?: boolean, readIssue?: any, codex?: boolean, sessionRefFs?: any, resolveRunner?: (runner: string) => string|null, currentRunner?: () => 'claude'|'codex'|'agy'|null, store?: import('./resolve-session.js').ResolveSessionDeps['store'], existsSync?: (file_path: string) => boolean, settings?: Partial<import('../conversation-settings.js').ConversationSettingValues> }} [input]
 */
function makeLauncher(input = {}) {
  // Each test states the settings it is about; the default keeps every
  // provider and adds no model/effort flag (UI-jbl1 §3.4 "따름").
  const settings = { ...INHERIT_SETTINGS, ...(input.settings ?? {}) };
  const tmux = input.tmux ?? makeHub();
  const resolver = createResolveSession({
    ...{ resolveSessionAccounts: input.resolveSessionAccounts },
    getConfig: () => ({ worker_direction_inquiry: { enabled: false } }),
    existsSync: input.existsSync ?? (() => false),
    bd: {
      readIssue:
        input.readIssue ??
        (async () => ({ id: BEAD, metadata: input.metadata ?? {} }))
    },
    runSessionHub: tmux.runSessionHub,
    resolveClaude: () => '/usr/local/bin/claude',
    resolveRunner:
      input.resolveRunner ??
      ((/** @type {string} */ runner) =>
        runner === 'claude' || runner === 'codex'
          ? `/usr/local/bin/${runner}`
          : null),
    statFile: () => ({ mtimeMs: 0 }),
    now: () => 0,
    store: input.store,
    ...(input.currentRunner ? { currentRunner: input.currentRunner } : {}),
    conversationSettings: () => settings,
    launchFlags: (runner) =>
      conversationLaunchFlags(runner, settings, FLAG_CATALOG),
    agyModels: AGY_MODELS,
    sessionRefOptions: {
      home_dir: input.publisherHome ?? HOME,
      hostname: HOST,
      fs: /** @type {any} */ (
        input.sessionRefFs ??
          makeFs({
            present: input.present !== false,
            codex: input.codex === true
          })
      )
    }
  });
  return { tmux, resolver };
}

describe('resolveFailureContext (UI-jw27 §4)', () => {
  test('reads a holding intent as a fix-commit exit', () => {
    const queue = {
      completion_intents: {
        [BEAD]: {
          phase: 'holding',
          hold: {
            reason: 'script_failed',
            summary: 'build failed',
            log_path: '/logs/verify.log'
          }
        }
      }
    };

    const context = resolveFailureContext(queue, BEAD);

    expect(context).toEqual({
      failure_class: '머지 전 검증 실패',
      reason: 'script_failed',
      stage: 'verify',
      detail: 'build failed',
      log_path: '/logs/verify.log',
      exit: 'fix_commit_push'
    });
  });

  test('omits absent holding detail', () => {
    const queue = {
      completion_intents: {
        [BEAD]: { phase: 'holding', hold: { reason: 'script_failed' } }
      }
    };

    const context = resolveFailureContext(queue, BEAD);

    expect(context?.detail).toBeNull();
  });
  test('reads a needs_human completion terminal as its stage class', () => {
    const queue = {
      completion_intents: {
        [BEAD]: {
          phase: 'needs_human',
          terminal_reason: {
            reason: 'deploy_script_failure',
            stage: 'repo_operations',
            evidence: 'exit 1'
          }
        }
      }
    };

    const context = resolveFailureContext(queue, BEAD);

    expect(context).toEqual({
      failure_class: '배포 실패',
      reason: 'deploy_script_failure',
      stage: 'repo_operations',
      detail: 'exit 1',
      log_path: null
    });
  });

  test('prefers the completion terminal over the cleanup record it wrote', () => {
    const queue = {
      completion_intents: {
        [BEAD]: {
          phase: 'needs_human',
          terminal_reason: {
            reason: 'post_merge_job_failed',
            stage: 'post_merge_jobs'
          }
        }
      },
      cleanup_failed: { [BEAD]: { step: 'post_merge_jobs', reason: 'x' } }
    };

    const context = resolveFailureContext(queue, BEAD);

    expect(context?.failure_class).toBe('post-merge 잡 실패');
  });

  test.each([
    'base_containment',
    'branch_cleanup',
    'parent_close',
    'post_merge_cleanup'
  ])(
    'names a %s completion terminal 정리 중단 like its push (UI-gske §3.5)',
    (stage) => {
      const queue = {
        completion_intents: {
          [BEAD]: {
            phase: 'needs_human',
            terminal_reason: { reason: 'cleanup_failed:x', stage }
          }
        }
      };

      const context = resolveFailureContext(queue, BEAD);

      expect(context?.failure_class).toBe('정리 중단');
    }
  );

  test('reads a stopped cleanup as 정리 중단', () => {
    const queue = {
      cleanup_failed: {
        [BEAD]: {
          step: 'branch_cleanup',
          reason: 'local_branch_delete_failed',
          detail: 'RD-1'
        }
      }
    };

    const context = resolveFailureContext(queue, BEAD);

    expect(context).toEqual({
      failure_class: '정리 중단',
      reason: 'local_branch_delete_failed',
      stage: 'branch_cleanup',
      detail: 'RD-1',
      log_path: null
    });
  });

  test('reads a failed discard operation as 폐기 실패', () => {
    const queue = {
      discard_operations: {
        op1: {
          bead_id: BEAD,
          phase: 'closing_pr',
          last_error: 'pr_close_failed',
          requested_at: 5
        }
      }
    };

    const context = resolveFailureContext(queue, BEAD);

    expect(context?.failure_class).toBe('폐기 실패');
  });

  test('reads the latest implementation park as 파킹', () => {
    const queue = {
      attempts: {
        old: {
          bead_id: BEAD,
          status: 'failed'
        },
        review: {
          bead_id: BEAD,
          kind: 'review_session',
          status: 'parked',
          cause_detail: { awaiting_user: 'ignored' }
        },
        parked: {
          bead_id: BEAD,
          kind: 'implementation',
          status: 'parked',
          cause_detail: {
            awaiting_user: 'impl_review_conflict:design',
            summary: '구현과 설계가 충돌함'
          }
        }
      }
    };

    const context = resolveFailureContext(queue, BEAD);

    expect(context).toEqual({
      failure_class: '파킹',
      reason: 'impl_review_conflict:design',
      stage: null,
      detail: '구현과 설계가 충돌함'
    });
  });

  test('prefers a discard failure over a parked attempt', () => {
    const queue = {
      discard_operations: {
        op1: {
          bead_id: BEAD,
          phase: 'closing_pr',
          last_error: 'pr_close_failed',
          requested_at: 5
        }
      },
      attempts: {
        parked: {
          bead_id: BEAD,
          status: 'parked',
          cause_detail: { awaiting_user: 'generic' }
        }
      }
    };

    const context = resolveFailureContext(queue, BEAD);

    expect(context?.failure_class).toBe('폐기 실패');
  });

  test('ignores an abandoned discard failure', () => {
    const queue = {
      discard_operations: {
        op1: {
          bead_id: BEAD,
          phase: 'abandoned',
          last_error: 'pr_close_failed',
          requested_at: 5
        }
      }
    };

    const context = resolveFailureContext(queue, BEAD);

    expect(context).toBeNull();
  });

  test('returns null for a bead with no terminal failure', () => {
    const queue = {
      completion_intents: { [BEAD]: { phase: 'cleaning' } },
      cleanup_failed: {},
      discard_operations: {}
    };

    expect(resolveFailureContext(queue, BEAD)).toBeNull();
  });

  test('builds the stale residue failure context with the residue diagnosis', () => {
    const queue = { attempts: { residue: staleResidueAttempt() } };

    const context = resolveFailureContext(queue, BEAD);

    expect(context).toEqual({
      failure_class: '잔재 처분 실패',
      reason: 'remote_branch_owner',
      stage: 'dispatch',
      detail:
        '워크트리 /repo/.worktrees/UI-jw27 · 브랜치 UI-jw27 · 로컬 head aaaaaaa · 원격 head ddddddd · 외부 PR 없음 · staged 1 · unstaged 2 · untracked 3 · branch ahead 4 · HEAD ahead 0',
      worktree: '/repo/.worktrees/UI-jw27'
    });
  });

  test('prefers a discard failure over a stale residue failure', () => {
    const queue = {
      discard_operations: {
        op1: {
          bead_id: BEAD,
          phase: 'requested',
          last_error: 'stale_work_backup_fresh_failed',
          requested_at: 5
        }
      },
      attempts: { residue: staleResidueAttempt() }
    };

    const context = resolveFailureContext(queue, BEAD);

    expect(context?.failure_class).toBe('폐기 실패');
  });

  test('stands no stale residue row while the failure waits on a ladder rung', () => {
    const queue = {
      attempts: { residue: staleResidueAttempt({ status: 'retry_wait' }) }
    };

    const context = resolveFailureContext(queue, BEAD);

    expect(context).toBeNull();
  });
});

/**
 * A terminal dispatch residue disposition failure of `BEAD` (UI-68r5 §3.2).
 *
 * @param {Record<string, any>} [patch]
 * @returns {Record<string, any>}
 */
function staleResidueAttempt(patch = {}) {
  return {
    attempt_id: 'residue',
    bead_id: BEAD,
    status: 'failed',
    cause: 'stale_work_unresolved',
    finished_at: 900,
    cause_detail: {
      summary: 'remote_branch_owner',
      external_pr: false,
      remote_head_sha: 'd'.repeat(40),
      residue: {
        identity: {
          worktree_realpath: `/repo/.worktrees/${BEAD}`,
          branch: BEAD,
          head_sha: 'a'.repeat(40),
          branch_head_sha: 'a'.repeat(40),
          base_oid: 'b'.repeat(40),
          status_digest: 'c'.repeat(64)
        },
        summary: {
          staged_count: 1,
          unstaged_count: 2,
          untracked_count: 3,
          branch_ahead: 4,
          head_ahead: 0
        }
      }
    },
    ...patch
  };
}

/**
 * A quick_fix landing of `BEAD` stopped on a terminal deploy failure
 * (UI-1fss §4.2): the failed attempt names the failed run `dep-1`.
 *
 * @param {{ attempt?: Record<string, any>, operation?: Record<string, any> }} [patch]
 * @returns {Record<string, any>}
 */
function landingDeployQueue(patch = {}) {
  return {
    attempts: {
      land: {
        attempt_id: 'land',
        bead_id: BEAD,
        status: 'failed',
        quickfix_lane: true,
        quickfix_landing: {
          cursor: 'repo_operations',
          head_sha: 'a'.repeat(40),
          reason: 'script_failed',
          deploy_operation_id: 'dep-1'
        },
        ...patch.attempt
      }
    },
    repo_operations: {
      'dep-1': {
        kind: 'deploy',
        state: 'failed',
        subjects: [{ bead_id: BEAD }],
        log_path: '/logs/deploy.log',
        failure: { code: 'script_failed', summary: 'restart failed' },
        ...patch.operation
      }
    }
  };
}

describe('failure conversation entry block (UI-18a5 §3.3)', () => {
  test('names the failure class and cause code as the conversation reason', () => {
    const entry = buildFailureEntry({
      runtime: 'claude',
      failure: FAILURE,
      worktree: null,
      checkout: REPO
    });

    expect(entry).toContain(
      '- 대화 사유: 실패 배포 실패 · deploy_script_failure\n'
    );
  });

  test('fills the situation with class, cause, stage, diagnosis and log', () => {
    const situation = failureSituation({
      failure_class: '머지 전 검증 실패',
      reason: 'script_failed',
      stage: 'verify',
      detail: 'build\nfailed',
      log_path: '/logs/verify.log'
    });

    expect(situation).toBe(
      '클래스 머지 전 검증 실패 · 원인 코드 script_failed · 단계 verify · 진단 build failed · 로그 /logs/verify.log'
    );
  });

  test('prints a missing worktree as absent', () => {
    const entry = buildFailureEntry({
      runtime: 'claude',
      failure: FAILURE,
      worktree: null,
      checkout: REPO
    });

    expect(entry).toContain('- 구현 워크트리: (없음)\n');
    expect(entry).toContain(`- target_base 체크아웃: ${REPO}\n`);
  });

  test('includes optional failure identity and exhausted repair in the situation', () => {
    const situation = failureSituation({
      ...FAILURE,
      fingerprint: '012345abcdef',
      self_repair_exhausted: '48시간 초과'
    });

    expect(situation).toContain('\n지문: 012345abcdef');
    expect(situation).toContain('\n자가 수리: 소진 — 48시간 초과');
  });

  test('adds nothing past the dotfiles block', () => {
    const entry = buildFailureEntry({
      runtime: 'claude',
      failure: FAILURE,
      worktree: null,
      checkout: REPO
    });

    expect(entry.split('\n').at(-1)).toBe(
      CONVERSATION_ENTRY_BLOCK.split('\n')
        .at(-1)
        ?.replaceAll('<대화 사유>', '실패 배포 실패 · deploy_script_failure')
    );
  });

  test('states the three takeover dispositions for an unresolved takeover', () => {
    const entry = buildFailureEntry({
      runtime: 'claude',
      failure: {
        failure_class: '확인 필요',
        reason: 'takeover_unresolved',
        stage: null,
        detail:
          'Slurm job 249043 · ssh wallace · 바로 실행 요청 2026-10-11T00:00:00Z',
        takeover: {
          job_id: '249043',
          ssh_host: 'wallace',
          requested_at: '2026-10-11T00:00:00Z'
        }
      },
      worktree: null,
      checkout: REPO
    });

    expect(entry).toContain(
      '- 대화 사유: 실패 확인 필요 · takeover_unresolved\n'
    );
    expect(entry).toContain('sjob takeover 249043 --result');
    expect(entry).toContain('scontrol release 249043');
    expect(entry).toContain('PID 증거가 있으면');
    expect(entry).toContain('판정할 수 없으면');
  });
});

describe('failureHandoffTarget (UI-18a5 §3.4)', () => {
  test('targets a condition wait tip without terminal failure records', () => {
    const queue = {
      repo_operations: {
        'deploy-tip': {
          kind: 'deploy',
          state: 'failed',
          subjects: [{ bead_id: BEAD }],
          finished_at: 77,
          failure: { code: 'condition_wait' }
        }
      }
    };

    const target = failureHandoffTarget(queue, BEAD);

    expect(target).toEqual({
      kind: 'condition_wait',
      identity: 'condition_wait:deploy-tip'
    });
  });

  test.each([
    { source: 'manual' },
    { dismissed: true },
    { superseded_by: 'successor' },
    { state: 'running' },
    { failure: { code: 'script_failed' } },
    { subjects: [{ bead_id: 'other' }] }
  ])('ignores an ineligible condition wait tip: %j', (patch) => {
    const queue = {
      repo_operations: {
        'deploy-tip': {
          kind: 'deploy',
          state: 'failed',
          subjects: [{ bead_id: BEAD }],
          finished_at: 77,
          failure: { code: 'condition_wait' },
          ...patch
        }
      }
    };

    const target = failureHandoffTarget(queue, BEAD);

    expect(target).toBeNull();
  });

  test('targets a stopped cleanup with its step and record time', () => {
    const queue = {
      cleanup_failed: { [BEAD]: { step: 'post_merge_jobs', at: 77 } }
    };

    const target = failureHandoffTarget(queue, BEAD);

    expect(target).toEqual({
      kind: 'cleanup',
      identity: 'cleanup:post_merge_jobs:77'
    });
  });

  test('targets a needs-human post-merge terminal through its cleanup record', () => {
    const queue = {
      completion_intents: { [BEAD]: { phase: 'needs_human' } },
      cleanup_failed: { [BEAD]: { step: 'repo_operations', at: 5 } }
    };

    const target = failureHandoffTarget(queue, BEAD);

    expect(target?.kind).toBe('cleanup');
  });

  test('targets a merge-gate needs-human terminal without an exit', () => {
    const queue = {
      completion_intents: {
        [BEAD]: { phase: 'needs_human', subject: { head_sha: 'h1' } }
      }
    };

    const target = failureHandoffTarget(queue, BEAD);

    expect(target).toEqual({ kind: 'merge_gate', identity: 'merge_gate:h1' });
  });

  test('targets a verify hold with its head and merge authority', () => {
    const queue = {
      completion_intents: {
        [BEAD]: { phase: 'holding', hold: { head_sha: 'h2' } }
      },
      merge_queue: [{ bead_id: BEAD, authority: { id: 'auth-1' } }]
    };

    const target = failureHandoffTarget(queue, BEAD);

    expect(target).toEqual({
      kind: 'verify_hold',
      identity: 'verify_hold:h2:auth-1'
    });
  });

  test('targets a failed discard with its operation and error', () => {
    const queue = {
      discard_operations: {
        op1: {
          operation_id: 'op1',
          bead_id: BEAD,
          phase: 'closing_pr',
          last_error: 'pr_close_failed',
          requested_at: 5
        }
      }
    };

    const target = failureHandoffTarget(queue, BEAD);

    expect(target).toEqual({
      kind: 'discard',
      identity: 'discard:op1:closing_pr:pr_close_failed'
    });
  });

  test('returns null for a settled row', () => {
    const target = failureHandoffTarget({}, BEAD);

    expect(target).toBeNull();
  });

  test('resolves stale_residue handoff target identity from the failed attempt', () => {
    const queue = { attempts: { residue: staleResidueAttempt() } };

    const target = failureHandoffTarget(queue, BEAD);

    expect(target).toEqual({
      kind: 'stale_residue',
      identity: 'stale_residue:residue'
    });
  });

  test('targets no dismissed stale residue failure', () => {
    const queue = {
      attempts: { residue: staleResidueAttempt({ dismissed_at: 950 }) }
    };

    const target = failureHandoffTarget(queue, BEAD);

    expect(target).toBeNull();
  });

  test('targets a quick_fix landing deploy failure by its failed run', () => {
    const queue = landingDeployQueue();

    const target = failureHandoffTarget(queue, BEAD);

    expect(target).toEqual({
      kind: 'quickfix_landing',
      identity: 'quickfix_landing:dep-1'
    });
  });

  test.each([
    { operation: { superseded_by: 'dep-2' } },
    { operation: { dismissed: true } },
    { operation: { state: 'running' } },
    { operation: { failure: { code: 'condition_wait' } } },
    {
      attempt: {
        quickfix_landing: {
          cursor: 'repo_operations',
          head_sha: 'a'.repeat(40),
          reason: 'script_failed'
        }
      }
    },
    {
      attempt: {
        quickfix_landing: {
          cursor: 'repo_operations',
          head_sha: 'a'.repeat(40),
          reason: 'head_mismatch',
          deploy_operation_id: 'dep-1'
        }
      }
    },
    { attempt: { quickfix_lane: false } }
  ])('targets no ineligible landing deploy failure: %j', (patch) => {
    const queue = landingDeployQueue(patch);

    const target = failureHandoffTarget(queue, BEAD);

    expect(target?.kind).not.toBe('quickfix_landing');
  });

  test('carries the landing exit line in the landing failure context', () => {
    const queue = landingDeployQueue();

    const context = resolveFailureContext(queue, BEAD);

    expect(context).toMatchObject({
      failure_class: '착지 실패',
      reason: 'script_failed',
      stage: 'repo_operations',
      detail:
        'restart failed · 워커가 이어감이면 Worker가 실패한 착지 단계(배포)부터 한 번 다시 실행한다',
      log_path: '/logs/deploy.log'
    });
  });

  test('prints the landing exit line in the conversation entry', () => {
    const failure = resolveFailureContext(landingDeployQueue(), BEAD);

    const entry = buildFailureEntry({
      runtime: 'claude',
      failure: /** @type {any} */ (failure),
      worktree: null,
      checkout: REPO
    });

    expect(entry).toContain('- 대화 사유: 실패 착지 실패 · script_failed\n');
    expect(entry).toContain(
      '진단 restart failed · 워커가 이어감이면 Worker가 실패한 착지 단계(배포)부터 한 번 다시 실행한다'
    );
    expect(entry.split('\n').at(-1)).toBe(
      CONVERSATION_ENTRY_BLOCK.split('\n')
        .at(-1)
        ?.replaceAll('<대화 사유>', '실패 착지 실패 · script_failed')
    );
  });
});

describe('createResolveSession (UI-jw27 §4)', () => {
  test.each([true, false])(
    'technical_wait uses the diagnostic home only for a verified pin (%s)',
    async (valid) => {
      vi.stubEnv('HOME', codex_home);
      const home = path.join(codex_home, 'diagnosis');
      fs.mkdirSync(home);
      const { resolver, tmux } = makeLauncher({ publisherHome: home });
      const policy = loadWorkRecoveryPolicy();
      const worker_decision = {
        version: 1,
        attempt_id: 'original',
        runner: 'claude',
        lane: 'headless',
        request_id: digest(['worker', 'original']),
        source_commit: policy.source_commit,
        digest: valid ? policy.digest : null
      };

      await resolver.resolve({
        workspace: REPO,
        bead_id: BEAD,
        failure: { ...FAILURE, worker_decision }
      });

      const args = tmux.calls.find((call) => call[0] === 'open') || [];
      expect(args.length).toBeGreaterThan(0);
      // With the attempt's id in it, only this mark tells it from the run.
      expect(args).toContain('BDUI_FORCE_CALLER=conversation');
      if (valid) {
        expect(args).toContain('BDUI_ATTEMPT_ID=original');
        expect(args).toContain(
          'BDUI_WORKER_DECISION_FILE=' +
            path.join(
              home,
              '.local',
              'state',
              'bdui',
              'verification-v1',
              'decision-' + worker_decision.request_id + '.json'
            )
        );
      } else {
        expect(
          args.some(
            (arg) =>
              arg.startsWith('BDUI_ATTEMPT_ID=') ||
              arg.startsWith('BDUI_WORKER_DECISION')
          )
        ).toBe(false);
      }
    }
  );

  test('UI-qyr9 explicitly uses the checkout when the source directory is unavailable', async () => {
    const file_system = makeFs({ codex: true });
    const { resolver, tmux } = makeLauncher({
      codex: true,
      metadata: { session_ref: `codex:${SESSION_ID}@${HOST}` },
      sessionRefFs: {
        ...file_system,
        statSync: (/** @type {string} */ file) => {
          if (file === '/tmp/original-attempt') {
            throw new Error('ENOENT');
          }
          return file_system.statSync(file);
        }
      }
    });

    await resolver.resolve({
      workspace: REPO,
      bead_id: BEAD,
      failure: FAILURE
    });

    expect(hubCommand(tmux.calls)).toContain(`'fork' '-C' '${REPO}'`);
  });

  test.each([
    ['new identity', 'child-session', '', undefined, 'confirmed', null],
    [
      'startup question',
      '',
      'Working directory · fork\nprivate prompt\n❯ \nstatus line',
      undefined,
      'unconfirmed',
      'startup_question'
    ],
    ['gone pane', '', '', 'gone', 'unconfirmed', 'pane_gone']
  ])(
    'UI-qyr9 observes %s without saving terminal text',
    async (_name, identity, screen, windows, state, reason) => {
      const recordTimelineEvent = vi.fn();
      const tmux = makeHub({
        identity: () => identity,
        screen,
        windows: /** @type {'gone'|undefined} */ (windows)
      });
      const { resolver } = makeLauncher({
        codex: true,
        metadata: { session_ref: `codex:${SESSION_ID}@${HOST}` },
        tmux,
        store: { recordInteractiveSession: vi.fn(), recordTimelineEvent }
      });

      const outcome = await resolver.resolve({
        workspace: REPO,
        bead_id: BEAD,
        failure: FAILURE,
        placement: 'inquiry'
      });

      expect(outcome.startup).toEqual({ state, reason });
      expect(JSON.stringify(recordTimelineEvent.mock.calls)).not.toContain(
        'private prompt'
      );
      expect(recordTimelineEvent).toHaveBeenCalledTimes(
        state === 'confirmed' ? 0 : 1
      );
      expect(tmux.names()).not.toContain('close');
    }
  );

  test('UI-3xxa0 reads a startup question that sits above the input line', async () => {
    const tmux = makeHub({
      screen: 'Do you trust the files in this folder?\n1. Yes\n2. No\n\n❯\n'
    });
    const { resolver } = makeLauncher({
      codex: true,
      metadata: { session_ref: `codex:${SESSION_ID}@${HOST}` },
      tmux
    });

    const outcome = await resolver.resolve({
      workspace: REPO,
      bead_id: BEAD,
      failure: FAILURE,
      placement: 'inquiry'
    });

    expect(outcome.startup).toEqual({
      state: 'unconfirmed',
      reason: 'startup_question'
    });
    expect(tmux.calls).toContainEqual([
      'window-screen',
      '--marker-option',
      '@bdui_resolve_bead',
      '--marker-value',
      BEAD
    ]);
  });

  test('UI-qyr9 confirms a new identity before sixty seconds and ignores the source identity', async () => {
    vi.useFakeTimers();
    let identity = SESSION_ID;
    const tmux = makeHub({ identity: () => identity });
    const { resolver } = makeLauncher({
      codex: true,
      metadata: { session_ref: `codex:${SESSION_ID}@${HOST}` },
      tmux
    });

    const launch = resolver.resolve({
      workspace: REPO,
      bead_id: BEAD,
      failure: FAILURE,
      placement: 'inquiry'
    });
    await vi.advanceTimersByTimeAsync(58_000);
    identity = 'child-session';
    await vi.advanceTimersByTimeAsync(1_000);

    expect((await launch).startup).toEqual({
      state: 'confirmed',
      reason: null
    });
  });

  test.each(['missing identity', 'hung observation'])(
    'UI-qyr9 bounds %s to sixty seconds without blocking another launch',
    async (mode) => {
      vi.useFakeTimers();
      const tmux = makeHub({
        windows: mode === 'hung observation' ? 'hung' : undefined
      });
      const { resolver } = makeLauncher({
        codex: true,
        metadata: { session_ref: `codex:${SESSION_ID}@${HOST}` },
        tmux
      });

      const launch = resolver.resolve({
        workspace: REPO,
        bead_id: BEAD,
        failure: FAILURE,
        placement: 'inquiry'
      });
      await vi.advanceTimersByTimeAsync(0);
      const duplicate = await resolver.resolve({
        workspace: REPO,
        bead_id: BEAD,
        failure: FAILURE,
        placement: 'inquiry'
      });
      await vi.advanceTimersByTimeAsync(60_000);

      expect((await launch).startup).toEqual({
        state: 'unconfirmed',
        reason: 'timeout'
      });
      expect(duplicate.session).toBe('already_running');
      expect(tmux.calls.filter((args) => args[0] === 'open')).toHaveLength(1);
    }
  );

  test('UI-qyr9 pins the original Codex directory in argv and the launch record', async () => {
    const recordInteractiveSession = vi.fn();
    const { resolver, tmux } = makeLauncher({
      codex: true,
      metadata: { session_ref: `codex:${SESSION_ID}@${HOST}` },
      store: { recordInteractiveSession }
    });

    await resolver.resolve({
      workspace: REPO,
      bead_id: BEAD,
      failure: FAILURE
    });

    expect(hubCommand(tmux.calls)).toContain(
      "'fork' '-C' '/tmp/original-attempt'"
    );
    expect(tmux.calls.find((call) => call[0] === 'open')).toContain(
      '/tmp/original-attempt'
    );
    expect(recordInteractiveSession.mock.calls[0][1].cwd).toBe(
      '/tmp/original-attempt'
    );
    expect(recordInteractiveSession.mock.calls[0][1].session_id).toBeNull();
  });

  test('UI-qyr9 reports a startup observation error without treating it as a dead process', async () => {
    const { resolver } = makeLauncher({
      codex: true,
      metadata: { session_ref: `codex:${SESSION_ID}@${HOST}` },
      tmux: makeHub({ windows: 'refused', screen: 'private screen' })
    });

    const outcome = await resolver.resolve({
      workspace: REPO,
      bead_id: BEAD,
      failure: FAILURE,
      placement: 'inquiry'
    });

    expect(outcome).toMatchObject({
      session: 'launched',
      startup: { state: 'unconfirmed', reason: 'observation_failed' }
    });
    expect(JSON.stringify(outcome)).not.toContain('private screen');
  });

  test.each(['bead', 'repo-operation'])(
    'launches the %s Claude conversation on the active login',
    async (kind) => {
      const resolveSessionAccounts = vi.fn(async () => ({
        claude_account: 'repo@example.com',
        cswap_path: '/bin/cswap',
        env: { CLAUDE_CONFIG_DIR: '/state/account-home' }
      }));
      const { resolver, tmux } = makeLauncher({ resolveSessionAccounts });

      if (kind === 'bead') {
        await resolver.resolve({
          workspace: REPO,
          bead_id: BEAD,
          failure: FAILURE
        });
      } else {
        await resolver.resolveRepoOperation({
          workspace: REPO,
          operation_id: 'op-1',
          failure: FAILURE
        });
      }

      expect(hubCommand(tmux.calls)).toContain("exec '/usr/local/bin/claude'");
      expect(tmux.calls.find((call) => call[0] === 'open')).not.toContain(
        'CLAUDE_CONFIG_DIR=/state/account-home'
      );
    }
  );

  test.each(['bead', 'repo-operation'])(
    'launches the %s Codex conversation without the configured account HOME',
    async (kind) => {
      const account_home = path.join(codex_home, 'repo-account');
      const resolveSessionAccounts = vi.fn(async () => ({
        env: { CODEX_HOME: account_home }
      }));
      const { resolver, tmux } = makeLauncher({
        resolveSessionAccounts,
        currentRunner: () => 'codex'
      });

      if (kind === 'bead') {
        await resolver.resolve({
          workspace: REPO,
          bead_id: BEAD,
          failure: FAILURE
        });
      } else {
        await resolver.resolveRepoOperation({
          workspace: REPO,
          operation_id: 'op-1',
          failure: FAILURE
        });
      }

      expect(tmux.calls.find((call) => call[0] === 'open')).not.toContain(
        `CODEX_HOME=${account_home}`
      );
    }
  );

  test('records the attempt fork with the UUID passed to claude', async () => {
    const recordInteractiveSession = vi.fn();
    const { resolver, tmux } = makeLauncher({
      metadata: { session_ref: 'codex:missing@box' },
      store: { recordInteractiveSession }
    });

    const outcome = await resolver.resolve({
      workspace: REPO,
      bead_id: BEAD,
      failure: FAILURE,
      attempt: { attempt_id: 'a1', runner: 'claude', session_id: SESSION_ID }
    });

    const wrapper = hubCommand(tmux.calls);
    const launch_id = wrapper?.match(/'--session-id' '([^']+)'/)?.[1];
    expect(launch_id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
    );
    expect(wrapper).toContain(
      `'--resume' '${SESSION_ID}' '--fork-session' '--session-id' '${launch_id}'`
    );
    expect(outcome.source).toBe('attempt');
    expect(recordInteractiveSession).toHaveBeenCalledExactlyOnceWith(REPO, {
      bead_id: BEAD,
      kind: 'resolve',
      automatic: false,
      provider: 'claude',
      opening_id: expect.any(String),
      session_id: launch_id,
      session_id_source: 'launch',
      mode: 'fork',
      source: 'attempt',
      forked_from: SESSION_ID,
      fallback_reason: null,
      attempt_id: 'a1',
      failure_class: FAILURE.failure_class,
      tmux_session: 'bdui-inquiry',
      tmux_window: `resolve-${BEAD}`,
      pane_id: '%9',
      mux: 'tmux',
      cwd: REPO,
      launched_at: 0,
      last_seen_alive_at: 0,
      settled_at: null,
      settled_by: null,
      state: 'live',
      exit_requested_at: null,
      defer_since: null,
      conversation: {
        result_record_row: BEAD,
        result_record_version: null,
        stop: '실패 배포 실패 · deploy_script_failure',
        wait_id: null,
        processed_message_at: null,
        message_excerpt: null,
        result: null,
        handoff: null,
        takeover_notified_at: null
      }
    });
  });

  test('opens the fork with the filled failure entry block', async () => {
    const recordInteractiveSession = vi.fn();
    const { resolver, tmux } = makeLauncher({
      store: { recordInteractiveSession },
      metadata: { session_ref: `claude:${SESSION_ID}@${HOST}` },
      existsSync: (file_path) =>
        file_path === path.join(REPO, '.worktrees', BEAD)
    });

    await resolver.resolve({
      workspace: REPO,
      bead_id: BEAD,
      failure: FAILURE
    });

    const wrapper = hubCommand(tmux.calls);
    expect(wrapper).toContain(
      `'${buildFailureEntry({
        runtime: 'claude',
        failure: FAILURE,
        worktree: path.join(REPO, '.worktrees', BEAD),
        checkout: REPO
      })}\n개설 표식: ${recordInteractiveSession.mock.calls[0]?.[1].opening_id}\n'`
    );
  });

  test('assigns a launch UUID to a fresh claude session', async () => {
    const recordInteractiveSession = vi.fn();
    const { resolver, tmux } = makeLauncher({
      store: { recordInteractiveSession }
    });

    await resolver.resolve({
      workspace: REPO,
      bead_id: BEAD,
      failure: FAILURE
    });

    const record = recordInteractiveSession.mock.calls[0][1];
    expect(record).toMatchObject({
      mode: 'fresh',
      source: 'fresh',
      session_id_source: 'launch',
      forked_from: null,
      attempt_id: null
    });
    expect(hubCommand(tmux.calls)).toContain(
      `exec '/usr/local/bin/claude' '--allow-dangerously-skip-permissions' '--permission-mode' 'bypassPermissions' '--no-chrome' '--session-id' '${record.session_id}'`
    );
  });

  test.each([true, false])(
    'leaves codex session identity unknown after launch with fork=%s',
    async (fork) => {
      const recordInteractiveSession = vi.fn();
      const { resolver, tmux } = makeLauncher({
        store: { recordInteractiveSession },
        codex: true,
        metadata: fork ? { session_ref: `codex:${SESSION_ID}@${HOST}` } : {},
        currentRunner: () => 'codex'
      });

      await resolver.resolve({
        workspace: REPO,
        bead_id: BEAD,
        failure: FAILURE
      });

      expect(recordInteractiveSession.mock.calls[0][1]).toMatchObject({
        provider: 'codex',
        session_id: null,
        session_id_source: null,
        mode: fork ? 'fork' : 'fresh'
      });
      const wrapper = hubCommand(tmux.calls);
      expect(wrapper).not.toContain('--session-id');
      expect(wrapper).toContain(
        fork
          ? `exec '/usr/local/bin/codex' 'fork' '-C' '/tmp/original-attempt' '${SESSION_ID}'`
          : `exec '/usr/local/bin/codex' '이 세션은 Worker 작업이`
      );
    }
  );

  test('does not record a session that is already running', async () => {
    const recordInteractiveSession = vi.fn();
    const { resolver } = makeLauncher({
      store: { recordInteractiveSession },
      tmux: makeHub({ panes: [{ key: BEAD, marker: '@bdui_resolve_bead' }] })
    });

    const outcome = await resolver.resolve({
      workspace: REPO,
      bead_id: BEAD,
      failure: FAILURE
    });

    expect(outcome.session).toBe('already_running');
    expect(recordInteractiveSession).not.toHaveBeenCalled();
  });

  test('does not record a refused launch', async () => {
    const recordInteractiveSession = vi.fn();
    const { resolver } = makeLauncher({
      store: { recordInteractiveSession },
      tmux: makeHub({ open_error: 'start_failed' })
    });

    const outcome = await resolver.resolve({
      workspace: REPO,
      bead_id: BEAD,
      failure: FAILURE
    });

    expect(outcome.session).toBe('not_launched');
    expect(recordInteractiveSession).not.toHaveBeenCalled();
  });

  test('preserves a successful launch when recording throws', async () => {
    const { resolver } = makeLauncher({
      store: {
        recordInteractiveSession: () => {
          throw new Error('unavailable');
        }
      }
    });

    const outcome = await resolver.resolve({
      workspace: REPO,
      bead_id: BEAD,
      failure: FAILURE
    });

    expect(outcome.session).toBe('launched');
  });

  test('forks the recorded claude session', async () => {
    const { tmux, resolver } = makeLauncher({
      metadata: { session_ref: `claude:${SESSION_ID}@${HOST}` }
    });

    const outcome = await resolver.resolve({
      workspace: REPO,
      repo: REPO,
      bead_id: BEAD,
      failure: FAILURE
    });

    const wrapper = hubCommand(tmux.calls);
    expect([outcome.launched, outcome.mode, outcome.fallback_reason]).toEqual([
      true,
      'fork',
      null
    ]);
    expect(wrapper).toContain(`--resume' '${SESSION_ID}' '--fork-session`);
  });

  test('reports the assembled resume command', async () => {
    const { resolver } = makeLauncher({
      metadata: { session_ref: `claude:${SESSION_ID}@${HOST}` }
    });

    const outcome = await resolver.resolve({
      workspace: REPO,
      repo: REPO,
      bead_id: BEAD,
      failure: FAILURE
    });

    expect(outcome.command).toMatch(
      new RegExp(
        `^claude --resume '${SESSION_ID}' --fork-session --session-id '[0-9a-f-]{36}'$`
      )
    );
  });

  test('passes the resolve marker and permission-enabled runner argv to the hub', async () => {
    const recordInteractiveSession = vi.fn();
    const { tmux, resolver } = makeLauncher({
      store: { recordInteractiveSession },
      metadata: { session_ref: `claude:${SESSION_ID}@${HOST}` }
    });

    await resolver.resolve({
      workspace: REPO,
      repo: REPO,
      bead_id: BEAD,
      failure: FAILURE
    });

    const wrapper = hubCommand(tmux.calls);
    const launch_id = wrapper?.match(/'--session-id' '([^']+)'/)?.[1];
    expect(wrapper).toBe(
      'exec ' +
        `'/usr/local/bin/claude' '--allow-dangerously-skip-permissions' '--permission-mode' 'bypassPermissions' '--no-chrome' '--resume' '${SESSION_ID}' '--fork-session' '--session-id' '${launch_id}' ` +
        `'${buildFailureEntry({
          runtime: 'claude',
          failure: FAILURE,
          worktree: null,
          checkout: REPO
        })}\n개설 표식: ${recordInteractiveSession.mock.calls[0]?.[1].opening_id}\n'`
    );
    const opened = tmux.calls.find((call) => call[0] === 'open') ?? [];
    expect(
      opened.slice(
        opened.indexOf('--marker-option'),
        opened.indexOf('--marker-value') + 2
      )
    ).toEqual([
      '--marker-option',
      '@bdui_resolve_bead',
      '--marker-value',
      BEAD
    ]);
  });

  test('falls back to a fresh session when no session_ref exists', async () => {
    const { tmux, resolver } = makeLauncher({ metadata: {} });

    const outcome = await resolver.resolve({
      workspace: REPO,
      repo: REPO,
      bead_id: BEAD,
      failure: FAILURE
    });

    const wrapper = hubCommand(tmux.calls);
    expect([outcome.launched, outcome.mode, outcome.fallback_reason]).toEqual([
      true,
      'fresh',
      'no_session_ref'
    ]);
    expect(wrapper).not.toContain('--fork-session');
  });

  test('falls back with not_local when the transcript is on another machine', async () => {
    const { resolver } = makeLauncher({
      metadata: { session_ref: `claude:${SESSION_ID}@other-host` },
      present: false
    });

    const outcome = await resolver.resolve({
      workspace: REPO,
      repo: REPO,
      bead_id: BEAD,
      failure: FAILURE
    });

    expect([outcome.mode, outcome.fallback_reason]).toEqual([
      'fresh',
      'not_local'
    ]);
  });

  test('forks a recorded codex session with codex', async () => {
    const { resolver } = makeLauncher({
      metadata: { session_ref: `codex:${SESSION_ID}@${HOST}` },
      codex: true
    });

    const outcome = await resolver.resolve({
      workspace: REPO,
      repo: REPO,
      bead_id: BEAD,
      failure: FAILURE
    });

    expect({
      mode: outcome.mode,
      runner: outcome.runner,
      fallback_reason: outcome.fallback_reason
    }).toEqual({ mode: 'fork', runner: 'codex', fallback_reason: null });
  });

  test('keeps codex for a fresh session when the codex transcript is missing', async () => {
    const { resolver } = makeLauncher({
      metadata: { session_ref: `codex:${SESSION_ID}@${HOST}` },
      present: false
    });

    const outcome = await resolver.resolve({
      workspace: REPO,
      repo: REPO,
      bead_id: BEAD,
      failure: FAILURE
    });

    expect({
      mode: outcome.mode,
      runner: outcome.runner,
      fallback_reason: outcome.fallback_reason
    }).toEqual({
      mode: 'fresh',
      runner: 'codex',
      fallback_reason: 'not_local'
    });
  });

  test('refuses an unsafe recorded id without retargeting to claude', async () => {
    const { resolver } = makeLauncher({
      metadata: { session_ref: `codex:-danger@${HOST}` },
      codex: true
    });

    const outcome = await resolver.resolve({
      workspace: REPO,
      repo: REPO,
      bead_id: BEAD,
      failure: FAILURE
    });

    expect({
      mode: outcome.mode,
      runner: outcome.runner,
      fallback_reason: outcome.fallback_reason
    }).toEqual({
      mode: 'fresh',
      runner: 'codex',
      fallback_reason: 'unsafe_session_id'
    });
  });

  test('follows current execution settings when the bead names no session', async () => {
    const { resolver } = makeLauncher({
      metadata: {},
      currentRunner: () => 'codex'
    });

    const outcome = await resolver.resolve({
      workspace: REPO,
      repo: REPO,
      bead_id: BEAD,
      failure: FAILURE
    });

    expect({
      mode: outcome.mode,
      runner: outcome.runner,
      fallback_reason: outcome.fallback_reason
    }).toEqual({
      mode: 'fresh',
      runner: 'codex',
      fallback_reason: 'no_session_ref'
    });
  });

  test.each(['bead', 'repo-operation'])(
    'refuses the %s conversation with unknown_runner when the settings name no registered runner',
    async (kind) => {
      const { resolver, tmux } = makeLauncher({
        metadata: {},
        currentRunner: () => null
      });

      const outcome =
        kind === 'bead'
          ? await resolver.resolve({
              workspace: REPO,
              repo: REPO,
              bead_id: BEAD,
              failure: FAILURE
            })
          : await resolver.resolveRepoOperation({
              workspace: REPO,
              operation_id: 'op-1',
              failure: FAILURE
            });

      expect({
        launched: outcome.launched,
        reason: outcome.reason,
        runner: outcome.runner,
        opened: tmux.calls.some((call) => call[0] === 'open')
      }).toEqual({
        launched: false,
        reason: 'unknown_runner',
        runner: null,
        opened: false
      });
    }
  );

  test('opens the fixed conversation runtime when the settings name no registered runner', async () => {
    const { resolver } = makeLauncher({
      metadata: {},
      currentRunner: () => null,
      settings: { fresh_runtime: 'codex' }
    });

    const outcome = await resolver.resolve({
      workspace: REPO,
      repo: REPO,
      bead_id: BEAD,
      failure: FAILURE
    });

    expect({ launched: outcome.launched, runner: outcome.runner }).toEqual({
      launched: true,
      runner: 'codex'
    });
  });

  test('runs the measured codex interactive fork argv', async () => {
    const { tmux, resolver } = makeLauncher({
      metadata: { session_ref: `codex:${SESSION_ID}@${HOST}` },
      codex: true
    });

    await resolver.resolve({
      workspace: REPO,
      repo: REPO,
      bead_id: BEAD,
      failure: FAILURE
    });

    const wrapper = hubCommand(tmux.calls);
    expect(wrapper).toContain(
      `exec '/usr/local/bin/codex' 'fork' '-C' '/tmp/original-attempt' '${SESSION_ID}'`
    );
  });

  test('keeps the claude fork argv for a recorded claude session', async () => {
    const { tmux, resolver } = makeLauncher({
      metadata: { session_ref: `claude:${SESSION_ID}@${HOST}` }
    });

    await resolver.resolve({
      workspace: REPO,
      repo: REPO,
      bead_id: BEAD,
      failure: FAILURE
    });

    const wrapper = hubCommand(tmux.calls);
    expect(wrapper).toContain(
      `exec '/usr/local/bin/claude' '--allow-dangerously-skip-permissions' '--permission-mode' 'bypassPermissions' '--no-chrome' '--resume' '${SESSION_ID}' '--fork-session'`
    );
  });

  test('reports codex_not_found when the codex executable is missing', async () => {
    const { resolver } = makeLauncher({
      metadata: { session_ref: `codex:${SESSION_ID}@${HOST}` },
      codex: true,
      resolveRunner: (runner) =>
        runner === 'claude' ? '/usr/local/bin/claude' : null
    });

    const outcome = await resolver.resolve({
      workspace: REPO,
      repo: REPO,
      bead_id: BEAD,
      failure: FAILURE
    });

    expect(outcome.reason).toBe('launch_failed:codex_not_found');
  });

  test('names an unreadable bead as its own fallback reason', async () => {
    const { resolver } = makeLauncher({
      readIssue: async () => {
        throw new Error('bd exploded');
      }
    });

    const outcome = await resolver.resolve({
      workspace: REPO,
      repo: REPO,
      bead_id: BEAD,
      failure: FAILURE
    });

    expect(outcome.fallback_reason).toBe('bd_unavailable');
  });

  test('opens no second window while one resolution session is alive', async () => {
    const { tmux, resolver } = makeLauncher({
      tmux: makeHub({
        panes: [
          { pane: '%3', marker: '@bdui_resolve_bead', key: BEAD, dead: '0' }
        ]
      })
    });

    const outcome = await resolver.resolve({
      workspace: REPO,
      repo: REPO,
      bead_id: BEAD,
      failure: FAILURE
    });

    expect(outcome.session).toBe('already_running');
    expect(tmux.names()).toEqual(['find', 'focus']);
  });

  test('opens the clicked resolution window in the inquiry session as its current window', async () => {
    const { tmux, resolver } = makeLauncher({
      tmux: makeHub()
    });

    const outcome = await resolver.resolve({
      workspace: REPO,
      repo: REPO,
      bead_id: BEAD,
      failure: FAILURE
    });

    const args = tmux.calls.find((call) => call[0] === 'open') || [];
    expect(args[args.indexOf('--session') + 1]).toBe('bdui-inquiry');
    expect(args).not.toContain('--attached');
    expect(tmux.calls).toContainEqual(['focus', '--pane', '%9']);
    expect(outcome).toMatchObject({
      launched: true,
      tmux_session: 'bdui-inquiry',
      tmux_window: `resolve-${BEAD}`
    });
  });

  test('reports where the live resolution window a click points at is', async () => {
    const { resolver } = makeLauncher({
      tmux: makeHub({
        panes: [
          {
            session: 'dev',
            pane: '%3',
            marker: '@bdui_resolve_bead',
            key: BEAD,
            dead: '0'
          }
        ]
      })
    });

    const outcome = await resolver.resolve({
      workspace: REPO,
      repo: REPO,
      bead_id: BEAD,
      failure: FAILURE
    });

    expect(outcome).toMatchObject({
      session: 'already_running',
      placement: 'user',
      tmux_session: 'dev',
      tmux_window: `resolve-${BEAD}`
    });
  });

  test('opens one window for two concurrent clicks on the same bead', async () => {
    const { tmux, resolver } = makeLauncher();

    const [first, second] = await Promise.all([
      resolver.resolve({
        workspace: REPO,
        repo: REPO,
        bead_id: BEAD,
        failure: FAILURE
      }),
      resolver.resolve({
        workspace: REPO,
        repo: REPO,
        bead_id: BEAD,
        failure: FAILURE
      })
    ]);

    expect(
      tmux.names().filter((/** @type {string} */ name) => name === 'open')
    ).toHaveLength(1);
    expect([first.session, second.session].sort()).toEqual([
      'already_running',
      'launched'
    ]);
  });

  test('is not blocked by this bead direction-inquiry pane', async () => {
    const { tmux, resolver } = makeLauncher({
      tmux: makeHub({
        panes: [
          { pane: '%3', marker: '@bdui_inquiry_bead', key: BEAD, dead: '0' }
        ]
      }),
      metadata: {}
    });

    const outcome = await resolver.resolve({
      workspace: REPO,
      repo: REPO,
      bead_id: BEAD,
      failure: FAILURE
    });

    expect(outcome.launched).toBe(true);
    expect(tmux.names()).toContain('open');
  });

  test('reports a tmux it could not reach without launching', async () => {
    const tmux = {
      calls: /** @type {string[][]} */ ([]),
      /** @param {string[]} args */
      runSessionHub: async (args) => {
        tmux.calls.push(args);
        return hubReply({ code: 'tmux_unavailable' }, 3);
      },
      names: () => tmux.calls.map((c) => c[0])
    };
    const { resolver } = makeLauncher({ tmux: /** @type {any} */ (tmux) });

    const outcome = await resolver.resolve({
      workspace: REPO,
      repo: REPO,
      bead_id: BEAD,
      failure: FAILURE
    });

    expect([outcome.launched, outcome.reason]).toEqual([
      false,
      'mux_unavailable'
    ]);
  });
});

/**
 * The runner argv the launch handed to session-hub.
 *
 * @param {ReturnType<typeof makeHub>} tmux
 * @returns {string}
 */
function launchedWrapper(tmux) {
  return hubCommand(tmux.calls);
}

describe('resolution session launch settings (UI-jbl1 §3.4)', () => {
  test('prechecks the recorded fork provider before opening or recording a session', async () => {
    const store = { recordInteractiveSession: vi.fn() };
    const { resolver, tmux } = makeLauncher({
      metadata: { session_ref: `codex:${SESSION_ID}@${HOST}` },
      codex: true,
      settings: { fresh_runtime: 'claude' },
      store
    });
    const review = manualReviewGate(
      { bead_id: BEAD, expected_revision: 1, precheck: true },
      REPO,
      'resolve',
      () => 1,
      async () => ({ ok: true })
    );

    await expect(
      resolver.resolve(
        {
          workspace: REPO,
          bead_id: BEAD,
          failure: FAILURE
        },
        review
      )
    ).rejects.toMatchObject({
      payload: {
        review_target: {
          mode: 'fork',
          runtime: 'codex',
          session_id: SESSION_ID
        }
      }
    });

    expect(tmux.names()).not.toContain('open');
    expect(store.recordInteractiveSession).not.toHaveBeenCalled();
  });

  test('forwards only this click’s review envelope in the session-hub argv', async () => {
    const { resolver, tmux } = makeLauncher({
      metadata: {},
      settings: { fresh_runtime: 'claude' }
    });
    const value = JSON.stringify({
      runtime: 'claude',
      spec: { model: 'self' }
    });
    const review = vi.fn(async () => ({ WORKFLOW_SESSION_REVIEW: value }));

    await resolver.resolve(
      {
        workspace: REPO,
        repo: REPO,
        bead_id: BEAD,
        failure: FAILURE
      },
      review
    );

    expect(review).toHaveBeenCalledWith('claude', 'fresh', null);
    const argv = tmux.calls.find((call) => call[0] === 'open') || [];
    expect(argv.filter((_arg, index) => argv[index - 1] === '--env')).toEqual([
      'BDUI_FORCE_CALLER=conversation',
      'WORKFLOW_SESSION_REVIEW=' + value
    ]);
  });

  test('opens a fresh session on the configured runtime with its flags', async () => {
    const { resolver, tmux } = makeLauncher({
      metadata: {},
      currentRunner: () => 'codex',
      settings: {
        fresh_runtime: 'claude',
        claude_model: 'sonnet',
        claude_effort: 'high'
      }
    });

    const outcome = await resolver.resolve({
      workspace: REPO,
      repo: REPO,
      bead_id: BEAD,
      failure: FAILURE
    });

    expect([outcome.mode, outcome.runner]).toEqual(['fresh', 'claude']);
    expect(launchedWrapper(tmux)).toContain(
      "exec '/usr/local/bin/claude' '--allow-dangerously-skip-permissions' '--permission-mode' 'bypassPermissions' '--no-chrome' '--model' 'sonnet' '--effort' 'high' '--session-id'"
    );
  });

  test('opens a fresh agy session with the entry as its first input', async () => {
    const recordInteractiveSession = vi.fn();
    const { resolver, tmux } = makeLauncher({
      metadata: {},
      resolveRunner: (runner) =>
        runner === 'agy' ? '/home/.local/bin/agy' : null,
      settings: { fresh_runtime: 'agy' },
      store: { recordInteractiveSession }
    });

    const outcome = await resolver.resolve({
      workspace: REPO,
      repo: REPO,
      bead_id: BEAD,
      failure: FAILURE
    });

    expect([outcome.mode, outcome.runner]).toEqual(['fresh', 'agy']);
    expect(launchedWrapper(tmux)).toContain(
      "exec '/home/.local/bin/agy' '--model' 'gemini-4-neon-high' '--dangerously-skip-permissions' '-i' '이 세션은"
    );
    expect(recordInteractiveSession.mock.calls[0]?.[1]).toMatchObject({
      provider: 'agy',
      session_id: null,
      session_id_source: null
    });
  });

  test('inherits an agy current runner for a fresh failure conversation', async () => {
    const { resolver } = makeLauncher({
      metadata: {},
      resolveRunner: (runner) =>
        runner === 'agy' ? '/home/.local/bin/agy' : null,
      currentRunner: () => 'agy'
    });

    const outcome = await resolver.resolve({
      workspace: REPO,
      repo: REPO,
      bead_id: BEAD,
      failure: FAILURE
    });

    expect([outcome.mode, outcome.runner]).toEqual(['fresh', 'agy']);
  });

  test('opens a repo-operation conversation on agy with the entry as its first input', async () => {
    const { resolver, tmux } = makeLauncher({
      resolveRunner: (runner) =>
        runner === 'agy' ? '/home/.local/bin/agy' : null,
      settings: { fresh_runtime: 'agy' }
    });

    const outcome = await resolver.resolveRepoOperation({
      workspace: REPO,
      repo: REPO,
      operation_id: 'op-1',
      failure: FAILURE
    });

    expect([outcome.launched, outcome.runner]).toEqual([true, 'agy']);
    expect(tmux.calls.find((call) => call[0] === 'open')).toContain(
      'BDUI_FORCE_CALLER=conversation'
    );
    expect(launchedWrapper(tmux)).toContain(
      "exec '/home/.local/bin/agy' '--model' 'gemini-4-neon-high' '--dangerously-skip-permissions' '-i' '이 세션은"
    );
  });

  test('opens a fresh codex session with the codex model and effort flags', async () => {
    const { resolver, tmux } = makeLauncher({
      metadata: {},
      settings: {
        fresh_runtime: 'codex',
        codex_model: 'sol',
        codex_effort: 'xhigh'
      }
    });

    await resolver.resolve({
      workspace: REPO,
      repo: REPO,
      bead_id: BEAD,
      failure: FAILURE
    });

    expect(launchedWrapper(tmux)).toContain(
      "exec '/usr/local/bin/codex' '-m' 'gpt-6-sol' '-c' 'model_reasoning_effort=xhigh' '이 세션은"
    );
  });

  test('forks on the recorded runtime with that runtime flags', async () => {
    const { resolver, tmux } = makeLauncher({
      metadata: { session_ref: `codex:${SESSION_ID}@${HOST}` },
      codex: true,
      settings: {
        fresh_runtime: 'claude',
        claude_model: 'sonnet',
        codex_model: 'sol',
        codex_effort: 'xhigh'
      }
    });

    const outcome = await resolver.resolve({
      workspace: REPO,
      repo: REPO,
      bead_id: BEAD,
      failure: FAILURE
    });

    expect([outcome.mode, outcome.runner]).toEqual(['fork', 'codex']);
    expect(launchedWrapper(tmux)).toContain(
      `exec '/usr/local/bin/codex' 'fork' '-m' 'gpt-6-sol' '-c' 'model_reasoning_effort=xhigh' '-C' '/tmp/original-attempt' '${SESSION_ID}'`
    );
  });

  test('adds no model or effort flag when the settings follow the CLI', async () => {
    const { resolver, tmux } = makeLauncher({
      metadata: { session_ref: `claude:${SESSION_ID}@${HOST}` }
    });

    await resolver.resolve({
      workspace: REPO,
      repo: REPO,
      bead_id: BEAD,
      failure: FAILURE
    });

    const wrapper = launchedWrapper(tmux);
    expect(wrapper).toContain(
      `exec '/usr/local/bin/claude' '--allow-dangerously-skip-permissions' '--permission-mode' 'bypassPermissions' '--no-chrome' '--resume'`
    );
    expect(wrapper).not.toContain('--model');
    expect(wrapper).not.toContain('--effort');
  });

  test('opens the automatic placement in the detached inquiry session', async () => {
    const { resolver, tmux } = makeLauncher({
      metadata: {},
      tmux: makeHub()
    });

    const outcome = await resolver.resolve({
      workspace: REPO,
      repo: REPO,
      bead_id: BEAD,
      failure: FAILURE,
      placement: 'inquiry'
    });

    const new_window = tmux.calls.find((call) => call[0] === 'open');
    expect(outcome.placement).toBe('inquiry');
    expect(new_window).toContain('--session');
    expect(new_window).not.toContain('--focus');
    expect(tmux.names()).not.toContain('list-sessions');
  });
});

/** A failed manual deploy record, as the queue stores it. */
const MANUAL_OPERATION = {
  kind: 'deploy',
  source: 'manual',
  manual_run_id: 3,
  state: 'failed',
  target_sha: 'a'.repeat(40),
  deploy_worktree: '/tmp/example-workspace/.worktrees/.repo-ops-deploy',
  log_path: '/tmp/logs/op-1.log',
  superseded_by: null,
  dismissed: null,
  failure: {
    code: 'script_failed',
    fingerprint: 'f1',
    detail: '',
    summary: 'deploy exited 2'
  }
};

describe('repo-operation failure conversation (UI-jbl1 §3.3)', () => {
  test('opens manual verification evidence without authorizing a deployment handoff', () => {
    const operation = {
      ...MANUAL_OPERATION,
      kind: 'verify',
      target: 'base_only',
      manual_run_id: null
    };
    const queue = { repo_operations: { check: operation } };

    const failure = repoOperationFailureContext(queue, 'check');

    expect(failure).toMatchObject({
      failure_class: '수동 검증 실패',
      stage: 'verify',
      operation_id: 'check',
      target_sha: operation.target_sha,
      log_path: operation.log_path,
      deploy_worktree: null
    });
    expect(failureHandoffTarget(queue, 'repo-op:check')).toBeNull();
  });

  test('reads a failed manual deploy as the manual deploy failure class', () => {
    const queue = { repo_operations: { 'op-1': MANUAL_OPERATION } };

    const failure = repoOperationFailureContext(queue, 'op-1');

    expect(failure).toMatchObject({
      failure_class: '수동 배포 실패',
      reason: 'script_failed',
      operation_id: 'op-1',
      target_sha: 'a'.repeat(40),
      deploy_worktree: '/tmp/example-workspace/.worktrees/.repo-ops-deploy'
    });
  });

  test('reads no failure once a successor answered the row', () => {
    const queue = {
      repo_operations: {
        'op-1': { ...MANUAL_OPERATION, superseded_by: 'op-2' }
      }
    };

    expect(repoOperationFailureContext(queue, 'op-1')).toBeNull();
  });

  test('adds the operation id, target and deploy worktree to the situation', () => {
    const failure = /** @type {any} */ (
      repoOperationFailureContext(
        { repo_operations: { 'op-1': MANUAL_OPERATION } },
        'op-1'
      )
    );

    expect(failureSituation(failure)).toBe(
      `클래스 수동 배포 실패 · 원인 코드 script_failed · 단계 deploy · 진단 deploy exited 2 · 로그 /tmp/logs/op-1.log · 작업 op-1 · 대상 ${'a'.repeat(40)} · 배포 워크트리 /tmp/example-workspace/.worktrees/.repo-ops-deploy`
    );
  });

  test('targets the repo-operation row for its handoff', () => {
    const queue = { repo_operations: { 'op-1': MANUAL_OPERATION } };

    expect(failureHandoffTarget(queue, 'repo-op:op-1')).toEqual({
      kind: 'repo_operation',
      identity: 'repo_operation:op-1:f1'
    });
  });

  test('carries exhausted repair evidence into a manual failure context', () => {
    const queue = {
      repo_operations: { 'op-1': MANUAL_OPERATION },
      fix_waits: {
        'repo-op:op-1': {
          state: 'exhausted',
          failure_identity: selfRepairFailureIdentity(
            { repo_operations: { 'op-1': MANUAL_OPERATION } },
            'repo-op:op-1',
            '/repo'
          ),
          failure_repo: '/repo',
          exhausted_reason: '48시간 초과'
        }
      }
    };

    const failure = repoOperationFailureContext(queue, 'op-1');

    expect(failure?.self_repair_exhausted).toBe('48시간 초과');
  });

  test('keeps exhaustion on the tracked manual rerun after another click', () => {
    const queue = {
      repo_operations: {
        'op-1': MANUAL_OPERATION,
        'op-2': { ...MANUAL_OPERATION, state: 'running', failure: null }
      },
      fix_waits: {
        'repo-op:origin': {
          state: 'exhausted',
          failure_identity: selfRepairFailureIdentity(
            { repo_operations: { 'op-1': MANUAL_OPERATION } },
            'repo-op:op-1',
            '/repo'
          ),
          failure_repo: '/repo',
          rerun_operation_id: 'op-1',
          exhausted_reason: '같은 실패 재발'
        }
      }
    };

    const failure = repoOperationFailureContext(queue, 'op-1');

    expect(failure?.self_repair_exhausted).toBe('같은 실패 재발');
  });

  test('opens a fresh session in the repository root without a Bead read', async () => {
    const readIssue = vi.fn(async () => ({ id: BEAD, metadata: {} }));
    const recordInteractiveSession = vi.fn();
    const { resolver, tmux } = makeLauncher({
      readIssue,
      store: { recordInteractiveSession }
    });
    const failure = /** @type {any} */ (
      repoOperationFailureContext(
        { repo_operations: { 'op-1': MANUAL_OPERATION } },
        'op-1'
      )
    );

    const outcome = await resolver.resolveRepoOperation({
      workspace: REPO,
      repo: REPO,
      operation_id: 'op-1',
      failure
    });

    const new_window = tmux.calls.find((call) => call[0] === 'open') ?? [];
    expect(readIssue).not.toHaveBeenCalled();
    expect(outcome).toMatchObject({ launched: true, mode: 'fresh' });
    expect(new_window[new_window.indexOf('--cwd') + 1]).toBe(REPO);
    expect(new_window[new_window.indexOf('--window-name') + 1]).toBe(
      'resolve-repo-op-op-1'
    );
    expect(new_window).toContain('@bdui_resolve_bead');
    expect(new_window).toContain('repo-op:op-1');
    expect(launchedWrapper(tmux)).toContain('- 구현 워크트리: (없음)');
    expect(launchedWrapper(tmux)).toContain(
      '- 대화 사유: 실패 수동 배포 실패 · script_failed'
    );
    expect(recordInteractiveSession.mock.calls[0]?.[1]).toMatchObject({
      bead_id: 'repo-op:op-1',
      kind: 'resolve',
      mode: 'fresh',
      attempt_id: null,
      cwd: REPO
    });
  });

  test('includes the recorded opening id on one line in the failure prompt', async () => {
    const recordInteractiveSession = vi.fn();
    const { resolver, tmux } = makeLauncher({
      store: { recordInteractiveSession }
    });
    const failure = /** @type {any} */ (
      repoOperationFailureContext(
        { repo_operations: { 'op-1': MANUAL_OPERATION } },
        'op-1'
      )
    );

    await resolver.resolveRepoOperation({
      workspace: REPO,
      repo: REPO,
      operation_id: 'op-1',
      failure
    });

    expect(launchedWrapper(tmux).match(/^개설 표식: .+$/gm)).toEqual([
      `개설 표식: ${recordInteractiveSession.mock.calls[0]?.[1].opening_id}`
    ]);
  });

  describe('자동 진행 basis (UI-19sj)', () => {
    const OPERATION = { ...MANUAL_OPERATION, repo_id: '/repo' };
    const QUEUE = { repo_operations: { 'op-1': OPERATION } };
    const FINGERPRINT = String(
      selfRepairFailureIdentity(QUEUE, 'repo-op:op-1', '/repo')
    );

    test('records the failure target and fingerprint at open', async () => {
      const recordInteractiveSession = vi.fn();
      const { resolver } = makeLauncher({
        store: { recordInteractiveSession }
      });
      const failure = /** @type {any} */ (
        repoOperationFailureContext(QUEUE, 'op-1')
      );

      await resolver.resolveRepoOperation({
        workspace: REPO,
        repo: REPO,
        operation_id: 'op-1',
        failure
      });

      expect(
        recordInteractiveSession.mock.calls[0]?.[1]?.conversation
          ?.opened_failure
      ).toEqual({
        target: { kind: 'repo_operation', identity: 'repo_operation:op-1:f1' },
        fingerprint: FINGERPRINT,
        repo: '/repo'
      });
    });

    test('marks the situation exhausted once the fingerprint was used', () => {
      const queue = {
        ...QUEUE,
        auto_proceed_used: {
          [FINGERPRINT]: {
            row_key: 'repo-op:op-0',
            used_at: 1,
            line: '자동 진행 · 재실행 — 되돌리기: 없음 — 같은 커밋',
            repo: '/repo'
          }
        }
      };

      const failure = /** @type {any} */ (
        repoOperationFailureContext(queue, 'op-1')
      );

      expect(failureSituation(failure)).toContain(
        '자동 진행: 소진 — 같은 실패 재발'
      );
    });

    test('fingerprints the rerun record, not the newest failure of the repo', () => {
      const newer = {
        ...OPERATION,
        manual_run_id: 4,
        failure: { ...OPERATION.failure, fingerprint: 'f2', summary: 'boom' }
      };
      const queue = { repo_operations: { 'op-1': OPERATION, 'op-2': newer } };

      const basis = autoProceedBasis(queue, 'repo-op:op-1', '/repo');

      expect(basis?.fingerprint).toBe(
        operationIncidentFingerprint('/repo', OPERATION)
      );
      expect(basis?.fingerprint).not.toBe(
        operationIncidentFingerprint('/repo', newer)
      );
    });

    test('leaves the situation unmarked before the fingerprint is used', () => {
      const failure = /** @type {any} */ (
        repoOperationFailureContext(QUEUE, 'op-1')
      );

      expect(failureSituation(failure)).not.toContain('자동 진행');
    });

    /**
     * A merged row stopped at the cleanup step `step`.
     *
     * @param {string} step
     */
    function closureQueue(step) {
      return {
        pr_wait: [{ bead_id: BEAD, merge_sha: 'C'.repeat(40) }],
        cleanup_failed: {
          [BEAD]: { step, reason: 'git_failed', detail: 'hung up', at: 5 }
        }
      };
    }

    test('fingerprints a branch cleanup stop by its own failure identity', () => {
      const queue = closureQueue('branch_cleanup');

      const basis = autoProceedBasis(queue, BEAD, '/repo');

      expect(basis).toEqual({
        target: { kind: 'cleanup', identity: 'cleanup:branch_cleanup:5' },
        fingerprint: selfRepairFailureIdentity(queue, BEAD, '/repo'),
        repo: '/repo'
      });
    });

    test('pins a closure stop to the lowercased merged commit', () => {
      expect(
        autoProceedClosureStop(closureQueue('parent_close'), BEAD)?.merge_sha
      ).toBe('c'.repeat(40));
    });

    test('records no basis for a post-merge job stop', () => {
      expect(
        autoProceedBasis(closureQueue('post_merge_jobs'), BEAD, '/repo')
      ).toBeNull();
    });
  });
});

describe('automatic failure conversation (UI-jbl1 §3.1)', () => {
  /**
   * @param {{ enabled?: boolean, queue?: any }} [over]
   */
  function makeAuto(over = {}) {
    const resolve = vi.fn(async () => ({
      launched: true,
      session: /** @type {const} */ ('launched'),
      reason: null,
      tmux_session: 'bdui-inquiry',
      tmux_window: `resolve-${BEAD}`
    }));
    const resolveRepoOperation = vi.fn(async () => ({
      launched: true,
      session: /** @type {const} */ ('launched'),
      reason: null,
      tmux_session: 'bdui-inquiry',
      tmux_window: 'resolve-repo-op-op-1'
    }));
    const auto = createFailureConversationLauncher({
      resolveSession: /** @type {any} */ ({ resolve, resolveRepoOperation }),
      snapshot: () =>
        over.queue ?? {
          repo_ops_auto_resolve: true,
          completion_intents: {
            [BEAD]: {
              phase: 'needs_human',
              terminal_reason: {
                reason: 'deploy_script_failure',
                stage: 'repo_operations'
              }
            }
          },
          repo_operations: { 'op-1': MANUAL_OPERATION },
          interactive_sessions: {},
          attempts: {}
        },
      getConfig: () => ({ worker_direction_inquiry: { enabled: false } }),
      autoLaunchEnabled: () => over.enabled !== false,
      log: () => {}
    });
    return { auto, resolve, resolveRepoOperation };
  }

  test.each([
    [
      'manual verify',
      {
        repo_operations: {
          'op-1': {
            ...MANUAL_OPERATION,
            kind: 'verify',
            target: 'base_only',
            manual_run_id: null
          }
        }
      },
      false
    ],
    ['manual deploy', { repo_operations: { 'op-1': MANUAL_OPERATION } }, false],
    ['direct push', landingDeployQueue(), false],
    [
      'PR verify',
      {
        completion_intents: {
          [BEAD]: {
            phase: 'holding',
            hold: { cause: 'verify_failure', reason: 'script_failed' }
          }
        }
      },
      false
    ],
    [
      'PR deploy',
      {
        completion_intents: {
          [BEAD]: {
            phase: 'needs_human',
            terminal_reason: { stage: 'deployment_request' }
          }
        }
      },
      false
    ],
    [
      'condition deadline',
      {
        cleanup_failed: {
          [BEAD]: { step: 'repo_operations', reason: 'condition_wait' }
        }
      },
      false
    ],
    [
      'post-merge job',
      {
        completion_intents: {
          [BEAD]: {
            phase: 'needs_human',
            terminal_reason: { stage: 'post_merge_jobs' }
          }
        }
      },
      true
    ]
  ])(
    'limits automatic resolution to opted-in repositories for %s',
    async (name, queue, unrelated) => {
      const { auto } = makeAuto({ queue });

      const outcome = name.startsWith('manual')
        ? await auto.launchForRepoOperation({
            workspace: REPO,
            operation_id: 'op-1'
          })
        : await auto.launchForBead({ workspace: REPO, bead_id: BEAD });

      expect(outcome.session).toBe(unrelated ? 'launched' : 'not_launched');
      if (!unrelated) {
        expect(outcome.reason).toBe('disabled');
      }
    }
  );

  test.each([
    ['같은 배포 수리', MANUAL_OPERATION, 'not_launched'],
    [
      '수동 검증 수리',
      { ...MANUAL_OPERATION, kind: 'verify', target: 'base_only' },
      'launched'
    ]
  ])('배포 실패 대화를 %s 중에 여는지 가른다', async (_, repaired, session) => {
    const { auto } = makeAuto({
      queue: {
        repo_ops_auto_resolve: true,
        repo_operations: { 'op-1': MANUAL_OPERATION, 'op-0': repaired },
        fix_waits: { 'repo-op:op-0': { state: 'waiting' } }
      }
    });

    const outcome = await auto.launchForRepoOperation({
      workspace: REPO,
      operation_id: 'op-1'
    });

    expect(outcome.session).toBe(session);
  });

  test.each([
    ['다른 실패', { failure_identity: 'other' }, 'launched'],
    ['같은 실패', {}, 'not_launched'],
    [
      '이 대기가 예약한 재실행',
      { failure_identity: 'other', rerun_request_id: 'fix-wait-first' },
      'not_launched'
    ]
  ])(
    '검증 수리 중에도 독립된 검증 실패의 대화를 연다 (%s)',
    async (_, wait, session) => {
      const failed = {
        ...MANUAL_OPERATION,
        kind: 'verify',
        target: 'base_only',
        repo_id: REPO
      };
      const operation_id = manualVerifyOperationId(REPO, 'fix-wait-first');
      const repo_operations = { first: failed, [operation_id]: failed };
      const { auto } = makeAuto({
        queue: {
          repo_ops_auto_resolve: true,
          repo_operations,
          fix_waits: {
            'repo-op:first': {
              state: 'waiting',
              failure_repo: REPO,
              failure_identity: selfRepairFailureIdentity(
                { repo_operations },
                'repo-op:first',
                REPO
              ),
              ...wait
            }
          }
        }
      });

      const outcome = await auto.launchForRepoOperation({
        workspace: REPO,
        operation_id
      });

      expect(outcome.session).toBe(session);
    }
  );

  test('opens a held deploy inquiry without granting a retry or reusing a stale hold', async () => {
    const operation = {
      ...MANUAL_OPERATION,
      source: 'automatic',
      state: 'running',
      execution_hold: 'deployment_unconfirmed',
      hold_reason: 'timeout:aligned',
      target_sha: 'a'.repeat(40),
      log_path: '/deploy.log',
      failure: null
    };
    const { auto, resolveRepoOperation } = makeAuto({
      queue: {
        repo_ops_auto_resolve: true,
        repo_operations: { 'op-1': operation }
      }
    });
    const input = {
      workspace: '/repo',
      operation_id: 'op-1',
      early_diagnosis: true
    };

    await auto.launchForRepoOperation(input);
    operation.state = 'succeeded';
    await auto.launchForRepoOperation(input);

    expect(resolveRepoOperation).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        placement: 'inquiry',
        failure: expect.objectContaining({
          early_diagnosis: true,
          stage: 'deploy',
          reason: 'timeout:aligned',
          operation_id: 'op-1',
          log_path: '/deploy.log',
          target_sha: operation.target_sha
        })
      })
    );
  });

  test('launches a Bead row through the click launcher in the inquiry placement', async () => {
    const { auto, resolve } = makeAuto();

    const outcome = await auto.launchForBead({
      workspace: REPO,
      repo: REPO,
      bead_id: BEAD
    });

    expect(outcome.session).toBe('launched');
    expect(resolve).toHaveBeenCalledWith(
      expect.objectContaining({
        bead_id: BEAD,
        placement: 'inquiry',
        failure: expect.objectContaining({ failure_class: '배포 실패' })
      })
    );
  });

  test('launches nothing while the shared switch is off', async () => {
    const { auto, resolve } = makeAuto({ enabled: false });

    const outcome = await auto.launchForBead({
      workspace: REPO,
      repo: REPO,
      bead_id: BEAD
    });

    expect(outcome).toMatchObject({
      session: 'not_launched',
      reason: 'disabled'
    });
    expect(resolve).not.toHaveBeenCalled();
  });

  test('answers with the live conversation instead of a second window', async () => {
    const { auto, resolve } = makeAuto({
      queue: {
        completion_intents: {},
        interactive_sessions: {
          [`${BEAD}:inquiry`]: {
            bead_id: BEAD,
            kind: 'inquiry',
            state: 'live',
            settled_at: null,
            tmux_session: 'bdui-inquiry',
            tmux_window: BEAD,
            conversation: null
          }
        }
      }
    });

    const outcome = await auto.launchForBead({
      workspace: REPO,
      repo: REPO,
      bead_id: BEAD
    });

    expect(outcome).toMatchObject({
      session: 'already_running',
      tmux_window: BEAD
    });
    expect(resolve).not.toHaveBeenCalled();
  });

  test('UI-qyr9 keeps a restored Codex fork unconfirmed until its own identity is observed', async () => {
    const { auto, resolve } = makeAuto({
      queue: {
        interactive_sessions: {
          [`${BEAD}:resolve`]: {
            bead_id: BEAD,
            provider: 'codex',
            mode: 'fork',
            session_id: null,
            state: 'live',
            settled_at: null,
            tmux_session: 'bdui-inquiry',
            tmux_window: BEAD
          }
        }
      }
    });

    const outcome = await auto.launchForBead({
      workspace: REPO,
      bead_id: BEAD
    });

    expect(outcome).toMatchObject({
      session: 'already_running',
      startup: { state: 'unconfirmed', reason: 'already_running_unverified' }
    });
    expect(resolve).not.toHaveBeenCalled();
  });

  test('opens no failure conversation beside a live session-lane window (UI-lbm5 §4.4)', async () => {
    const { auto, resolve } = makeAuto({
      queue: {
        completion_intents: {},
        interactive_sessions: {
          [`${BEAD}:session_lane`]: {
            bead_id: BEAD,
            kind: 'session_lane',
            state: 'live',
            settled_at: null,
            tmux_session: 'bdui-inquiry',
            tmux_window: BEAD,
            conversation: { processed_message_at: null, result: null }
          }
        }
      }
    });

    const outcome = await auto.launchForBead({
      workspace: REPO,
      repo: REPO,
      bead_id: BEAD
    });

    expect(outcome).toMatchObject({
      session: 'already_running',
      tmux_window: BEAD
    });
    expect(resolve).not.toHaveBeenCalled();
  });

  test('launches a repo-operation row fresh in the inquiry placement', async () => {
    const { auto, resolveRepoOperation } = makeAuto();

    await auto.launchForRepoOperation({
      workspace: REPO,
      repo: REPO,
      operation_id: 'op-1'
    });

    expect(resolveRepoOperation).toHaveBeenCalledWith(
      expect.objectContaining({
        operation_id: 'op-1',
        placement: 'inquiry',
        failure: expect.objectContaining({ failure_class: '수동 배포 실패' })
      })
    );
  });

  test('opens a residue disposition failure on the residue worktree', async () => {
    const { resolver, tmux } = makeLauncher({ metadata: {} });
    const failure = /** @type {any} */ (
      resolveFailureContext(
        { attempts: { residue: staleResidueAttempt() } },
        BEAD
      )
    );

    await resolver.resolve({
      workspace: REPO,
      repo: REPO,
      bead_id: BEAD,
      failure,
      attempt: null
    });

    expect(launchedWrapper(tmux)).toContain(
      `- 구현 워크트리: /repo/.worktrees/${BEAD}`
    );
  });

  test('reports a launch that threw as not launched', async () => {
    const { auto, resolve } = makeAuto();
    resolve.mockRejectedValueOnce(new Error('tmux gone'));

    const outcome = await auto.launchForBead({
      workspace: REPO,
      repo: REPO,
      bead_id: BEAD
    });

    expect(outcome).toMatchObject({ session: 'not_launched', reason: 'error' });
  });

  describe('a 정리 중단 launch after an earlier terminal (UI-gske §3.5)', () => {
    /** A needs_human terminal plus a newer cleanup stop at another step. */
    function terminalThenCleanupQueue() {
      return {
        repo_ops_auto_resolve: true,
        completion_intents: {
          [BEAD]: {
            phase: 'needs_human',
            terminal_reason: {
              reason: 'deploy_script_failure',
              stage: 'repo_operations'
            }
          }
        },
        cleanup_failed: {
          [BEAD]: {
            step: 'branch_cleanup',
            reason: 'local_branch_delete_failed',
            at: 5,
            detail: null
          }
        },
        interactive_sessions: {},
        attempts: {}
      };
    }

    test('opens on the named cleanup record over the earlier terminal', async () => {
      const { auto, resolve } = makeAuto({ queue: terminalThenCleanupQueue() });

      await auto.launchForBead({
        workspace: REPO,
        repo: REPO,
        bead_id: BEAD,
        cleanup_at: 5
      });

      expect(resolve).toHaveBeenCalledWith(
        expect.objectContaining({
          failure: expect.objectContaining({
            failure_class: '정리 중단',
            stage: 'branch_cleanup',
            reason: 'local_branch_delete_failed'
          })
        })
      );
    });

    test('opens on the earlier terminal when no cleanup record is named', async () => {
      const { auto, resolve } = makeAuto({ queue: terminalThenCleanupQueue() });

      await auto.launchForBead({ workspace: REPO, repo: REPO, bead_id: BEAD });

      expect(resolve).toHaveBeenCalledWith(
        expect.objectContaining({
          failure: expect.objectContaining({
            failure_class: '배포 실패',
            reason: 'deploy_script_failure'
          })
        })
      );
    });

    test('falls back to the default selection when the named record was replaced', async () => {
      const { auto, resolve } = makeAuto({ queue: terminalThenCleanupQueue() });

      await auto.launchForBead({
        workspace: REPO,
        repo: REPO,
        bead_id: BEAD,
        cleanup_at: 4
      });

      expect(resolve).toHaveBeenCalledWith(
        expect.objectContaining({
          failure: expect.objectContaining({ failure_class: '배포 실패' })
        })
      );
    });
  });

  describe('pre-merge wait marker (UI-nqbx 결정 9)', () => {
    const HEAD = 'a'.repeat(40);
    const PR_URL = 'https://github.com/o/r/pull/1';

    /**
     * A held root whose failed verify is `repo_id`'s own retried
     * `script_failed`.
     *
     * @param {{ repo_id?: string, auto_merge?: boolean }} [over]
     */
    function heldQueue(over = {}) {
      return {
        repo_ops_auto_resolve: true,
        auto_merge: over.auto_merge ?? true,
        completion_intents: {
          [BEAD]: {
            phase: 'holding',
            subject: {
              role: 'root',
              bead_id: BEAD,
              pr_url: PR_URL,
              head_sha: HEAD,
              base_sha: 'b'.repeat(40),
              merged_sha: null
            },
            hold: {
              class: 'pre_merge_hold',
              cause: 'verify_failure',
              reason: 'script_failed',
              summary: null,
              operation_id: 'verify-one',
              log_path: null,
              head_sha: HEAD,
              base_sha: 'b'.repeat(40),
              at: 20,
              comment_at: 20
            },
            followup_waits: []
          }
        },
        repo_operations: {
          'verify-one': {
            operation_id: 'verify-one',
            kind: 'verify',
            state: 'failed',
            repo_id: over.repo_id ?? REPO,
            failure: { code: 'script_failed' },
            retry: { outcome: 'consumed', blocked_reason: null }
          }
        },
        interactive_sessions: {},
        attempts: {}
      };
    }

    /**
     * @param {ReturnType<typeof heldQueue>} queue
     */
    async function openedFailure(queue) {
      const { auto, resolve } = makeAuto({ queue });
      await auto.launchForBead({ workspace: REPO, repo: REPO, bead_id: BEAD });
      return /** @type {any} */ (resolve.mock.calls[0])[0];
    }

    function reverifyQueue() {
      const queue = heldQueue();
      Object.assign(queue.repo_operations['verify-one'], {
        script_path: 'repo-ops/script/verify',
        script_blob_sha: 'c'.repeat(40)
      });
      Object.assign(queue.repo_operations, {
        comparison: comparisonRecord(30)
      });
      return queue;
    }

    /** @param {number} finished_at */
    function comparisonRecord(finished_at) {
      return {
        kind: 'verify',
        repo_id: REPO,
        state: 'failed',
        failure: { code: 'script_failed' },
        subjects: [{ bead_id: 'UI-other' }],
        verify_head_shas: ['d'.repeat(40)],
        finished_at,
        log_path: fileURLToPath(import.meta.url)
      };
    }

    test.each([
      [
        'automatic merge is off',
        (/** @type {any} */ q) => {
          q.auto_merge = false;
        }
      ],
      [
        'the head moved',
        (/** @type {any} */ q) => {
          q.completion_intents[BEAD].subject.head_sha = 'd'.repeat(40);
        }
      ],
      [
        'the retry is unspent',
        (/** @type {any} */ q) => {
          q.repo_operations['verify-one'].retry.outcome = 'pending';
        }
      ],
      [
        'the allowance is spent',
        (/** @type {any} */ q) => {
          q.completion_intents[BEAD].reverify_uses = [
            { pr_url: PR_URL, head_sha: HEAD }
          ];
        }
      ],
      [
        'the comparison log disappeared',
        (/** @type {any} */ q) => {
          q.repo_operations.comparison.log_path += '.absent';
        }
      ]
    ])('omits the reverify marker when %s', async (_label, change) => {
      const queue = reverifyQueue();
      const original = await openedFailure(queue);
      expect(failureSituation(original.failure)).toContain(
        '재검증 가능: same_head_reverify'
      );
      expect(failureSituation(original.failure)).toContain(
        `대조 기록: comparison ${fileURLToPath(import.meta.url)}`
      );
      change(queue);

      const updated = await openedFailure(queue);

      expect(failureSituation(updated.failure)).not.toContain(
        'same_head_reverify'
      );
    });

    test('technical_wait refuses a comparison log as evidence of recovery for a negotiated PR', async () => {
      const queue = reverifyQueue();
      Object.assign(queue.completion_intents[BEAD], {
        worker_decision: { version: 1 }
      });
      const { auto, resolve } = makeAuto({ queue });

      const result = await auto.launchForBead({
        workspace: REPO,
        repo: REPO,
        bead_id: BEAD
      });

      expect(result.reason).toBe('technical_wait');
      expect(resolve).not.toHaveBeenCalled();
    });

    test('lists the ten newest comparisons on unrelated Beads and heads', async () => {
      const queue = reverifyQueue();
      const records = Object.fromEntries(
        Array.from({ length: 11 }, (_, index) => [
          `older-${index}`,
          comparisonRecord(index)
        ])
      );
      Object.assign(queue.repo_operations, records, {
        same_bead: { ...comparisonRecord(50), subjects: [{ bead_id: BEAD }] },
        same_head: { ...comparisonRecord(49), verify_head_shas: [HEAD] },
        absorbed: {
          ...comparisonRecord(48),
          state: 'succeeded',
          failure: null,
          retry: { absorbed: { first_failure: { code: 'script_failed' } } }
        }
      });

      const input = await openedFailure(queue);

      expect(input.failure.reverify.comparisons).toEqual([
        'absorbed',
        'comparison',
        'older-10',
        'older-9',
        'older-8',
        'older-7',
        'older-6',
        'older-5',
        'older-4',
        'older-3'
      ]);
    });

    test('marks the next held conversation as exhausted after a cancelled reverify', async () => {
      const queue = reverifyQueue();
      Object.assign(queue.completion_intents[BEAD], {
        reverify_results: [
          { pr_url: PR_URL, head_sha: HEAD, outcome: 'cancelled' }
        ]
      });

      const input = await openedFailure(queue);

      expect(failureSituation(input.failure)).toContain(
        '자동 진행: 소진 — 같은 실패 재발'
      );
      expect(failureSituation(input.failure)).not.toContain(
        'same_head_reverify'
      );
    });

    test('marks the entry situation when the hold meets the wait target', async () => {
      const input = await openedFailure(heldQueue());

      expect(failureSituation(input.failure)).toContain(
        '대기 가능: pre_merge_wait'
      );
    });

    test.each([
      ['auto-merge is off', { auto_merge: false }],
      ['the failed verify is a foreign target', { repo_id: '/elsewhere' }]
    ])('leaves the marker off when %s', async (_label, over) => {
      const input = await openedFailure(heldQueue(over));

      expect(failureSituation(input.failure)).not.toContain('pre_merge_wait');
    });

    test('pins the held PR and head on the conversation it opens', async () => {
      const input = await openedFailure(heldQueue());

      expect(input.verify_hold).toEqual({ pr_url: PR_URL, head_sha: HEAD });
    });

    test('includes the unattended repair outcome in the hold conversation situation', async () => {
      const queue = heldQueue();
      const line = '무인 수리: 1회 시도 — 수정 없음';
      Object.assign(queue.completion_intents[BEAD].hold, {
        verify_repair: line
      });

      const input = await openedFailure(queue);

      expect(failureSituation(input.failure)).toContain(line);
    });
  });
});

test.each([false, true])(
  'pins failure conversation format on repository row %s',
  async (repo_operation) => {
    const publisherHome = fs.mkdtempSync(
      path.join(os.tmpdir(), 'resolve-result-')
    );
    onTestFinished(() => removeTempDir(publisherHome));
    vi.stubEnv('XDG_STATE_HOME', publisherHome);
    const scripts = path.join(
      publisherHome,
      '.claude',
      'skills',
      'workflow',
      'scripts'
    );
    fs.mkdirSync(scripts, { recursive: true });
    fs.writeFileSync(
      path.join(scripts, 'workflow-result.py'),
      `print('{"result_record_versions":[1],"prerequisite_handoff":true,"prerequisite_check":true}')`
    );
    const recordInteractiveSession = vi.fn();
    const { resolver, tmux } = makeLauncher({
      publisherHome,
      store: { recordInteractiveSession }
    });
    const failure = {
      failure_class: '배포 실패',
      reason: 'deploy_failed',
      stage: null,
      detail: null
    };
    const row = repo_operation ? 'repo-op:op-1' : BEAD;

    if (repo_operation) {
      await resolver.resolveRepoOperation({
        workspace: REPO,
        operation_id: 'op-1',
        failure
      });
    } else {
      await resolver.resolve({ workspace: REPO, bead_id: BEAD, failure });
    }

    expect(tmux.calls.find((call) => call[0] === 'open')).not.toContain(
      'WORKFLOW_PREREQUISITE_HANDOFF=1'
    );
    expect(tmux.calls.find((call) => call[0] === 'open')).not.toContain(
      'WORKFLOW_PREREQUISITE_CHECK=1'
    );
    expect(tmux.calls.find((call) => call[0] === 'open')).toEqual(
      expect.arrayContaining([
        'WORKFLOW_RESULT_RECORD_VERSION=1',
        `WORKFLOW_RESULT_ROW=${row}`
      ])
    );
    expect(recordInteractiveSession).toHaveBeenCalledWith(
      REPO,
      expect.objectContaining({
        conversation: expect.objectContaining({
          result_record_version: 1,
          result_record_row: row
        })
      })
    );
  }
);

test('references a published handoff in the landing failure instruction', () => {
  const failure = { ...FAILURE, detail: LANDING_FAILURE_EXIT_LINE };

  const entry = buildFailureEntry({
    runtime: 'claude',
    failure,
    worktree: null,
    checkout: REPO,
    result_record_version: 1
  });

  expect(entry).toContain(
    'handoff를 발행하면 Worker가 실패한 착지 단계(배포)부터 한 번 다시 실행한다'
  );
  expect(entry).not.toContain(LANDING_FAILURE_EXIT_LINE);
});

describe('remaining deployment failures in the situation (UI-43ls)', () => {
  const SHA = {
    base: 'a'.repeat(40),
    target: '4b7c896' + '0'.repeat(33),
    blob: 'c'.repeat(40)
  };

  /** @param {number} minute */
  const at = (minute) => new Date(2026, 11, 22, 5, minute).getTime();

  /**
   * @param {string} code
   * @param {string} [fingerprint]
   * @param {string} [summary]
   */
  const cause = (code, fingerprint = code, summary = code) => ({
    code,
    fingerprint,
    detail: '',
    interrupted: false,
    summary
  });

  /**
   * One failed automatic deploy of `bead`, as the queue stores it.
   *
   * @param {string} name
   * @param {string} bead
   * @param {number} finished_at
   * @param {Record<string, any>} [patch]
   * @returns {Record<string, any>}
   */
  function deploy(name, bead, finished_at, patch = {}) {
    return {
      schema: 1,
      kind: 'deploy',
      repo_id: fs.realpathSync(codex_home),
      attempt_id: 'attempt-' + name,
      state: 'failed',
      source: 'automatic',
      subjects: [{ bead_id: bead, merged_sha: SHA.target }],
      effective_base_sha: SHA.target,
      target_base: 'main',
      target_sha: SHA.target,
      script_mode: '100755',
      script_path: 'repo-ops/script/deploy',
      script_blob_sha: SHA.blob,
      requested_at: finished_at - 1000,
      started_at: finished_at - 500,
      finished_at,
      log_path: '/logs/' + name + '.log',
      failure: cause('script_failed'),
      ...patch
    };
  }

  /**
   * Open the conversation of UI-open's failed deploy beside other records.
   *
   * @param {Record<string, any>} [operations]
   * @param {Record<string, any>} [patch] - Other queue fields.
   * @param {(store: any, root: string) => any} [adapt]
   */
  async function open(operations = {}, patch = {}, adapt = (store) => store) {
    const root = fs.realpathSync(codex_home);
    const file = queueFilePath(root);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(
      file,
      JSON.stringify({
        repo_operations: {
          open: deploy('open', 'UI-open', at(59)),
          ...operations
        },
        cleanup_failed: {
          'UI-open': {
            step: 'repo_operations',
            reason: 'script_failed',
            at: at(59),
            deploy_operation_id: 'open'
          }
        },
        ...patch
      })
    );
    const store = createQueueStore();
    const { resolver, tmux } = makeLauncher({ store: adapt(store, root) });
    const outcome = await resolver.resolve({
      workspace: root,
      repo: root,
      bead_id: 'UI-open',
      failure: /** @type {any} */ (
        resolveFailureContext(store.snapshot(root), 'UI-open', null, root)
      )
    });
    return { root, store, outcome, ...opened(tmux) };
  }

  /**
   * The situation a launch opened with, and its remaining-failure block.
   *
   * @param {ReturnType<typeof makeHub>} tmux
   */
  function opened(tmux) {
    const prompt =
      (tmux.calls.find((call) => call[0] === 'open') || []).find((arg) =>
        arg.includes('- 상황: ')
      ) || '';
    const situation = prompt.slice(
      prompt.indexOf('- 상황: ') + '- 상황: '.length,
      prompt.indexOf('\n- 구현 워크트리: ')
    );
    const start = situation.indexOf('\n남은 배포 실패:');
    return {
      situation: start < 0 ? situation : situation.slice(0, start),
      block: start < 0 ? null : situation.slice(start + 1)
    };
  }

  test('opens one detached deployment conversation for a person beside a finished implementation', async () => {
    const root = fs.realpathSync(codex_home);
    const file = queueFilePath(root);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const bead_id = 'UI-open';
    const attempt_id = 'UI-open-1';
    fs.writeFileSync(
      file,
      JSON.stringify({
        repo_ops_auto_resolve: true,
        repo_operations: { open: deploy('open', bead_id, at(59)) },
        cleanup_failed: {
          [bead_id]: {
            step: 'repo_operations',
            reason: 'script_failed',
            at: at(59),
            deploy_operation_id: 'open'
          }
        },
        attempts: {
          [attempt_id]: {
            attempt_id,
            bead_id,
            status: 'done',
            repo: root,
            started_at: 1,
            finished_at: 5
          }
        },
        interactive_sessions: {
          [bead_id + ':session_lane']: {
            bead_id,
            attempt_id,
            kind: 'session_lane',
            provider: 'claude',
            state: 'live',
            settled_at: null,
            turn_state: 'idle',
            launched_at: 1,
            tmux_session: 'work',
            tmux_window: bead_id,
            pane_id: '%1'
          }
        }
      })
    );
    const store = createQueueStore();
    const { resolver, tmux } = makeLauncher({ store });
    const launcher = createFailureConversationLauncher({
      resolveSession: resolver,
      snapshot: store.snapshot,
      autoLaunchEnabled: () => true,
      getConfig: () => ({ worker_direction_inquiry: { enabled: true } })
    });
    const input = { workspace: root, repo: root, bead_id };

    const automatic = await launcher.launchForBead(input);
    const clicked = await launcher.launchForPerson({
      ...input,
      confirm: () => {}
    });

    expect(automatic.session).toBe('already_running');
    expect(clicked.session).toBe('launched');
    expect(tmux.names().filter((name) => name === 'open')).toHaveLength(1);
    expect(tmux.names()).not.toContain('focus');
    expect(
      createQueueStore().snapshot(root).interactive_sessions[
        bead_id + ':resolve'
      ]
    ).toMatchObject({
      automatic: false,
      shared_kind: 'deploy'
    });
  });

  test('prints the installed document example verbatim', async () => {
    const retried = new Date(2026, 11, 22, 10, 26).getTime();

    const { block } = await open({
      first: deploy('first', 'hermes-ops-x7e', at(46), {
        superseded_by: 'second'
      }),
      second: deploy('second', 'hermes-ops-x7e', retried, {
        retry_of: 'first',
        failure: cause('condition_wait')
      })
    });

    expect(block).toBe(
      [
        '남은 배포 실패: 1건',
        '- hermes-ops-x7e · 대상 4b7c896 · 수정 이슈 없음 · 자동 수리 가능',
        '  - script_failed 12-22 05:46 /logs/first.log',
        '  - condition_wait 12-22 10:26 /logs/second.log'
      ].join('\n')
    );
  });

  test('lists the first failure a script retry replaced', async () => {
    const { block } = await open({
      one: deploy('one', 'UI-1', at(20), {
        failure: cause('script_failed', 'final'),
        retry: {
          first_failure: cause('script_failed', 'first'),
          first_fingerprint: 'first',
          first_failed_at: at(10),
          consumed_key: ['attempt-one', SHA.target, 'script'],
          absorbed: null,
          outcome: 'consumed',
          blocked_reason: null
        }
      })
    });

    expect(block?.split('\n').slice(2)).toEqual([
      '  - script_failed 12-22 05:10 /logs/one.log',
      '  - script_failed 12-22 05:20 /logs/one.log'
    ]);
  });

  test.each([
    [
      'joins consecutive rechecks of one failure at the latest',
      ['condition_wait', 'condition_wait', 'condition_wait'],
      ['  - condition_wait 12-22 05:03 /logs/op3.log']
    ],
    [
      'keeps a failure apart when another came between',
      ['condition_wait', 'script_failed', 'condition_wait'],
      [
        '  - condition_wait 12-22 05:01 /logs/op1.log',
        '  - script_failed 12-22 05:02 /logs/op2.log',
        '  - condition_wait 12-22 05:03 /logs/op3.log'
      ]
    ]
  ])('%s', async (_, codes, expected) => {
    const chain = codes.map((code, i) => [
      'op' + (i + 1),
      deploy('op' + (i + 1), 'UI-1', at(i + 1), {
        failure: cause(code),
        ...(i > 0 ? { retry_of: 'op' + i } : {}),
        ...(i < codes.length - 1 ? { superseded_by: 'op' + (i + 2) } : {})
      })
    ]);

    const { block } = await open(Object.fromEntries(chain));

    expect(block?.split('\n').slice(2)).toEqual(expected);
  });

  test('marks a deploy skipped after it failed', async () => {
    const { block } = await open({
      one: deploy('one', 'UI-1', at(10), {
        pr_skips: {
          'UI-1': {
            stage: 'deploy',
            bead_id: 'UI-1',
            pr_url: 'https://example.test/pull/1',
            operation_id: 'one',
            target_base: 'main',
            target_sha: SHA.target,
            merge_sha: SHA.target,
            base_sha: SHA.base,
            head_sha: SHA.base,
            at: at(11)
          }
        }
      })
    });

    expect(block?.split('\n')[1]).toBe(
      '- UI-1 · 대상 4b7c896 · 수정 이슈 없음 · 자동 수리 가능 · 건너뜀'
    );
  });

  test('keeps failures of two rows apart when their fingerprints match', async () => {
    const { block } = await open({
      one: deploy('one', 'UI-1', at(10)),
      two: deploy('two', 'UI-2', at(20))
    });

    expect(block).toBe(
      [
        '남은 배포 실패: 2건',
        '- UI-2 · 대상 4b7c896 · 수정 이슈 없음 · 자동 수리 가능',
        '  - script_failed 12-22 05:20 /logs/two.log',
        '- UI-1 · 대상 4b7c896 · 수정 이슈 없음 · 자동 수리 가능',
        '  - script_failed 12-22 05:10 /logs/one.log'
      ].join('\n')
    );
  });

  test.each([
    ['같은 실패', 'script_failed', '소진'],
    ['다른 실패', 'other', '가능']
  ])(
    'judges a spent repair by its own failure (%s)',
    async (_, summary, verdict) => {
      const one = deploy('one', 'UI-1', at(10));
      const spent = { ...one, failure: cause('script_failed', 'f', summary) };

      const { block } = await open(
        { one },
        {
          fix_waits: {
            'UI-1': {
              bead_id: 'UI-fix',
              rig: one.repo_id,
              entered_at: at(11),
              failure_identity: operationIncidentFingerprint(
                one.repo_id,
                spent
              ),
              failure_repo: one.repo_id,
              state: 'exhausted',
              used_identities: []
            }
          }
        }
      );

      expect(block?.split('\n')[1]).toBe(
        `- UI-1 · 대상 4b7c896 · 수정 이슈 UI-fix · 수정 대기 exhausted · 자동 수리 ${verdict}`
      );
    }
  );

  test('marks a repair spent when a passed wait already used this failure', async () => {
    const one = deploy('one', 'UI-1', at(10));
    const identity = operationIncidentFingerprint(one.repo_id, one);

    const { block } = await open(
      { one },
      {
        fix_waits: {
          'UI-1': {
            bead_id: 'UI-fix',
            rig: one.repo_id,
            entered_at: at(11),
            failure_identity: 'newer',
            failure_repo: one.repo_id,
            state: 'passed',
            used_identities: [identity, 'newer']
          }
        }
      }
    );

    expect(block?.split('\n')[1]).toBe(
      '- UI-1 · 대상 4b7c896 · 수정 이슈 UI-fix · 수정 대기 passed · 자동 수리 소진'
    );
  });

  test.each([
    [
      'covered by a later success',
      { superseded_by: 'next' },
      { state: 'succeeded', failure: null, exit_code: 0 }
    ],
    [
      'delivered by a success for this subject',
      {
        subject_coverage: {
          'UI-1': {
            operation_id: 'next',
            attempt_id: 'attempt-next',
            target_sha: SHA.target,
            merged_sha: SHA.target
          }
        }
      },
      { state: 'succeeded', failure: null, exit_code: 0 }
    ],
    ['dismissed', { dismissed: { at: at(12), by: 'user' } }, null],
    [
      'dismissed after its retry',
      { superseded_by: 'next' },
      { retry_of: 'one', dismissed: { at: at(12), by: 'user' } }
    ],
    [
      'cancelled before it started',
      {
        state: 'cancelled',
        cancellation_reason: 'user_request',
        failure: null,
        started_at: null,
        log_path: null
      },
      null
    ]
  ])('leaves out a deploy %s', async (_, patch, next) => {
    const { block, outcome } = await open({
      one: deploy('one', 'UI-1', at(10), patch),
      ...(next ? { next: deploy('next', 'UI-1', at(11), next) } : {})
    });

    expect(outcome.launched).toBe(true);
    expect(block).toBeNull();
  });

  test('shows a different earlier cause of the opening row outside the count', async () => {
    const { block } = await open({
      earlier: deploy('earlier', 'UI-open', at(10), {
        superseded_by: 'open',
        failure: cause('condition_wait')
      }),
      open: deploy('open', 'UI-open', at(59), { retry_of: 'earlier' })
    });

    expect(block).toBe(
      [
        '남은 배포 실패: 0건',
        '- UI-open · 대상 4b7c896 · 수정 이슈 없음 · 자동 수리 가능 · 이번 실패',
        '  - condition_wait 12-22 05:10 /logs/earlier.log',
        '  - script_failed 12-22 05:59 /logs/open.log'
      ].join('\n')
    );
  });

  test('prints the sixth failure through the full-list command', async () => {
    const { block } = await open(
      Object.fromEntries(
        [1, 2, 3, 4, 5, 6].map((n) => [
          'op' + n,
          deploy('op' + n, 'UI-' + n, at(n))
        ])
      )
    );
    const lines = (block || '').split('\n');

    const full = execFileSync(
      'sh',
      ['-c', String(lines.at(-1)).slice('전체 목록: '.length)],
      { encoding: 'utf8' }
    );

    expect(lines[0]).toBe('남은 배포 실패: 6건');
    expect(lines.filter((line) => line.startsWith('- '))).toHaveLength(5);
    expect(block).not.toContain('- UI-1 ·');
    expect(full.split('\n').filter((line) => line.startsWith('- '))).toEqual([
      ...lines.filter((line) => line.startsWith('- ')),
      '- UI-1 · 대상 4b7c896 · 수정 이슈 없음 · 자동 수리 가능'
    ]);
  });

  test('adds no line when nothing else remains', async () => {
    const { block, outcome, root, store, situation } = await open();

    expect(outcome.launched).toBe(true);
    expect(block).toBeNull();
    expect(situation).toBe(
      failureSituation(
        /** @type {any} */ (
          resolveFailureContext(store.snapshot(root), 'UI-open', null, root)
        )
      )
    );
  });

  test('opens with 확인 불가 when the list cannot be read', async () => {
    const { block, outcome, situation } = await open({}, {}, (store, root) => ({
      ...store,
      snapshot: () => {
        const queue = store.snapshot(root);
        return {
          ...queue,
          repo_operations: {
            ...queue.repo_operations,
            broken: {
              kind: 'deploy',
              get state() {
                throw new Error('unreadable');
              }
            }
          }
        };
      }
    }));

    expect(outcome.launched).toBe(true);
    expect(block).toBe('남은 배포 실패: 확인 불가');
    expect(situation).toContain('원인 코드 script_failed');
  });

  test('keeps placement authority on the opening row', async () => {
    const { block, root, store } = await open({
      one: deploy('one', 'UI-1', at(10))
    });
    const record = store.snapshot(root).interactive_sessions['UI-open:resolve'];
    const opening = /** @type {any} */ (
      store.resolveOpening(root, String(record.session_id))
    );

    const other = store.reserveResolvePlacement(
      { ...opening, row: 'UI-1' },
      root,
      'UI-fix'
    );
    const own = store.reserveResolvePlacement(opening, root, 'UI-fix');

    expect(block).toContain('- UI-1 ·');
    expect(opening.row).toBe('UI-open');
    expect(JSON.stringify(record)).not.toContain('UI-1');
    expect([other, own]).toEqual([false, true]);
  });

  test.each([
    ['deploy', '남은 배포 실패: 1건'],
    ['verify', undefined]
  ])(
    'reads the kind of a manual %s failure before listing',
    async (kind, first_line) => {
      const root = fs.realpathSync(codex_home);
      const queue = {
        repo_operations: {
          one: deploy('one', 'UI-1', at(10)),
          run: deploy('run', 'manual', at(20), {
            kind,
            source: 'manual',
            ...(kind === 'verify' ? { target: 'base_only' } : {})
          })
        }
      };
      const { resolver, tmux } = makeLauncher({
        store: /** @type {any} */ ({
          snapshot: () => queue,
          recordInteractiveSession: () => ({ ok: true })
        })
      });

      await resolver.resolveRepoOperation({
        workspace: root,
        repo: root,
        operation_id: 'run',
        failure: /** @type {any} */ (repoOperationFailureContext(queue, 'run'))
      });

      expect(opened(tmux).block?.split('\n')[0]).toBe(first_line);
    }
  );

  test('adds no list to a foreign handoff stopped at the same cleanup step', async () => {
    const { block, outcome } = await open(
      { one: deploy('one', 'UI-1', at(10)) },
      {
        cleanup_failed: {
          'UI-open': {
            step: 'repo_operations',
            reason: 'foreign_handoff:foreign_deploy_unsupported',
            at: at(59),
            deploy_operation_id: 'open'
          }
        }
      }
    );

    expect(outcome.launched).toBe(true);
    expect(block).toBeNull();
  });

  test('lists remaining failures on a Bead conversation without the shared reservation', async () => {
    const { block } = await open(
      { one: deploy('one', 'UI-1', at(10)) },
      {},
      ({ snapshot, recordInteractiveSession }) => ({
        snapshot,
        recordInteractiveSession
      })
    );

    expect(block?.split('\n')[0]).toBe('남은 배포 실패: 1건');
  });
});
