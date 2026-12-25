import { render } from 'lit-html';
import { describe, expect, test, vi } from 'vitest';
import { buildLanes } from './lane-model.js';
import { confirmDeployButton } from './lanes.js';
import {
  confirmDeploymentHold,
  createRepoOpsDrawer,
  jobFileName,
  operationLabel,
  repoOpsTimelineTemplate,
  timelineEvents,
  timelineView
} from './repo-ops-timeline.js';

/**
 * @param {Record<string, any>} [patch]
 */
function operation(patch = {}) {
  return {
    operation_id: 'op-1',
    kind: 'deploy',
    state: 'succeeded',
    target_base: 'main',
    target_sha: 'c'.repeat(40),
    requested_at: 100,
    finished_at: 200,
    ...patch
  };
}

/**
 * @param {Record<string, any>} [patch]
 */
function cleanup(patch = {}) {
  return {
    bead_id: 'UI-a',
    step: 'branch_cleanup',
    reason: 'x',
    at: 300,
    ...patch
  };
}

describe('timelineEvents', () => {
  test('describes a deferred start separately from a deploy condition or failure', () => {
    const mount = document.createElement('div');
    const now = Date.now();
    const row = operation({
      state: 'queued',
      finished_at: null,
      wait: {
        position: 1,
        reason: 'resource_wait',
        wait_reason: 'cpu_delay',
        wait_started_ms: now - 12000,
        wait_deadline_ms: now + 108000,
        next_check_ms: now + 5000
      }
    });

    render(
      repoOpsTimelineTemplate({
        events: timelineView([row], []).visible,
        repo: '/repo'
      }),
      mount
    );

    expect(mount.textContent).toContain('부하 대기 12초');
    expect(mount.textContent).toContain('CPU 여유 부족');
    expect(mount.textContent).toContain('재확인');
    expect(mount.textContent).not.toMatch(/조건 대기|배포 실패/);
  });

  test('merges operations and cleanups into one newest-first list', () => {
    const events = timelineEvents([operation()], [cleanup()]);

    expect(events.map((event) => event.type)).toEqual(['cleanup', 'operation']);
  });

  test('sorts an operation by its finish time', () => {
    const events = timelineEvents(
      [operation({ operation_id: 'old', finished_at: 10 }), operation()],
      []
    );

    expect(events.map((event) => event.id)).toEqual(['op-1', 'old']);
  });

  test('falls back to the request time when nothing finished', () => {
    const events = timelineEvents([operation({ finished_at: null })], []);

    expect(events[0].at).toBe(100);
  });

  test('sorts an event with no time to the oldest end', () => {
    const events = timelineEvents(
      [
        operation({
          operation_id: 'timeless',
          finished_at: null,
          requested_at: null
        }),
        operation({ operation_id: 'timed', finished_at: 5 })
      ],
      []
    );

    expect(events.map((event) => event.id)).toEqual(['timed', 'timeless']);
  });

  test('orders two timeless events by id so the list is stable', () => {
    const events = timelineEvents(
      [
        operation({ operation_id: 'b', finished_at: null, requested_at: null }),
        operation({ operation_id: 'a', finished_at: null, requested_at: null })
      ],
      []
    );

    expect(events.map((event) => event.id)).toEqual(['a', 'b']);
  });

  test('caps the list at twenty events', () => {
    const events = timelineEvents(
      Array.from({ length: 30 }, (_unused, index) =>
        operation({ operation_id: `op-${index}`, finished_at: index })
      ),
      []
    );

    expect(events).toHaveLength(20);
  });

  test('keeps the newest events when it caps', () => {
    const events = timelineEvents(
      Array.from({ length: 25 }, (_unused, index) =>
        operation({ operation_id: `op-${index}`, finished_at: index })
      ),
      []
    );

    expect(events[0].id).toBe('op-24');
  });

  test('renders nothing from absent projections', () => {
    expect(timelineEvents(undefined, null)).toEqual([]);
  });

  test('skips a malformed row rather than throwing', () => {
    const events = timelineEvents([null, operation()], [undefined]);

    expect(events).toHaveLength(1);
  });

  test('renders retry pending as 재시도 중', () => {
    const mount = document.createElement('div');
    const events = timelineEvents(
      [operation({ state: 'retry_pending', finished_at: null })],
      []
    );

    render(repoOpsTimelineTemplate({ events, repo: '/repo' }), mount);

    expect(mount.querySelector('.worker-ev__st')?.textContent).toBe(
      '재시도 중'
    );
  });

  test('renders a verify that never got a seat as 보류 with its cause', () => {
    const mount = document.createElement('div');
    const events = timelineEvents(
      [
        operation({
          kind: 'verify',
          state: 'cancelled',
          cancellation_reason: 'seat_wait_expired',
          failure: null
        })
      ],
      []
    );

    render(repoOpsTimelineTemplate({ events, repo: '/repo' }), mount);

    expect(mount.querySelector('.worker-ev__st--warn')?.textContent).toBe(
      '보류'
    );
    expect(mount.querySelector('.worker-ev__why-line')?.textContent).toBe(
      '자원 대기 만료 · 실행 안 됨'
    );
  });

  test('never offers a resolve entry on a stopped cleanup row', () => {
    const mount = document.createElement('div');
    const events = timelineEvents([], [cleanup()]);

    render(repoOpsTimelineTemplate({ events, repo: '/repo' }), mount);

    expect(mount.querySelector('.worker-cleanup__resume')).not.toBeNull();
    expect(mount.querySelector('.worker-repo-op__resolve')).toBeNull();
  });
});

