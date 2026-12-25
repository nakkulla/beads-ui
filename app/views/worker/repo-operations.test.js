import { beforeEach, describe, expect, test, vi } from 'vitest';
import { createSubscriptionIssueStore } from '../../data/subscription-issue-store.js';
import { createWorkerQueueStore } from '../../data/worker-queue-store.js';
import { createWorkerView } from './index.js';
import { createRepoOpsSettings } from './repo-ops-settings.js';

function issueStores() {
  /** @type {Map<string, any>} */
  const stores = new Map();
  return {
    /** @param {string} id */
    getStore(id) {
      let store = stores.get(id);
      if (!store) {
        store = createSubscriptionIssueStore(id);
        stores.set(id, store);
      }
      return store;
    },
    /** @param {string} id */
    snapshotFor(id) {
      return this.getStore(id).snapshot().slice();
    },
    subscribe() {
      return () => {};
    }
  };
}

/**
 * @param {Record<string, any>} [patch]
 */
function operationCard(patch = {}) {
  return {
    operation_id: 'op-1',
    kind: 'deploy',
    repo_id: '/repo',
    target_base: 'main',
    target_sha: 'c'.repeat(40),
    target_tree: 'd'.repeat(40),
    effective_base_sha: 'b'.repeat(40),
    script_path: 'repo-ops/script/deploy',
    script_blob_sha: 'e'.repeat(40),
    script_mode: '100755',
    state: 'failed',
    requested_at: 1000,
    started_at: 1100,
    finished_at: 1600,
    elapsed_ms: 500,
    exit_code: 2,
    signal: null,
    log_path: '/logs/op-1.log',
    log_digest: 'a'.repeat(64),
    output_tail: 'npm run build exited with 2',
    subjects: [{ bead_id: 'UI-a', merged_sha: 'a'.repeat(40) }],
    failure: {
      code: 'script_failed',
      fingerprint: 'f'.repeat(64),
      detail: 'deploy failed',
      interrupted: false
    },
    failure_kind: 'deploy_script_failure',
    verify_stage: null,
    retry: {
      status: 'consumed',
      first_fingerprint: 'f'.repeat(64),
      blocked_reason: null,
      absorbed: false
    },
    superseded_by: null,
    ...patch
  };
}

const POLICY = {
  schema_version: 3,
  supported: true,
  source_commit: '739fb757a965622372b1cd152e4af26237587c8e',
  digest: '08811eb9bc5b0f88f0994be2a273457b9b23efdeed14a0bc9ee29e27210475cd',
  worker_automatic: [
    'owned_deploy_worktree_fetch_detached_alignment_recreate',
    'recovered_pre_execution_fetch_timeout_retry_once',
    'repo_serial_lock_wait',
    'restart_operation_adoption',
    'exact_input_exit_zero_evidence_adoption',
    'descendant_success_covers_ancestor_rows',
    'owned_verify_candidate_cleanup'
  ],
  resolution_ladder: [
    {
      id: 'script_retry',
      trigger: 'automatic',
      applies_when: 'script_identity_present',
      attempts_per_operation_attempt: 1
    }
  ],
  after_ladder:
    'terminal_failed_with_recorded_cause_then_user_manual_rerun_only',
  manual_human_fix: 'absent',
  never_automatic: [
    'bounded_single_script_retry_exceeded',
    'baseline_failure_ignore',
    'config_or_script_deletion_to_bypass_gate',
    'agent_self_report_as_success',
    'credential_entry',
    'destructive_action',
    'history_rewrite'
  ]
};

/**
 * @param {Record<string, any>} [over]
 */
function queueOf(over = {}) {
  return {
    revision: 3,
    auto_advance: false,
    auto_merge: false,
    slots: 2,
    queue: [],
    pr_wait: [],
    done: [],
    attempts: {},
    repo_operations: [],
    repo_operation_policy: POLICY,
    ...over
  };
}

/**
 * @param {Record<string, any>} [over]
 * @param {any} [transport]
 * @param {Record<string, any>} [view_options]
 */
function mountWorker(over = {}, transport = vi.fn(), view_options = {}) {
  const mount = /** @type {HTMLElement} */ (document.getElementById('m'));
  const queueStore = createWorkerQueueStore();
  queueStore.set(/** @type {any} */ (queueOf(over)));
  const view = createWorkerView(mount, {
    issueStores: issueStores(),
    queueStore,
    transport,
    ...view_options
  });
  return { mount, queueStore, transport, view };
}

/**
 * The repo-operation settings now live INLINE on the Worker screen (spec
 * 비-목표), so there is no dialog to open — the section is simply there.
 *
 * @param {HTMLElement} mount
 */
function openSettings(mount) {
  return /** @type {HTMLElement} */ (
    mount.querySelector('.worker-repo-ops-settings')
  );
}

beforeEach(() => {
  vi.unstubAllGlobals();
  document.body.innerHTML = '<div id="m"></div>';
  window.localStorage.clear();
});

/**
 * Open the timeline the way a user does — the strip click (§4.1/§4.2).
 *
 * @param {HTMLElement} mount
 * @returns {HTMLElement}
 */
function openTimeline(mount) {
  /** @type {HTMLElement} */ (
    mount.querySelector('.worker-repo-strip')
  ).dispatchEvent(new MouseEvent('click', { bubbles: true }));
  return /** @type {HTMLElement} */ (
    mount.querySelector('.worker-repo-drawer')
  );
}

describe('완료 이력 시각', () => {
  test('shows when a finished deployment started and ended', () => {
    const { mount } = mountWorker({
      workspace_info: { repo_ops: repoOps() },
      repo_operations: [
        operationCard({
          state: 'succeeded',
          failure: null,
          requested_at: new Date(2026, 11, 23, 9, 58).getTime(),
          started_at: new Date(2026, 11, 23, 10, 0).getTime(),
          finished_at: new Date(2026, 11, 23, 10, 3).getTime()
        })
      ]
    });

    expect(
      mount
        .querySelector('[data-deploy-status] [data-operation-times]')
        ?.textContent?.trim()
    ).toBe('시작 2026-12-23 10:00 · 완료 2026-12-23 10:03');
  });

  test('leaves a running deployment to its live progress line', () => {
    const { mount } = mountWorker({
      workspace_info: { repo_ops: repoOps() },
      repo_operations: [
        operationCard({ state: 'running', failure: null, finished_at: null })
      ]
    });

    expect(
      mount.querySelector('[data-deploy-status] [data-operation-id]')
    ).not.toBeNull();
    expect(mount.querySelector('[data-operation-times]')).toBeNull();
  });
});

describe('저장소 작업 상태 스트립 (UI-q0uy §4.1)', () => {
  test('renders nothing when the workspace has no operations', () => {
    const { mount } = mountWorker();

    expect(mount.querySelector('.worker-repo-strip')).toBeNull();
  });

  test('never forces itself open on a failure', () => {
    const { mount } = mountWorker({ repo_operations: [operationCard()] });

    expect(mount.querySelector('details.worker-repo-ops')).toBeNull();
  });

  test('reads the current deployment while collapsed', () => {
    const { mount } = mountWorker({
      repo_operations: [operationCard({ state: 'succeeded', failure: null })]
    });

    expect(mount.querySelector('.worker-repo-strip__sha')?.textContent).toBe(
      'c'.repeat(7)
    );
  });

  test('omits the deployment fact when no deploy has succeeded', () => {
    const { mount } = mountWorker({ repo_operations: [operationCard()] });

    expect(mount.querySelector('.worker-repo-strip__fact')).toBeNull();
  });

  test('counts an unresolved failure in the badge', () => {
    const { mount } = mountWorker({ repo_operations: [operationCard()] });

    expect(mount.querySelector('.worker-repo-strip__badge')?.textContent).toBe(
      '해결 필요 1'
    );
  });

  test('counts a stopped cleanup in the same badge', () => {
    const { mount } = mountWorker({
      repo_operations: [operationCard({ state: 'succeeded', failure: null })],
      cleanup_failed: { 'UI-a': { step: 'branch_cleanup', reason: 'x', at: 1 } }
    });

    expect(mount.querySelector('.worker-repo-strip__badge')?.textContent).toBe(
      '해결 필요 1'
    );
  });

  test('drops a dismissed failure from the tally', () => {
    const { mount } = mountWorker({
      repo_operations: [operationCard({ dismissed: { at: 5, by: 'user' } })]
    });

    expect(mount.querySelector('.worker-repo-strip__badge')?.textContent).toBe(
      '모두 정상'
    );
  });

  test('says 모두 정상 when nothing needs a human', () => {
    const { mount } = mountWorker({
      repo_operations: [operationCard({ state: 'succeeded', failure: null })]
    });

    expect(mount.querySelector('.worker-repo-strip__badge')?.textContent).toBe(
      '모두 정상'
    );
  });
});

