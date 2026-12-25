import { html, render } from 'lit-html';
import { describe, expect, test } from 'vitest';
import { buildLanes } from './lane-model.js';
import { miniRow } from './lanes.js';
import { pendingKey, prWaitRowsOf } from './pr-wait-row.js';

const WS_A = '/tmp/example/repo-a';

/**
 * One decorated queue snapshot of the repository under test.
 *
 * @param {Partial<Record<string, any>>} [patch]
 * @returns {Record<string, any>}
 */
function workspace(patch = {}) {
  return {
    root_dir: WS_A,
    name: 'repo-a',
    revision: 3,
    queue: [],
    serial_lanes: [],
    pr_wait: [],
    done: [],
    runnable: [],
    attempts: {},
    pr_observations: {},
    bead_titles: {},
    ...patch
  };
}

/**
 * @param {Partial<Record<string, any>>} [patch]
 * @returns {Record<string, any>}
 */
function state(patch = {}) {
  return {
    root_dir: WS_A,
    name: 'repo-a',
    auto_advance: false,
    auto_merge: false,
    slots: 1,
    revision: 3,
    issue_prefix: 'A',
    ...patch
  };
}

/**
 * Project the PR 대기 rows of one snapshot the way the Monitor tab does: a
 * `nonempty` lane model, the repository's group from `groups_by_root`.
 *
 * @param {Record<string, any>} queue
 * @param {{ isPending?: (kind: 'merge'|'cleanup'|'resolve'|'settle', root_dir: string, bead_id: string) => boolean }} [options]
 * @returns {any[]}
 */
function rowsOf(queue, options = {}) {
  const model = buildLanes([queue], [state()]);
  return prWaitRowsOf({
    root_dir: WS_A,
    queue,
    group: model.groups_by_root.get(WS_A) || null,
    model,
    isPending: options.isPending || (() => false),
    dependencyChipsOf: (item) => item.dependency_chips || null
  });
}

/**
 * The visible text of a row's status badge — a live badge is a template.
 *
 * @param {any} row
 * @returns {string}
 */
function badgeText(row) {
  const host = document.createElement('div');
  render(html`${row.badges}`, host);
  return (host.textContent || '').trim();
}

const FOREIGN_GATE = {
  enabled: false,
  tier: 'undecidable',
  gate_badge: '관측 오류',
  base_badge: '',
  reason: 'pr_repo_foreign'
};

/**
 * @param {Record<string, unknown>} entry
 * @returns {any}
 */
function foreignRow(entry) {
  return rowsOf(
    workspace({
      pr_wait: [{ bead_id: 'A-1', added_at: 1, external: true, ...entry }],
      pr_observations: { 'A-1': { pr: null, gate: FOREIGN_GATE } }
    })
  )[0];
}

const FOREIGN_ENTRY = {
  foreign: true,
  repo_slug: 'other/repo',
  pr_url: 'https://github.com/other/repo/pull/12',
  pr_number: 12
};

/**
 * A review-hold gate with the given reason.
 *
 * @param {string} reason
 * @param {string} [gate_badge]
 */
function reviewGate(reason, gate_badge = '') {
  return {
    pr: {
      number: 7,
      url: 'https://github.com/o/r/pull/7',
      state: 'OPEN',
      head_sha: 'h1'
    },
    ...(reason === 'review_receipt_undetermined'
      ? {}
      : { review_action: { pr_number: 7, head_sha: 'h1', reason } }),
    gate: {
      enabled: false,
      tier: 'review',
      gate_badge,
      base_badge: '최신',
      reason
    }
  };
}

const MERGED_GATE = {
  pr: { number: 7, url: 'https://github.com/o/r/pull/7' },
  gate: {
    enabled: false,
    tier: 'merged',
    gate_badge: '머지됨',
    base_badge: '머지됨',
    reason: null
  }
};

const GREEN_GATE = {
  pr: { number: 7, url: 'https://github.com/o/r/pull/7' },
  gate: {
    enabled: true,
    tier: 'eligible',
    gate_badge: '머지 가능',
    base_badge: '최신',
    reason: null
  }
};

describe('shared PR 대기 projection — 정리 멈춤 (UI-jw27 §3)', () => {
  const stopped = workspace({
    pr_wait: [{ bead_id: 'A-1', added_at: 1 }],
    cleanup_failed: {
      'A-1': { step: 'branch_cleanup', reason: 'boom', at: 42 }
    },
    pr_observations: { 'A-1': MERGED_GATE }
  });

  test('names the stopped-cleanup action 정리 재시도', () => {
    const [row] = rowsOf(stopped);

    expect(row.merge_label).toBe('정리 재시도');
  });

  test('names the external stopped-cleanup action 정리 재시도', () => {
    const [row] = rowsOf(
      workspace({
        pr_wait: [{ bead_id: 'A-1', added_at: 1, external: true }],
        cleanup_failed: {
          'A-1': { step: 'base_containment', reason: 'boom', at: 42 }
        },
        pr_observations: { 'A-1': MERGED_GATE }
      })
    );

    expect(row.merge_label).toBe('정리 재시도');
  });

  test('draws [세션에서 이어가기] right before the [정리 재시도] button', () => {
    const [row] = rowsOf(stopped);
    const host = document.createElement('div');

    render(miniRow(row), host);

    const names = Array.from(host.querySelectorAll('button')).map(
      (button) =>
        button.getAttribute('aria-label') || button.textContent?.trim()
    );
    expect(names.indexOf('정리 재시도')).toBeGreaterThan(0);
    expect(names[names.indexOf('정리 재시도') - 1]).toBe('세션에서 이어가기');
  });

  test('moves the resume step into the worker-continuation tooltip', () => {
    const [row] = rowsOf(stopped);

    expect(row.merge_title).toContain('단계부터 다시 돌립니다');
  });

  test('offers [세션에서 이어가기] on a stopped cleanup', () => {
    const [row] = rowsOf(stopped);

    expect(row.resolve_action).toBe(true);
  });

  test('anchors the session button before the stopped-cleanup primary button', () => {
    const [row] = rowsOf(stopped);

    expect(row.pair_anchor).toBe('merge');
  });

  test('locks [세션에서 이어가기] while that row of that repository waits', () => {
    const [row] = rowsOf(stopped, {
      isPending: (kind, root_dir, bead_id) =>
        kind === 'resolve' &&
        pendingKey(root_dir, bead_id) === pendingKey(WS_A, 'A-1')
    });

    expect(row.resolve_enabled).toBe(false);
  });

  test('draws the 정리 재시도 요청 중 window of a pending cleanup click', () => {
    const [row] = rowsOf(stopped, {
      isPending: (kind) => kind === 'cleanup'
    });

    expect(badgeText(row)).toBe('정리 재시도 요청 중');
  });

  test('locks manual cleanup retry while an automatic retry is scheduled', () => {
    const [row] = rowsOf(
      workspace({
        ...stopped,
        cleanup_failed: {
          'A-1': {
            step: 'branch_cleanup',
            reason: 'git_failed',
            retryable: true,
            next_retry_at: 2_000_000_000_000
          }
        }
      })
    );

    expect([badgeText(row), row.merge_enabled]).toEqual([
      '브랜치 정리 재시도 대기',
      false
    ]);
  });
});