describe('timelineView (UI-lsti §5)', () => {
  /**
   * @param {number} count
   * @param {Record<string, any>} [patch]
   */
  function succeeded(count, patch = {}) {
    return Array.from({ length: count }, (_unused, index) =>
      operation({ operation_id: `op-${index}`, finished_at: index, ...patch })
    );
  }

  test('shows only the five newest events by default', () => {
    const view = timelineView(succeeded(8), [], { expanded: false });

    expect(view.visible.map((event) => event.id)).toEqual([
      'op-7',
      'op-6',
      'op-5',
      'op-4',
      'op-3'
    ]);
  });

  test('counts everything it folded away', () => {
    const view = timelineView(succeeded(8), [], { expanded: false });

    expect(view.hidden).toBe(3);
  });

  test('keeps an unresolved row visible however old it is', () => {
    const operations = succeeded(25);
    operations[0] = operation({
      operation_id: 'op-0',
      finished_at: 0,
      state: 'failed'
    });

    const view = timelineView(operations, [], { expanded: false });

    expect(view.visible.map((event) => event.id)).toContain('op-0');
    expect(view.visible).toHaveLength(6);
  });

  test('keeps that unresolved row visible when expanded too', () => {
    const operations = succeeded(25);
    operations[0] = operation({
      operation_id: 'op-0',
      finished_at: 0,
      state: 'failed'
    });

    const view = timelineView(operations, [], { expanded: true });

    expect(view.visible.map((event) => event.id)).toContain('op-0');
    expect(view.visible).toHaveLength(21);
    expect(view.hidden).toBe(4);
  });

  test('opens the timeline to twenty events when expanded', () => {
    const view = timelineView(succeeded(30), [], { expanded: true });

    expect(view.visible).toHaveLength(20);
    expect(view.hidden).toBe(10);
  });

  test('hides nothing when everything already fits expanded', () => {
    const view = timelineView(succeeded(8), [], { expanded: true });

    expect(view.hidden).toBe(0);
  });

  test('always shows a stopped cleanup', () => {
    const view = timelineView(succeeded(10), [cleanup({ at: 0 })], {
      expanded: false
    });

    expect(view.visible.map((event) => event.type)).toContain('cleanup');
  });

  test('does not treat a dismissed failure as unresolved', () => {
    const operations = succeeded(10);
    operations[0] = operation({
      operation_id: 'op-0',
      finished_at: 0,
      state: 'failed',
      dismissed: true
    });

    const view = timelineView(operations, [], { expanded: false });

    expect(view.visible.map((event) => event.id)).not.toContain('op-0');
  });

  test('does not treat a superseded failure as unresolved', () => {
    const operations = succeeded(10);
    operations[0] = operation({
      operation_id: 'op-0',
      finished_at: 0,
      state: 'failed',
      superseded_by: 'op-9'
    });

    const view = timelineView(operations, [], { expanded: false });

    expect(view.visible.map((event) => event.id)).not.toContain('op-0');
  });

  test('keeps a still-running operation visible', () => {
    const operations = succeeded(10);
    operations[0] = operation({
      operation_id: 'op-0',
      finished_at: 0,
      state: 'running'
    });

    const view = timelineView(operations, [], { expanded: false });

    expect(view.visible.map((event) => event.id)).toContain('op-0');
  });
});

describe('timeline operation subjects', () => {
  test.each(['verify', 'deploy', 'job'])(
    'shows the Beads for a %s row',
    (kind) => {
      const mount = document.createElement('div');
      const events = timelineEvents(
        [
          operation({
            kind,
            subjects: [
              { bead_id: 'UI-a', title: '배포 <설정> 정리' },
              { bead_id: 'UI-b' },
              { bead_id: 'manual' }
            ]
          })
        ],
        []
      );

      render(repoOpsTimelineTemplate({ events, repo: '/repo' }), mount);

      expect(
        Array.from(
          mount.querySelectorAll('[data-operation-id="op-1"] li'),
          (row) => row.textContent?.trim()
        )
      ).toEqual(['UI-a 배포 <설정> 정리', 'UI-b']);
    }
  );
});

describe('timeline verify opt-out', () => {
  test('explains in the drawer header when pre-merge verification is off', () => {
    const mount = document.createElement('div');
    const drawer = createRepoOpsDrawer(mount);

    drawer.open({
      operations: [],
      cleanup_failures: [],
      verify_opted_out: true
    });

    expect(
      mount.querySelector('.worker-repo-drawer__hd')?.textContent
    ).toContain('머지 전 검증 꺼짐');
  });
});

describe('timeline more-button (UI-lsti §5)', () => {
  test('offers the fold-out with the hidden count', () => {
    const mount = document.createElement('div');
    const view = timelineView(
      Array.from({ length: 8 }, (_unused, index) =>
        operation({ operation_id: `op-${index}`, finished_at: index })
      ),
      [],
      { expanded: false }
    );

    render(
      repoOpsTimelineTemplate({
        events: view.visible,
        hidden: view.hidden,
        expanded: false,
        repo: '/repo'
      }),
      mount
    );

    expect(
      mount.querySelector('[data-seam="repo-ops-more"]')?.textContent?.trim()
    ).toBe('이전 3개 더 보기');
  });

  test('offers a fold-back once expanded', () => {
    const mount = document.createElement('div');

    render(
      repoOpsTimelineTemplate({
        events: [],
        hidden: 0,
        expanded: true,
        repo: '/repo'
      }),
      mount
    );

    expect(
      mount.querySelector('[data-seam="repo-ops-more"]')?.textContent?.trim()
    ).toBe('접기');
  });

  test('omits the button when nothing is folded away', () => {
    const mount = document.createElement('div');
    const view = timelineView([operation()], [], { expanded: false });

    render(
      repoOpsTimelineTemplate({
        events: view.visible,
        hidden: view.hidden,
        expanded: false,
        repo: '/repo'
      }),
      mount
    );

    expect(mount.querySelector('[data-seam="repo-ops-more"]')).toBeNull();
  });
});