describe('저장소 작업 타임라인 (UI-q0uy §4.2)', () => {
  test('opens on a strip click', () => {
    const { mount } = mountWorker({ repo_operations: [operationCard()] });

    expect(openTimeline(mount)).not.toBeNull();
  });

  test('renders one event per operation', () => {
    const { mount } = mountWorker({
      repo_operations: [
        operationCard(),
        operationCard({ operation_id: 'op-2' })
      ]
    });

    expect(openTimeline(mount).querySelectorAll('.worker-ev')).toHaveLength(2);
  });

  test('names the deploy lane in human words', () => {
    const { mount } = mountWorker({ repo_operations: [operationCard()] });

    expect(
      openTimeline(mount).querySelector('.worker-ev__what')?.textContent
    ).toBe('머지 후 배포');
  });

  test('says a known failure as a cause sentence', () => {
    const { mount } = mountWorker({
      repo_operations: [
        operationCard({
          failure: {
            code: 'repo_ops_worktree_unowned',
            fingerprint: 'f'.repeat(64),
            detail: '',
            interrupted: false
          },
          failure_kind: 'repo_ops_worktree_unowned'
        })
      ]
    });

    expect(
      openTimeline(mount).querySelector('.worker-ev__cause')?.textContent
    ).toBe(
      '배포 워크트리가 아직 Worker 소유가 아니어서 스크립트 실행 전에 중단됐습니다.'
    );
  });

  test('says a bare script failure by its server classification', () => {
    const { mount } = mountWorker({
      repo_operations: [
        operationCard({
          failure: {
            code: 'script_failed',
            fingerprint: 'f'.repeat(64),
            detail: '',
            interrupted: false
          },
          failure_kind: 'deploy_script_failure'
        })
      ]
    });

    expect(
      openTimeline(mount).querySelector('.worker-ev__cause')?.textContent
    ).toBe('배포 실패 — 배포 스크립트가 실패했습니다.');
  });

  test('keeps a classified failure code out of the visible body', () => {
    const { mount } = mountWorker({
      repo_operations: [
        operationCard({
          failure: {
            code: 'script_failed',
            fingerprint: 'f'.repeat(64),
            detail: '',
            interrupted: false
          },
          failure_kind: 'deploy_script_failure'
        })
      ]
    });
    const drawer = openTimeline(mount);
    /** @type {HTMLElement} */ (
      drawer.querySelector('.worker-ev__details')
    ).remove();

    expect(drawer.textContent).not.toContain('script_failed');
  });

  test('renders an unknown contract token verbatim', () => {
    const { mount } = mountWorker({
      repo_operations: [
        operationCard({
          failure: {
            code: 'a_future_failure_code',
            fingerprint: 'f'.repeat(64),
            detail: '',
            interrupted: false
          },
          failure_kind: 'a_future_failure_code'
        })
      ]
    });

    expect(
      openTimeline(mount).querySelector('.worker-ev__cause')?.textContent
    ).toBe('a_future_failure_code');
  });

  test('keeps the raw failure code inside the details block', () => {
    const { mount } = mountWorker({ repo_operations: [operationCard()] });

    expect(
      openTimeline(mount).querySelector('.worker-ev__kv dd')?.textContent
    ).toBe('script_failed');
  });

  test('keeps the script, blob and exit code in the details block', () => {
    const { mount } = mountWorker({ repo_operations: [operationCard()] });

    expect(
      openTimeline(mount).querySelector('.worker-ev__kv')?.textContent
    ).toContain(`repo-ops/script/deploy · blob ${'e'.repeat(7)} · exit 2`);
  });

  test('keeps the full log path in the details block', () => {
    const { mount } = mountWorker({ repo_operations: [operationCard()] });

    expect(
      openTimeline(mount).querySelector('.worker-ev__kv')?.textContent
    ).toContain('/logs/op-1.log');
  });

  test('keeps the sanitized output tail in the details block', () => {
    const { mount } = mountWorker({ repo_operations: [operationCard()] });

    expect(
      openTimeline(mount).querySelector('.worker-ev__kv')?.textContent
    ).toContain('npm run build exited with 2');
  });

  test('shows the elapsed time on the event line', () => {
    const { mount } = mountWorker({
      repo_operations: [operationCard({ elapsed_ms: 90_000 })]
    });

    expect(
      openTimeline(mount).querySelector('.worker-ev__meta')?.textContent
    ).toContain('1분 30초');
  });

  test('leaves 기록 닫기 and ⋯ as the only actions on a failed card', () => {
    const { mount } = mountWorker({ repo_operations: [operationCard()] });

    const labels = Array.from(
      openTimeline(mount).querySelectorAll('.worker-ev__acts button')
    ).map((button) => button.textContent?.trim());

    expect(labels).toEqual(['기록 닫기', '⋯']);
    expect(
      openTimeline(mount).querySelector('.worker-repo-op__resolve')
    ).toBeNull();
  });

  test('offers no generic retry control', () => {
    const { mount } = mountWorker({ repo_operations: [operationCard()] });

    const labels = Array.from(
      openTimeline(mount).querySelectorAll('.worker-ev button')
    ).map((button) => button.textContent?.trim());

    expect(labels).not.toContain('재시도');
  });

  test('offers no action buttons on an acknowledged failure', () => {
    const { mount } = mountWorker({
      repo_operations: [operationCard({ dismissed: { at: 5, by: 'user' } })]
    });

    expect(
      openTimeline(mount).querySelector('.worker-repo-op__dismiss')
    ).toBeNull();
  });

  test('marks an acknowledged failure as 접수됨', () => {
    const { mount } = mountWorker({
      repo_operations: [operationCard({ dismissed: { at: 5, by: 'user' } })]
    });

    expect(
      Array.from(openTimeline(mount).querySelectorAll('.worker-ev__st')).map(
        (el) => el.textContent
      )
    ).toContain('접수됨');
  });

  test('marks a superseded failure as 덮임 without action buttons', () => {
    const { mount } = mountWorker({
      repo_operations: [operationCard({ superseded_by: 'op-2' })]
    });

    const timeline = openTimeline(mount);
    expect(
      Array.from(timeline.querySelectorAll('.worker-ev__st')).map(
        (element) => element.textContent
      )
    ).toEqual(['실패', '덮임']);
    expect(timeline.querySelector('.worker-repo-op__dismiss')).toBeNull();
    expect(timeline.querySelector('.worker-ev__details')).not.toBeNull();
  });

  test('requires a checked deployment before releasing the exact Worker hold', () => {
    const confirm = vi
      .fn()
      .mockReturnValueOnce(false)
      .mockReturnValueOnce(true);
    vi.stubGlobal('confirm', confirm);
    const op = operationCard({
      state: 'running',
      attempt_id: 'try-1',
      timeout_mode: 'progress',
      execution_hold: 'deployment_unconfirmed',
      hold_reason: 'timeout:aligned',
      exit_code: 124,
      timeout_ms: 600000,
      failure: null,
      finished_at: null
    });
    const { mount, transport } = mountWorker({
      repo_operations: [
        op,
        { ...op, operation_id: 'op-2', execution_hold: 'cleanup_unconfirmed' }
      ]
    });
    const drawer = openTimeline(mount);
    const buttons = drawer.querySelectorAll(
      '.worker-repo-op__confirm-deployment'
    );

    expect(buttons).toHaveLength(1);
    expect(drawer.textContent).toContain('배포 시간 초과 · 서비스 확인 필요');
    expect(drawer.querySelector('.worker-repo-op__dismiss')).toBeNull();
    const button = /** @type {HTMLElement} */ (buttons[0]);
    button.click();
    expect(transport).not.toHaveBeenCalled();
    button.click();

    expect(confirm).toHaveBeenCalledWith(
      expect.stringContaining(op.target_sha)
    );
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining('실패'));
    expect(transport).toHaveBeenCalledExactlyOnceWith(
      'worker-repo-operation-confirm-deployment',
      {
        repo_id: op.repo_id,
        operation_id: op.operation_id,
        attempt_id: 'try-1',
        target_sha: op.target_sha,
        confirmed: true
      }
    );
  });

  test('sends the dismiss click as its own mutation', () => {
    const transport = vi.fn(async () => ({ ok: true, queue: queueOf() }));
    const { mount } = mountWorker(
      { repo_operations: [operationCard()] },
      transport
    );

    /** @type {HTMLElement} */ (
      openTimeline(mount).querySelector('.worker-repo-op__dismiss')
    ).dispatchEvent(new MouseEvent('click', { bubbles: true }));

    expect(transport).toHaveBeenCalledWith('worker-repo-operation-dismiss', {
      operation_id: 'op-1'
    });
  });

  test('sends a manual deploy failure 세션에서 이어가기 by its operation (UI-jbl1 §3.3)', () => {
    const transport = vi.fn(async () => ({ ok: true, queue: queueOf() }));
    const { mount } = mountWorker(
      {
        repo_operations: [
          operationCard({
            source: 'manual',
            resolve: { terminal_failure: true, interactive_sessions: [] }
          })
        ]
      },
      transport
    );

    /** @type {HTMLElement} */ (
      openTimeline(mount).querySelector('.worker-repo-op__resolve')
    ).dispatchEvent(new MouseEvent('click', { bubbles: true }));

    expect(transport).toHaveBeenCalledWith(
      'worker-resolve-in-session',
      expect.objectContaining({ operation_id: 'op-1' })
    );
    expect(/** @type {any} */ (transport).mock.calls[0][1]).not.toHaveProperty(
      'bead_id'
    );
  });

  test('merges operations and stopped cleanups newest first', () => {
    const { mount } = mountWorker({
      repo_operations: [operationCard({ finished_at: 1000 })],
      cleanup_failed: {
        'UI-b': { step: 'branch_cleanup', reason: 'x', at: 5000 }
      }
    });

    expect(
      Array.from(openTimeline(mount).querySelectorAll('.worker-ev')).map((el) =>
        el.getAttribute('data-state')
      )
    ).toEqual(['cleanup_stalled', 'failed']);
  });

  test('offers 정리 재시도 and 세션에서 해결 on a stopped cleanup', () => {
    const { mount } = mountWorker({
      cleanup_failed: {
        'UI-cleanup': {
          step: 'repo_operations',
          reason: 'verify_cmd_failed',
          at: 5000
        }
      }
    });
    const timeline = openTimeline(mount);

    expect(timeline.querySelector('.worker-cleanup__resume')).not.toBeNull();
    expect(timeline.querySelector('.worker-cleanup__resolve')).not.toBeNull();
    expect(timeline.querySelector('.worker-repo-op__resolve')).toBeNull();
  });

  test('renders retry pending with its dedicated chip', () => {
    const { mount } = mountWorker({
      repo_operations: [
        operationCard({
          state: 'retry_pending',
          failure: null,
          finished_at: null
        })
      ]
    });

    expect(
      openTimeline(mount).querySelector('.worker-ev__st')?.textContent
    ).toBe('재시도 중');
  });

  test('sorts an event with no time to the oldest end', () => {
    const { mount } = mountWorker({
      repo_operations: [
        operationCard({
          operation_id: 'op-timeless',
          finished_at: null,
          requested_at: null
        }),
        operationCard({ operation_id: 'op-timed', finished_at: 10 })
      ]
    });

    expect(
      Array.from(openTimeline(mount).querySelectorAll('.worker-ev')).map((el) =>
        el.getAttribute('data-operation-id')
      )
    ).toEqual(['op-timed', 'op-timeless']);
  });

  // UI-lsti §5: 평평한 20개 자르기는 「최근 5개 + 미해결 전부」로 바뀌었다.
  test('folds settled events down to the five newest', () => {
    const { mount } = mountWorker({
      repo_operations: Array.from({ length: 25 }, (_unused, index) =>
        operationCard({
          operation_id: `op-${index}`,
          finished_at: index,
          state: 'succeeded'
        })
      )
    });

    expect(openTimeline(mount).querySelectorAll('.worker-ev')).toHaveLength(5);
  });

  test('never folds an unresolved event away', () => {
    const { mount } = mountWorker({
      repo_operations: Array.from({ length: 25 }, (_unused, index) =>
        operationCard({ operation_id: `op-${index}`, finished_at: index })
      )
    });

    expect(openTimeline(mount).querySelectorAll('.worker-ev')).toHaveLength(25);
  });
});

