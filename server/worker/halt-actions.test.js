import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import {
  haltActions,
  haltConversation,
  haltOf,
  haltOutcome,
  noticeOutcome,
  noticeView
} from './halt-actions.js';
import { createQueueStore } from './queue-store.js';
import { resolutionItem } from './repo-resolution.js';
import { failureOpening } from './resolve-session.js';
import { queueFilePath } from './state-paths.js';

const BEAD = 'UI-1';
const MERGED = '1'.repeat(40);
const HEAD = 'a'.repeat(40);
const BASE = 'b'.repeat(40);
const PR = 'https://github.com/o/r/pull/1';

let root = '';
beforeEach(() => {
  root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), 'halt-actions-'))
  );
  vi.stubEnv('XDG_STATE_HOME', root);
  return () => {
    vi.unstubAllEnvs();
    fs.rmSync(root, { recursive: true, force: true });
  };
});

/**
 * What the server reads from a queue file with these fields, so every shape
 * here is one the store itself accepts.
 *
 * @param {Record<string, any>} fields
 */
function queueOf(fields) {
  const file = queueFilePath(root);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(fields));
  return createQueueStore().snapshot(root);
}

/** @param {Record<string, any>} [patch] */
function operation(patch = {}) {
  return {
    schema: 1,
    kind: 'deploy',
    repo_id: root,
    attempt_id: 'run-1',
    state: 'failed',
    subjects: [{ bead_id: BEAD, merged_sha: MERGED }],
    effective_base_sha: BASE,
    target_base: 'main',
    target_sha: MERGED,
    source: 'automatic',
    script_mode: '100755',
    script_blob_sha: 'c'.repeat(40),
    requested_at: 1,
    started_at: 2,
    finished_at: 3,
    log_path: '/logs/run-1.log',
    exit_code: 1,
    failure: {
      code: 'script_failed',
      fingerprint: 'f'.repeat(64),
      detail: '',
      interrupted: false,
      summary: 'repo-ops deploy: relay request exhausted'
    },
    ...patch
  };
}

/** @param {Record<string, any>} [patch] */
function attempt(patch = {}) {
  return {
    attempt_id: 'UI-1-1',
    bead_id: BEAD,
    status: 'done',
    repo: root,
    started_at: 1,
    finished_at: 2,
    ...patch
  };
}

/** @param {Record<string, any>} [patch] */
function heldRoot(patch = {}) {
  return {
    target_base: 'main',
    phase: 'holding',
    subject: {
      bead_id: BEAD,
      role: 'root',
      pr_url: PR,
      head_sha: HEAD,
      base_sha: BASE,
      merged_sha: null
    },
    active_op: null,
    terminal_reason: null,
    hold: {
      class: 'pre_merge_hold',
      cause: 'verify_failure',
      reason: 'script_failed',
      summary: 'unit tests failed',
      operation_id: 'check',
      log_path: '/logs/check.log',
      head_sha: HEAD,
      base_sha: BASE,
      at: 5,
      comment_at: 5
    },
    ...patch
  };
}

/**
 * The check of a PR before its merge.
 *
 * @param {Record<string, any>} [patch]
 */
function check(patch = {}) {
  return operation({
    kind: 'verify',
    verify_stage: 'pre_merge',
    subjects: [{ bead_id: BEAD, merged_sha: HEAD }],
    target_sha: HEAD,
    verify_head_sha: HEAD,
    verify_head_shas: [HEAD],
    ...patch
  });
}

const MERGED_ROW = {
  bead_id: BEAD,
  added_at: 1,
  pr_url: PR,
  merge_sha: MERGED,
  cleanup_cursor: 'repo_operations',
  cleanup_target_sha: MERGED,
  cleanup_head_sha: HEAD
};

/**
 * @param {string} failure_class
 * @param {Record<string, any>} [input]
 * @returns {any}
 */
const needsHuman = (failure_class, input = {}) => ({
  method: 'needs_human',
  input: { bead_id: BEAD, failure_class, ...input }
});