describe('timeline drawer expansion (UI-lsti §5)', () => {
  /**
   * @param {number} count
   */
  function manyOperations(count) {
    return Array.from({ length: count }, (_unused, index) =>
      operation({ operation_id: `op-${index}`, finished_at: index })
    );
  }

  test('opens collapsed', () => {
    const mount = document.createElement('div');
    const drawer = createRepoOpsDrawer(mount);

    drawer.open({ operations: manyOperations(8), cleanup_failures: [] });

    expect(mount.querySelectorAll('.worker-ev')).toHaveLength(5);
  });

  test('expands on the more click', () => {
    const mount = document.createElement('div');
    const drawer = createRepoOpsDrawer(mount);
    drawer.open({ operations: manyOperations(8), cleanup_failures: [] });

    /** @type {HTMLElement} */ (
      mount.querySelector('[data-seam="repo-ops-more"]')
    ).dispatchEvent(new MouseEvent('click', { bubbles: true }));

    expect(mount.querySelectorAll('.worker-ev')).toHaveLength(8);
  });

  test('caps an expanded timeline at twenty rows', () => {
    const mount = document.createElement('div');
    const drawer = createRepoOpsDrawer(mount);
    drawer.open({ operations: manyOperations(30), cleanup_failures: [] });

    /** @type {HTMLElement} */ (
      mount.querySelector('[data-seam="repo-ops-more"]')
    ).dispatchEvent(new MouseEvent('click', { bubbles: true }));

    expect(mount.querySelectorAll('.worker-ev')).toHaveLength(20);
  });

  test('keeps the expansion through a snapshot refresh', () => {
    const mount = document.createElement('div');
    const drawer = createRepoOpsDrawer(mount);
    drawer.open({ operations: manyOperations(8), cleanup_failures: [] });
    /** @type {HTMLElement} */ (
      mount.querySelector('[data-seam="repo-ops-more"]')
    ).dispatchEvent(new MouseEvent('click', { bubbles: true }));

    drawer.refresh({ operations: manyOperations(9), cleanup_failures: [] });

    expect(mount.querySelectorAll('.worker-ev')).toHaveLength(9);
  });

  test('opens collapsed again after a close', () => {
    const mount = document.createElement('div');
    const drawer = createRepoOpsDrawer(mount);
    drawer.open({ operations: manyOperations(8), cleanup_failures: [] });
    /** @type {HTMLElement} */ (
      mount.querySelector('[data-seam="repo-ops-more"]')
    ).dispatchEvent(new MouseEvent('click', { bubbles: true }));
    drawer.close();

    drawer.open({ operations: manyOperations(8), cleanup_failures: [] });

    expect(mount.querySelectorAll('.worker-ev')).toHaveLength(5);
  });
});