describe('저장소 작업 자동 처리 기준 (UI-s582 §1)', () => {
  test('renders every worker-automatic entry the backend sent', () => {
    const { mount } = mountWorker();

    const dialog = openSettings(mount);

    expect(
      dialog.querySelectorAll(
        '[data-policy="worker-automatic"] .worker-repo-ops__policy-list li'
      )
    ).toHaveLength(7);
  });

  test('drops the retired eligible-failure list', () => {
    const { mount } = mountWorker();

    const dialog = openSettings(mount);

    expect(
      dialog.querySelector('[data-policy="auto-repair-eligible"]')
    ).toBeNull();
  });

  test('drops the retired 자동 해결 toggle and 해결 사다리 surfaces', () => {
    const { mount } = mountWorker();

    const dialog = openSettings(mount);

    expect(dialog.querySelector('.worker-repo-ops__repair-input')).toBeNull();
    expect(dialog.querySelector('[data-seam="auto-repair-value"]')).toBeNull();
    expect(dialog.querySelector('[data-seam="auto-repair-budget"]')).toBeNull();
    expect(
      dialog.querySelector('[data-seam="auto-repair-session"]')
    ).toBeNull();
    expect(
      dialog.querySelector('[data-policy="resolution-ladder"]')
    ).toBeNull();
    expect(dialog.textContent).not.toContain('해결 사다리');
  });

  test('says so when the pinned contract schema is not the one this build reads', () => {
    const { mount } = mountWorker({
      repo_operation_policy: {
        ...POLICY,
        schema_version: 2,
        supported: false
      }
    });
    const dialog = openSettings(mount);

    expect(dialog.textContent).toContain(
      '계약 스키마 불일치 — 자동 재시도가 정지되었습니다 (v2)'
    );
  });

  test('renders every never-automatic entry the backend sent', () => {
    const { mount } = mountWorker();

    const dialog = openSettings(mount);

    expect(
      dialog.querySelectorAll(
        '[data-policy="never-automatic"] .worker-repo-ops__policy-list li'
      )
    ).toHaveLength(7);
  });

  test('renders an unknown contract token verbatim rather than dropping it', () => {
    const { mount } = mountWorker({
      repo_operation_policy: {
        ...POLICY,
        never_automatic: ['a_future_contract_entry']
      }
    });

    const dialog = openSettings(mount);

    expect(
      dialog
        .querySelector(
          '[data-policy="never-automatic"] .worker-repo-ops__policy-list li'
        )
        ?.textContent?.trim()
    ).toBe('a_future_contract_entry');
  });

  test('collapses the policy lists by default', () => {
    const { mount } = mountWorker();

    const dialog = openSettings(mount);

    expect(
      /** @type {HTMLDetailsElement} */ (
        dialog.querySelector('[data-seam="policy-lists"]')
      ).open
    ).toBe(false);
  });

  test('summarizes the two list sizes on the collapsed summary', () => {
    const { mount } = mountWorker();

    const dialog = openSettings(mount);

    expect(
      dialog
        .querySelector('.worker-repo-ops__policy-count')
        ?.textContent?.replace(/\s+/g, ' ')
        .trim()
    ).toBe('자동 7 · 금지 7');
  });

  test('omits the policy lists when the backend sent none', () => {
    const { mount } = mountWorker({ repo_operation_policy: null });

    const dialog = openSettings(mount);

    expect(dialog.querySelector('.worker-repo-ops__policy')).toBeNull();
  });
});

/**
 * @param {Record<string, any>} [over]
 */
function repoOps(over = {}) {
  return {
    status: 'resolved',
    source_path: 'repo-ops/config.toml',
    base_ref: 'main',
    base_sha: 'a'.repeat(40),
    repo_id: '/repo',
    verify: null,
    deploy: { script: 'repo-ops/script/deploy', timeout_ms: 600_000 },
    error_code: null,
    ...over
  };
}

test('uses the last completed manual request alongside a deployment hold in the monitor', () => {
  const queue = {
    workspace_info: { repo_ops: repoOps() },
    repo_operations: [
      operationCard({
        state: 'running',
        execution_hold: 'deployment_unconfirmed'
      }),
      operationCard({ operation_id: 'old', finished_at: 100 })
    ],
    manual_deploy_requests: [
      {
        repo_id: '/repo',
        operation_id: 'recent',
        requested_at: 50,
        finished_at: 200,
        state: 'cancelled'
      }
    ]
  };
  const controls = createRepoOpsSettings({
    queueStore: { get: () => queue, set: vi.fn() }
  });

  const summary = controls.summary();

  expect(summary).toMatchObject([{ held: 1, running: 0, latest: 'cancelled' }]);
});

describe('자리를 받지 못한 검증의 보류 (UI-eliy)', () => {
  /**
   * @param {Record<string, any>} over
   * @param {Record<string, any>[]} [others]
   */
  function mountHeld(over, others = []) {
    const { mount } = mountWorker({
      workspace_info: {
        repo_ops: repoOps({ verify: { script: 'verify', timeout_ms: 8000 } })
      },
      repo_operations: [
        operationCard({
          kind: 'verify',
          state: 'cancelled',
          cancellation_reason: 'seat_wait_expired',
          failure: null,
          failure_kind: null,
          ...over
        }),
        ...others
      ]
    });
    return /** @type {HTMLElement} */ (
      openSettings(mount).querySelector('[data-verify-status]')
    );
  }

  test('shows a manual verify that never got a seat as held', () => {
    const lane = mountHeld({ source: 'manual' });

    const row = lane.querySelector('[data-operation-id="op-1"]');
    expect(lane.textContent).toMatch(/보류 1건/);
    // The lane itself sits inside a fold, so only its own history counts.
    expect(lane.querySelector(':scope details [data-operation-id]')).toBeNull();
    expect(row?.querySelector('strong')?.textContent).toBe(
      '보류 · 자원 대기 만료 · 실행 안 됨'
    );
    expect(row?.querySelector('[data-seam="repo-ops-remove"]')).toBeNull();
  });

  test('moves a held manual verify to the history once a later one was asked for', () => {
    const lane = mountHeld({ source: 'manual' }, [
      operationCard({
        operation_id: 'op-2',
        kind: 'verify',
        source: 'manual',
        state: 'succeeded',
        requested_at: 2000,
        failure: null
      })
    ]);

    const row = lane.querySelector(':scope details [data-operation-id="op-1"]');
    expect(lane.textContent).toMatch(/보류 0건/);
    expect(row?.querySelector('strong')?.textContent).toBe(
      '자원 대기 만료 · 실행 안 됨'
    );
  });

  test('leaves the hold of a PR verify to the row of its PR', () => {
    const lane = mountHeld({ source: 'automatic' });

    expect(lane.textContent).toMatch(/보류 0건/);
    expect(
      lane.querySelector('[data-operation-id="op-1"]')?.textContent
    ).toContain('자원 대기 만료 · 실행 안 됨');
  });
});