/** Every halt of the action table, as the queue holds it when it is told. */
const HALTS = {
  deploy: () => ({
    call: needsHuman('배포 실패', { reason: 'cleanup_failed:script_failed' }),
    queue: {
      attempts: { 'UI-1-1': attempt() },
      pr_wait: [MERGED_ROW],
      repo_operations: { run: operation() },
      cleanup_failed: {
        [BEAD]: {
          step: 'repo_operations',
          reason: 'script_failed',
          at: 10,
          deploy_operation_id: 'run'
        }
      }
    }
  }),
  check_after_merge: () => ({
    call: needsHuman('정리 중단', { reason: 'script_failed' }),
    queue: {
      attempts: { 'UI-1-1': attempt() },
      pr_wait: [MERGED_ROW],
      repo_operations: {
        run: operation({
          kind: 'verify',
          verify_stage: 'post_merge',
          verify_head_sha: HEAD,
          verify_head_shas: [HEAD]
        })
      },
      cleanup_failed: {
        [BEAD]: {
          step: 'repo_operations',
          reason: 'script_failed',
          at: 10,
          verify_operation_id: 'run'
        }
      }
    }
  }),
  job: () => ({
    call: needsHuman('post-merge 잡 실패', { reason: 'script_failed' }),
    queue: {
      attempts: { 'UI-1-1': attempt() },
      pr_wait: [{ ...MERGED_ROW, cleanup_cursor: 'post_merge_jobs' }],
      repo_operations: { run: operation({ kind: 'job' }) },
      cleanup_failed: {
        [BEAD]: {
          step: 'post_merge_jobs',
          reason: 'script_failed',
          at: 10,
          log_path: '/logs/run-1.log'
        }
      }
    }
  }),
  cleanup: () => ({
    call: needsHuman('정리 중단', { reason: 'worktree_remove_failed' }),
    queue: {
      attempts: { 'UI-1-1': attempt() },
      pr_wait: [{ ...MERGED_ROW, cleanup_cursor: 'branch_cleanup' }],
      cleanup_failed: {
        [BEAD]: {
          step: 'branch_cleanup',
          reason: 'worktree_remove_failed',
          at: 10
        }
      }
    }
  }),
  landing: () => ({
    call: needsHuman('착지 실패', { reason: 'script_failed' }),
    queue: {
      attempts: {
        'UI-1-1': attempt({
          status: 'failed',
          cause: 'quickfix_landing_failed:script_failed',
          quickfix_lane: true,
          quickfix_landing: {
            cursor: 'repo_operations',
            reason: 'script_failed',
            deploy_operation_id: 'run',
            head_sha: MERGED
          }
        })
      },
      repo_operations: { run: operation() }
    }
  }),
  check_before_merge: () => ({
    call: {
      method: 'hold',
      input: {
        bead_id: BEAD,
        failure_class: '머지 전 검증 실패',
        reason: 'script_failed'
      }
    },
    queue: {
      auto_merge: true,
      attempts: { 'UI-1-1': attempt() },
      pr_wait: [{ bead_id: BEAD, added_at: 1, pr_url: PR }],
      repo_operations: { check: check() },
      completion_intents: { [BEAD]: heldRoot() }
    }
  }),
  seat: () => ({
    call: needsHuman('검증 보류', { reason: 'seat_wait_expired:check' }),
    queue: {
      attempts: { 'UI-1-1': attempt() },
      pr_wait: [{ bead_id: BEAD, added_at: 1, pr_url: PR }],
      repo_operations: {
        check: check({
          state: 'cancelled',
          cancellation_reason: 'seat_wait_expired',
          failure: null,
          exit_code: 124
        })
      },
      completion_intents: {
        [BEAD]: heldRoot({
          hold: { ...heldRoot().hold, reason: 'seat_wait_expired' }
        })
      }
    }
  }),
  discard: () => ({
    call: needsHuman('폐기 실패', { reason: 'push_failed' }),
    queue: {
      attempts: { 'UI-1-1': attempt({ status: 'stopped' }) },
      discard_operations: {
        d1: {
          operation_id: 'd1',
          kind: 'discard',
          bead_id: BEAD,
          attempt_id: 'UI-1-1',
          phase: 'backup_verified',
          mode: 'unmerged',
          source_snapshot: {},
          requested_at: 5,
          last_error: 'push_failed',
          failed_at: 10
        }
      }
    }
  }),
  stale_residue: () => ({
    call: needsHuman('잔재 처분 실패', { reason: 'unpushed_commits' }),
    queue: {
      attempts: {
        'UI-1-1': attempt({
          status: 'failed',
          cause: 'stale_work_unresolved',
          cause_detail: { summary: 'unpushed_commits' }
        })
      }
    }
  }),
  foreign_pr: () => ({
    call: needsHuman('외부 PR 사람 처리 필요', {
      reason: 'foreign_handoff:foreign_deploy_unsupported'
    }),
    queue: {
      attempts: { 'UI-1-1': attempt() },
      pr_wait: [MERGED_ROW],
      cleanup_failed: {
        [BEAD]: {
          step: 'repo_operations',
          reason: 'foreign_handoff:foreign_deploy_unsupported',
          at: 10
        }
      }
    }
  }),
  parked: () => ({
    call: {
      method: 'awaiting_user',
      input: { bead_id: BEAD, awaiting_user: 'scope_change' }
    },
    queue: {
      attempts: {
        'UI-1-1': attempt({
          status: 'parked',
          cause_detail: { awaiting_user: 'scope_change' }
        })
      }
    }
  }),
  recovery: () => ({
    call: needsHuman('확인 필요', { reason: 'owner_mismatch' }),
    queue: {
      attempts: {
        'UI-1-1': attempt({
          status: 'waiting',
          cause: 'recovery_wait',
          cause_detail: { recovery: { reason: 'authority' } }
        })
      }
    }
  }),
  usage_limit: () => ({
    call: needsHuman('확인 필요', { reason: 'usage_limit' }),
    queue: {
      attempts: {
        'UI-1-1': attempt({
          status: 'waiting',
          cause: 'recovery_wait',
          cause_detail: { recovery: { reason: 'provider' } }
        })
      }
    }
  }),
  manual: () => ({
    call: {
      method: 'needs_human',
      input: {
        bead_id: 'manual',
        incident: 'run',
        failure_class: '수동 배포 실패',
        reason: 'script_failed'
      }
    },
    queue: {
      repo_operations: {
        run: operation({
          source: 'manual',
          subjects: [{ bead_id: 'manual', merged_sha: MERGED }]
        })
      }
    }
  })
};

