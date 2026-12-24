/**
 * Every state the exit table covers, forced for real (worker-force-api §3):
 * for each value a Worker record can hold, a record holding it is put in the
 * queue and every operation the table offers is sent. None may be refused and
 * none may stop at a condition of the Worker's own.
 */
import { afterEach, describe, expect, test, vi } from 'vitest';
import { FORCE_COVERAGE } from './exits.js';
import {
  HEAD_SHA,
  MERGE_SHA,
  createAttachedForceFixture
} from './force-attached-fixture.js';
import {
  DISCARD_HEAD,
  createDiscardFixture,
  discardRecord
} from './force-discard-fixture.js';
import {
  attemptRecord,
  conversationRecord,
  operationRecord
} from './force-fixture.js';
import {
  DEPLOY_BLOB,
  JOB_BLOB,
  VERIFY_BLOB,
  createRepoForceFixture,
  showEnd
} from './force-repo-fixture.js';

// The inverse patch itself is `revert-builder.test.js`'s, on a real repository.
vi.mock('../revert-builder.js', () => ({
  createRevertBuilder: () => ({
    prepare: async (/** @type {{ target_sha: string }} */ { target_sha }) => ({
      ok: true,
      base_sha: target_sha,
      tree_sha: '6'.repeat(40)
    })
  })
}));

const PR_URL = 'https://github.com/example/repo/pull/7';
const WAIT_ID = 'w-0123456789ab';
const FAILURE = {
  code: 'script_failed',
  fingerprint: 'f',
  detail: '',
  interrupted: false
};

/** @type {{ dispose: () => void }[]} */
const fixtures = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const made of fixtures.splice(0)) {
    made.dispose();
  }
});

/**
 * @typedef {{ force: (target: any, action: string, extra?: any) => Promise<any>, dispose: () => void }} Sender
 * @typedef {{ target: Record<string, string>, make: (value: string) => Sender }} Subject
 */

const ROW = {
  bead_id: 'UI-1',
  added_at: 1,
  pr_url: PR_URL,
  head_ref: 'UI-1'
};
const BEADS = {
  'UI-1': {
    status: 'resolved',
    spec_id: 'docs/specs/one.md',
    metadata: { pr_url: PR_URL }
  }
};

/** @param {Record<string, unknown>} fields */
function attemptIn(fields) {
  const open = fields.status === 'running';
  return createDiscardFixture({
    processes: open ? [{ pid: 501, started_at: 4_000 }] : [],
    queue: {
      attempts: {
        'UI-1-1': attemptRecord({
          attempt_id: 'UI-1-1',
          bead_id: 'UI-1',
          process_identity: open
            ? { pid: 501, pgid: 501, started_at: 4_000 }
            : null,
          finished_at: open ? null : 200,
          ...fields
        })
      }
    }
  });
}

/**
 * An open PR waiting to be merged.
 *
 * @param {Record<string, unknown>} queue
 */
function openRow(queue) {
  return createAttachedForceFixture({
    queue: { pr_wait: [ROW], ...queue },
    beads: BEADS,
    prs: { 7: {} },
    git: (args) =>
      args[0] === 'rev-parse'
        ? { code: 0, stdout: `${'9'.repeat(40)}\n`, stderr: '' }
        : null
  });
}

/**
 * A merged row whose cleanup stands on one repository operation.
 *
 * @param {Record<string, unknown> & { kind?: string }} operation
 * @param {string} [step]
 */