describe('저장소 검증·배포 대기 제거', () => {
  /** @param {Record<string, any>} [over] */
  function waiting(over = {}) {
    return operationCard({
      kind: 'verify',
      state: 'retry_pending',
      wait: { position: null, reason: 'shelved' },
      prs: [{ bead_id: 'UI-a', pr_number: 837 }],
      cancel_bead_ids: ['UI-a', 'UI-b'],
      ...over
    });
  }

  /** @param {Record<string, any>} [over] */
  function mountWaits(over = {}) {
    let root = '/ws';
    const transport = vi.fn();
    const send = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ ok: true, applied: true, revision: 4 })
    });
    vi.stubGlobal('fetch', send);
    const { mount, queueStore } = mountWorker(
      {
        workspace_info: {
          repo_ops: repoOps({ verify: { script: 'verify', timeout_ms: 8000 } })
        },
        repo_operations: [waiting()],
        ...over
      },
      transport,
      { getWorkspacePath: () => root }
    );
    const control = (/** @type {string} */ selector) =>
      /** @type {HTMLButtonElement} */ (
        openSettings(mount).querySelector(selector)
      );
    const confirm = () =>
      control('[data-seam="repo-ops-remove-confirm"]')?.click();
    return {
      send,
      control,
      confirm,
      transport,
      queueStore,
      switchRepo: () => {
        root = '/other';
      }
    };
  }

  test('활성 행마다 제거를 한 번 표시한다', () => {
    const active = ['verify', 'deploy'].flatMap((kind) =>
      ['automatic', 'manual'].flatMap((source) =>
        [
          { state: 'queued' },
          { state: 'retry_pending' },
          { state: 'running' },
          { state: 'running', execution_hold: 'cleanup_unconfirmed' },
          ...(kind === 'deploy'
            ? [{ state: 'running', execution_hold: 'deployment_unconfirmed' }]
            : []),
          ...(kind === 'deploy' && source === 'automatic'
            ? [
                {
                  state: 'failed',
                  condition_wait: true,
                  next_retry_at: Date.now() + 1000
                }
              ]
            : [])
        ].map((row, i) =>
          operationCard({
            ...row,
            kind,
            source,
            operation_id: kind + source + i
          })
        )
      )
    );
    const { control } = mountWaits({
      repo_operations: [
        ...active,
        operationCard({ operation_id: 'done' }),
        waiting({ operation_id: 'past', superseded_by: 'new' })
      ],
      manual_deploy_requests: [
        {
          repo_id: '/repo',
          operation_id: 'linked',
          execution_id: 'deploymanual0',
          state: 'queued'
        },
        {
          repo_id: '/repo',
          operation_id: 'unbound',
          state: 'queued',
          cancel_bead_ids: []
        },
        {
          repo_id: '/repo',
          operation_id: 'missing',
          state: 'unknown',
          reason: 'execution_unconfirmed'
        }
      ]
    });

    const rows = control(
      '.worker-repo-ops-settings > [data-verify-status]'
    ).parentElement;

    for (const id of [
      ...active.map((op) => op.operation_id),
      'unbound',
      'missing'
    ]) {
      expect(
        rows?.querySelectorAll(
          `[data-operation-id="${id}"] [data-seam="repo-ops-remove"]`
        ),
        id
      ).toHaveLength(1);
    }
    expect(
      rows?.querySelectorAll('[data-seam="repo-ops-remove"]')
    ).toHaveLength(active.length + 2);
    expect(control('[data-operation-id="linked"]')).toBeNull();
  });

  test('배포 결과 미확인은 실제 서비스 확인을 별도로 받고 대상과 판본을 보낸다', async () => {
    const { control, transport, confirm } = mountWaits({
      repo_operations: [
        operationCard({
          state: 'running',
          attempt_id: 'try',
          execution_hold: 'deployment_unconfirmed',
          hold_reason: 'timeout:aligned'
        })
      ]
    });
    control('[data-seam="repo-ops-remove"]').click();
    confirm();
    expect(transport).not.toHaveBeenCalled();

    control('[data-seam="repo-ops-service-checked"]').click();
    confirm();

    expect(transport).toHaveBeenCalledWith(
      'worker-repo-operation-confirm-deployment',
      expect.objectContaining({
        root_dir: '/ws',
        repo_id: '/repo',
        operation_id: 'op-1',
        attempt_id: 'try',
        target_sha: 'c'.repeat(40),
        expected_revision: 3,
        hold_reason: 'timeout:aligned',
        service_checked: true,
        confirmed: true
      })
    );
  });

  test('종료 불명은 한 번 재확인하고 이유를 남긴다', async () => {
    const { control, transport } = mountWaits({
      repo_operations: [
        operationCard({
          state: 'running',
          attempt_id: 'try',
          execution_hold: 'cleanup_unconfirmed',
          hold_reason: 'supervisor_lost'
        })
      ]
    });
    transport.mockResolvedValue({
      ok: false,
      reason: 'marker_identity_mismatch',
      queue: undefined
    });

    control('[data-seam="repo-ops-remove"]').click();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(
      transport.mock.calls.filter(([, p]) => p.removal?.action === 'recheck')
    ).toHaveLength(1);
    expect(control('[data-operation-id="op-1"]').textContent).toContain(
      '종료 기록 불일치'
    );
    expect(control('[data-seam="repo-ops-remove"]').disabled).toBe(false);
  });

  test.each(['queued', 'running'])(
    '재확인으로 드러난 %s 작업은 새 확인을 받아야 제거한다',
    async (state) => {
      const { control, transport, queueStore, send } = mountWaits({
        repo_operations: [
          waiting({
            attempt_id: 'try',
            state: 'queued',
            cancel_bead_ids: undefined
          })
        ]
      });
      const running = state === 'running';
      const op = waiting({
        attempt_id: 'try',
        state,
        run_started_at: 1700,
        run_pid: 43,
        cancel_bead_ids: running ? undefined : ['UI-a'],
        wait: running ? undefined : { position: 1, reason: 'ready' }
      });
      transport.mockResolvedValueOnce({
        ok: true,
        applied: running,
        queue: { ...queueStore.get(), revision: 4, repo_operations: [op] }
      });

      control('[data-seam="repo-ops-remove"]').click();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(control('[data-seam$="-confirmation"]')).toBeNull();
      control('[data-seam="repo-ops-remove"]').click();
      expect(transport).toHaveBeenCalledOnce();
      expect(send).not.toHaveBeenCalled();
      control(
        running
          ? '[data-seam="repo-ops-cancel-running-confirm"]'
          : '[data-seam="repo-ops-remove-confirm"]'
      ).click();

      if (running) {
        expect(transport).toHaveBeenLastCalledWith(
          'worker-repo-operation-cancel-running',
          expect.objectContaining({
            attempt_id: 'try',
            expected_revision: 4,
            pid: 43,
            started_at: 1700,
            confirmed: true
          })
        );
      } else {
        expect(JSON.parse(send.mock.calls[0][1].body)).toMatchObject({
          operation_id: 'op-1',
          expected_revision: 4
        });
      }
    }
  );

  test.each([{ read_only: true }, { can_write: false }])(
    '쓰기 권한이 없으면 개별·일괄 제거를 막고 이유를 표시한다 · %j',
    (permissions) => {
      const { control, send, transport } = mountWaits(permissions);

      const buttons = ['repo-ops-remove', 'repo-ops-remove-held'].map((key) =>
        control(`[data-seam="${key}"]`)
      );
      for (const button of buttons) {
        button.click();
      }

      expect(buttons.every((button) => button.disabled)).toBe(true);
      expect(control('[data-verify-status]').textContent).toContain(
        'read_only' in permissions ? '읽기 전용' : '쓰기 권한 없음'
      );
      expect(control('[data-seam="repo-ops-remove-confirmation"]')).toBeNull();
      expect(send).not.toHaveBeenCalled();
      expect(transport).not.toHaveBeenCalled();
    }
  );

  test('확인하던 실행의 대상이 바뀌면 이전 확인을 폐기한다', async () => {
    const { control, queueStore, send } = mountWaits();
    control('[data-seam="repo-ops-remove"]').click();
    const old = control('[data-seam="repo-ops-remove-confirm"]');

    queueStore.set(
      /** @type {any} */ ({
        ...queueStore.get(),
        repo_operations: [waiting({ target_sha: 'd'.repeat(40) })]
      })
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    old.click();

    expect(control('[data-seam="repo-ops-remove-confirmation"]')).toBeNull();
    expect(send).not.toHaveBeenCalled();
  });

  test('두 수동 배포 보류 뒤의 자동 한 건만 일괄 제거하고 대상이 없어지면 버튼을 숨긴다', async () => {
    const manual = ['first', 'second'].map((operation_id) =>
      operationCard({
        operation_id,
        source: 'manual',
        attempt_id: operation_id + ':1',
        state: 'running',
        execution_hold: 'deployment_unconfirmed',
        hold_reason: 'timeout:aligned'
      })
    );
    const { control, send, confirm, queueStore, transport } = mountWaits({
      repo_operations: [
        ...manual,
        operationCard({
          operation_id: 'next',
          state: 'queued',
          source: 'automatic',
          retry: null,
          wait: { position: null, reason: 'deployment_unconfirmed' },
          cancel_bead_ids: ['UI-a']
        })
      ],
      manual_deploy_requests: manual.map(({ operation_id }, index) => ({
        operation_id: 'request-' + index,
        execution_id: operation_id,
        repo_id: '/repo',
        order: index + 1,
        state: 'unknown'
      }))
    });
    transport.mockResolvedValueOnce({
      ok: true,
      queue: { ...queueStore.get(), revision: 4, repo_operations: manual }
    });
    const bulk = control('[data-seam="repo-ops-remove-held"]');
    expect(bulk.textContent).toContain('시작 전 보류 제거 (1건)');

    bulk.click();
    confirm();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(send).toHaveBeenCalledOnce();
    expect(JSON.parse(send.mock.calls[0][1].body).operation_id).toBe('next');
    expect(control('[data-seam="repo-ops-remove-held"]')).toBeNull();
    expect(
      control('[data-deploy-status]').querySelectorAll(
        '[data-seam="repo-ops-remove"]'
      )
    ).toHaveLength(2);
  });

  test('미기동을 확인한 대기는 새로 계산한 영향과 함께 한 건만 다시 확인한다', async () => {
    const { control, transport, confirm, send } = mountWaits({
      repo_operations: [
        waiting({ attempt_id: 'try', cancel_bead_ids: undefined })
      ]
    });
    transport.mockResolvedValueOnce({
      ok: true,
      applied: false,
      bead_ids: ['UI-a', 'UI-past']
    });

    control('[data-seam="repo-ops-remove"]').click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(
      control('[data-seam="repo-ops-remove-confirmation"]').textContent
    ).toContain('UI-past');
    confirm();

    expect(transport).toHaveBeenLastCalledWith(
      'worker-repo-operation-dismiss',
      expect.objectContaining({
        removal: expect.objectContaining({
          action: 'cancel_wait',
          bead_ids: ['UI-a', 'UI-past'],
          confirmed: true
        })
      })
    );
    expect(send).not.toHaveBeenCalled();
  });

  test('removes a single manual deployment by receipt before execution', async () => {
    const { control, send, confirm } = mountWaits({
      repo_operations: [],
      manual_deploy_requests: [
        {
          operation_id: 'receipt',
          repo_id: '/repo',
          order: 11,
          execution_id: null,
          state: 'queued',
          cancel_bead_ids: [],
          wait: { position: 2, reason: 'previous_deploy' }
        }
      ]
    });

    control(
      '[data-operation-id="receipt"] [data-seam="repo-ops-remove"]'
    )?.click();
    expect(
      control('[data-seam="repo-ops-remove-confirmation"]')?.textContent
    ).toContain('연결 이슈 없음');
    confirm();

    expect(send).toHaveBeenCalledOnce();
    expect(JSON.parse(send.mock.calls[0][1].body)).toEqual({
      root_dir: '/ws',
      operation_id: 'receipt',
      expected_revision: 3
    });
    expect(control('[data-seam="repo-ops-remove-held"]')).toBeNull();
  });

  test('leaves a shared verification in place when confirmation is withdrawn', () => {
    const { control, send } = mountWaits();

    control('[data-seam="repo-ops-remove"]')?.click();
    const preview = control(
      '[data-seam="repo-ops-remove-confirmation"]'
    )?.textContent;
    control('[data-seam="repo-ops-remove-withdraw"]')?.click();

    expect(preview).toMatch(/#837.*UI-b/);
    expect(control('[data-seam="repo-ops-remove-confirmation"]')).toBeNull();
    expect(send).not.toHaveBeenCalled();
  });

  test('stops a bulk removal on a lost reply without submitting twice', async () => {
    const { control, send, confirm } = mountWaits({
      repo_operations: [waiting(), waiting({ operation_id: 'two' })]
    });
    send.mockRejectedValueOnce(new Error('lost'));
    const button = control('[data-seam="repo-ops-remove-held"]');

    button?.click();
    const submit = control('[data-seam="repo-ops-remove-confirm"]');
    confirm();
    submit?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(send).toHaveBeenCalledOnce();
    expect(document.body.textContent).toContain('결과 미확인');
  });

  test('removes only confirmed held verifications in order and stops on conflict', async () => {
    const { confirm, send, control } = mountWaits({
      repo_operations: [
        waiting(),
        waiting({ operation_id: 'second' }),
        waiting({ operation_id: 'third' }),
        waiting({ operation_id: 'unsafe', cancel_bead_ids: undefined }),
        waiting({ operation_id: 'deploy', kind: 'deploy' }),
        waiting({
          operation_id: 'queued',
          wait: { position: 1, reason: 'ready' }
        })
      ]
    });
    send
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ ok: true, applied: true, revision: 4 })
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ ok: true, applied: false, conflict: true })
      });

    const all = control('[data-seam="repo-ops-remove-held"]');
    expect(all?.textContent).toContain('(3)');
    all.click();
    const preview = control(
      '[data-seam="repo-ops-remove-confirmation"]'
    )?.textContent;
    confirm();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(preview).toMatch(/#837.*UI-b/);
    expect(
      send.mock.calls.map(([url, init]) => [url, JSON.parse(init.body)])
    ).toEqual([
      [
        '/api/worker/repo-operations/cancel',
        { root_dir: '/ws', operation_id: 'op-1', expected_revision: 3 }
      ],
      [
        '/api/worker/repo-operations/cancel',
        { root_dir: '/ws', operation_id: 'second', expected_revision: 4 }
      ]
    ]);
    expect(
      control('[data-operation-id="unsafe"] [data-seam="repo-ops-remove"]')
    ).not.toBeNull();
  });

  test.each(['lost', 'conflict', 'switch', 'refused'])(
    '배포 일괄 제거가 미기동 보류만 처리한다 · %s',
    async (scenario) => {
      const held = {
        kind: 'deploy',
        state: 'queued',
        retry: null,
        wait: { position: null, reason: 'deployment_unconfirmed' }
      };
      const { control, send, confirm, switchRepo, transport } = mountWaits({
        repo_operations: [
          ...['first', 'second', 'third'].map((operation_id) =>
            waiting({ ...held, operation_id })
          ),
          waiting({ kind: 'deploy', operation_id: 'retry' }),
          waiting({ ...held, operation_id: 'ranked', wait: { position: 1 } }),
          waiting({
            ...held,
            operation_id: 'held',
            execution_hold: 'deployment_unconfirmed',
            state: 'running'
          }),
          waiting({
            ...held,
            operation_id: 'exception',
            cancel_bead_ids: undefined
          })
        ],
        manual_deploy_requests: [
          {
            repo_id: '/repo',
            operation_id: 'manual',
            state: 'queued',
            cancel_bead_ids: []
          }
        ]
      });
      send.mockImplementationOnce(async () => ({
        ok: true,
        json: async () => {
          if (scenario === 'switch') {
            switchRepo();
          }
          return { ok: true, applied: true, revision: 4 };
        }
      }));
      if (scenario === 'lost') {
        send.mockRejectedValueOnce(new Error('lost'));
      } else {
        send.mockResolvedValueOnce({
          ok: true,
          json: async () => ({
            ok: true,
            applied: false,
            conflict: scenario === 'conflict'
          })
        });
      }

      const bulk = control(
        '[data-deploy-status] [data-seam="repo-ops-remove-held"]'
      );
      expect(bulk?.textContent).toContain('시작 전 보류 제거 (4건)');
      bulk.click();
      expect(
        control('[data-seam="repo-ops-remove-confirmation"]').textContent
      ).toMatch(/제외.*개별/s);
      confirm();
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(
        send.mock.calls.map(([, init]) => JSON.parse(init.body).operation_id)
      ).toEqual(scenario === 'switch' ? ['first'] : ['first', 'second']);
      expect(document.body.textContent).toContain(
        scenario === 'switch' ? '미시도 3건' : '미시도 2건'
      );
      expect(document.body.textContent).toContain(
        scenario === 'lost' ? '결과 미확인 1건' : '결과 미확인 0건'
      );
      if (scenario !== 'switch') {
        expect(transport).toHaveBeenCalledWith(
          'worker-repo-operation-dismiss',
          { root_dir: '/ws', removal: { action: 'snapshot' } }
        );
      }
    }
  );
});