/**
 * One halt with its notice taken, and the queue as it is now.
 *
 * @param {keyof typeof HALTS} name
 * @param {(fields: any) => void} [change] - What happened to it since.
 */
function halted(name, change = () => {}) {
  const { call, queue: fields } = HALTS[name]();
  const halt = haltOf(queueOf(fields), call);
  const later = structuredClone(fields);
  change(later);
  return { halt, queue: queueOf(later), bead_id: call.input.bead_id, call };
}

/**
 * @param {ReturnType<typeof halted>} at
 * @param {Partial<import('./halt-actions.js').HaltFacts>} [facts]
 */
function offered({ queue, bead_id, halt }, facts = {}) {
  return haltActions(queue, bead_id, halt, { repo: root, ...facts });
}

/** @param {ReturnType<typeof haltActions>} offer */
const ids = (offer) => offer.actions.map((action) => action.id);

describe('the actions of each halt', () => {
  test.each(
    /** @type {[keyof typeof HALTS, string[]][]} */ ([
      ['deploy', ['retry', 'session']],
      ['check_after_merge', ['retry', 'session']],
      ['job', ['retry', 'session']],
      ['cleanup', ['retry', 'session']],
      ['landing', ['retry', 'session']],
      ['check_before_merge', ['retry', 'session']],
      ['seat', ['retry']],
      ['discard', ['session']],
      ['stale_residue', ['session']],
      ['foreign_pr', ['session']],
      ['parked', ['session']],
      ['recovery', ['session']],
      ['usage_limit', []],
      ['manual', []]
    ])
  )('offers what the card offers for %s', (name, expected) => {
    const at = halted(name);

    const offer = offered(at);

    expect(ids(offer)).toEqual(expected);
    expect(offer.next === null).toBe(expected.length > 0);
    expect(haltOutcome(at.queue, at.bead_id, at.halt)).toBeNull();
  });

  test.each(
    /** @type {[string, keyof typeof HALTS, (fields: any) => void, any, string[]][]} */ ([
      [
        'the repository left deployment out',
        'deploy',
        (queue) => {
          queue.repo_ops_opt_out = { deploy: true };
        },
        {},
        ['session']
      ],
      [
        'the repository left deployment out of a direct landing',
        'landing',
        (queue) => {
          queue.repo_ops_opt_out = { deploy: true };
        },
        {},
        ['session']
      ],
      [
        'nobody could confirm how the deployment ended',
        'deploy',
        (queue) => {
          Object.assign(queue.repo_operations.run, {
            state: 'running',
            execution_hold: 'deployment_unconfirmed',
            hold_reason: 'readback_failed'
          });
        },
        {},
        []
      ],
      [
        'a person still owes an answer',
        'deploy',
        () => {},
        { human_wait: true },
        []
      ],
      [
        'a newer session owns the issue',
        'landing',
        () => {},
        { owner_refusal: 'session_owned' },
        []
      ],
      [
        'the owner of the issue cannot be read',
        'landing',
        () => {},
        { owner_refusal: 'session_owner_unobservable' },
        []
      ],
      [
        'a conversation already took the failure over',
        'deploy',
        (queue) => {
          queue.interactive_sessions = {
            'UI-1:resolve': conversation({
              conversation: {
                stop: '배포 실패',
                result: { kind: 'takeover', line: '직접 마무리', at: 60 }
              }
            })
          };
        },
        {},
        []
      ],
      [
        'a discard that is not over',
        'landing',
        (queue) => {
          queue.discard_operations = {
            d1: {
              operation_id: 'd1',
              kind: 'discard',
              bead_id: BEAD,
              attempt_id: 'UI-1-1',
              phase: 'backup_verified',
              mode: 'unmerged',
              source_snapshot: {},
              requested_at: 5,
              last_error: null
            }
          };
        },
        {},
        ['session']
      ],
      [
        'an earlier retry that waits for its turn',
        'check_before_merge',
        (queue) => {
          queue.force_requests = {
            earlier: {
              digest: 'earlier',
              target: { kind: 'repo_operation', operation_id: 'check' },
              action: 'run',
              actor: { kind: 'click' },
              at: 50,
              state: 'queued'
            }
          };
        },
        {},
        ['session']
      ],
      [
        'the check of the held commit runs again',
        'check_before_merge',
        (queue) => {
          Object.assign(queue.repo_operations.check, {
            state: 'running',
            failure: null
          });
        },
        {},
        []
      ]
    ])
  )('leaves out what %s forbids', (_name, halt, change, facts, expected) => {
    const offer = offered(halted(halt, change), facts);

    expect(ids(offer)).toEqual(expected);
    expect(offer.note).toEqual(expect.any(String));
  });
});