describe('operation card 종료 원인 · 재시도 결과 (UI-s582 §2)', () => {
  /**
   * A `repo_operations[]` card in the SERVER's projected shape
   * (`projectRepoOperations`, server/ws/worker-handlers.js). The renderer reads
   * the projection and nothing else, so the fixture copies it key for key.
   *
   * @param {Record<string, any>} [patch]
   */
  function projected(patch = {}) {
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
      finished_at: 43_100,
      elapsed_ms: 42_000,
      exit_code: 1,
      signal: null,
      log_path: '/logs/op-1.log',
      log_digest: 'a'.repeat(64),
      output_tail: 'deploy exited with 1',
      subjects: [],
      failure: {
        code: 'script_failed',
        fingerprint: 'f'.repeat(64),
        detail: '',
        interrupted: false
      },
      failure_kind: 'deploy_script_failure',
      verify_stage: null,
      retry: {
        status: 'not_applicable',
        first_fingerprint: 'f'.repeat(64),
        blocked_reason: null,
        absorbed: null
      },
      superseded_by: null,
      dismissed: null,
      ...patch
    };
  }

  /**
   * @param {Record<string, any>} operation_card
   * @param {any} [repo_ops] - The lane declaration the drawer receives.
   * @returns {string[]}
   */
  function whyLines(operation_card, repo_ops) {
    const mount = document.createElement('div');
    const view = timelineView([operation_card], [], { expanded: false });

    render(
      repoOpsTimelineTemplate({
        events: view.visible,
        hidden: view.hidden,
        expanded: false,
        repo: '/repo',
        repo_ops
      }),
      mount
    );

    return Array.from(mount.querySelectorAll('.worker-ev__why-line'), (node) =>
      (node.textContent || '').trim()
    );
  }

  test.each([
    [{ source: 'manual' }, '배포 실행'],
    [
      {
        condition_wait: true,
        next_retry_at: new Date(2026, 11, 15, 14, 35).getTime()
      },
      '14:35'
    ],
    [{}, '세부'],
    [{ dismissed: { at: 42 } }, '세부'],
    [{ superseded_by: 'later' }, '세부']
  ])(
    'explains a deployment condition using only the recorded schedule %j',
    (fields, action) => {
      const manual = 'source' in fields && fields.source === 'manual';
      const scheduled = 'condition_wait' in fields && fields.condition_wait;
      const card = projected({
        source: 'automatic',
        ...fields,
        exit_code: 75,
        failure: {
          code: 'condition_wait',
          detail: '',
          summary: manual
            ? 'repo-ops deploy: waiting for busy Hermes gateway (PID 123)'
            : scheduled
              ? '점검 중'
              : ''
        },
        failure_kind: 'condition_wait',
        retry: { blocked_reason: 'deploy_exit_75' }
      });
      const mount = document.createElement('div');

      render(
        repoOpsTimelineTemplate({
          events: timelineView([card], []).visible,
          repo: '/repo'
        }),
        mount
      );

      expect(mount.querySelector('.worker-ev__cause')?.textContent).toContain(
        manual ? 'Hermes가 작업 중' : scheduled ? '점검 중' : '세부'
      );
      expect(mount.querySelector('.worker-ev__st')?.textContent).toContain(
        '조건 대기'
      );
      expect(mount.querySelector('.worker-ev__body')?.textContent).toContain(
        action
      );
      expect(mount.textContent).toContain('exit 75');
      expect(mount.textContent).not.toContain('정해진 간격');
      if (!scheduled) {
        expect(mount.textContent).not.toContain('자동 재확인');
      }
    }
  );

  test('does not promise a recheck for a legacy cleanup without its deployment', () => {
    const events = timelineEvents(
      [],
      [cleanup({ step: 'repo_operations', reason: 'condition_wait' })]
    );
    const mount = document.createElement('div');

    render(repoOpsTimelineTemplate({ events, repo: '/repo' }), mount);

    expect(mount.querySelector('.worker-ev__cause')?.textContent).toContain(
      '세부'
    );
    expect(mount.textContent).not.toContain('정해진 간격');
  });

  test('renders the exit code and the retry outcome as two lines', () => {
    expect(whyLines(projected())).toEqual([
      'exit 1 · 42.0초',
      '재시도 대상 아님 — 스크립트 실행 전 실패'
    ]);
  });

  test('renders the signal when the process was killed', () => {
    expect(
      whyLines(
        projected({ exit_code: null, signal: 'SIGKILL', elapsed_ms: 190_000 })
      )[0]
    ).toBe('signal SIGKILL · 3분 10초');
  });

  test('renders a timeout rather than the wrapper exit code', () => {
    expect(
      whyLines(
        projected({
          exit_code: 124,
          failure: {
            code: 'timeout',
            fingerprint: 'f'.repeat(64),
            detail: '',
            interrupted: false
          }
        })
      )[0]
    ).toBe('타임아웃 초과');
  });

  test('renders an interruption rather than a stale exit code', () => {
    expect(
      whyLines(
        projected({
          failure: {
            code: 'interrupted',
            fingerprint: 'f'.repeat(64),
            detail: 'marker_missing',
            interrupted: true
          },
          failure_kind: 'interrupted_without_terminal_exit'
        })
      )[0]
    ).toBe('종료 기록 없음 — 중단됨');
  });

  test('omits the termination line for a declaration-stage failure', () => {
    expect(
      whyLines(
        projected({
          exit_code: null,
          failure: {
            code: 'repo_ops_worktree_unowned',
            fingerprint: 'f'.repeat(64),
            detail: '',
            interrupted: false
          },
          failure_kind: 'repo_ops_worktree_unowned'
        })
      )
    ).toEqual(['재시도 대상 아님 — 스크립트 실행 전 실패']);
  });

  test('renders the block reason ahead of any fingerprint comparison', () => {
    expect(
      whyLines(
        projected({
          retry: {
            status: 'not_applicable',
            first_fingerprint: 'a'.repeat(64),
            blocked_reason: 'schema_unsupported',
            absorbed: null
          }
        })
      )[1]
    ).toBe('자동 재시도 못 함 — 핀된 정책 스키마를 지원하지 않습니다.');
  });

  test('renders a consumed retry that hit the same failure', () => {
    const failure = {
      code: 'script_failed',
      fingerprint: 'f'.repeat(64),
      detail: '',
      interrupted: false,
      evidence_confirmed: true
    };

    expect(
      whyLines(
        projected({
          failure,
          retry: {
            status: 'consumed',
            first_fingerprint: 'f'.repeat(64),
            first_failure: failure,
            blocked_reason: null,
            absorbed: null
          }
        })
      )[1]
    ).toBe('자동 재시도 1회 — 같은 실패');
  });

  test('renders a consumed retry that hit a different failure', () => {
    expect(
      whyLines(
        projected({
          retry: {
            status: 'consumed',
            first_fingerprint: 'a'.repeat(64),
            blocked_reason: null,
            absorbed: null
          }
        })
      )[1]
    ).toBe('자동 재시도 1회 — 다른 실패');
  });

  test('names the first failure when the retry hit a different one', () => {
    expect(
      whyLines(
        projected({
          retry: {
            status: 'consumed',
            first_fingerprint: 'a'.repeat(64),
            first_failure: {
              code: 'deploy_script_failure',
              fingerprint: 'a'.repeat(64),
              detail: '',
              interrupted: false
            },
            blocked_reason: null,
            absorbed: null
          }
        })
      )[1]
    ).toBe(
      '자동 재시도 1회 — 다른 실패: 배포 실패 — 배포 스크립트가 실패했습니다.'
    );
  });

  test('uses the recorded idle interval despite a changed deployment declaration', () => {
    expect(
      whyLines(
        projected({
          timeout_mode: 'progress',
          timeout_ms: 120_000,
          exit_code: null,
          failure: {
            code: 'timeout',
            fingerprint: 'f'.repeat(64),
            detail: '',
            interrupted: false
          },
          failure_kind: 'timeout'
        }),
        { deploy: { script: 'repo-ops/script/deploy', timeout_ms: 600_000 } }
      )[0]
    ).toBe('진행 없음 120초 초과');
  });

  test('does not reinterpret a historical verify using the current progress policy', () => {
    expect(
      whyLines(
        projected({
          kind: 'verify',
          exit_code: null,
          failure: {
            code: 'timeout',
            fingerprint: 'f'.repeat(64),
            detail: '',
            interrupted: false
          },
          failure_kind: 'timeout'
        }),
        {
          verify: {
            script: 'repo-ops/script/verify',
            timeout_ms: 300_000,
            timeout_mode: 'progress'
          },
          deploy: { script: 'repo-ops/script/deploy', timeout_ms: 600_000 }
        }
      )[0]
    ).toBe('타임아웃 초과');
  });

  test('shows when cleanup is blocking the repository', () => {
    const why = whyLines(projected({ execution_hold: 'cleanup_unconfirmed' }));

    expect(why[0]).toContain('정리 미확인');
  });

  test('says only 타임아웃 초과 when no declaration reaches the drawer', () => {
    expect(
      whyLines(
        projected({
          exit_code: null,
          failure: {
            code: 'timeout',
            fingerprint: 'f'.repeat(64),
            detail: '',
            interrupted: false
          },
          failure_kind: 'timeout'
        })
      )[0]
    ).toBe('타임아웃 초과');
  });

  test('renders the absorbed first failure on the succeeded card', () => {
    expect(
      whyLines(
        projected({
          state: 'succeeded',
          exit_code: 0,
          failure: null,
          failure_kind: null,
          output_tail: '',
          retry: {
            status: 'absorbed',
            first_fingerprint: 'a'.repeat(64),
            blocked_reason: null,
            absorbed: {
              first_failure: {
                code: 'deploy_script_failure',
                fingerprint: 'a'.repeat(64),
                detail: '',
                interrupted: false
              },
              first_fingerprint: 'a'.repeat(64),
              at: 40_000
            }
          }
        })
      )
    ).toEqual([
      '자동 재시도로 해소됨 — 첫 실패: 배포 실패 — 배포 스크립트가 실패했습니다.'
    ]);
  });

  test('leaves a plain success with no derived lines at all', () => {
    expect(
      whyLines(
        projected({
          state: 'succeeded',
          exit_code: 0,
          failure: null,
          failure_kind: null,
          output_tail: '',
          retry: {
            status: 'not_applicable',
            first_fingerprint: null,
            blocked_reason: null,
            absorbed: null
          }
        })
      )
    ).toEqual([]);
  });
});