describe('저장소 작업 선언 설정 (UI-q0uy §4.5)', () => {
  test('lists current deployments by server position with one row per linked request and separate holds', () => {
    const { mount, view } = mountWorker({
      workspace_info: { repo_ops: repoOps() },
      repo_operations: [
        operationCard({
          operation_id: 'queued',
          state: 'queued',
          wait: { position: 3, reason: 'previous_deploy' }
        }),
        operationCard({
          operation_id: 'retry',
          state: 'retry_pending',
          wait: { position: 2, reason: 'previous_deploy' }
        }),
        operationCard({
          operation_id: 'release',
          source: 'manual',
          state: 'running'
        }),
        operationCard({
          operation_id: 'held',
          state: 'running',
          execution_hold: 'cleanup_unconfirmed',
          hold_reason: 'supervisor_lost'
        }),
        operationCard({
          operation_id: 'old',
          state: 'queued',
          superseded_by: 'release'
        }),
        operationCard({
          operation_id: 'other',
          repo_id: '/other',
          state: 'running'
        })
      ],
      manual_deploy_requests: [
        {
          repo_id: '/repo',
          operation_id: 'click',
          order: 1,
          execution_id: 'release',
          state: 'running'
        },
        {
          repo_id: '/repo',
          operation_id: 'next',
          order: 2,
          placement: 'front',
          state: 'queued',
          wait: { position: 1, reason: 'deploy_running' }
        }
      ]
    });

    const lane = openSettings(mount).querySelector('[data-deploy-status]');

    expect(
      Array.from(lane?.querySelectorAll('[data-operation-id]') || [], (node) =>
        node.getAttribute('data-operation-id')
      )
    ).toEqual(['release', 'next', 'retry', 'queued', 'held']);
    expect(lane?.textContent).toContain('실행 중 1건 · 대기 3건 · 보류 1건');
    expect(
      lane?.querySelector('[data-operation-id="next"]')?.textContent
    ).toContain('앞선 배포 실행 중');
    expect(
      lane?.querySelector('[data-operation-id="retry"]')?.textContent
    ).toContain('재시도 대기');
    expect(
      lane?.querySelector('[data-operation-id="held"]')?.textContent
    ).toContain('프로세스 종료 미확인');
    expect(lane?.querySelectorAll('[role=progressbar]')).toHaveLength(1);
    view.destroy();
  });

  test('shows the pressure reason on a manual receipt before target selection', () => {
    const now = Date.now();
    const { mount, view } = mountWorker({
      workspace_info: { repo_ops: repoOps() },
      manual_deploy_requests: [
        {
          repo_id: '/repo',
          operation_id: 'before-launch',
          order: 1,
          state: 'queued',
          wait: {
            position: 1,
            reason: 'resource_wait',
            wait_reason: 'critical_memory',
            wait_started_ms: now - 10000,
            wait_deadline_ms: now + 110000,
            next_check_ms: now + 5000
          }
        }
      ]
    });

    const row = openSettings(mount).querySelector(
      '[data-operation-id="before-launch"]'
    );

    expect(row?.textContent).toContain('부하 대기 10초');
    expect(row?.textContent).toContain('메모리 압박');
    expect(row?.textContent).toContain('재확인');
    expect(row?.textContent).not.toContain('resource_wait');
    view.destroy();
  });

  test('separates finished checks from a shared PR verification and its waiting time', () => {
    const { mount, view } = mountWorker({
      workspace_info: { repo_ops: repoOps() },
      repo_operations: [
        operationCard({ kind: 'verify', source: 'manual', state: 'succeeded' }),
        operationCard({
          kind: 'verify',
          operation_id: 'shared',
          state: 'queued',
          requested_at: Date.now() - 62000,
          wait: { position: 1, reason: 'deploy_running' },
          prs: [
            { bead_id: 'UI-b', pr_number: 8 },
            { bead_id: 'UI-a', pr_number: 7 }
          ]
        })
      ]
    });

    const lane = openSettings(mount).querySelector('[data-verify-status]');
    const current = lane?.querySelector('[data-operation-id="shared"]');
    const history = lane?.querySelector('details');

    expect(current?.textContent).toContain('UI-a · PR #7');
    expect(current?.textContent).toContain('UI-b · PR #8');
    expect(current?.textContent).toContain('cccccccc');
    expect(current?.textContent).toContain('1분 2초째');
    expect(current?.closest('details')).toBe(openSettings(mount));
    expect(history?.open).toBe(false);
    expect(history?.querySelectorAll('[data-operation-id]')).toHaveLength(1);
    expect(history?.textContent).toContain('성공');
    view.destroy();
  });

  test('reports idle lanes without using another repository’s history', () => {
    const { mount, view } = mountWorker({
      workspace_info: { repo_ops: repoOps() },
      repo_operations: [operationCard({ repo_id: '/other' })]
    });

    const settings = openSettings(mount);

    for (const lane of ['verify', 'deploy']) {
      const status = settings.querySelector(`[data-${lane}-status]`);
      expect(status?.textContent).toContain(
        '진행 중이거나 대기 중인 작업이 없습니다'
      );
      expect(status?.querySelector('details')).toBeNull();
    }
    view.destroy();
  });

  test('keeps retry time visible without polling the previous execution', () => {
    const get = vi.fn();
    vi.stubGlobal('fetch', get);
    const { mount, view } = mountWorker(
      {
        workspace_info: { repo_ops: repoOps() },
        repo_operations: [
          operationCard({
            state: 'retry_pending',
            wait: { position: 1, reason: 'verify_running' },
            retry: { status: 'unconsumed', first_failed_at: Date.now() - 62000 }
          })
        ]
      },
      vi.fn(),
      { getWorkspacePath: () => '/repo' }
    );

    const row = openSettings(mount).querySelector(
      '[data-deploy-status] [data-operation-id]'
    );

    expect(row?.textContent).toContain('1분 2초째');
    expect(row?.querySelector('[role=progressbar]')).toBeNull();
    expect(get).not.toHaveBeenCalled();
    view.destroy();
  });

  test('keeps the final manual failure line beside its log without live polling', () => {
    const get = vi.fn();
    vi.stubGlobal('fetch', get);
    const { mount, view } = mountWorker(
      {
        workspace_info: { repo_ops: repoOps() },
        repo_operations: [
          operationCard({
            kind: 'verify',
            source: 'manual',
            elapsed_ms: 62000,
            output_tail: 'earlier\nfailed at /private/path\n'
          })
        ]
      },
      vi.fn(),
      { getWorkspacePath: () => '/repo' }
    );
    try {
      const row = openSettings(mount).querySelector(
        '[data-operation-id="op-1"]'
      );

      expect(row?.querySelector('.merge-live__line')?.textContent).toBe(
        'failed at …'
      );
      expect(row?.textContent).toContain('1분 2초');
      expect(row?.querySelector('[data-log-id="op-1"]')).not.toBeNull();
      expect(row?.querySelector('[role=progressbar]')).toBeNull();
      expect(get).not.toHaveBeenCalled();
    } finally {
      view.destroy();
      vi.unstubAllGlobals();
    }
  });

  test('binds manual verification and deployment logs to their own executions', async () => {
    const get = vi.fn(async (/** @type {string} */ url) => {
      const id = new URL(url, 'http://localhost').searchParams.get('id');
      return Response.json({
        ok: true,
        status: 'running',
        line: 'output ' + id
      });
    });
    vi.stubGlobal('fetch', get);
    vi.stubGlobal('IntersectionObserver', undefined);
    const manual = {
      source: 'manual',
      state: 'running',
      retry: null,
      started_at: Date.now()
    };
    const { mount, view } = mountWorker(
      {
        workspace_info: { repo_ops: repoOps() },
        repo_operations: [
          operationCard({ ...manual, kind: 'verify', operation_id: 'check' }),
          operationCard({ ...manual, operation_id: 'release' }),
          operationCard({
            ...manual,
            repo_id: '/foreign',
            operation_id: 'release',
            log_path: '/foreign/log'
          }),
          operationCard({
            ...manual,
            kind: 'verify',
            source: 'automatic',
            operation_id: 'auto'
          })
        ],
        manual_deploy_requests: [
          {
            repo_id: '/repo',
            operation_id: 'request',
            execution_id: 'release',
            state: 'running'
          },
          {
            repo_id: '/repo',
            operation_id: 'waiting',
            state: 'queued',
            requested_at: Date.now()
          }
        ]
      },
      vi.fn(),
      { getWorkspacePath: () => '/worktree' }
    );
    try {
      openSettings(mount).setAttribute('open', '');
      await vi.waitFor(() => expect(get).toHaveBeenCalledTimes(3));

      for (const id of ['auto', 'check', 'release']) {
        const receipt = openSettings(mount).querySelector(
          `[data-operation-id="${id}"]`
        );
        expect(receipt?.querySelector('[role=progressbar]')).not.toBeNull();
        expect(receipt?.textContent).toContain('output ' + id);
        expect(
          receipt?.querySelector('[data-log-id]')?.getAttribute('data-log-path')
        ).toBe('/logs/op-1.log');
        expect(get.mock.calls.map(([url]) => url)).toContain(
          '/api/repo-ops-log?workspace=%2Fworktree&source=operation&id=' +
            id +
            '&view=summary'
        );
      }
      expect(
        mount.querySelector('[data-operation-id="waiting"] [role=progressbar]')
      ).toBeNull();
      mount
        .querySelector('button[data-log-id="release"]')
        ?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      expect(get.mock.calls.at(-1)?.[0]).toBe(
        '/api/repo-ops-log?workspace=%2Fworktree&source=operation&id=release'
      );
    } finally {
      view.destroy();
      vi.unstubAllGlobals();
    }
  });

  test('opens declared verify and deploy scripts at the pinned base SHA', () => {
    const fetchImpl = vi.fn(() => new Promise(() => {}));
    vi.stubGlobal('fetch', fetchImpl);
    const { mount, view } = mountWorker(
      {
        workspace_info: {
          verify_cmd: null,
          repo_ops: repoOps({
            verify: { script: 'repo-ops/script/verify', timeout_ms: 300_000 }
          })
        }
      },
      vi.fn(),
      { getWorkspacePath: () => '/repo' }
    );
    const verify_button = /** @type {HTMLButtonElement} */ (
      mount.querySelector('[data-lane="verify"] button.worker-repo-ops__vd-cmd')
    );
    const deploy_button = /** @type {HTMLButtonElement} */ (
      mount.querySelector('[data-lane="deploy"] button.worker-repo-ops__vd-cmd')
    );

    verify_button.click();
    deploy_button.click();

    expect(fetchImpl).toHaveBeenNthCalledWith(
      1,
      `/api/repo-ops-script?workspace=${encodeURIComponent('/repo')}&lane=verify&base_sha=${'a'.repeat(40)}`
    );
    expect(fetchImpl).toHaveBeenNthCalledWith(
      2,
      `/api/repo-ops-script?workspace=${encodeURIComponent('/repo')}&lane=deploy&base_sha=${'a'.repeat(40)}`
    );
    expect(
      document.querySelector('.repo-ops-script-viewer[role="dialog"]')
    ).not.toBeNull();
    view.destroy();
  });

  test('keeps an open script viewer through same-workspace queue renders', () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => new Promise(() => {}))
    );
    const { mount, queueStore, view } = mountWorker(
      {
        workspace_info: { verify_cmd: null, repo_ops: repoOps() }
      },
      vi.fn(),
      { getWorkspacePath: () => '/repo' }
    );
    /** @type {HTMLButtonElement} */ (
      mount.querySelector('[data-lane="deploy"] button.worker-repo-ops__vd-cmd')
    ).click();

    queueStore.set(/** @type {any} */ ({ ...queueStore.get(), revision: 4 }));

    expect(document.querySelector('.repo-ops-script-viewer')).not.toBeNull();
    view.destroy();
  });

  test('clears script content when the Worker workspace changes', async () => {
    let workspace = '/repo-a';
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          ok: true,
          lane: 'deploy',
          path: 'repo-ops/script/deploy',
          base_ref: 'main',
          base_sha: 'a'.repeat(40),
          content: 'echo old workspace'
        })
      })
    );
    const { mount, queueStore, view } = mountWorker(
      {
        workspace_info: { verify_cmd: null, repo_ops: repoOps() }
      },
      vi.fn(),
      { getWorkspacePath: () => workspace }
    );
    /** @type {HTMLButtonElement} */ (
      mount.querySelector('[data-lane="deploy"] button.worker-repo-ops__vd-cmd')
    ).click();
    await vi.waitFor(() =>
      expect(document.body.textContent).toContain('echo old workspace')
    );

    workspace = '/repo-b';
    queueStore.set(/** @type {any} */ ({ ...queueStore.get(), revision: 4 }));

    expect(document.querySelector('.repo-ops-script-viewer')).toBeNull();
    expect(document.body.textContent).not.toContain('echo old workspace');
    view.destroy();
  });

  test('renders no click control for an undeclared lane', () => {
    const { mount } = mountWorker({
      workspace_info: { verify_cmd: null, repo_ops: repoOps() }
    });

    const dialog = openSettings(mount);

    expect(
      dialog.querySelector(
        '[data-lane="verify"] button.worker-repo-ops__vd-cmd'
      )
    ).toBeNull();
    expect(
      dialog.querySelector(
        '[data-lane="deploy"] button.worker-repo-ops__vd-cmd'
      )
    ).not.toBeNull();
  });

  test('names the declaration source with its pinned base', () => {
    const { mount } = mountWorker({
      workspace_info: { verify_cmd: null, repo_ops: repoOps() }
    });

    const dialog = openSettings(mount);

    expect(dialog.querySelector('.worker-repo-ops__vd-src')?.textContent).toBe(
      `repo-ops/config.toml @ main@${'a'.repeat(7)}`
    );
  });

  test('shows the deploy script this repo actually declares', () => {
    const { mount } = mountWorker({
      workspace_info: { verify_cmd: null, repo_ops: repoOps() }
    });

    const dialog = openSettings(mount);

    expect(
      dialog.querySelector('[data-lane="deploy"] .worker-repo-ops__vd-cmd')
        ?.textContent
    ).toBe('repo-ops/script/deploy');
  });

  test('marks idle intervals for opted-in lanes in settings', () => {
    const { mount } = mountWorker({
      workspace_info: {
        verify_cmd: null,
        repo_ops: repoOps({
          verify: {
            script: 'repo-ops/script/verify',
            timeout_ms: 300_000,
            timeout_mode: 'progress'
          }
        })
      }
    });

    const dialog = openSettings(mount);

    expect(
      dialog.querySelector('[data-lane="verify"] .worker-repo-ops__vd-badge')
        ?.textContent
    ).toBe('진행 없음 5분');
  });

  test('shows the deploy timeout', () => {
    const { mount } = mountWorker({
      workspace_info: { verify_cmd: null, repo_ops: repoOps() }
    });

    const dialog = openSettings(mount);

    expect(
      dialog.querySelector('[data-lane="deploy"] .worker-repo-ops__vd-badge')
        ?.textContent
    ).toBe('timeout 10분');
  });

  test('names where the deploy script runs', () => {
    const { mount } = mountWorker({
      workspace_info: { verify_cmd: null, repo_ops: repoOps() }
    });

    const dialog = openSettings(mount);

    expect(
      dialog.querySelector('[data-lane="deploy"] .worker-repo-ops__lane-d')
        ?.textContent
    ).toContain('.worktrees/.repo-ops-deploy');
  });

  test('says an undeclared verify lane judges without verify', () => {
    const { mount } = mountWorker({
      workspace_info: { verify_cmd: null, repo_ops: repoOps() }
    });

    const dialog = openSettings(mount);

    expect(
      dialog
        .querySelector('[data-lane="verify"] .worker-repo-ops__lane-v')
        ?.textContent?.replace(/\s+/g, ' ')
        .trim()
    ).toBe('선언 없음verify 없이 판정');
  });

  test('shows a declared verify script', () => {
    const { mount } = mountWorker({
      workspace_info: {
        verify_cmd: null,
        repo_ops: repoOps({
          verify: { script: 'repo-ops/script/verify', timeout_ms: 300_000 }
        })
      }
    });

    const dialog = openSettings(mount);

    expect(
      dialog.querySelector('[data-lane="verify"] .worker-repo-ops__vd-cmd')
        ?.textContent
    ).toBe('repo-ops/script/verify');
  });

  test('renders both lanes as undeclared when the config declares neither', () => {
    const { mount } = mountWorker({
      workspace_info: {
        verify_cmd: null,
        repo_ops: repoOps({ verify: null, deploy: null })
      }
    });

    const dialog = openSettings(mount);

    expect(dialog.querySelectorAll('.worker-repo-ops__vd-cmd')).toHaveLength(0);
  });

  test('shows no legacy display on a proven absence', () => {
    const { mount } = mountWorker({
      workspace_info: {
        verify_cmd: null,
        repo_ops: repoOps({ status: 'absent', verify: null, deploy: null })
      }
    });

    const dialog = openSettings(mount);

    expect(
      dialog.querySelector('.worker-repo-ops__vd-group[data-vd="verify"]')
    ).toBeNull();
  });

  test('shows no legacy display on a snapshot without repo ops', () => {
    const { mount } = mountWorker({ workspace_info: { verify_cmd: null } });

    const dialog = openSettings(mount);

    expect(
      dialog.querySelector('.worker-repo-ops__vd-group[data-vd="verify"]')
    ).toBeNull();
  });

  test('says the declaration is still being read while pending', () => {
    const { mount } = mountWorker({
      workspace_info: {
        verify_cmd: null,
        repo_ops: repoOps({ status: 'pending' })
      }
    });

    const dialog = openSettings(mount);

    expect(
      dialog.querySelector('[data-seam="repo-ops-status"]')?.textContent?.trim()
    ).toBe('선언 확인 중');
  });

  test('says the declaration could not be read on an error', () => {
    const { mount } = mountWorker({
      workspace_info: {
        verify_cmd: null,
        repo_ops: repoOps({
          status: 'error',
          error_code: 'repo_ops_config_invalid'
        })
      }
    });

    const dialog = openSettings(mount);

    expect(
      dialog
        .querySelector('[data-seam="repo-ops-status"]')
        ?.textContent?.replace(/\s+/g, ' ')
        .trim()
    ).toContain('선언 읽기 실패');
  });

  test('never falls back to the legacy display while pending', () => {
    const { mount } = mountWorker({
      workspace_info: {
        verify_cmd: null,
        repo_ops: repoOps({ status: 'pending' })
      }
    });

    const dialog = openSettings(mount);

    expect(
      dialog.querySelector('.worker-repo-ops__vd-group[data-vd="verify"]')
    ).toBeNull();
  });
});