test('acts on the last check of a held commit that was looked at again on its own', () => {
  const at = halted('check_before_merge', (queue) => {
    queue.repo_operations.again = check({
      attempt_id: 'run-2',
      retry_of: 'check'
    });
    queue.completion_intents[BEAD].hold.operation_id = 'again';
  });

  const offer = offered(at);

  expect(ids(offer)).toEqual(['retry', 'session']);
});

test('hands a stop that is told twice over to the later notice', () => {
  const at = halted('check_before_merge');
  const notice = /** @type {any} */ ({
    key: 'notice:UI-1:0123456789abcdef',
    bead_id: BEAD,
    first_requested_at: 40,
    halt: at.halt
  });

  const outcomes = [null, { halt: at.halt }].map((newer) =>
    noticeOutcome(at.queue, notice, { newer })
  );

  expect(outcomes).toEqual([null, 'replaced']);
});

/** @param {Record<string, any>} [patch] */
function conversation(patch = {}) {
  return {
    bead_id: BEAD,
    kind: 'resolve',
    provider: 'claude',
    session_id: 'session-1',
    opening_id: 'opening-1',
    mode: 'fresh',
    source: 'fresh',
    attempt_id: null,
    failure_class: '배포 실패',
    tmux_session: 'interactive',
    tmux_window: 'resolve',
    pane_id: '%1',
    mux: 'tmux',
    launched_at: 50,
    settled_at: null,
    state: 'live',
    ...patch
  };
}

/**
 * A cleanup whose completion ended on the deployment `older` and that stopped
 * at 10 on `run`, which a person's cleanup started for a later commit. No retry
 * chain links the two.
 *
 * @param {{ ended_at: number }} input - When the completion ended.
 */
function stoppedAgain({ ended_at }) {
  const { queue: fields } = HALTS.deploy();
  const queue = queueOf({
    ...fields,
    repo_operations: {
      older: operation({ attempt_id: 'run-0', target_sha: BASE }),
      ...fields.repo_operations
    },
    cleanup_failed: {
      [BEAD]: {
        ...fields.cleanup_failed[BEAD],
        reason: 'relay_exhausted',
        log_path: '/logs/run-1.log'
      }
    },
    completion_intents: {
      [BEAD]: heldRoot({
        phase: 'needs_human',
        hold: null,
        subject: { ...heldRoot().subject, merged_sha: MERGED },
        terminal_reason: {
          reason: 'cleanup_failed:script_failed',
          stage: 'repo_operations',
          failure_key: null,
          evidence: null,
          log_path: '/logs/run-0.log',
          op_id: 'older',
          comment_at: ended_at,
          at: ended_at
        }
      })
    }
  });
  const call = needsHuman('정리 중단', { reason: 'relay_exhausted' });
  return { halt: haltOf(queue, call), queue, bead_id: BEAD, call };
}

/**
 * A shared conversation of the repository's deployments.
 *
 * @param {{ operation_id: string, row: string, beads: string[] }} item
 */