describe('카드 로그 경로 인계 (UI-8w4t §4)', () => {
  /**
   * @param {any[]} operations
   * @param {any[]} cleanups
   * @returns {HTMLElement}
   */
  function renderTimeline(operations, cleanups) {
    const mount = document.createElement('div');
    const view = timelineView(operations, cleanups, { expanded: false });

    render(
      repoOpsTimelineTemplate({
        events: view.visible,
        hidden: view.hidden,
        expanded: false,
        repo: '/repo'
      }),
      mount
    );

    return mount;
  }

  test('renders a failed operation log as a log-view control with a path copy', () => {
    const mount = renderTimeline(
      [operation({ state: 'failed', log_path: '/state/logs/op-1.log' })],
      []
    );

    const control = /** @type {HTMLElement|null} */ (
      mount.querySelector('[data-seam="log-view-open"]')
    );
    expect(control?.textContent?.trim()).toBe('로그 보기');
    expect({ ...control?.dataset }).toEqual({
      seam: 'log-view-open',
      workspace: '/repo',
      logSource: 'operation',
      logId: 'op-1',
      logPath: '/state/logs/op-1.log'
    });
    expect(mount.querySelector('.worker-ev__copy')).not.toBe(null);
    expect(mount.querySelector('.worker-ev__path')).toBe(null);
  });

  test('renders a stopped cleanup log as a log-view control with a path copy', () => {
    const mount = renderTimeline(
      [],
      [cleanup({ reason: 'deploy_script_failure', log_path: '/state/c.log' })]
    );

    const control = /** @type {HTMLElement|null} */ (
      mount.querySelector('[data-seam="log-view-open"]')
    );
    expect(control?.dataset.logSource).toBe('cleanup');
    expect(control?.dataset.logPath).toBe('/state/c.log');
    expect(mount.querySelector('.worker-ev__copy')).not.toBe(null);
  });

  test('keeps the plain path and copy when the drawer has no workspace', () => {
    const mount = document.createElement('div');
    const view = timelineView(
      [operation({ state: 'failed', log_path: '/state/logs/op-1.log' })],
      [],
      { expanded: false }
    );

    render(
      repoOpsTimelineTemplate({
        events: view.visible,
        hidden: view.hidden,
        expanded: false,
        repo: ''
      }),
      mount
    );

    expect(mount.querySelector('.worker-ev__path')?.textContent).toBe(
      '/state/logs/op-1.log'
    );
    expect(mount.querySelector('[data-seam="log-view-open"]')).toBe(null);
  });

  test('omits the copy control when a cleanup stopped before any operation ran', () => {
    const mount = renderTimeline(
      [],
      [cleanup({ reason: 'repo_operations_unavailable' })]
    );

    expect(mount.querySelector('.worker-ev__copy')).toBe(null);
    expect(mount.querySelector('.worker-ev__path')).toBe(null);
  });

  test('omits the copy control on an operation with no log path', () => {
    const mount = renderTimeline(
      [operation({ state: 'failed', log_path: null })],
      []
    );

    expect(mount.querySelector('.worker-ev__copy')).toBe(null);
  });

  test('puts the absolute path on the clipboard when the control is clicked', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    const mount = renderTimeline(
      [operation({ state: 'failed', log_path: '/state/logs/op-1.log' })],
      []
    );

    /** @type {HTMLButtonElement} */ (
      mount.querySelector('.worker-ev__copy')
    ).click();
    await Promise.resolve();

    expect(writeText).toHaveBeenCalledWith('/state/logs/op-1.log');
    vi.unstubAllGlobals();
  });

  test('names what the control copies for a screen reader', () => {
    const mount = renderTimeline(
      [operation({ state: 'failed', log_path: '/state/logs/op-1.log' })],
      []
    );

    expect(
      mount.querySelector('.worker-ev__copy')?.getAttribute('aria-label')
    ).toBe('로그 경로 복사');
  });
});

describe('post-merge 잡 행 (UI-i60a §4)', () => {
  /**
   * A kind `job` card in the SERVER's projected shape. `script_path` is the
   * `repo-ops/post-merge.d/<name>` entry the runner executed, which is the only
   * thing that tells two jobs apart.
   *
   * @param {Record<string, any>} [patch]
   */
  function jobCard(patch = {}) {
    return {
      operation_id: 'op-job',
      kind: 'job',
      repo_id: '/repo',
      target_base: 'main',
      target_sha: 'c'.repeat(40),
      script_path: 'repo-ops/post-merge.d/010-reindex',
      script_blob_sha: 'e'.repeat(40),
      state: 'succeeded',
      requested_at: 1000,
      finished_at: 43_100,
      elapsed_ms: 42_000,
      exit_code: 0,
      log_path: '/logs/op-job.log',
      subjects: [],
      failure: null,
      failure_kind: '',
      retry: null,
      superseded_by: null,
      dismissed: null,
      ...patch
    };
  }

  /**
   * @param {Record<string, any>} card
   * @param {any} [repo_ops]
   * @returns {HTMLElement}
   */
  function renderRow(card, repo_ops) {
    const mount = document.createElement('div');
    const view = timelineView([card], [], { expanded: false });

    render(
      repoOpsTimelineTemplate({
        events: view.visible,
        hidden: view.hidden,
        expanded: false,
        repo: '/repo',
        repo_ops
      }),
      mount
    );
    return /** @type {HTMLElement} */ (mount.querySelector('.worker-ev'));
  }

  test('labels a job row with its script file name', () => {
    const row = renderRow(jobCard());

    const what = row.querySelector('.worker-ev__what');

    expect(what?.textContent).toBe('010-reindex');
  });

  test('keeps a job row out of the deploy lane name', () => {
    const row = renderRow(jobCard());

    const what = row.querySelector('.worker-ev__what');

    expect(what?.textContent).not.toBe('머지 후 배포');
  });

  test('names an unnamed job by its kind word rather than blank', () => {
    const row = renderRow(jobCard({ script_path: null }));

    const what = row.querySelector('.worker-ev__what');

    expect(what?.textContent).toBe('머지 후 잡');
  });

  test('derives the label from the last path segment', () => {
    expect(jobFileName('repo-ops/post-merge.d/020-migrate.sh')).toBe(
      '020-migrate.sh'
    );
  });

  test('yields no job name for a non-string script path', () => {
    expect(jobFileName(undefined)).toBe('');
  });

  test('keeps the verify and deploy lane words unchanged', () => {
    const labels = [
      operationLabel({ kind: 'verify' }),
      operationLabel({ kind: 'deploy' })
    ];

    expect(labels).toEqual(['머지 전 검증', '머지 후 배포']);
  });

  test('shows the elapsed time and target on a job row like any other', () => {
    const row = renderRow(jobCard());

    const meta = row.querySelector('.worker-ev__meta');

    expect(meta?.textContent).toContain('42.0초');
  });

  test('offers the log path and exit code inside 세부 on a job row', () => {
    const row = renderRow(jobCard({ state: 'failed' }));

    const control = /** @type {HTMLElement|null} */ (
      row.querySelector('.worker-ev__details [data-seam="log-view-open"]')
    );

    expect(control?.dataset.logPath).toBe('/logs/op-job.log');
  });

  test('reads 잡 실패 for a failed job rather than 배포 실패', () => {
    const row = renderRow(
      jobCard({
        state: 'failed',
        exit_code: 1,
        failure: { code: 'script_failed', interrupted: false },
        failure_kind: 'job_script_failure'
      })
    );

    const explain = row.querySelector('.worker-ev__cause');

    expect(explain?.textContent).toContain('잡 실패');
  });

  test('reads the deploy declaration timeout for a timed-out job', () => {
    const row = renderRow(
      jobCard({
        state: 'failed',
        failure: { code: 'timeout', interrupted: false },
        failure_kind: 'job_script_failure'
      }),
      { deploy: { timeout_ms: 600_000 } }
    );

    const why = row.querySelector('.worker-ev__why');

    expect(why?.textContent).toContain('타임아웃 600초 초과');
  });

  test('borrows no lane timeout for an unknown operation kind', () => {
    const row = renderRow(
      jobCard({
        kind: 'teleport',
        state: 'failed',
        failure: { code: 'timeout', interrupted: false }
      }),
      { deploy: { timeout_ms: 600_000 } }
    );

    const why = row.querySelector('.worker-ev__why');

    expect(why?.textContent).toContain('타임아웃 초과');
  });

  test('offers only 기록 닫기 and ⋯ on a failed job row', () => {
    const row = renderRow(
      jobCard({
        state: 'failed',
        failure: { code: 'script_failed', interrupted: false },
        failure_kind: 'job_script_failure'
      })
    );

    const buttons = Array.from(
      row.querySelectorAll('.worker-ev__acts button')
    ).map((button) => button.textContent?.trim());

    expect(buttons).toEqual(['기록 닫기', '⋯']);
  });

  test.each(['succeeded', 'running', 'queued'])(
    'opens the 강제 조작 창 on a %s row that has no other action',
    (state) => {
      const row = renderRow(jobCard({ state }));

      const buttons = Array.from(
        row.querySelectorAll('.worker-ev__acts button')
      ).map((button) => ({ .../** @type {HTMLElement} */ (button).dataset }));

      expect(buttons).toEqual([
        {
          forceKind: 'repo_operation',
          forceId: row.getAttribute('data-operation-id')
        }
      ]);
    }
  );
});