describe('workspace verify/deploy opt-out (UI-lsti §4)', () => {
  /**
   * @param {Record<string, any>} [over]
   * @param {any} [transport]
   */
  function mountDeclared(over = {}, transport = vi.fn()) {
    return mountWorker(
      {
        workspace_info: {
          verify_cmd: null,
          repo_ops: repoOps({
            verify: { script: 'repo-ops/script/verify', timeout_ms: 300_000 }
          })
        },
        ...over
      },
      transport
    );
  }

  test('reads back a lost save once and keeps the manual button on reopening', async () => {
    const transport = vi.fn(async (/** @type {string} */ type) => {
      if (type === 'worker-queue-set-repo-ops-auto-resolve') {
        return [];
      }
      return {
        root_dir: '/repo',
        queue_settings: { revision: 4, repo_ops_auto_resolve: true }
      };
    });
    const { mount } = mountWorker(
      {
        conversation_auto_launch: false,
        repo_operations: [
          operationCard({
            source: 'manual',
            resolve: { terminal_failure: true, interactive_sessions: [] }
          })
        ]
      },
      transport,
      { getWorkspacePath: () => '/repo' }
    );
    const drawer = openTimeline(mount);
    const selector = '[data-seam="repo-ops-auto-resolve"]';

    /** @type {HTMLInputElement} */ (drawer.querySelector(selector)).click();
    await vi.waitFor(() =>
      expect(transport).toHaveBeenCalledWith(
        'get-session-defaults',
        expect.objectContaining({ root_dir: '/repo', with_queue: true })
      )
    );
    /** @type {HTMLElement} */ (
      drawer.querySelector('[data-seam="repo-ops-close"]')
    ).click();
    const reopened = openTimeline(mount);

    expect(
      transport.mock.calls.filter(
        ([op]) => op === 'worker-queue-set-repo-ops-auto-resolve'
      )
    ).toHaveLength(1);
    expect(
      /** @type {HTMLInputElement} */ (reopened.querySelector(selector)).checked
    ).toBe(true);
    expect(reopened.textContent).toContain('버튼으로만');
    expect(reopened.textContent).toContain('세션에서 이어가기');
  });

  test('runs both declared lanes by default', () => {
    const { mount } = mountDeclared();

    const inputs = mount.querySelectorAll('.worker-repo-ops__lane-run input');

    expect(
      Array.from(inputs).map(
        (input) => /** @type {HTMLInputElement} */ (input).checked
      )
    ).toEqual([true, true]);
  });

  test('unchecks the lane this workspace opted out of', () => {
    const { mount } = mountDeclared({
      repo_ops_opt_out: { verify: true, deploy: false }
    });

    expect(
      /** @type {HTMLInputElement} */ (
        mount.querySelector(
          '[data-lane="verify"] .worker-repo-ops__lane-run input'
        )
      ).checked
    ).toBe(false);
  });

  test('sends the opt-out mutation when a lane is unchecked', () => {
    const transport = vi.fn(async () => ({ ok: true, queue: queueOf() }));
    const { mount } = mountDeclared({}, transport);

    const input = /** @type {HTMLInputElement} */ (
      mount.querySelector(
        '[data-lane="deploy"] .worker-repo-ops__lane-run input'
      )
    );
    input.checked = false;
    input.dispatchEvent(new Event('change', { bubbles: true }));

    expect(transport).toHaveBeenCalledWith('worker-repo-ops-opt-out-toggle', {
      kind: 'deploy',
      opted_out: true,
      expected_revision: 3
    });
  });

  test('sends the opt-in mutation when a lane is re-checked', () => {
    const transport = vi.fn(async () => ({ ok: true, queue: queueOf() }));
    const { mount } = mountDeclared(
      { repo_ops_opt_out: { verify: true, deploy: false } },
      transport
    );

    const input = /** @type {HTMLInputElement} */ (
      mount.querySelector(
        '[data-lane="verify"] .worker-repo-ops__lane-run input'
      )
    );
    input.checked = true;
    input.dispatchEvent(new Event('change', { bubbles: true }));

    expect(transport).toHaveBeenCalledWith('worker-repo-ops-opt-out-toggle', {
      kind: 'verify',
      opted_out: false,
      expected_revision: 3
    });
  });

  test('dims only the opted-out lane', () => {
    const { mount } = mountDeclared({
      repo_ops_opt_out: { verify: false, deploy: true }
    });

    expect(
      mount
        .querySelector('[data-lane="deploy"]')
        ?.classList.contains('worker-repo-ops__lane--skipped')
    ).toBe(true);
    expect(
      mount
        .querySelector('[data-lane="verify"]')
        ?.classList.contains('worker-repo-ops__lane--skipped')
    ).toBe(false);
  });

  test('badges the opted-out lane as skipped in this workspace', () => {
    const { mount } = mountDeclared({
      repo_ops_opt_out: { verify: true, deploy: false }
    });

    expect(
      mount.querySelector(
        '[data-lane="verify"] .worker-repo-ops__vd-badge--skipped'
      )?.textContent
    ).toBe('이 workspace에서 건너뜀');
  });

  test('keeps the declared script and timeout visible while opted out', () => {
    const { mount } = mountDeclared({
      repo_ops_opt_out: { verify: true, deploy: false }
    });

    expect(
      mount.querySelector('[data-lane="verify"] .worker-repo-ops__vd-cmd')
        ?.textContent
    ).toBe('repo-ops/script/verify');
    expect(
      mount.querySelector(
        '[data-lane="verify"] .worker-repo-ops__vd-badge--config'
      )?.textContent
    ).toBe('timeout 5분');
  });

  test('says an opted-out verify lane judges without verification', () => {
    const { mount } = mountDeclared({
      repo_ops_opt_out: { verify: true, deploy: false }
    });

    expect(
      mount.querySelector('[data-lane="verify"] .worker-repo-ops__lane-d')
        ?.textContent
    ).toBe('이 workspace에서는 검증 없이 판정합니다.');
  });

  test('says an opted-out deploy lane goes straight to cleanup', () => {
    const { mount } = mountDeclared({
      repo_ops_opt_out: { verify: false, deploy: true }
    });

    expect(
      mount.querySelector('[data-lane="deploy"] .worker-repo-ops__lane-d')
        ?.textContent
    ).toBe('이 workspace에서는 배포 없이 곧바로 정리로 넘어갑니다.');
  });

  test('offers no checkbox on an undeclared lane', () => {
    const { mount } = mountWorker({
      workspace_info: { verify_cmd: null, repo_ops: repoOps() }
    });

    expect(
      mount.querySelector('[data-lane="verify"] .worker-repo-ops__lane-run')
    ).toBeNull();
    expect(
      mount.querySelector('[data-lane="deploy"] .worker-repo-ops__lane-run')
    ).not.toBeNull();
  });

  test('retries once with the fresh revision after a CAS conflict', async () => {
    const transport = vi
      .fn()
      .mockResolvedValueOnce({
        conflict: true,
        queue: queueOf({ revision: 9 })
      })
      .mockResolvedValueOnce({ ok: true, queue: queueOf({ revision: 10 }) });
    const { mount } = mountDeclared({}, transport);

    const input = /** @type {HTMLInputElement} */ (
      mount.querySelector(
        '[data-lane="verify"] .worker-repo-ops__lane-run input'
      )
    );
    input.checked = false;
    input.dispatchEvent(new Event('change', { bubbles: true }));
    await Promise.resolve();
    await Promise.resolve();

    expect(transport).toHaveBeenNthCalledWith(
      2,
      'worker-repo-ops-opt-out-toggle',
      { kind: 'verify', opted_out: true, expected_revision: 9 }
    );
  });
});