function sharedDeploy({ operation_id, row, beads }) {
  return {
    interactive_sessions: {
      [row + ':resolve']: conversation({ bead_id: row, shared_kind: 'deploy' })
    },
    repo_resolutions: {
      deploy: {
        repo: root,
        kind: 'deploy',
        active: {
          item: {
            kind: 'deploy',
            row,
            operation_id,
            id: 'item-' + operation_id,
            pin: 'pin-' + operation_id,
            beads,
            stage: 'repo_operations',
            early: false,
            summary: {}
          },
          opening_id: 'opening-1',
          provider: 'claude',
          session_id: 'session-1',
          launched_at: 50,
          recovered: false,
          closed: []
        },
        pending: [],
        history: [],
        links: []
      }
    }
  };
}

describe('the conversation of a shared failure', () => {
  test.each(['rerun', 'held commit'])(
    'preserves the shared opening of a %s for a session click',
    (basis) => {
      const at = halted('check_before_merge', (fields) => {
        fields.repo_operations.again = check({
          attempt_id: 'run-2',
          retry_of: 'check'
        });
        fields.completion_intents[BEAD].hold.operation_id = 'again';
        const window = conversation({
          shared_kind: 'verify',
          failure_class: '머지 전 검증 실패'
        });
        fields.interactive_sessions = { [BEAD + ':resolve']: window };
        fields.repo_resolutions = {
          verify: {
            repo: root,
            kind: 'verify',
            active: {
              item: {
                kind: 'verify',
                stage: 'verify',
                row: BEAD,
                beads: [BEAD],
                operation_id: 'again',
                summary: { head: HEAD },
                id: 'held',
                pin: 'held-pin',
                early: false
              },
              opening_id: window.opening_id,
              provider: window.provider,
              session_id: window.session_id,
              launched_at: window.launched_at,
              recovered: false,
              closed: []
            },
            pending: [],
            history: [],
            links: []
          }
        };
      });
      const halt =
        basis === 'rerun' ? at.halt : { ...at.halt, operation_id: null };

      const found = haltConversation(at.queue, BEAD, halt, 10);
      const open = haltConversation(at.queue, BEAD, halt, 0, { open: true });
      const watched = haltConversation(at.queue, BEAD, halt, 0, {
        open: true,
        strict: true
      });

      expect(found?.opening_id).toBe('opening-1');
      expect(open?.opening_id).toBe('opening-1');
      expect(watched?.opening_id).toBe('opening-1');
    }
  );

  test('preserves a legacy individual opening without a failure mark', () => {
    const at = halted('deploy', (fields) => {
      fields.interactive_sessions = { [BEAD + ':resolve']: conversation() };
    });

    const result = noticeOutcome(at.queue, {
      key: 'notice',
      bead_id: BEAD,
      first_requested_at: 10,
      input: at.call.input,
      halt: at.halt
    });

    expect(result).toBe('session');
    expect(haltConversation(at.queue, BEAD, at.halt, 10)?.opening_id).toBe(
      'opening-1'
    );
  });

  test('recognizes an automatic opening when recovering a session click', () => {
    const at = halted('check_before_merge', (fields) => {
      fields.interactive_sessions = {
        [BEAD + ':resolve']: conversation({
          automatic: true,
          failure_class: '머지 전 검증 실패',
          conversation: {
            stop: 'verify',
            verify_hold: { pr_url: PR, head_sha: HEAD }
          }
        })
      };
    });

    const result = haltConversation(at.queue, BEAD, at.halt, 10);

    expect(result?.opening_id).toBe('opening-1');
  });

  test.each([
    ['automatic', true, null],
    ['clicked', false, 'session'],
    ['legacy', undefined, 'session']
  ])(
    'judges a %s hold conversation by who opened it',
    (_origin, automatic, expected) => {
      const at = halted('check_before_merge', (fields) => {
        fields.interactive_sessions = {
          [BEAD + ':resolve']: conversation({
            automatic,
            failure_class: '머지 전 검증 실패',
            conversation: {
              stop: 'verify',
              verify_hold: { pr_url: PR, head_sha: HEAD }
            }
          })
        };
      });

      const result = noticeOutcome(at.queue, {
        key: 'notice',
        bead_id: BEAD,
        first_requested_at: 10,
        input: at.call.input,
        halt: at.halt
      });

      expect(result).toBe(expected);
    }
  );

  test.each([
    ['idle', 'done', true],
    ['running', 'done', false],
    ['question', 'done', false],
    ['idle', 'running', false]
  ])(
    'checks a %s implementation window of a %s attempt before offering a session',
    (turn_state, status, allowed) => {
      const at = halted('deploy', (fields) => {
        fields.attempts['UI-1-1'].status = status;
        fields.interactive_sessions = {
          [BEAD + ':session_lane']: conversation({
            kind: 'session_lane',
            attempt_id: 'UI-1-1',
            turn_state
          })
        };
      });

      const offer = offered(at);

      expect(ids(offer).includes('session')).toBe(allowed);
      if (!allowed) {
        expect(offer.note).toBeTruthy();
      }
    }
  );

  test('keeps the earlier conversation reservation ahead of a session click', () => {
    const at = halted('deploy', (fields) => {
      fields.interactive_sessions = {
        [BEAD + ':resolve']: conversation({
          state: 'exiting',
          conversation: {
            stop: 'deploy',
            handoff: { source: 'button', reserved_at: 60, line: '인계' }
          }
        })
      };
    });

    const offer = offered(at);

    expect(ids(offer)).not.toContain('session');
    expect(offer.note).toBeTruthy();
  });

  test('is left out while another failure of the repository is looked into', () => {
    const at = halted('deploy', (queue) => {
      Object.assign(
        queue,
        sharedDeploy({ operation_id: 'other', row: 'UI-9', beads: ['UI-9'] })
      );
    });

    const offer = offered(at);

    expect(ids(offer)).toEqual(['retry']);
    expect(offer.note).toContain('다른 실패');
    expect(haltConversation(at.queue, BEAD, at.halt, 0)).toBeNull();
  });

  test('is left out while an earlier failure waits for it', () => {
    const at = halted('deploy', (queue) => {
      queue.repo_operations.earlier = operation({
        attempt_id: 'run-0',
        subjects: [{ bead_id: 'UI-9', merged_sha: MERGED }]
      });
      queue.cleanup_failed['UI-9'] = {
        step: 'repo_operations',
        reason: 'script_failed',
        at: 9,
        deploy_operation_id: 'earlier'
      };
      queue.pr_wait.push({ ...MERGED_ROW, bead_id: 'UI-9' });
    });
    const waiting = waitingItem(at.queue, 'UI-9');

    const offer = offered({
      ...at,
      queue: {
        ...at.queue,
        // A copy loses what a snapshot keeps off the wire.
        force_requests: at.queue.force_requests,
        repo_resolutions: {
          deploy: {
            repo: root,
            kind: 'deploy',
            active: null,
            pending: [waiting],
            history: [],
            links: []
          }
        }
      }
    });

    expect(ids(offer)).toEqual(['retry']);
    expect(offer.note).toContain('먼저');
  });

  test('looks into the new run of a cleanup that stopped again', () => {
    const at = stoppedAgain({ ended_at: 4 });

    const offer = offered(at);

    expect(ids(offer)).toEqual(['retry', 'session']);
    expect(offer.actions.at(-1)?.description).toBe(
      '원인을 조사할 작업 창을 엽니다. 질문은 이 스레드에 올라옵니다.'
    );
  });

  test('is left out when the end came after a stop on another run', () => {
    const at = stoppedAgain({ ended_at: 12 });

    const offer = offered(at);

    expect(ids(offer)).toEqual(['retry']);
    expect(offer.note).toContain('확정하지 못해');
  });

  test('opens with the reason and the log of the stop that came last', () => {
    const { queue } = stoppedAgain({ ended_at: 4 });

    const opening = failureOpening(queue, root, BEAD);

    expect(opening).toMatchObject({
      ok: true,
      operation_id: 'run',
      failure: { reason: 'relay_exhausted', log_path: '/logs/run-1.log' }
    });
  });

  test('says where its questions go by how many issues it is about', () => {
    const alone = offered(halted('deploy')).actions.at(-1)?.description;
    const together = offered(
      halted('deploy', (queue) => {
        queue.repo_operations.run.subjects.push({
          bead_id: 'UI-2',
          merged_sha: '2'.repeat(40)
        });
      })
    ).actions.at(-1)?.description;

    expect(alone).toContain('이 스레드에 올라옵니다');
    expect(together).toContain('작업 창에서 확인하세요');
  });

  test('counts for every issue of the same failed run', () => {
    const at = halted('deploy', (queue) => {
      queue.repo_operations.run.subjects.push({
        bead_id: 'UI-9',
        merged_sha: '9'.repeat(40)
      });
      Object.assign(
        queue,
        sharedDeploy({
          operation_id: 'run',
          row: 'UI-9',
          beads: ['UI-9', BEAD]
        })
      );
    });

    const found = [49, 51].map((since) =>
      haltConversation(at.queue, BEAD, at.halt, since)
    );

    expect(found).toEqual([
      expect.objectContaining({ opening_id: 'opening-1' }),
      null
    ]);
  });
});