describe('post_merge_jobs 정리 멈춤 행 (UI-i60a §1)', () => {
  /**
   * @param {Record<string, any>} entry
   * @returns {HTMLElement}
   */
  function renderCleanupRow(entry) {
    const mount = document.createElement('div');
    const view = timelineView([], [entry], { expanded: false });

    render(
      repoOpsTimelineTemplate({
        events: view.visible,
        hidden: view.hidden,
        expanded: false,
        repo: '/repo'
      }),
      mount
    );
    return /** @type {HTMLElement} */ (mount.querySelector('.worker-ev'));
  }

  test('draws five pips in the cleanup stepper', () => {
    const row = renderCleanupRow(cleanup({ step: 'post_merge_jobs' }));

    const pips = row.querySelectorAll('.worker-step');

    expect(pips.length).toBe(5);
  });

  test('stalls the stepper on the post_merge_jobs pip', () => {
    const row = renderCleanupRow(cleanup({ step: 'post_merge_jobs' }));

    const stalled = row.querySelector('.worker-step--stall');

    expect(stalled?.getAttribute('data-step')).toBe('post_merge_jobs');
  });

  test('resumes a stopped job step from the worker-continuation button', () => {
    const row = renderCleanupRow(
      cleanup({ step: 'post_merge_jobs', reason: 'post_merge_job_failed' })
    );

    const button = row.querySelector('.worker-cleanup__resume');

    expect(button?.textContent?.trim()).toBe('정리 재시도');
  });

  test('names the resume step in the worker-continuation tooltip', () => {
    const row = renderCleanupRow(
      cleanup({ step: 'post_merge_jobs', reason: 'post_merge_job_failed' })
    );

    const button = /** @type {HTMLElement} */ (
      row.querySelector('.worker-cleanup__resume')
    );

    expect(button.title).toBe(
      'Worker가 정리를 머지 후 작업 단계부터 다시 돌립니다'
    );
  });

  // UI-jw27 §4, UI-18a5 §3.2: 멈춘 정리 행은 카드와 같은 짝을 낸다 — 그
  // 실패를 사람이 이어받는 대화와, Worker의 재시도.
  test('offers the session-then-worker pair on a stopped job step', () => {
    const row = renderCleanupRow(
      cleanup({
        step: 'post_merge_jobs',
        reason: 'post_merge_job_failed',
        pair: {
          resolve_action: true,
          resolve_label: '세션에서 해결',
          pair_anchor: 'merge'
        }
      })
    );

    const buttons = Array.from(
      row.querySelectorAll('.worker-ev__acts button')
    ).map((button) => button.textContent?.trim());

    expect(buttons).toEqual(['세션에서 해결', '정리 재시도', '⋯']);
  });

  test('keeps the raw job reason inspectable in 세부', () => {
    const row = renderCleanupRow(
      cleanup({
        step: 'post_merge_jobs',
        reason: 'post_merge_job_target_moved:010-reindex@abc'
      })
    );

    const details = row.querySelector('.worker-ev__details');

    expect(details?.textContent).toContain(
      'post_merge_job_target_moved:010-reindex@abc'
    );
  });
});