describe('배포 실행 버튼 (UI-s582 §3)', () => {
  /**
   * @param {Record<string, any>} [over]
   * @param {any} [transport]
   */
  function mountDeployLane(over = {}, transport = vi.fn()) {
    return mountWorker(
      { workspace_info: { verify_cmd: null, repo_ops: repoOps() }, ...over },
      transport
    );
  }

  /** @param {HTMLElement} mount */
  function runButton(mount) {
    return /** @type {HTMLButtonElement|null} */ (
      mount.querySelector('[data-lane="deploy"] .worker-repo-ops__deploy-run')
    );
  }

  test('offers the run button on a declared deploy lane', () => {
    const { mount } = mountDeployLane();

    expect(runButton(mount)?.textContent?.trim()).toBe('배포 실행');
  });

  test('draws no run button where nothing declares a deploy', () => {
    const { mount } = mountDeployLane({
      workspace_info: { verify_cmd: null, repo_ops: repoOps({ deploy: null }) }
    });

    expect(runButton(mount)).toBeNull();
  });

  test('opens manual deployment confirmation with automatic deployment off', () => {
    const { mount } = mountDeployLane({
      repo_ops_opt_out: { verify: false, deploy: true }
    });

    runButton(mount)?.click();

    expect(
      mount.querySelector('[data-seam="repo-ops-deploy-confirm"]')
    ).not.toBeNull();
  });

  test('disables the button when the snapshot cannot name the repository', () => {
    const transport = vi.fn();
    const { mount } = mountDeployLane(
      {
        workspace_info: {
          verify_cmd: null,
          repo_ops: repoOps({ repo_id: null })
        }
      },
      transport
    );

    const button = runButton(mount);
    expect([button?.disabled, button?.getAttribute('title')]).toEqual([
      true,
      '저장소를 확인할 수 없음'
    ]);
    /** @type {HTMLButtonElement} */ (button).dispatchEvent(
      new MouseEvent('click', { bubbles: true })
    );
    expect(transport).not.toHaveBeenCalled();
  });

  /** @param {HTMLElement} mount
   * @param {string} action */
  function deployAction(mount, action) {
    return /** @type {HTMLButtonElement} */ (
      mount.querySelector(`[data-seam="repo-ops-deploy-${action}"]`)
    );
  }

  test('T1 resets the placement after cancelling during a running deploy', () => {
    const { mount, transport } = mountDeployLane({
      repo_operations: [
        operationCard({ state: 'running', failure: null, finished_at: null })
      ]
    });

    runButton(mount)?.click();
    const select = deployAction(mount, 'placement');
    expect(select.value).toBe('front');
    select.value = 'normal';
    select.dispatchEvent(new Event('change'));
    deployAction(mount, 'cancel').click();
    runButton(mount)?.click();

    expect(deployAction(mount, 'placement').value).toBe('front');
    expect(transport).not.toHaveBeenCalled();
  });

  test('T1 reuses an unconfirmed request and suppresses a second submit', async () => {
    const transport = vi
      .fn()
      .mockRejectedValueOnce(new Error('disconnected'))
      .mockResolvedValue({ ok: true, operation_id: 'receipt' });
    const { mount } = mountDeployLane({}, transport);

    runButton(mount)?.click();
    const confirm = deployAction(mount, 'confirm');
    confirm.click();
    confirm.click();
    await Promise.resolve();
    expect(transport).toHaveBeenCalledOnce();
    deployAction(mount, 'retry').click();
    await Promise.resolve();

    expect(transport.mock.calls[1]).toEqual(transport.mock.calls[0]);
    expect(
      mount.querySelector('[role="status"][data-deploy-status]')?.textContent
    ).toContain('접수');
  });

  test('sends the click as its own message with no target input', () => {
    const transport = vi.fn(async () => ({
      ok: true,
      operation_id: 'op-9',
      queue: queueOf()
    }));
    const { mount } = mountDeployLane({}, transport);

    /** @type {HTMLButtonElement} */ (runButton(mount)).dispatchEvent(
      new MouseEvent('click', { bubbles: true })
    );

    expect(transport).not.toHaveBeenCalled();
    deployAction(mount, 'confirm').click();

    expect(transport).toHaveBeenCalledExactlyOnceWith(
      'worker-repo-operation-deploy-run',
      {
        repo_id: '/repo',
        placement: 'front',
        request_id: expect.any(String)
      }
    );
  });

  test('says each refusal reason in the operator vocabulary', async () => {
    /** @type {string[]} */
    const said = [];
    const refusals = [
      ['deploy_not_declared', '선언 없음'],
      ['deploy_opted_out', '이 workspace에서 배포 실행이 꺼져 있음'],
      ['deploy_in_flight', '배포 진행 중'],
      ['target_unresolved', '대상 tip을 확정하지 못함'],
      ['remote_history_not_monotonic', '배포 워크트리와 원격 이력이 갈라짐']
    ];
    for (const [reason, sentence] of refusals) {
      document.body.innerHTML = '<div id="m"></div>';
      const transport = vi.fn(async () => ({
        ok: false,
        reason,
        queue: queueOf()
      }));
      const { mount } = mountDeployLane({}, transport);

      runButton(mount)?.click();
      deployAction(mount, 'confirm').click();
      await Promise.resolve();
      await Promise.resolve();

      const toast = document.querySelector('.toast');
      said.push([toast?.textContent, sentence].join(' | '));
    }

    expect(said).toEqual(
      refusals.map(
        ([, sentence]) => `배포 실행 거부 — ${sentence} | ${sentence}`
      )
    );
  });

  test('marks a manual operation on its timeline card', () => {
    const { mount } = mountWorker({
      repo_operations: [operationCard({ source: 'manual' })]
    });

    expect(
      openTimeline(mount).querySelector('.worker-ev__st--manual')?.textContent
    ).toBe('수동');
  });

  test('leaves an automatic proceed rerun unbadged', () => {
    const { mount } = mountWorker({
      repo_operations: [operationCard({ source: 'manual', auto_proceed: true })]
    });

    expect(
      openTimeline(mount).querySelector('.worker-ev__st--manual')
    ).toBeNull();
  });

  test('leaves an automatic operation unbadged', () => {
    const { mount } = mountWorker({
      repo_operations: [operationCard({ source: 'automatic' })]
    });

    expect(
      openTimeline(mount).querySelector('.worker-ev__st--manual')
    ).toBeNull();
  });

  test('names the original total timeout on a timed-out deploy card', () => {
    const { mount } = mountWorker({
      workspace_info: { verify_cmd: null, repo_ops: repoOps() },
      repo_operations: [
        operationCard({
          timeout_mode: 'total',
          timeout_ms: 420_000,
          exit_code: null,
          failure: {
            code: 'timeout',
            fingerprint: 'f'.repeat(64),
            detail: '',
            interrupted: false
          },
          failure_kind: 'timeout'
        })
      ]
    });

    expect(
      Array.from(openTimeline(mount).querySelectorAll('.worker-ev__why-line'))
        .map((line) => line.textContent)
        .filter(Boolean)
    ).toContain('타임아웃 420초 초과');
  });
});