describe('shared PR 대기 projection — 완료로 내리기 (UI-sdcc)', () => {
  const MERGE_SHA = 'c'.repeat(40);

  /**
   * @param {Record<string, unknown>} [entry]
   * @param {Record<string, unknown>|null} [stopped]
   */
  function settleRow(entry = {}, stopped = { step: 'deploy', reason: 'x' }) {
    return rowsOf(
      workspace({
        pr_wait: [
          { bead_id: 'A-1', added_at: 1, merge_sha: MERGE_SHA, ...entry }
        ],
        ...(stopped ? { cleanup_failed: { 'A-1': stopped } } : {}),
        pr_observations: { 'A-1': MERGED_GATE }
      })
    )[0];
  }

  test('offers [완료로 내리기] on a merged row whose cleanup stopped', () => {
    const row = settleRow();

    expect(row.settle_action).toEqual({ revision: 3, pending: false });
  });

  test('omits [완료로 내리기] when the row has no merge_sha', () => {
    const row = settleRow({ merge_sha: undefined });

    expect(row.settle_action).toBeUndefined();
  });

  test('omits [완료로 내리기] while cleanup has not stopped', () => {
    const row = settleRow({}, null);

    expect(row.settle_action).toBeUndefined();
  });

  test('omits [완료로 내리기] on an external row', () => {
    const row = settleRow({ external: true });

    expect(row.settle_action).toBeUndefined();
  });

  test('offers [완료로 내리기] on a merged row pinned to another repository', () => {
    const row = rowsOf(
      workspace({
        pr_wait: [{ bead_id: 'A-1', added_at: 1, merge_sha: MERGE_SHA }],
        cleanup_failed: { 'A-1': { step: 'base_containment', reason: 'x' } },
        pr_observations: {
          'A-1': {
            ...MERGED_GATE,
            foreign: {
              slug: 'acme/research-repo-template',
              repo_name: 'research-repo-template',
              base: 'main',
              path: '/targets/research-repo-template',
              handoff: null,
              base_sha: null,
              verify_declared: false
            }
          }
        }
      })
    )[0];

    expect([row.foreign_pinned, row.settle_action]).toEqual([
      true,
      { revision: 3, pending: false }
    ]);
  });

  test('locks [완료로 내리기] while its settle click waits', () => {
    const row = rowsOf(
      workspace({
        pr_wait: [{ bead_id: 'A-1', added_at: 1, merge_sha: MERGE_SHA }],
        cleanup_failed: { 'A-1': { step: 'deploy', reason: 'x' } },
        pr_observations: { 'A-1': MERGED_GATE }
      }),
      { isPending: (kind) => kind === 'settle' }
    )[0];

    expect(row.settle_action.pending).toBe(true);
  });

  test('draws the [완료로 내리기] button in the row foot', () => {
    const host = document.createElement('div');

    render(miniRow(settleRow()), host);

    const button = host.querySelector('button.worker-mini__settle');
    expect(button?.textContent?.trim()).toBe('완료로 내리기');
  });
});

describe('shared PR 대기 projection — 외부 저장소 PR (UI-kyky §6)', () => {
  test('carries the foreign PR reference the registry verified', () => {
    const row = foreignRow(FOREIGN_ENTRY);

    expect([row.pr_url, row.pr_number, row.foreign_repo]).toEqual([
      'https://github.com/other/repo/pull/12',
      12,
      'other/repo'
    ]);
  });

  test('says 외부 저장소 PR rather than an observation error', () => {
    const row = foreignRow(FOREIGN_ENTRY);

    expect(row.badges).toEqual(['외부 저장소 PR']);
  });

  test('never re-derives foreign from the repo slug alone', () => {
    const row = foreignRow({
      repo_slug: 'other/repo',
      pr_url: 'https://github.com/other/repo/pull/12',
      pr_number: 12
    });

    expect([row.foreign_repo, row.pr_url]).toEqual([undefined, '']);
  });

  test('prefers the observed PR of a same-repo external row', () => {
    const [row] = rowsOf(
      workspace({
        pr_wait: [{ bead_id: 'A-1', added_at: 1, external: true }],
        pr_observations: { 'A-1': GREEN_GATE }
      })
    );

    expect([row.pr_url, row.foreign_repo]).toEqual([
      'https://github.com/o/r/pull/7',
      undefined
    ]);
  });

  test('leaves merge and discard refused on a foreign row', () => {
    const row = foreignRow(FOREIGN_ENTRY);

    expect([row.merge_enabled, row.discard?.action ?? false]).toEqual([
      false,
      false
    ]);
  });
});