describe('정리 멈춤 행의 짝 판정 (UI-18a5 §3.2)', () => {
  const ROOT = '/tmp/example/repo-a';

  /**
   * The stopped-cleanup row of a lane model whose Bead has one failure
   * conversation, rendered the way the drawer does.
   *
   * @param {Record<string, any>} conversation
   * @returns {HTMLElement}
   */
  function cleanupRowWith(conversation) {
    const model = buildLanes(
      [
        {
          root_dir: ROOT,
          name: 'repo-a',
          revision: 3,
          queue: [],
          serial_lanes: [],
          pr_wait: [{ bead_id: 'A-1', added_at: 1 }],
          done: [],
          runnable: [],
          attempts: {},
          cleanup_failed: {
            'A-1': { step: 'post_merge_jobs', reason: 'x', at: 300 }
          },
          interactive_sessions: {
            'A-1:resolve': {
              bead_id: 'A-1',
              kind: 'resolve',
              provider: 'claude',
              session_id: 'sid',
              mode: 'fork',
              source: 'attempt',
              tmux_session: 'dev',
              tmux_window: 'resolve-A-1',
              state: 'live',
              settled_at: null,
              launched_at: 1,
              discord_state: 'ready',
              discord_url: 'https://discord.com/channels/1/2',
              conversation
            }
          }
        }
      ],
      [{ root_dir: ROOT, name: 'repo-a', revision: 3, slots: 1 }]
    );
    const group = model.groups_by_root.get(ROOT);
    const view = timelineView([], group?.cleanup_failures, { expanded: false });
    const mount = document.createElement('div');
    render(
      repoOpsTimelineTemplate({
        events: view.visible,
        hidden: view.hidden,
        expanded: false,
        repo: ROOT
      }),
      mount
    );
    return /** @type {HTMLElement} */ (mount.querySelector('.worker-ev'));
  }

  test('returns to the live conversation beside its Discord link', () => {
    const row = cleanupRowWith({ result: null, handoff: null });

    const buttons = Array.from(row.querySelectorAll('button')).map((button) =>
      button.textContent?.trim()
    );

    expect(buttons).toEqual(['이어하기', '정리 재시도', '⋯']);
  });

  test('hides both halves after the conversation took over', () => {
    const row = cleanupRowWith({
      result: { kind: 'takeover', line: '인수 · 내가 끝낸다', at: 2 },
      handoff: null
    });

    const buttons = Array.from(
      row.querySelectorAll('.worker-ev__acts button')
    ).map((button) => button.textContent?.trim());

    expect(buttons).toEqual(['⋯']);
  });
});

describe('수동 배포 실패 행의 [세션에서 해결] (UI-jbl1 §3.3)', () => {
  /**
   * A failed manual deploy card carrying the server's resolve material.
   *
   * @param {Record<string, any>} [patch]
   */
  function manualFailure(patch = {}) {
    return operation({
      state: 'failed',
      source: 'manual',
      failure: { code: 'script_failed' },
      resolve: { terminal_failure: true, interactive_sessions: [] },
      ...patch
    });
  }

  /**
   * @param {Record<string, any>} card
   * @returns {HTMLElement}
   */
  function drawn(card) {
    const mount = document.createElement('div');
    const view = timelineView([card], [], { expanded: false });
    render(
      repoOpsTimelineTemplate({
        events: view.visible,
        hidden: view.hidden,
        expanded: false,
        repo: '/repo'
      }),
      mount
    );
    return mount;
  }

  test('draws the button next to 기록 닫기 with the operation id', () => {
    const mount = drawn(manualFailure());

    const buttons = Array.from(
      mount.querySelectorAll('.worker-ev__acts .worker-ev__btn')
    ).map((button) => [
      button.textContent?.trim(),
      /** @type {HTMLElement} */ (button).dataset.operationId
    ]);

    expect(buttons).toEqual([
      ['세션에서 해결', 'op-1'],
      ['기록 닫기', 'op-1']
    ]);
    expect(
      mount
        .querySelector('.worker-repo-op__resolve')
        ?.classList.contains('op-btn')
    ).toBe(true);
  });

  /**
   * A failed manual deploy whose row conversation is live.
   *
   * @param {string|null} discord_url
   */
  function liveConversationFailure(discord_url) {
    return manualFailure({
      resolve: {
        terminal_failure: true,
        interactive_sessions: [
          {
            key: 'repo-op:op-1:resolve',
            kind: 'resolve',
            provider: 'claude',
            session_id: 'sid',
            mode: 'fresh',
            source: 'fresh',
            tmux_session: 'bdui-inquiry',
            tmux_window: 'resolve-repo-op-op-1',
            state: 'live',
            closing: false,
            discord_state: discord_url ? 'ready' : 'checking',
            discord_url
          }
        ]
      }
    });
  }

  test('shows the linked live conversation window beside the button', () => {
    const mount = drawn(
      liveConversationFailure('https://discord.com/channels/1/2')
    );

    expect(
      mount.querySelector('.worker-repo-op__resolve')?.textContent?.trim()
    ).toBe('이어하기');
    expect(
      mount.querySelector('.interactive-session-badge')?.textContent
    ).toContain('bdui-inquiry:resolve-repo-op-op-1');
  });

  test('draws the focus button beside a live conversation without a link (UI-9w5l §3.5)', () => {
    const mount = drawn(liveConversationFailure(null));

    expect(
      mount.querySelector('.worker-repo-op__resolve')?.getAttribute('title')
    ).toBe(
      '열린 대화의 대화 세션 창을 앞으로 부릅니다 — 새 세션을 띄우지 않습니다'
    );
    expect(
      mount.querySelector('.interactive-session-badge')?.textContent
    ).toContain('bdui-inquiry:resolve-repo-op-op-1');
  });

  test('draws no button on an automatic deploy failure', () => {
    const mount = drawn(
      manualFailure({
        source: 'automatic',
        resolve: { terminal_failure: false, interactive_sessions: [] }
      })
    );

    expect(mount.querySelector('.worker-repo-op__resolve')).toBeNull();
  });

  test('leaves the click to the tab that hosts the drawer', () => {
    const host = document.createElement('div');
    const drawer = createRepoOpsDrawer(host);
    const delegated = vi.fn();
    host.addEventListener('click', (event) => {
      const target = /** @type {HTMLElement} */ (event.target);
      delegated(
        target
          .closest('.worker-repo-op__resolve')
          ?.getAttribute('data-operation-id')
      );
    });
    drawer.open({ operations: [manualFailure()], cleanup_failures: [] });

    /** @type {HTMLElement} */ (
      host.querySelector('.worker-repo-op__resolve')
    ).dispatchEvent(new MouseEvent('click', { bubbles: true }));

    expect(delegated).toHaveBeenCalledWith('op-1');
    expect(drawer.isOpen()).toBe(true);
  });
});