/**
 * @param {ReturnType<typeof queueOf>} queue
 * @param {string} bead_id
 */
function waitingItem(queue, bead_id) {
  return /** @type {any} */ (
    resolutionItem(queue, root, bead_id, 'repo_operations')
  );
}

describe('how a halt ends', () => {
  /** @param {any} queue */
  const finish = (queue) => {
    queue.done = [{ bead_id: BEAD, added_at: 20 }];
    queue.pr_wait = [];
    queue.cleanup_failed = {};
    queue.completion_intents = {};
  };

  test.each(
    /** @type {[string, keyof typeof HALTS, (fields: any) => void, string|null][]} */ ([
      [
        'a new run of the deployment, before it ends',
        'deploy',
        (queue) => {
          queue.repo_operations.again = operation({
            attempt_id: 'run-2',
            state: 'running',
            failure: null,
            retry_of: 'run'
          });
        },
        'retried'
      ],
      [
        'a new run that already failed again',
        'deploy',
        (queue) => {
          queue.repo_operations.again = operation({
            attempt_id: 'run-2',
            retry_of: 'run'
          });
          Object.assign(queue.cleanup_failed[BEAD], {
            at: 30,
            deploy_operation_id: 'again'
          });
        },
        'retried'
      ],
      [
        'a retried cleanup that has no run of its own',
        'cleanup',
        (queue) => {
          queue.cleanup_failed[BEAD].at = 30;
          queue.force_requests = {
            'click-1': forcedCleanup()
          };
        },
        'retried'
      ],
      [
        'a retried cleanup still under way',
        'job',
        (queue) => {
          queue.cleanup_failed = {};
          queue.force_requests = {
            'click-1': { ...forcedCleanup(), state: 'running', steps: [] }
          };
        },
        'retried'
      ],
      [
        'a cleanup that a person let go on without the deployment',
        'deploy',
        (queue) => {
          queue.cleanup_failed = {};
          queue.completion_intents = {
            [BEAD]: heldRoot({
              phase: 'needs_human',
              hold: null,
              subject: { ...heldRoot().subject, merged_sha: MERGED },
              terminal_reason: {
                reason: 'cleanup_failed:script_failed',
                stage: 'repo_operations',
                op_id: 'run',
                at: 11
              }
            })
          };
        },
        'settled'
      ],
      [
        'the same step stopping again without a request',
        'cleanup',
        (queue) => {
          queue.cleanup_failed[BEAD].at = 30;
        },
        'replaced'
      ],
      ['the end of the issue', 'deploy', finish, 'settled'],
      [
        'a check a person ran again',
        'check_before_merge',
        (queue) => {
          queue.repo_operations.again = check({
            attempt_id: 'run-2',
            state: 'running',
            failure: null,
            retry_of: 'check',
            force_request: 'click-1'
          });
        },
        'retried'
      ],
      [
        'the same commit looked at again on its own',
        'check_before_merge',
        (queue) => {
          queue.repo_operations.again = check({
            attempt_id: 'run-2',
            retry_of: 'check'
          });
          queue.completion_intents[BEAD].hold.operation_id = 'again';
        },
        null
      ],
      [
        'merging turned off while the commit is held',
        'check_before_merge',
        (queue) => {
          queue.auto_merge = false;
          queue.completion_intents[BEAD].phase = 'paused';
        },
        null
      ],
      [
        'a new commit that is held as well',
        'check_before_merge',
        (queue) => {
          const held = queue.completion_intents[BEAD];
          held.subject.head_sha = 'd'.repeat(40);
          Object.assign(held.hold, {
            head_sha: 'd'.repeat(40),
            operation_id: 'newer'
          });
        },
        'replaced'
      ],
      [
        'a new commit under its check',
        'check_before_merge',
        (queue) => {
          Object.assign(queue.completion_intents[BEAD], {
            phase: 'gating',
            hold: null
          });
          queue.completion_intents[BEAD].subject.head_sha = 'd'.repeat(40);
        },
        'settled'
      ],
      [
        'the held check submitted again',
        'seat',
        (queue) => {
          queue.repo_operations.again = check({
            attempt_id: 'run-2',
            state: 'queued',
            failure: null,
            retry_of: 'check'
          });
        },
        'retried'
      ],
      [
        'a retried discard',
        'discard',
        (queue) => {
          queue.discard_operations.d1.last_error = null;
        },
        'retried'
      ],
      [
        'a new run of the issue',
        'stale_residue',
        (queue) => {
          queue.attempts['UI-1-2'] = attempt({
            attempt_id: 'UI-1-2',
            status: 'running',
            started_at: 40,
            finished_at: null
          });
        },
        'retried'
      ],
      [
        'an answered park',
        'parked',
        (queue) => {
          queue.attempts['UI-1-2'] = attempt({
            attempt_id: 'UI-1-2',
            status: 'running',
            started_at: 40,
            finished_at: null
          });
        },
        'retried'
      ],
      [
        'a dismissed manual run',
        'manual',
        (queue) => {
          queue.repo_operations.run.dismissed = { at: 9, by: 'user' };
        },
        'settled'
      ]
    ])
  )('reads %s', (_name, halt, change, expected) => {
    const at = halted(halt, change);

    const outcome = haltOutcome(at.queue, at.bead_id, at.halt);

    expect(outcome).toBe(expected);
  });
});