describe('shared PR 대기 projection — 리뷰 보류 (UI-qksl §4)', () => {
  test.each([
    ['review', '리뷰 필요', '머지'],
    ['previous_failure', 'main 변경으로 재검증 중', '머지'],
    ['merge_request', '머지 진행 중', '머지']
  ])(
    'keeps current PR verification visible alongside %s',
    (kind, label, button) => {
      const review = reviewGate('review_receipt_missing');
      const observation =
        kind === 'review'
          ? review
          : {
              pr: review.pr,
              gate: {
                ...review.gate,
                tier: 'verify',
                gate_badge: '검증 실패',
                reason: 'script_failed'
              }
            };
      const [row] = rowsOf(
        workspace({
          pr_wait: [{ bead_id: 'A-1', added_at: 1 }],
          pr_observations: {
            'A-1': {
              ...observation,
              pr: { ...observation.pr, base_ref: 'main' }
            }
          },
          pr_activity: {
            'A-1': {
              ...(kind === 'merge_request'
                ? { merge_progress: { step: 'merge_request' } }
                : {}),
              verification: {
                operation_id: 'op-1',
                pr_number: 7,
                head_sha: 'h1',
                target_base: 'main',
                base_sha: 'b1',
                repo_id: WS_A,
                reason: 'base_changed'
              }
            }
          },
          repo_operations: [
            {
              kind: 'verify',
              operation_id: 'op-1',
              repo_id: WS_A,
              target_base: 'main',
              effective_base_sha: 'b1',
              state: 'running',
              log_path: '/log/op-1'
            }
          ]
        })
      );

      expect([
        badgeText(row),
        row.merge_label,
        row.verify_step?.operation?.id
      ]).toEqual([label, button, 'op-1']);
    }
  );

  test('waits for an undetermined review verdict without offering review', () => {
    const [row] = rowsOf(
      workspace({
        pr_wait: [{ bead_id: 'A-1', added_at: 1 }],
        pr_observations: { 'A-1': reviewGate('review_receipt_undetermined') }
      })
    );

    expect([row.badges, row.alert, row.merge_label]).toEqual([
      ['PR 상태 확인 대기'],
      false,
      undefined
    ]);
  });

  test.each([
    ['h1', '리뷰 필요', '머지'],
    ['older-head', 'PR 상태 확인 대기', undefined]
  ])(
    'binds a review metadata wait on %s to the current head',
    (head_sha, label, button) => {
      const [row] = rowsOf(
        workspace({
          pr_wait: [{ bead_id: 'A-1', added_at: 1 }],
          pr_observations: { 'A-1': reviewGate('review_receipt_undetermined') },
          completion_status: {
            'A-1': {
              phase: 'waiting_metadata',
              head_sha,
              auto_resolution: {
                class: 'metadata_watch',
                origin_reason: 'review_receipt_missing'
              }
            }
          }
        })
      );

      expect([badgeText(row), row.merge_label]).toEqual([label, button]);
    }
  );

  test('still alerts on a stale review verdict', () => {
    const [row] = rowsOf(
      workspace({
        pr_wait: [{ bead_id: 'A-1', added_at: 1 }],
        pr_observations: {
          'A-1': reviewGate('review_receipt_stale', '리뷰 확인 필요')
        }
      })
    );

    expect(row.alert).toBe(true);
  });

  test('labels the review-hold button 머지', () => {
    const [row] = rowsOf(
      workspace({
        pr_wait: [{ bead_id: 'A-1', added_at: 1 }],
        pr_observations: { 'A-1': reviewGate('review_receipt_missing') }
      })
    );

    expect(row.merge_label).toBe('머지');
  });

  test.each([
    { origin: 'auto', label: '자동 리뷰 중' },
    { origin: 'click', label: '리뷰 중' }
  ])(
    'shows the active $origin review on a metadata-waiting root',
    ({ origin, label }) => {
      const [row] = rowsOf(
        workspace({
          pr_wait: [{ bead_id: 'A-1', added_at: 1 }],
          pr_observations: { 'A-1': reviewGate('review_receipt_missing') },
          completion_status: {
            'A-1': {
              phase: 'waiting_metadata',
              auto_resolution: {
                class: 'metadata_watch',
                origin_reason: 'review_receipt_missing'
              }
            }
          },
          attempts: {
            r1: {
              attempt_id: 'r1',
              bead_id: 'A-1',
              status: 'running',
              started_at: 50,
              kind: 'review_session',
              origin
            }
          }
        })
      );

      expect(badgeText(row)).toBe(label);
    }
  );

  test('shows the self review slot wait before the PR observation arrives', () => {
    const [row] = rowsOf(
      workspace({
        pr_wait: [{ bead_id: 'A-1', added_at: 1 }],
        merge_queue: [
          {
            bead_id: 'A-1',
            authority: { source: 'auto' },
            hold: { reason: 'review_receipt_stale', auto_review_wait: 'slot' }
          }
        ],
        completion_status: {
          'A-1': {
            phase: 'waiting_metadata',
            auto_resolution: {
              class: 'metadata_watch',
              origin_reason: 'review_receipt_stale'
            }
          }
        }
      })
    );

    expect(badgeText(row)).toBe('자동 리뷰 차례 대기');
  });

  test('shows an exhausted automatic self review with its exit reason', () => {
    const [row] = rowsOf(
      workspace({
        pr_wait: [{ bead_id: 'A-1', added_at: 1 }],
        pr_observations: { 'A-1': reviewGate('review_receipt_invalid') },
        merge_queue: [
          {
            bead_id: 'A-1',
            authority: { source: 'auto' },
            hold: { reason: 'review_receipt_invalid', head_sha: 'h1' },
            review_dispatch: {
              head_sha: 'h1',
              attempt_id: 'r1',
              state: 'exhausted'
            }
          }
        ],
        attempts: {
          r1: {
            attempt_id: 'r1',
            bead_id: 'A-1',
            status: 'failed',
            started_at: 50,
            finished_at: 60,
            kind: 'review_session',
            origin: 'auto',
            cause: 'receipt_not_current'
          }
        }
      })
    );

    expect(badgeText(row)).toBe(
      '리뷰 필요 · 자동 리뷰 소진 · 리뷰 후에도 영수증이 최종 head에 유효하지 않음'
    );
  });

  test.each([
    ['review_receipt_missing', '리뷰 필요'],
    ['spec_id_missing', '이슈 기록 수정 대기'],
    ['receipt_unbacked:impl_review', '실행 기록 수정 대기']
  ])('labels metadata wait for %s', (origin_reason, label) => {
    const [row] = rowsOf(
      workspace({
        pr_wait: [{ bead_id: 'A-1', added_at: 1 }],
        completion_status: {
          'A-1': {
            phase: 'waiting_metadata',
            auto_resolution: { class: 'metadata_watch', origin_reason }
          }
        }
      })
    );

    expect(badgeText(row)).toBe(label);
  });

  test.each([
    ['spec_id_missing', '이슈 기록 수정 대기'],
    ['receipt_unbacked:impl_review', '실행 기록 수정 대기']
  ])(
    'labels a review wait that moved on to %s by its latest verdict',
    (last_error, label) => {
      const [row] = rowsOf(
        workspace({
          pr_wait: [{ bead_id: 'A-1', added_at: 1 }],
          completion_status: {
            'A-1': {
              phase: 'waiting_metadata',
              auto_resolution: {
                class: 'metadata_watch',
                origin_reason: 'review_receipt_missing',
                last_error
              }
            }
          }
        })
      );

      expect(badgeText(row)).toBe(label);
    }
  );

  test.each([
    { auto_merge: true, head_sha: 'h1', cancelled: true },
    { auto_merge: false, head_sha: 'h1', cancelled: true },
    { auto_merge: true, head_sha: 'h2', cancelled: false }
  ])(
    'explains cancellation only on its recorded head (auto_merge=$auto_merge, head=$head_sha)',
    ({ auto_merge, head_sha, cancelled }) => {
      const gate = reviewGate('review_receipt_missing');
      const [row] = rowsOf(
        workspace({
          auto_merge,
          pr_wait: [{ bead_id: 'A-1', added_at: 1 }],
          pr_observations: {
            'A-1': {
              ...gate,
              pr: { ...gate.pr, head_sha },
              review_action: { ...gate.review_action, head_sha }
            }
          },
          auto_merge_skips: {
            'A-1': { head_sha: 'h1', reason: 'review_hold_cancelled', at: 1 }
          }
        })
      );

      expect([
        badgeText(row),
        row.completion_title ===
          '취소한 커밋이라 자동 리뷰를 다시 띄우지 않습니다'
      ]).toEqual(['리뷰 필요', cancelled]);
    }
  );

  test('keeps a mergeable badge when a cancelled head later passes the gate', () => {
    const [row] = rowsOf(
      workspace({
        auto_merge: false,
        pr_wait: [{ bead_id: 'A-1', added_at: 1 }],
        pr_observations: {
          'A-1': { ...GREEN_GATE, pr: { ...GREEN_GATE.pr, head_sha: 'h1' } }
        },
        auto_merge_skips: {
          'A-1': { head_sha: 'h1', reason: 'review_hold_cancelled', at: 1 }
        }
      })
    );

    expect(badgeText(row)).toBe('머지할 수 있음');
  });
});