describe('session-inquiry drawer row (UI-gske §3.4)', () => {
  /**
   * @param {Record<string, any>} [patch]
   */
  function inquiry(patch = {}) {
    return {
      id: 'si-0123456789ab',
      repo: '/repo',
      ref: 'refs/set-aside/main/sync-1',
      session_id: '11111111-2222-4333-8444-555555555555',
      cwd: '/repo',
      summary: '보관한 묶음을 다시 적용할까요?',
      bundles: [
        { title: '설정 변경', paths: ['a.js', 'b.js'], reason: '충돌' }
      ],
      related_beads: ['UI-a', 'UI-b'],
      state: 'waiting',
      created_at: 400,
      updated_at: 500,
      liveness: { state: 'dead', at: 450, tmux: null },
      closed_reason: null,
      note: null,
      discord_url: 'https://discord.com/channels/1/2',
      interactive_sessions: [],
      ...patch
    };
  }

  /**
   * @param {any[]} inquiries
   * @returns {HTMLElement}
   */
  function drawRows(inquiries) {
    const mount = document.createElement('div');
    const drawer = createRepoOpsDrawer(mount);
    drawer.open({
      operations: [],
      cleanup_failures: [],
      session_inquiries: inquiries,
      repo: '/repo'
    });
    return mount;
  }

  test('draws the title, question, bundles, related beads and status line', () => {
    const mount = drawRows([inquiry()]);

    const row = /** @type {HTMLElement} */ (
      mount.querySelector('li[data-inquiry-id="si-0123456789ab"]')
    );
    const text = (row.textContent || '').replace(/\s+/g, ' ');
    expect(text).toContain('🙋 사람 필요 · 보관 ref main/sync-1');
    expect(text).toContain('보관한 묶음을 다시 적용할까요?');
    expect(text).toContain('설정 변경 — 충돌 (경로 2개)');
    expect(text).toContain('관련 Bead UI-a · UI-b');
    expect(text).toContain('확인 필요 · 세션 11111111 (종료됨)');
  });

  test('draws the Discord link and the resume button as an op-btn', () => {
    const mount = drawRows([inquiry()]);

    const button = mount.querySelector('.worker-session-inquiry__resolve');
    expect(button?.classList.contains('op-btn')).toBe(true);
    expect(button?.getAttribute('data-inquiry-id')).toBe('si-0123456789ab');
    expect(
      mount.querySelector('.interactive-session-discord')?.getAttribute('href')
    ).toBe('https://discord.com/channels/1/2');
  });

  test('keeps a closed row as history without a button', () => {
    const mount = drawRows([
      inquiry({ state: 'closed', closed_reason: 'ref_absent' })
    ]);

    const row = mount.querySelector('li[data-inquiry-id]');
    expect(row?.textContent).toContain('닫힘');
    expect(mount.querySelector('.worker-session-inquiry__resolve')).toBeNull();
  });

  test('draws the live conversation badge beside the button when it has a Discord thread', () => {
    const mount = drawRows([
      inquiry({
        interactive_sessions: [
          {
            key: 'session-inquiry:si-0123456789ab:external_resume',
            kind: 'external_resume',
            provider: 'claude',
            session_id: '11111111-2222-4333-8444-555555555555',
            mode: 'resume',
            source: 'session_ref',
            tmux_session: 'bdui-inquiry',
            tmux_window: 'inquiry-01234567',
            state: 'live',
            settled_at: null,
            closing: false,
            discord_state: 'ready',
            discord_url: 'https://discord.com/channels/1/3'
          }
        ]
      })
    ]);

    expect(
      mount
        .querySelector('.worker-session-inquiry__resolve')
        ?.textContent?.trim()
    ).toBe('이어하기');
    expect(
      mount.querySelector('.interactive-session-badge')?.getAttribute('title')
    ).toContain('사람 필요');
  });

  test('keeps an open row visible however old it is', () => {
    const many = Array.from({ length: 8 }, (_unused, index) =>
      operation({ operation_id: `op-${index}`, finished_at: 1000 + index })
    );

    const view = timelineView(many, [], {
      session_inquiries: [inquiry({ updated_at: 1, created_at: 1 })]
    });

    expect(view.visible.some((event) => event.type === 'session_inquiry')).toBe(
      true
    );
  });

  test('highlights the revealed row', () => {
    const mount = document.createElement('div');
    const drawer = createRepoOpsDrawer(mount);
    drawer.open({
      operations: [],
      cleanup_failures: [],
      session_inquiries: [inquiry()],
      repo: '/repo'
    });

    drawer.reveal('si-0123456789ab');

    expect(
      mount
        .querySelector('li[data-inquiry-id="si-0123456789ab"]')
        ?.classList.contains('wait-reason--highlight')
    ).toBe(true);
  });
});

describe('취소로 멈춘 배포 보류의 확인 (UI-v474)', () => {
  /**
   * @param {string} hold_reason
   */
  function holdButton(hold_reason) {
    const mount = document.createElement('div');
    render(
      confirmDeployButton({
        operation_id: 'op-1',
        repo_id: '/repo',
        attempt_id: 'try-1',
        target_sha: 'c'.repeat(40),
        hold_reason
      }),
      mount
    );
    return /** @type {HTMLButtonElement} */ (mount.querySelector('button'));
  }

  test('tells the person a cancelled hold is recorded as cancelled', async () => {
    const button = holdButton('cancelled:aligned');
    const confirmCheck = vi.fn(() => false);

    await confirmDeploymentHold(button, vi.fn(), confirmCheck);

    expect(confirmCheck).toHaveBeenCalledWith(
      expect.stringContaining('취소로 기록하고 보류를 해제합니다')
    );
  });

  test('keeps the failure wording for any other unconfirmed deploy', async () => {
    const button = holdButton('supervisor_lost');
    const confirmCheck = vi.fn(() => false);

    await confirmDeploymentHold(button, vi.fn(), confirmCheck);

    expect(confirmCheck).toHaveBeenCalledWith(
      expect.stringContaining('실패로 기록하고 보류를 해제합니다')
    );
  });

  test('titles the cancelled hold button with the cancel record', () => {
    const button = holdButton('cancelled:alignment_unconfirmed');

    const title = button.getAttribute('title');

    expect(title).toContain('취소로 기록');
  });
});