function mergedRow(operation, step) {
  const { kind = 'deploy' } = operation;
  const scripts = {
    deploy: { path: 'repo-ops/script/deploy', blob: DEPLOY_BLOB },
    verify: { path: 'repo-ops/script/verify', blob: VERIFY_BLOB },
    job: { path: 'repo-ops/post-merge.d/move.sh', blob: JOB_BLOB }
  };
  const script = scripts[/** @type {'deploy'} */ (kind)];
  const cursor =
    step ?? (kind === 'job' ? 'post_merge_jobs' : 'repo_operations');
  const running = operation.state === 'running' && !operation.execution_hold;
  return createRepoForceFixture({
    declares: ['verify', 'deploy'],
    jobs: ['move.sh'],
    answer_wait_ms: 60,
    processes: running ? [{ pid: 600, started_at: 100 }] : [],
    beads: BEADS,
    prs: {
      7: { state: 'MERGED', merge_sha: MERGE_SHA, merged_sha: MERGE_SHA }
    },
    queue: (repo_id) => ({
      pr_wait: [
        {
          ...ROW,
          merge_sha: MERGE_SHA,
          cleanup_cursor: cursor,
          cleanup_target_sha: MERGE_SHA,
          cleanup_head_sha: HEAD_SHA
        }
      ],
      cleanup_failed: { 'UI-1': { step: cursor, reason: 'failed', at: 10 } },
      repo_operations: {
        op: operationRecord({
          repo_id,
          subjects: [{ bead_id: 'UI-1', merged_sha: MERGE_SHA }],
          effective_base_sha: kind === 'verify' ? HEAD_SHA : MERGE_SHA,
          target_sha: MERGE_SHA,
          script_path: script.path,
          script_blob_sha: script.blob,
          timeout_ms: 1_000,
          ...(kind === 'verify'
            ? {
                verify_stage: 'post_merge',
                verify_head_sha: HEAD_SHA,
                verify_head_shas: [HEAD_SHA]
              }
            : {}),
          ...(running
            ? {
                process_identity: { pid: 600, pgid: 600, started_at: 100 },
                started_at: 100
              }
            : {}),
          ...operation
        })
      },
      ...(kind === 'job'
        ? {
            post_merge_jobs: {
              [`move.sh@${JOB_BLOB}`]: {
                state: operation.state === 'succeeded' ? 'applied' : 'intent',
                operation_id: 'op',
                repo_id,
                at: 100
              }
            }
          }
        : {})
    })
  });
}

const OPERATION = { kind: 'repo_operation', operation_id: 'op' };
const ENDED = { started_at: 100, finished_at: 200 };