describe('shared PR 대기 projection — 머지 전 검증 실패 (UI-6i6ws)', () => {
  const VERIFY_FAILED = {
    pr: {
      number: 7,
      url: 'https://github.com/o/r/pull/7',
      state: 'OPEN',
      base_ref: 'main',
      head_sha: 'a'.repeat(40)
    },
    gate: {
      enabled: false,
      tier: 'verify',
      gate_badge: '검증 실패',
      base_badge: '최신',
      reason: 'script_failed'
    }
  };

  /** @param {boolean} external */
  function failedRow(external) {
    const [row] = rowsOf(
      workspace({
        pr_wait: [{ bead_id: 'A-1', added_at: 1, external }],
        pr_observations: { 'A-1': VERIFY_FAILED }
      })
    );
    return row;
  }

  test.each([false, true])(
    'enables 머지 on a failed verify row (external %s)',
    (external) => {
      const row = failedRow(external);

      expect([row.merge_enabled, row.merge_label]).toEqual([true, '머지']);
    }
  );

  test('describes direct merge after a failed check', () => {
    const row = failedRow(false);

    expect(row.merge_title).toContain('리뷰·머지 전 검증 없이 바로 병합');
  });

  test('allows a direct click for a pinned foreign PR', () => {
    const [row] = rowsOf(
      workspace({
        pr_wait: [{ bead_id: 'A-1', added_at: 1 }],
        pr_observations: {
          'A-1': {
            ...VERIFY_FAILED,
            foreign: {
              slug: 'acme/research-repo-template',
              repo_name: 'research-repo-template',
              base: 'main',
              path: '/targets/research-repo-template',
              handoff: null
            }
          }
        }
      })
    );

    expect([row.merge_enabled, row.merge_label]).toEqual([
      true,
      '머지 ↗ research-repo-template'
    ]);
  });

  test.each([
    ['repo_operation_cancelled', '검증 취소됨'],
    ['seat_wait_expired', '자원 대기 만료 · 실행 안 됨'],
    ['script_materialize_failed', '검증 실행 실패 · 환경 확인']
  ])('shows the cause of %s alongside the review fact', (reason, label) => {
    const input = workspace({
      pr_wait: [{ bead_id: 'A-1', added_at: 1 }],
      pr_observations: {
        'A-1': {
          ...VERIFY_FAILED,
          implementation_review: 'missing',
          gate: { ...VERIFY_FAILED.gate, reason }
        }
      }
    });

    const [row] = rowsOf(input);

    expect(badgeText(row)).toBe(label);
    expect(row.reason).toContain('구현 리뷰 없음');
    expect(row.merge_enabled).toBe(true);
  });

  test.each([
    ['base_behind', 'base 갱신 후 머지'],
    ['conflict', '충돌 해소 후 머지']
  ])('limits a GitHub %s rejection to its head', (state, label) => {
    const pr = VERIFY_FAILED.pr;
    const input = workspace({
      pr_wait: [{ bead_id: 'A-1', added_at: 1 }],
      pr_observations: { 'A-1': VERIFY_FAILED },
      direct_merges: {
        'A-1': {
          state,
          head_sha: pr.head_sha,
          target_base: pr.base_ref,
          pr_url: pr.url
        }
      }
    });

    const [same] = rowsOf(input);
    const [moved] = rowsOf({
      ...input,
      pr_observations: {
        'A-1': { ...VERIFY_FAILED, pr: { ...pr, head_sha: 'b'.repeat(40) } }
      }
    });

    expect(same.merge_label).toBe(label);
    expect(moved.merge_label).toBe('머지');
  });

  const direct = {
    bead_id: 'A-1',
    pr_number: VERIFY_FAILED.pr.number,
    pr_url: VERIFY_FAILED.pr.url,
    target_base: VERIFY_FAILED.pr.base_ref,
    head_sha: VERIFY_FAILED.pr.head_sha
  };

  test.each([
    [null, '머지 대기 #1'],
    ['A-1', '머지 진행 중']
  ])(
    'shows direct merge progress over a past verify failure (active %s)',
    (active, label) => {
      const queue = workspace({
        pr_wait: [{ bead_id: 'A-1', added_at: 1 }],
        pr_observations: { 'A-1': VERIFY_FAILED },
        merge_queue: [
          { bead_id: 'A-1', authority: { source: 'manual', direct } }
        ],
        merge_queue_state: { active, failures: {} }
      });

      const [row] = rowsOf(queue);

      expect([badgeText(row), row.alert]).toEqual([label, false]);
    }
  );

  test('shows direct merge progress through a bypassed shared review hold', () => {
    const queue = workspace({
      pr_wait: [{ bead_id: 'A-1', added_at: 1 }],
      pr_observations: {
        'A-1': {
          pr: VERIFY_FAILED.pr,
          gate: {
            tier: 'review',
            reason: 'shared_spec_changed',
            enabled: false
          }
        }
      },
      merge_queue: [
        { bead_id: 'A-1', authority: { source: 'manual', direct } }
      ],
      pr_activity: { 'A-1': { merge_progress: { step: 'merge_request' } } }
    });

    const [row] = rowsOf(queue);

    expect(badgeText(row)).toBe('머지 진행 중');
  });

  test('shows direct merge progress during confirmation even with the old verify verdict', () => {
    const queue = workspace({
      pr_wait: [{ bead_id: 'A-1', added_at: 1 }],
      pr_observations: { 'A-1': VERIFY_FAILED },
      pr_activity: { 'A-1': { stage: 'merge_confirmation' } }
    });

    const [row] = rowsOf(queue);

    expect([badgeText(row), row.reason, row.alert]).toEqual([
      '머지 진행 중',
      'GitHub 머지 확인 대기',
      false
    ]);
  });

  test.each([
    { head_sha: 'b'.repeat(40) },
    { base_ref: 'release' },
    { url: 'https://github.com/o/r/pull/8', number: 8 }
  ])(
    'limits confirmed direct merge progress to the original PR target (%j)',
    (changed) => {
      const queue = workspace({
        pr_wait: [{ bead_id: 'A-1', added_at: 1 }],
        pr_observations: { 'A-1': VERIFY_FAILED },
        direct_merges: {
          'A-1': {
            ...direct,
            state: 'merged',
            merge_sha: 'c'.repeat(40),
            request_id: 'm1'
          }
        }
      });

      const [original] = rowsOf(queue);
      const [other] = rowsOf({
        ...queue,
        pr_observations: {
          'A-1': { ...VERIFY_FAILED, pr: { ...VERIFY_FAILED.pr, ...changed } }
        }
      });

      expect([badgeText(original), badgeText(other)]).toEqual([
        '머지됨',
        '검증 실패 · 수정 대기'
      ]);
    }
  );

  test('allows a direct click alongside cancel on a queued failed verify', () => {
    const [row] = rowsOf(
      workspace({
        pr_wait: [{ bead_id: 'A-1', added_at: 1 }],
        pr_observations: { 'A-1': VERIFY_FAILED },
        merge_queue: [
          {
            bead_id: 'A-1',
            authority: {
              id: 'm1',
              source: 'manual',
              granted_at: 2,
              requested_head_sha: 'a'.repeat(40),
              target_base: 'main'
            }
          }
        ]
      })
    );

    expect([row.merge_action, row.cancel_action]).toEqual([true, true]);
  });
});

describe('shared PR 대기 projection — base 실패 후속 대기 (UI-ty6k §4.3)', () => {
  const VERIFY_FAILED_GATE = {
    pr: { number: 7, url: 'https://github.com/o/r/pull/7' },
    gate: {
      enabled: false,
      tier: 'verify',
      gate_badge: '검증 실패',
      base_badge: '최신',
      reason: 'script_failed'
    }
  };

  test('keeps the verified failure visible over the separate base-only run', () => {
    const base_sha = 'b'.repeat(40);
    const [row] = rowsOf(
      workspace({
        pr_wait: [{ bead_id: 'A-1', added_at: 1 }],
        pr_observations: { 'A-1': VERIFY_FAILED_GATE },
        completion_status: {
          'A-1': {
            phase: 'holding',
            hold: { reason: 'script_failed' },
            hold_wait_verifying: true,
            followup_wait: {
              stage: 'base_verifying',
              base_sha,
              operation_id: 'base-op'
            }
          }
        },
        repo_operations: [
          {
            kind: 'verify',
            target: 'base_only',
            operation_id: 'base-op',
            state: 'running',
            effective_base_sha: base_sha,
            target_sha: base_sha,
            subjects: [{ bead_id: 'A-1', merged_sha: base_sha }]
          }
        ]
      })
    );

    expect([badgeText(row), row.verify_step?.operation?.id]).toEqual([
      '검증 실패 · 수정 대기',
      'base-op'
    ]);
  });

  /**
   * @param {Record<string, unknown>} [wait]
   * @param {Record<string, unknown>} [status]
   */
  function waitingRow(wait = {}, status = {}) {
    return rowsOf(
      workspace({
        pr_wait: [{ bead_id: 'A-1', added_at: 1 }],
        pr_observations: { 'A-1': VERIFY_FAILED_GATE },
        completion_status: {
          'A-1': {
            root_bead_id: 'A-1',
            phase: 'waiting_followup',
            subject_role: 'root',
            subject_bead_id: 'A-1',
            head_sha: 'a'.repeat(40),
            base_sha: 'b'.repeat(40),
            merged_sha: null,
            active_attempt_id: null,
            terminal_reason: null,
            hold: null,
            auto_resolution: {
              class: 'base_red_followup',
              origin_reason: 'script_failed',
              attempts: 0,
              attempt_cap: 3,
              next_at: null,
              last_error: null
            },
            followup_wait: {
              stage: 'waiting',
              links: ['A-9'],
              head_sha: 'a'.repeat(40),
              base_sha: 'b'.repeat(40),
              at: 1,
              deadline_at: 2,
              ...wait
            },
            ...status
          }
        }
      })
    )[0];
  }

  test('wears the follow-up wait badge in the information tone', () => {
    const row = waitingRow();

    expect([badgeText(row), row.alert]).toEqual(['후속 수정 반영 대기', false]);
  });

  test('explains the confirmed failure and conditional recheck before the deadline', () => {
    const host = document.createElement('div');
    const row = waitingRow({
      deadline_at: new Date(2026, 11, 19, 15, 30).getTime()
    });

    render(miniRow(row), host);

    expect(host.textContent).toMatch(
      /이 PR 없이도 대상 브랜치.*실패.*후속 A-9.*모두 닫히고.*바뀌면.*자동.*재검증.*그대로.*기한.*보류.*최대 대기.*2026-12-19 15:30/s
    );
    expect(host.textContent).not.toContain('script_failed');
    expect(row.completion_title).toContain('script_failed');
  });

  test('keeps a requested base check distinct from a confirmed failure', () => {
    const host = document.createElement('div');
    const row = waitingRow({ stage: 'base_verifying', deadline_at: null });

    render(miniRow(row), host);

    expect(badgeText(row)).toBe('대상 브랜치 검증 대기');
    expect(host.textContent).toContain('이 PR을 제외하고');
    expect(host.textContent).not.toMatch(
      /없이도|자동으로 재검증|최대 대기|검증 중/
    );
  });

  test('leaves the 머지 button clickable on a waiting row', () => {
    const row = waitingRow();

    expect([row.merge_action, row.merge_label, row.merge_enabled]).toEqual([
      true,
      '머지',
      true
    ]);
  });

  test('keeps an unconfirmed follow-up click from opening the original PR issue', () => {
    const host = document.createElement('div');
    render(miniRow(waitingRow()), host);
    const chip = host.querySelector('.worker-dep');
    const click = new MouseEvent('click', { bubbles: true });
    let opened = false;
    host.addEventListener('click', () => {
      opened = true;
    });

    chip?.dispatchEvent(click);

    expect(chip?.tagName).toBe('SPAN');
    expect(opened).toBe(false);
  });

  test('offers no session continuation on a waiting row', () => {
    const row = waitingRow();

    expect(row.failure_material.completion_phase).toBeNull();
  });

  test('offers no session continuation while a hold-entered wait verifies the base', () => {
    const row = waitingRow(
      {},
      {
        phase: 'holding',
        hold_wait_verifying: true,
        followup_wait: null
      }
    );

    expect(row.failure_material.completion_phase).toBeNull();
  });

  test('offers the hold conversation on a plain verify hold', () => {
    const row = waitingRow({}, { phase: 'holding', followup_wait: null });

    expect(row.failure_material.completion_phase).toBe('holding');
  });
});