describe('실행 중 작업 취소 (UI-v474)', () => {
  /**
   * @param {Record<string, any>} [patch]
   */
  function runningCard(patch = {}) {
    return operationCard({
      state: 'running',
      failure: null,
      failure_kind: null,
      finished_at: null,
      exit_code: null,
      attempt_id: 'op-1:1',
      run_started_at: 1700,
      run_pid: 42,
      ...patch
    });
  }

  /**
   * @param {Record<string, any>} [card_patch]
   * @param {any} [transport]
   */
  function mountRunning(card_patch = {}, transport = vi.fn()) {
    return mountWorker(
      {
        workspace_info: {
          verify_cmd: null,
          repo_ops: repoOps({
            verify: { script: 'repo-ops/script/verify', timeout_ms: 600_000 }
          })
        },
        repo_operations: [runningCard(card_patch)]
      },
      transport,
      { getWorkspacePath: () => '/ws' }
    );
  }

  /**
   * @param {HTMLElement} mount
   * @param {string} [suffix]
   */
  function cancelSeam(mount, suffix = '') {
    return /** @type {HTMLButtonElement|null} */ (
      mount.querySelector(
        `[data-seam="repo-ops-${suffix ? 'cancel-running-' + suffix : 'remove'}"]`
      )
    );
  }

  async function flush() {
    for (let index = 0; index < 4; index += 1) {
      await Promise.resolve();
    }
  }

  test('offers a cancel button on a running deploy row', () => {
    const { mount } = mountRunning();

    const button = cancelSeam(mount);

    expect([button?.textContent?.trim(), button?.className]).toEqual([
      '제거',
      'op-btn op-btn--danger'
    ]);
  });

  test('offers a cancel button on a running verify row', () => {
    const { mount } = mountRunning({ kind: 'verify' });

    expect(
      mount.querySelector('[data-verify-status] [data-seam="repo-ops-remove"]')
    ).not.toBeNull();
  });

  test('rechecks a running card that does not name its invocation', () => {
    const { mount } = mountRunning({ run_started_at: undefined });

    expect(cancelSeam(mount)?.textContent?.trim()).toBe('제거');
  });

  test('asks once with the target before sending anything', () => {
    const { mount, transport } = mountRunning({ kind: 'verify' });

    cancelSeam(mount)?.click();

    expect(cancelSeam(mount, 'confirmation')?.textContent).toContain(
      'cccccccc 실행을 멈춥니다'
    );
    expect(transport).not.toHaveBeenCalled();
  });

  test('warns that already applied deploy changes may remain', () => {
    const { mount } = mountRunning();

    cancelSeam(mount)?.click();

    expect(cancelSeam(mount, 'confirmation')?.textContent).toContain(
      '이미 반영된 변경은 남을 수 있어'
    );
  });

  test('leaves the deploy warning out of a verify confirmation', () => {
    const { mount } = mountRunning({ kind: 'verify' });

    cancelSeam(mount)?.click();

    expect(cancelSeam(mount, 'confirmation')?.textContent).not.toContain(
      '이미 반영된 변경'
    );
  });

  test('withdraws the confirmation without sending', () => {
    const { mount, transport } = mountRunning();
    cancelSeam(mount)?.click();

    cancelSeam(mount, 'withdraw')?.click();

    expect([
      cancelSeam(mount, 'confirmation'),
      cancelSeam(mount)?.textContent?.trim()
    ]).toEqual([null, '제거']);
    expect(transport).not.toHaveBeenCalled();
  });

  test('sends the confirmed invocation identity once', () => {
    const transport = vi.fn(() => new Promise(() => {}));
    const { mount } = mountRunning({}, transport);
    cancelSeam(mount)?.click();

    cancelSeam(mount, 'confirm')?.click();
    cancelSeam(mount)?.click();

    expect(transport).toHaveBeenCalledExactlyOnceWith(
      'worker-repo-operation-cancel-running',
      {
        root_dir: '/ws',
        expected_revision: 3,
        target_sha: 'c'.repeat(40),
        repo_id: '/repo',
        operation_id: 'op-1',
        attempt_id: 'op-1:1',
        started_at: 1700,
        pid: 42,
        confirmed: true
      }
    );
  });

  test('rechecks a running card that does not name its process', () => {
    const { mount } = mountRunning({ run_pid: undefined });

    expect(cancelSeam(mount)?.textContent?.trim()).toBe('제거');
  });

  test('shows the request in progress while the reply is pending', () => {
    const transport = vi.fn(() => new Promise(() => {}));
    const { mount } = mountRunning({}, transport);
    cancelSeam(mount)?.click();

    cancelSeam(mount, 'confirm')?.click();

    const button = cancelSeam(mount);
    expect([button?.textContent?.trim(), button?.disabled]).toEqual([
      '취소 요청 중',
      true
    ]);
  });

  test('shows a requested cancel as waiting for the run to end', () => {
    const { mount } = mountRunning({ cancel_requested_at: 1800 });

    expect([
      cancelSeam(mount)?.disabled,
      cancelSeam(mount, 'progress')?.textContent?.trim()
    ]).toEqual([true, '취소 중 · 종료 확인 대기']);
  });

  test('reports an accepted request as waiting for confirmation of the end', async () => {
    const transport = vi.fn(async () => ({ ok: true, operation_id: 'op-1' }));
    const { mount } = mountRunning({}, transport);
    cancelSeam(mount)?.click();

    cancelSeam(mount, 'confirm')?.click();
    await flush();

    expect(document.querySelector('.toast')?.textContent).toBe(
      '취소를 요청했습니다 · 종료가 확인되면 취소로 기록합니다'
    );
  });

  test('says a refusal reason in the operator vocabulary', async () => {
    const transport = vi.fn(async () => ({
      ok: false,
      reason: 'repo_operation_cancel_stale'
    }));
    const { mount } = mountRunning({}, transport);
    cancelSeam(mount)?.click();

    cancelSeam(mount, 'confirm')?.click();
    await flush();

    expect(document.querySelector('.toast')?.textContent).toBe(
      '취소하지 못했습니다 — 다른 실행으로 바뀜 · 최신 상태를 확인해 주세요'
    );
  });

  test('says an unknown outcome when the reply is lost', async () => {
    const transport = vi.fn(async () => {
      throw new Error('ws disconnected');
    });
    const { mount } = mountRunning({}, transport);
    cancelSeam(mount)?.click();

    cancelSeam(mount, 'confirm')?.click();
    await flush();

    expect(document.querySelector('.toast')?.textContent).toBe(
      '취소 요청 결과를 확인하지 못했습니다 · 작업 상태를 확인해 주세요'
    );
  });

  test('adopts the queue the reply carries', async () => {
    const transport = vi.fn(async () => ({
      ok: true,
      operation_id: 'op-1',
      queue: queueOf({
        revision: 4,
        workspace_info: { verify_cmd: null, repo_ops: repoOps() },
        repo_operations: [runningCard({ cancel_requested_at: 1800 })]
      })
    }));
    const { mount } = mountRunning({}, transport);
    cancelSeam(mount)?.click();

    cancelSeam(mount, 'confirm')?.click();
    await flush();

    expect(cancelSeam(mount, 'progress')).not.toBeNull();
  });

  test('names a deploy held after cancel as needing a deployment check', () => {
    const { mount } = mountRunning({
      execution_hold: 'deployment_unconfirmed',
      hold_reason: 'cancelled:aligned'
    });

    expect(
      mount.querySelector('[data-deploy-status] .worker-repo-ops__reason')
        ?.textContent
    ).toContain('취소로 멈춤 · 배포 결과 확인 필요');
  });
});