function forcedCleanup() {
  return {
    request_id: 'click-1',
    digest: 'd',
    target: { kind: 'cleanup', bead_id: BEAD },
    bead_id: BEAD,
    action: 'run',
    actor: { kind: 'click' },
    reason: null,
    pin: null,
    at: 20,
    state: 'done',
    outcome: 'started',
    steps: [{ step: `run:cleanup ${BEAD}`, result: 'ok' }],
    skipped_checks: [],
    failure: null,
    waiting_for: null,
    finished_at: 21,
    history: 'ok'
  };
}

describe('what a notice says', () => {
  /**
   * @param {ReturnType<typeof halted>} at
   * @param {Record<string, any>} [patch]
   */
  function view(at, patch = {}) {
    return noticeView(
      at.queue,
      /** @type {any} */ ({
        key: 'notice:UI-1:0123456789abcdef',
        bead_id: at.bead_id,
        first_requested_at: 40,
        input: at.call.input,
        halt: at.halt,
        ...patch
      }),
      { repo: root }
    );
  }

  test('names the step, the line the script left and what can be done', () => {
    const result = view(halted('deploy'));

    expect(result).toEqual({
      version: 1,
      key: 'notice:UI-1:0123456789abcdef',
      state: 'open',
      title: '머지 후 배포가 실패했습니다.',
      cause: 'repo-ops deploy: relay request exhausted',
      note: null,
      next: null,
      actions: [
        {
          id: 'retry',
          label: '재시도',
          description: '같은 배포를 다시 실행합니다.'
        },
        {
          id: 'session',
          label: '세션에서 이어가기',
          description: expect.any(String)
        }
      ]
    });
  });

  test('drops a line that only repeats the code', () => {
    const result = view(
      halted('deploy', () => {}),
      {
        halt: haltOf(
          queueOf({
            ...HALTS.deploy().queue,
            repo_operations: {
              run: operation({
                failure: {
                  code: 'script_failed',
                  fingerprint: 'f',
                  detail: '',
                  interrupted: false,
                  summary: 'script_failed'
                }
              })
            }
          }),
          HALTS.deploy().call
        )
      }
    );

    expect(result.cause).toBeNull();
  });

  test('keeps every line to 200 characters', () => {
    const { queue: fields, call } = HALTS.deploy();
    fields.repo_operations.run.failure.summary = '가'.repeat(400);

    const halt = haltOf(queueOf(fields), call);
    const { cause } = view(halted('deploy'), { halt });

    expect([...(cause ?? '')]).toHaveLength(200);
  });

  test.each([
    ['same', '같은 이유로 다시 실패'],
    ['other', '다른 이유로 멈췄']
  ])('tells how the retry before it ended (%s)', (after_retry, words) => {
    const result = view(halted('deploy'), { after_retry });

    expect(result.note).toContain(words);
  });

  test('offers nothing once it ended, and says how', () => {
    const result = view(
      halted('deploy', (queue) => {
        queue.cleanup_failed = {};
        queue.pr_wait = [];
        queue.done = [{ bead_id: BEAD, added_at: 20 }];
      })
    );

    expect(result).toMatchObject({
      state: 'closed',
      outcome: 'settled',
      actions: [],
      note: null,
      next: null
    });
  });

  test('leaves a notice from before the halts were kept without actions', () => {
    const result = view(halted('deploy'), { halt: undefined });

    expect(result).toMatchObject({ state: 'open', actions: [] });
    expect(result.next).toEqual(expect.any(String));
  });
});