describe('shared PR 대기 projection — 회계 잔여 칩 (UI-h6t1 §4.2)', () => {
  /**
   * @param {string[]} badge_codes
   */
  function receiptRow(badge_codes) {
    return rowsOf(
      workspace({
        pr_wait: [{ bead_id: 'A-1', added_at: 1 }],
        pr_observations: {
          'A-1': {
            pr: { number: 7, url: 'https://github.com/o/r/pull/7' },
            receipt_check: {
              ok: badge_codes.length === 0,
              probe_error: false,
              codes: badge_codes,
              blocking_codes: [],
              badge_codes
            }
          }
        }
      })
    )[0];
  }

  test('carries the receipt badge codes', () => {
    const row = receiptRow(['absent']);

    expect(row.receipt_badge).toEqual({ codes: ['absent'] });
  });

  test('omits the receipt badge field for an empty code list', () => {
    const row = receiptRow([]);

    expect('receipt_badge' in row).toBe(false);
  });

  test('omits the receipt badge field without an observation', () => {
    const [row] = rowsOf(
      workspace({
        pr_wait: [{ bead_id: 'A-1', added_at: 1 }],
        pr_observations: {
          'A-1': { pr: { number: 7, url: 'https://github.com/o/r/pull/7' } }
        }
      })
    );

    expect('receipt_badge' in row).toBe(false);
  });
});