/** @type {Record<string, Subject>} */
const SUBJECTS = {
  attempt_status: {
    target: { kind: 'attempt', attempt_id: 'UI-1-1' },
    make(value) {
      const made = attemptIn({ status: value });
      // A question goes back to the window that takes its answer.
      vi.spyOn(
        made.runtime.directionInquiry,
        'launchForClick'
      ).mockResolvedValue(/** @type {any} */ ({ launched: true }));
      return made;
    }
  },
  attempt_cause: {
    target: { kind: 'attempt', attempt_id: 'UI-1-1' },
    make: (value) =>
      attemptIn({
        status: ['prerequisite_unmet', 'external_job'].includes(value)
          ? 'waiting'
          : 'failed',
        cause: value
      })
  },
  repo_operation_kind: {
    target: OPERATION,
    make: (value) =>
      mergedRow({ kind: value, state: 'failed', failure: FAILURE, ...ENDED })
  },
  repo_operation_state: {
    target: OPERATION,
    make: (value) =>
      mergedRow({
        state: value,
        ...(['queued', 'running', 'retry_pending'].includes(value)
          ? {}
          : ENDED),
        ...(value === 'failed' || value === 'retry_pending'
          ? { failure: FAILURE }
          : {}),
        ...(value === 'retry_pending'
          ? {
              ...ENDED,
              retry: {
                first_failure: FAILURE,
                first_fingerprint: 'f',
                first_failed_at: 200,
                consumed_key: null,
                absorbed: null,
                outcome: 'pending',
                blocked_reason: null
              }
            }
          : {})
      })
  },
  verify_stage: {
    target: OPERATION,
    make: (value) =>
      mergedRow({
        kind: 'verify',
        verify_stage: value,
        state: 'failed',
        failure: FAILURE,
        ...ENDED
      })
  },
  repo_operation_hold: {
    target: OPERATION,
    make(value) {
      const made = mergedRow({
        kind: value === 'cleanup_unconfirmed' ? 'verify' : 'deploy',
        state: 'running',
        started_at: 100,
        execution_hold: value,
        hold_reason: 'group_exit_unconfirmed'
      });
      // A cancel ends only what is known to be over. Without a trace of that it
      // really fails (`repo-operations.test.js`).
      showEnd(made, 'op');
      return made;
    }
  },
  repo_operation_cancellation: {
    target: OPERATION,
    make: (value) =>
      mergedRow({ state: 'cancelled', cancellation_reason: value, ...ENDED })
  },
  cleanup_step: {
    target: { kind: 'cleanup', bead_id: 'UI-1' },
    make: (value) =>
      mergedRow(
        {
          kind: value === 'post_merge_jobs' ? 'job' : 'deploy',
          state: 'failed',
          failure: FAILURE,
          ...ENDED
        },
        value
      )
  },
  completion_phase: {
    target: { kind: 'pr_wait', bead_id: 'UI-1' },
    make: (value) =>
      openRow({
        completion_intents: {
          'UI-1': {
            root_bead_id: 'UI-1',
            phase: value,
            subject: { bead_id: 'UI-1', pr_number: 7, pr_url: PR_URL },
            active_op: null,
            terminal_reason: null
          }
        }
      })
  },
  merge_hold: {
    target: { kind: 'pr_wait', bead_id: 'UI-1' },
    make: heldRow
  },
  review_hold: {
    target: { kind: 'review_hold', bead_id: 'UI-1' },
    make: heldRow
  },
  discard_phase: {
    target: { kind: 'discard', operation_id: 'discard-1' },
    make: (value) =>
      /^(merged_revert|revert_|rollback_)/.test(value)
        ? revertAt(value)
        : createDiscardFixture({
            queue: {
              discard_operations: {
                'discard-1': discardRecord({
                  phase: value,
                  kind: value.startsWith('stale_')
                    ? 'stale_work_backup_fresh'
                    : 'discard',
                  last_error: 'stopped_here'
                })
              }
            }
          })
  },
  conversation_kind: {
    target: { kind: 'conversation', conversation_key: '' },
    make: (value) =>
      createAttachedForceFixture({
        queue: {
          interactive_sessions: {
            [`UI-1:${value}`]: conversationRecord({
              bead_id: 'UI-1',
              kind: value
            })
          }
        }
      })
  },
  external_wait_stage: {
    target: { kind: 'external_wait', wait_id: WAIT_ID },
    make: waitingAt
  },
  provider_hold_kind: {
    target: { kind: 'provider_hold', runner: 'claude' },
    make(value) {
      const made = createAttachedForceFixture({});
      made.runtime.providerHolds.enter({
        runner: 'claude',
        origin: '/elsewhere',
        target: {
          kind: /** @type {'outage'|'usage_limit'} */ (value),
          model: 'opus',
          account: 'person@example.test'
        }
      });
      return made;
    }
  }
};

const REVERT_BRANCH = 'revert-UI-1-discard-1';
const REVERT_BASE = '5'.repeat(40);
const REVERT_TREE = '6'.repeat(40);

/**
 * A discard that undoes a merged PR through a revert PR nobody merged yet.
 *
 * @param {string} phase
 */