describe('shared PR 대기 projection — 머지 재료 (UI-f2sy §4)', () => {
  const queued = workspace({
    pr_wait: [{ bead_id: 'A-1', added_at: 1 }],
    pr_observations: { 'A-1': GREEN_GATE },
    merge_queue: [{ bead_id: 'A-1', authority: { source: 'manual' } }]
  });

  test('reads the merge queue position of a repository with only PR 대기', () => {
    const [row] = rowsOf(queued);

    expect(row.badges).toEqual(['머지 대기 #1']);
  });

  test('uses the server retry decision for an existing conflict seat', () => {
    for (const allowed of [true, false]) {
      const input = {
        ...queued,
        pr_observations: {
          'A-1': {
            ...GREEN_GATE,
            gate: {
              enabled: false,
              base_badge: '충돌',
              reason: 'merge_conflicting'
            },
            resolution_status: {
              state: 'retry_wait',
              live: false,
              history: 3,
              next_at: 1797384731000,
              allowed,
              reason: allowed ? '재시도 대기' : '세션 사용 중'
            }
          }
        }
      };

      const [row] = rowsOf(input);

      expect(row.merge_action).toBe(true);
      expect(row.merge_label).toBe('충돌 해소 후 머지');
      expect(row.merge_enabled).toBe(allowed);
      expect(row.live_badge).toBeNull();
      expect(row.merge_title).toContain(
        allowed ? '재시도 대기' : '세션 사용 중'
      );
      expect(badgeText(row)).toMatch(/\d\d:\d\d/);
      expect(rowsOf(input, { isPending: () => true })[0].merge_enabled).toBe(
        false
      );
    }
  });

  test('keeps the queue position through repeated checks and shows a confirmed conflict immediately', () => {
    const conflict = {
      ...GREEN_GATE,
      gate: {
        enabled: false,
        tier: 'mergeability',
        base_badge: '충돌',
        reason: 'merge_conflicting'
      }
    };
    const stages = [
      'mergeability',
      null,
      'mergeability',
      'review_receipt',
      'execution_receipt',
      'candidate_recheck'
    ];

    const checks = stages.map((stage) => {
      const [row] = rowsOf({
        ...queued,
        pr_activity: { 'A-1': { stage } }
      });
      const now = row.merge_track?.steps[row.merge_track.current];
      return [
        badgeText(row),
        row.reason,
        `${now?.label} · ${now?.state}`,
        row.cancel_enabled
      ];
    });
    const [blocked] = rowsOf({
      ...queued,
      pr_observations: { 'A-1': conflict },
      pr_activity: { 'A-1': { stage: 'mergeability' } }
    });

    expect(checks).toEqual([
      ['머지 대기 #1', '', '충돌 확인 · running', true],
      ['머지 대기 #1', '', '실행 기록 · pending', true],
      ['머지 대기 #1', '', '충돌 확인 · running', true],
      ['머지 대기 #1', '', '리뷰 기록 · running', true],
      ['머지 대기 #1', '', '실행 기록 · running', true],
      ['머지 대기 #1', '', '최종 확인 · running', true]
    ]);
    expect([badgeText(blocked), blocked.alert]).toEqual([
      '충돌 해결 필요',
      true
    ]);
  });

  test('places the record re-read before merge on the final step', () => {
    const [row] = rowsOf({
      ...queued,
      pr_activity: {
        'A-1': { stage: 'review_receipt', stage_context: 'final' }
      }
    });

    const now = row.merge_track?.steps[row.merge_track.current];

    expect([row.merge_track?.current, now?.state]).toEqual([4, 'running']);
  });

  test('draws no six-step track on a row that is not queued', () => {
    const [row] = rowsOf({
      ...queued,
      merge_queue: [],
      pr_activity: { 'A-1': { stage: 'review_receipt' } }
    });

    expect(row.merge_track).toBeUndefined();
  });

  test('offers [취소] instead of [머지] on a queued row', () => {
    const [row] = rowsOf(queued);

    expect([row.merge_action, row.cancel_action]).toEqual([false, true]);
  });

  test('names an automatic merge exclusion and puts its cause in the detail', () => {
    const [row] = rowsOf(
      workspace({
        auto_merge: true,
        pr_wait: [{ bead_id: 'A-1', added_at: 1 }],
        pr_observations: {
          'A-1': { ...GREEN_GATE, pr: { ...GREEN_GATE.pr, head_sha: 'h1' } }
        },
        auto_merge_skips: { 'A-1': { head_sha: 'h1', reason: 'merge_error' } }
      })
    );

    expect(row.badges).toEqual(['자동 머지 제외']);
    expect(row.reason).toContain('머지 오류');
  });

  test('draws the 머지 대기열 등록 중 window of a pending merge click', () => {
    const [row] = rowsOf(
      workspace({
        pr_wait: [{ bead_id: 'A-1', added_at: 1 }],
        pr_observations: { 'A-1': GREEN_GATE }
      }),
      { isPending: (kind) => kind === 'merge' }
    );

    expect(badgeText(row)).toBe('머지 대기열 등록 중');
  });

  test.each([
    [null, '머지 큐에 넣는 중 — 서버 응답을 기다립니다'],
    ['candidate_recheck', '머지 직전 변경 확인 중']
  ])('locks a pending retry alongside the server stage %s', (stage, detail) => {
    const [row] = rowsOf(
      workspace({
        pr_wait: [{ bead_id: 'A-1', added_at: 1 }],
        pr_observations: {
          'A-1': {
            ...GREEN_GATE,
            pr: {
              ...GREEN_GATE.pr,
              state: 'OPEN',
              head_sha: 'h1',
              base_ref: 'main'
            },
            gate: {
              ...GREEN_GATE.gate,
              enabled: false,
              tier: 'verify',
              gate_badge: '검증 실패',
              reason: 'script_failed'
            }
          }
        },
        pr_activity: {
          'A-1': {
            ...(stage ? { stage } : {}),
            verification: {
              operation_id: 'failed',
              pr_number: 7,
              head_sha: 'h1',
              repo_id: WS_A,
              target_base: 'main',
              base_sha: 'b1',
              reason: 'initial'
            }
          }
        },
        repo_operations: [
          {
            operation_id: 'failed',
            repo_id: WS_A,
            kind: 'verify',
            state: 'failed',
            target_base: 'main',
            effective_base_sha: 'b1'
          }
        ]
      }),
      { isPending: (kind) => kind === 'merge' }
    );

    expect([
      badgeText(row),
      row.reason,
      row.merge_enabled,
      row.verify_step?.operation?.id
    ]).toEqual(['머지 대기열 등록 중', detail, false, 'failed']);
  });

  test('explains why cancellation is locked during completion without a status label', () => {
    const [row] = rowsOf(
      workspace({
        ...queued,
        completion_status: { 'A-1': { phase: 'gating' } }
      })
    );

    expect([row.cancel_enabled, row.cancel_title]).toEqual([
      false,
      '중단하려면 상단 자동 머지 중단을 사용하세요'
    ]);
  });

  test.each([
    [null, false],
    ['pending', true],
    ['running', true]
  ])(
    'matches the queue shelving lock with review session %s',
    (status, enabled) => {
      const [row] = rowsOf(
        workspace({
          ...queued,
          merge_queue_state: { active: 'A-1', failures: {} },
          attempts: status
            ? {
                r1: {
                  attempt_id: 'r1',
                  bead_id: 'A-1',
                  status,
                  kind: 'review_session'
                }
              }
            : {}
        })
      );

      expect([row.shelve_action, row.shelve_enabled]).toEqual([
        'shelve',
        enabled
      ]);
    }
  );

  test.each([
    ['merge_request', '머지 진행 중', GREEN_GATE],
    ['merge_confirmation', '머지 진행 중', GREEN_GATE],
    ['branch_cleanup', '머지됨', MERGED_GATE]
  ])(
    'prioritizes the confirmed %s over a previously recorded receipt warning',
    (step, label, observation) => {
      const [row] = rowsOf(
        workspace({
          pr_wait: [{ bead_id: 'A-1', added_at: 1 }],
          pr_observations: {
            'A-1': {
              ...observation,
              receipt_check: {
                ok: false,
                probe_error: false,
                blocking_codes: ['unit_plan_mismatch']
              }
            }
          },
          pr_activity: { 'A-1': { merge_progress: { step } } }
        })
      );

      expect(badgeText(row)).toBe(label);
    }
  );

  test('keeps the merge in progress when GitHub confirmation moves to a poll', () => {
    const [row] = rowsOf({
      ...queued,
      pr_activity: { 'A-1': { stage: 'merge_confirmation' } }
    });

    expect([badgeText(row), row.reason]).toEqual([
      '머지 진행 중',
      'GitHub 머지 확인 대기'
    ]);
  });

  test('keeps a confirmed merge through cleanup gaps and drops it for another PR', () => {
    const merge_sha = 'a'.repeat(40);
    const entry = { bead_id: 'A-1', added_at: 1, merge_sha };
    const completion_status = {
      'A-1': {
        phase: 'cleaning',
        subject_bead_id: 'A-1',
        head_sha: 'b'.repeat(40),
        merged_sha: merge_sha
      }
    };
    const snapshots = [
      { pr_observations: { 'A-1': MERGED_GATE } },
      {
        pr_observations: { 'A-1': MERGED_GATE },
        pr_activity: { 'A-1': { queueing: 'merge' } }
      },
      {
        pr_observations: { 'A-1': MERGED_GATE },
        pr_activity: {
          'A-1': { merge_progress: { step: 'merge_confirmation' } }
        }
      },
      {
        pr_wait: [{ ...entry, cleanup_cursor: 'base_containment' }],
        pr_activity: { 'A-1': { merge_progress: { step: 'base_containment' } } }
      },
      {
        pr_wait: [{ ...entry, cleanup_cursor: 'repo_operations' }],
        pr_observations: {},
        pr_activity: { 'A-1': { activity: 'checking' } }
      },
      {
        completion_status,
        pr_activity: { 'A-1': { stage: 'mergeability' } }
      },
      {
        completion_status,
        pr_observations: {
          'A-1': {
            ...GREEN_GATE,
            pr: {
              number: 8,
              url: 'https://github.com/o/r/pull/8',
              head_sha: 'c'.repeat(40),
              state: 'OPEN'
            }
          }
        }
      }
    ];

    const states = snapshots.map((snapshot) => {
      const [row] = rowsOf({ ...queued, ...snapshot });
      return [badgeText(row), row.merge_step?.label || row.reason];
    });

    expect(states).toEqual([
      ['머지됨', ''],
      ['머지됨', ''],
      ['머지됨', ''],
      ['머지됨', '대상 브랜치 반영 확인 중'],
      ['머지됨', 'PR 상태 확인 중'],
      ['머지됨', '충돌 여부 확인 중'],
      ['머지 대기 #1', '']
    ]);
  });

  test('surfaces a failed GitHub check while the queue rechecks the same PR', () => {
    const observation = {
      error: 'gh_failed',
      failure_class: 'auth',
      gate: { tier: 'undecidable', reason: 'gh_failed' }
    };

    const [row] = rowsOf({
      ...queued,
      pr_observations: { 'A-1': observation },
      pr_activity: { 'A-1': { stage: 'mergeability' } }
    });

    expect([badgeText(row), row.reason, row.alert]).toEqual([
      'GitHub 확인 실패',
      '인증 · gh_failed',
      true
    ]);
  });

  test('shows a failure or request for help even when confirmation is still visible', () => {
    const pending = {
      ...queued,
      pr_activity: { 'A-1': { merge_progress: { step: 'merge_confirmation' } } }
    };

    const [failed] = rowsOf({
      ...pending,
      merge_queue_state: {
        active: null,
        failures: { 'A-1': 'verify_candidate_moved' }
      }
    });
    const [held] = rowsOf({
      ...pending,
      completion_status: { 'A-1': { phase: 'needs_human' } }
    });

    expect([
      badgeText(failed),
      failed.alert,
      badgeText(held),
      held.alert
    ]).toEqual(['변경이 계속돼 머지 보류', true, '조치 필요', true]);
  });

  test('replaces live deployment with its failure while the poller rechecks the PR', () => {
    const merge_sha = 'a'.repeat(40);
    const snapshot = {
      ...queued,
      pr_wait: [
        { bead_id: 'A-1', merge_sha, cleanup_cursor: 'repo_operations' }
      ],
      pr_observations: { 'A-1': MERGED_GATE },
      pr_activity: { 'A-1': { stage: 'mergeability' } }
    };

    const states = ['running', 'failed'].map((state) => {
      const [row] = rowsOf({
        ...snapshot,
        repo_operations: [
          {
            operation_id: 'deploy',
            kind: 'deploy',
            state,
            subjects: [{ bead_id: 'A-1', merged_sha: merge_sha }]
          }
        ]
      });
      const host = document.createElement('div');
      render(miniRow(row), host);
      return [
        badgeText(row),
        host.querySelector('.merge-step')?.textContent?.trim(),
        row.alert
      ];
    });

    expect(states).toEqual([
      ['배포 중', '배포 단계 4/6', false],
      ['배포 실패', '배포 단계 4/6', true]
    ]);
  });

  test('asks the in-flight sets with the row repository and bead', () => {
    /** @type {string[]} */
    const asked = [];

    rowsOf(
      workspace({
        pr_wait: [{ bead_id: 'A-1', added_at: 1 }],
        pr_observations: { 'A-1': GREEN_GATE }
      }),
      {
        isPending: (kind, root_dir, bead_id) => {
          asked.push(`${kind}:${pendingKey(root_dir, bead_id)}`);
          return false;
        }
      }
    );

    expect(asked).toEqual([
      `merge:${pendingKey(WS_A, 'A-1')}`,
      `cleanup:${pendingKey(WS_A, 'A-1')}`,
      `resolve:${pendingKey(WS_A, 'A-1')}`
    ]);
  });
});

describe('shared PR 대기 projection — 폐기 실패 짝 (UI-18a5 §3.4)', () => {
  const taken_over = workspace({
    pr_wait: [{ bead_id: 'A-1', added_at: 1 }],
    pr_observations: { 'A-1': GREEN_GATE },
    discard_operations: {
      op1: {
        operation_id: 'op1',
        bead_id: 'A-1',
        phase: 'closing_pr',
        last_error: 'pr_close_failed',
        requested_at: 5
      }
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
        conversation: {
          result: { kind: 'takeover', line: '인수 · 내가 끝낸다', at: 2 },
          handoff: null
        }
      }
    }
  });

  test('draws no discard retry on a row the conversation took over', () => {
    const [row] = rowsOf(taken_over);
    const host = document.createElement('div');

    render(miniRow(row), host);

    const labels = Array.from(host.querySelectorAll('button')).map((button) =>
      button.textContent?.trim()
    );
    expect(labels).not.toContain('워커로 이어가기');
  });
});

describe('pinned foreign PR rows (UI-k467 §3.8)', () => {
  const TARGET = {
    slug: 'acme/research-repo-template',
    repo_name: 'research-repo-template',
    base: 'main',
    path: '/targets/research-repo-template',
    handoff: null,
    base_sha: 'f'.repeat(40),
    verify_declared: false
  };
  const ELIGIBLE = {
    enabled: true,
    tier: 'eligible',
    gate_badge: '머지 가능',
    base_badge: '최신',
    reason: null
  };

  /**
   * A Worker-delivered pinned row with an observation of its target.
   *
   * @param {Record<string, any>} [obs]
   * @returns {any}
   */
  function pinnedRow(obs = {}) {
    return rowsOf(
      workspace({
        pr_wait: [{ bead_id: 'A-1', added_at: 1 }],
        pr_observations: {
          'A-1': {
            pr: {
              number: 4,
              url: 'https://github.com/acme/research-repo-template/pull/4'
            },
            foreign: TARGET,
            gate: ELIGIBLE,
            ...obs
          }
        }
      })
    )[0];
  }

  /**
   * @param {string} cause
   * @returns {any}
   */
  function handoffRow(cause) {
    return pinnedRow({
      error: `foreign_handoff:${cause}`,
      foreign: { ...TARGET, handoff: cause },
      gate: {
        enabled: false,
        tier: 'undecidable',
        gate_badge: '관측 오류',
        base_badge: '',
        reason: `foreign_handoff:${cause}`
      }
    });
  }

  test('labels the merge button with the target repository name', () => {
    const row = pinnedRow();

    expect(row.merge_label).toBe('머지 ↗ research-repo-template');
  });

  test('puts the full owner/repo in the merge title', () => {
    const row = pinnedRow();

    expect(row.merge_title.startsWith('acme/research-repo-template')).toBe(
      true
    );
  });

  test('draws the labelled button on the truncating part variant', () => {
    const row = pinnedRow();

    expect(row.merge_truncate).toBe(true);
  });

  test('labels a review-held row 머지 with the target name', () => {
    const row = pinnedRow({
      pr: {
        number: 4,
        url: 'https://github.com/acme/research-repo-template/pull/4',
        state: 'OPEN',
        head_sha: 'h1'
      },
      review_action: {
        pr_number: 4,
        head_sha: 'h1',
        reason: 'review_receipt_missing'
      },
      gate: {
        enabled: false,
        tier: 'review',
        gate_badge: '리뷰 확인 필요',
        base_badge: '최신',
        reason: 'review_receipt_missing'
      }
    });

    expect(row.merge_label).toBe('머지 ↗ research-repo-template');
  });

  test('marks the slot 1 repository as one this Worker merges', () => {
    const row = pinnedRow();

    expect([row.foreign_repo, row.foreign_pinned]).toEqual([
      'acme/research-repo-template',
      true
    ]);
  });

  test('opens [보관] on a pinned row', () => {
    const row = pinnedRow();

    expect(row.shelve_action).toBe('shelve');
  });

  test('wears the 외부 PR · 사람 조치 필요 badge on a handoff row', () => {
    const row = handoffRow('foreign_conflict_needs_human');

    expect(badgeText(row)).toBe('외부 PR · 사람 조치 필요');
  });

  test('keeps [머지] disabled on a handoff row', () => {
    const row = handoffRow('foreign_pr_base_mismatch');

    expect(row.merge_enabled).toBe(false);
    expect(row.merge_title).toContain('[머지]로 풀리지 않습니다');
  });

  test('keeps [보관] on a handoff row', () => {
    const row = handoffRow('foreign_pr_base_mismatch');

    expect(row.shelve_action).toBe('shelve');
  });

  test('offers [세션에서 이어가기] and no [워커로 이어가기] on a handoff row', () => {
    const row = handoffRow('foreign_deploy_unsupported');

    expect(row.resolve_action).toBe(true);
    expect(row.handoff_action).toBeUndefined();
    expect(row.merge_label).not.toBe('워커로 이어가기');
  });

  test('titles the handoff session with the no-[머지] exit', () => {
    const row = handoffRow('foreign_conflict_needs_human');

    expect(row.resolve_title).toContain('[머지]로 풀리지 않습니다');
  });

  test('hands a post-merge deploy stop to a person without a cleanup retry', () => {
    const row = rowsOf(
      workspace({
        pr_wait: [{ bead_id: 'A-1', added_at: 1 }],
        cleanup_failed: {
          'A-1': {
            step: 'repo_operations',
            reason: 'foreign_handoff:foreign_deploy_unsupported'
          }
        },
        pr_observations: {
          'A-1': {
            pr: { number: 4, url: 'https://github.com/acme/x/pull/4' },
            foreign: TARGET,
            gate: {
              enabled: false,
              tier: 'merged',
              gate_badge: '머지됨',
              base_badge: '머지됨',
              reason: null
            }
          }
        }
      })
    )[0];

    expect(badgeText(row)).toBe('외부 PR · 사람 조치 필요');
    expect(row.merge_label).not.toBe('워커로 이어가기');
    expect(row.resolve_action).toBe(true);
  });

  test('keeps the pin-less foreign row exactly as before', () => {
    const row = foreignRow(FOREIGN_ENTRY);

    expect([row.foreign_pinned, row.merge_truncate, row.shelve_action]).toEqual(
      [undefined, undefined, null]
    );
  });

  test('labels a pinned external row from the registry before any observation', () => {
    const row = rowsOf(
      workspace({
        pr_wait: [
          {
            bead_id: 'A-1',
            added_at: 1,
            external: true,
            foreign_target: {
              slug: 'acme/research-repo-template',
              repo_name: 'research-repo-template'
            }
          }
        ]
      })
    )[0];

    expect(row.foreign_repo).toBe('acme/research-repo-template');
  });

  test('offers [폐기] on a pinned session-registered external row', () => {
    const row = rowsOf(
      workspace({
        pr_wait: [
          {
            bead_id: 'A-1',
            added_at: 1,
            external: true,
            pr_url: 'https://github.com/acme/research-repo-template/pull/4',
            pr_number: 4,
            foreign_target: {
              slug: 'acme/research-repo-template',
              repo_name: 'research-repo-template'
            }
          }
        ],
        pr_observations: {
          'A-1': {
            pr: {
              number: 4,
              url: 'https://github.com/acme/research-repo-template/pull/4'
            },
            foreign: TARGET,
            gate: ELIGIBLE
          }
        }
      })
    )[0];

    expect([row.discard_action, row.discard_enabled]).toEqual([true, true]);
  });

  test('keeps [폐기] hidden on a pin-less external row', () => {
    const row = foreignRow(FOREIGN_ENTRY);

    expect(row.discard_action).toBe(false);
  });
});