function revertAt(phase) {
  const original_pr = {
    number: 7,
    url: PR_URL,
    base_ref: 'main',
    head_ref: 'UI-1',
    head_sha: DISCARD_HEAD
  };
  const revert_pr = {
    ...original_pr,
    number: 8,
    url: 'https://github.com/example/repo/pull/8',
    head_ref: REVERT_BRANCH,
    head_sha: REVERT_BASE,
    branch: REVERT_BRANCH,
    worktree: '/wt/revert',
    base_sha: REVERT_BASE,
    tree_sha: REVERT_TREE,
    target_base: 'main'
  };
  const record = discardRecord({
    phase,
    mode: 'merged_revert',
    last_error: 'stopped_here',
    original_pr,
    revert_pr,
    receipts: {
      revert_source_observed: { at: 1, target_sha: REVERT_BASE },
      revert_pr_merged: { at: 1, merge_sha: MERGE_SHA },
      rollback_base_sync: { at: 1, base_sha: REVERT_BASE }
    }
  });
  let pushed = false;
  return createDiscardFixture({
    beads: { 'UI-1': { status: 'resolved' } },
    queue: { discard_operations: { 'discard-1': record } },
    gh: {
      prDetail: async () => ({
        state: 'ok',
        data: { ...revert_pr, state: 'OPEN' }
      }),
      createRevertPr: async (
        /** @type {string} */ _repo,
        /** @type {{ head_sha: string }} */ { head_sha }
      ) => ({ state: 'ok', data: { ...revert_pr, head_sha } })
    },
    git(args) {
      if (args[0] === 'show') {
        // The base declares no repository operations.
        return { code: 128, stdout: '', stderr: 'missing' };
      }
      if (args.at(-1) === `refs/heads/${REVERT_BRANCH}`) {
        return { code: 1, stdout: '', stderr: '' };
      }
      if (args.at(-1)?.includes(REVERT_BRANCH)) {
        // Both of them name only this branch: the push and its readback.
        pushed ||= args[0] === 'push';
        return {
          code: 0,
          stdout: pushed ? `${REVERT_BASE}\trefs/heads/${REVERT_BRANCH}` : '',
          stderr: ''
        };
      }
      const answers = /** @type {Record<string, string>} */ ({
        'symbolic-ref --short HEAD': REVERT_BRANCH,
        'rev-parse HEAD': REVERT_BASE,
        'rev-parse origin/main': REVERT_BASE,
        'write-tree': REVERT_TREE
      });
      const stdout = answers[args.join(' ')];
      return stdout ? { code: 0, stdout, stderr: '' } : null;
    }
  });
}

/** @param {string} reason */
function heldRow(reason) {
  return openRow({
    merge_queue: [
      {
        bead_id: 'UI-1',
        authority: null,
        resolution: null,
        resolution_rounds: 0,
        rebase_rounds: 0,
        hold: { reason, head_sha: HEAD_SHA, since: 1 }
      }
    ]
  });
}

/** @param {string} stage */
function waitingAt(stage) {
  const made = createAttachedForceFixture({
    queue: {
      attempts: {
        'UI-1-1': attemptRecord({
          attempt_id: 'UI-1-1',
          bead_id: 'UI-1',
          status: 'waiting',
          cause: 'external_job',
          cause_detail: { wait_id: WAIT_ID },
          finished_at: 200
        })
      }
    }
  });
  vi.spyOn(made.runtime.externalWaitStore, 'get').mockReturnValue(
    /** @type {any} */ ({
      wait_id: WAIT_ID,
      bead_id: 'UI-1',
      stage,
      owner: { kind: 'worker', attempt_id: 'UI-1-1' },
      jobs: []
    })
  );
  vi.spyOn(made.runtime.externalWait, 'get').mockReturnValue(
    /** @type {any} */ ({ bead_id: 'UI-1' })
  );
  vi.spyOn(made.runtime.externalWait, 'stop').mockResolvedValue(
    /** @type {any} */ ({ ok: true, stage: 'stopped' })
  );
  return made;
}

const CASES = Object.entries(FORCE_COVERAGE).flatMap(
  ([vocabulary, { values }]) =>
    Object.entries(values).flatMap(([value, actions]) =>
      actions.map((action) => ({ vocabulary, value, action }))
    )
);

describe('the exit table, sent for real', () => {
  test.each(CASES)(
    'handles $vocabulary $value with $action',
    async ({ vocabulary, value, action }) => {
      const subject = SUBJECTS[vocabulary];
      const made = subject.make(value);
      fixtures.push(made);

      const answer = await made.force(
        vocabulary === 'conversation_kind'
          ? { ...subject.target, conversation_key: `UI-1:${value}` }
          : subject.target,
        action,
        { pin: { pr_number: 7, head_sha: HEAD_SHA } }
      );

      expect(answer.failure).toBeNull();
      expect(['applied', 'started', 'queued']).toContain(answer.outcome);
    }
  );
});