describe('⏸ 보류로 전환 on PR 대기 rows (UI-0d9i §3.1)', () => {
  /**
   * @param {Record<string, any>} [entry]
   * @param {Record<string, any>} [patch]
   * @returns {any}
   */
  function shelvedRow(entry = {}, patch = {}) {
    return rowsOf(
      workspace({
        pr_wait: [{ bead_id: 'A-1', added_at: 1, ...entry }],
        merge_shelved: { 'A-1': { at: 1 } },
        ...patch
      })
    )[0];
  }

  test('stands on a shelved row', () => {
    const row = shelvedRow();

    expect([row.shelve_action, row.defer_action]).toEqual(['unshelve', true]);
  });

  test('stays off a row that is not shelved', () => {
    const row = rowsOf(
      workspace({ pr_wait: [{ bead_id: 'A-1', added_at: 1 }] })
    )[0];

    expect(row.defer_action).toBe(false);
  });

  test('stays off a shelved row whose merge was observed', () => {
    const row = shelvedRow({ merge_sha: 'c'.repeat(40) });

    expect(row.defer_action).toBe(false);
  });

  test('stays off a shelved row whose cleanup stopped', () => {
    const row = shelvedRow(
      {},
      {
        cleanup_failed: { 'A-1': { step: 'branch_cleanup', reason: 'boom' } }
      }
    );

    expect(row.defer_action).toBe(false);
  });

  test('draws the button on the op-btn part right after [보관 해제]', () => {
    const host = document.createElement('div');

    render(miniRow(shelvedRow()), host);

    const actions = Array.from(
      host.querySelectorAll('.worker-mini__actions > button')
    ).map((button) => button.className);
    const shelve = actions.indexOf('op-btn worker-mini__shelve');
    expect(actions[shelve + 1]).toBe('op-btn worker-mini__defer');
    expect(host.querySelector('.worker-mini__defer')?.textContent?.trim()).toBe(
      '⏸ 보류로 전환'
    );
  });
});

describe('Bead attribute material on PR 대기 rows (UI-refs §3.3)', () => {
  /**
   * One PR 대기 row of a session-lane Bead whose overlay carries every
   * attribute key.
   *
   * @param {Record<string, any>} [patch]
   * @returns {any}
   */
  function sessionLaneRow(patch = {}) {
    return rowsOf(
      workspace({
        pr_wait: [{ bead_id: 'A-1', added_at: 1 }],
        bead_overlay: {
          'A-1': {
            labels: ['worker-ineligible', 'complex', 'backend'],
            metadata: {
              complex_reason: 'hard_diagnosis',
              impl_runtime: 'codex'
            }
          }
        },
        attempts: {
          a1: {
            attempt_id: 'a1',
            bead_id: 'A-1',
            status: 'done',
            started_at: 1,
            finished_at: 2,
            exec: 'session'
          }
        },
        ...patch
      })
    )[0];
  }

  test('copies the attribute fields of the lane item', () => {
    const row = sessionLaneRow();

    expect(row).toMatchObject({
      labels: ['worker-ineligible', 'complex', 'backend'],
      chip_metadata: {
        complex_reason: 'hard_diagnosis',
        impl_runtime: 'codex'
      },
      complex_reason: 'hard_diagnosis',
      worker_ineligible: true,
      exec_lane: 'session'
    });
  });

  test('carries the 세션 exec fact of the last implementation attempt', () => {
    const row = sessionLaneRow();

    expect(row.exec).toBe('session');
  });

  test('draws the 세션 exec chip and the slot-1 attribute chips on the row', () => {
    const host = document.createElement('div');

    render(miniRow(sessionLaneRow()), host);

    expect(
      Array.from(
        host.querySelectorAll('.worker-mini__head > .worker-attrs > *'),
        (chip) => chip.textContent?.trim()
      )
    ).toEqual(['worker-ineligible', '복잡', 'backend']);
    expect(
      host.querySelector('.worker-chips--run .exec-chip--session')?.textContent
    ).toBe('세션');
  });

  test('leaves the attribute fields off a row whose lane item has none', () => {
    const row = rowsOf(
      workspace({ pr_wait: [{ bead_id: 'A-1', added_at: 1 }] })
    )[0];

    expect(
      ['labels', 'chip_metadata', 'exec_lane', 'exec'].map((k) => k in row)
    ).toEqual([false, false, false, false]);
  });
});

describe('shared PR 대기 projection — 이어가기 대화 (UI-vviq)', () => {
  /**
   * A merged PR 대기 row whose Bead has one live resolve conversation.
   *
   * @param {Record<string, any>} [record]
   * @returns {any}
   */
  function conversationRow(record = {}) {
    return rowsOf(
      workspace({
        pr_wait: [{ bead_id: 'A-1', added_at: 1 }],
        pr_observations: { 'A-1': MERGED_GATE },
        interactive_sessions: {
          'resolve:A-1': {
            bead_id: 'A-1',
            kind: 'resolve',
            provider: 'claude',
            session_id: 'sess-1',
            mode: 'fresh',
            source: 'fresh',
            fallback_reason: 'no_session_ref',
            attempt_id: null,
            tmux_session: 'bdui-hub',
            tmux_window: 'resolve-A-1',
            state: 'live',
            settled_at: null,
            launched_at: 1,
            discord_url: 'https://discord.com/channels/1/2',
            ...record
          }
        }
      })
    )[0];
  }

  test('carries the live conversation onto the PR wait row', () => {
    const row = conversationRow();

    expect(
      (row.interactive_sessions || []).map(
        (/** @type {any} */ view) => view.discord_url
      )
    ).toEqual(['https://discord.com/channels/1/2']);
  });

  test('draws the ↗ Discord link button in the row head', () => {
    const host = document.createElement('div');

    render(miniRow(conversationRow()), host);

    const link = host.querySelector(
      '.worker-mini__head a.op-btn.interactive-session-discord'
    );
    expect(link?.getAttribute('href')).toBe('https://discord.com/channels/1/2');
  });

  test('draws a disabled connection control while the thread is pending', () => {
    const host = document.createElement('div');

    render(
      miniRow(conversationRow({ discord_url: null, discord_pending: true })),
      host
    );

    const pending = /** @type {HTMLButtonElement|null} */ (
      host.querySelector(
        '.worker-mini__head button.op-btn.interactive-session-discord-pending'
      )
    );
    expect([pending?.disabled, pending?.textContent?.trim()]).toEqual([
      true,
      'Discord 연결 중'
    ]);
  });
});
