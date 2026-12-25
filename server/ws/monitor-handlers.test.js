import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { buildLanes } from '../../app/views/worker/lane-model.js';
import {
  __resetScopeCacheForTest,
  __setScopeCacheForTest,
  createScopeCache
} from '../worker/scope-cache.js';
import { createTitleCache } from '../worker/title-cache.js';
import { emitMonitorPipelineSnapshot } from './context.js';
import {
  __resetSessionDefaultsCacheForTest,
  __resetWorkspaceAccountsCacheForTest,
  buildMonitorPipeline,
  buildMonitorWorkspacesState,
  invalidateWorkspaceAccounts,
  prewarmSessionDefaults,
  prewarmWorkspaceAccounts,
  prewarmWorkspaceKv
} from './monitor-handlers.js';
import { pushQueueFrames } from './push-patch.js';

const WS_A = '/tmp/example/repo-a';
const WS_B = '/tmp/example/repo-b';

/** 2026-08-03 14:00 local. */
const NOW = new Date(2026, 7, 3, 14, 0, 0).getTime();
/** Comfortably more than one day back — the old aggregation truncated this. */
const YESTERDAY = NOW - 26 * 60 * 60 * 1000;

/**
 * A decorated snapshot shaped like the worker channel's, with the decorations
 * the monitor actually consumes.
 *
 * @param {Partial<Record<string, any>>} [patch]
 * @returns {Record<string, any>}
 */
function snapshot(patch = {}) {
  return {
    revision: 1,
    queue: [],
    pr_wait: [],
    done: [],
    attempts: {},
    pr_observations: {},
    bead_titles: {},
    bead_times: {},
    ...patch
  };
}

/**
 * A runnable candidate as the cache projects it.
 *
 * @param {string} bead_id
 * @returns {Record<string, any>}
 */
function candidate(bead_id) {
  return {
    bead_id,
    title: `${bead_id} 제목`,
    route: 'spec_backed',
    spec_id: 'docs/specs/thing.md',
    created_at: null,
    updated_at: null
  };
}

/**
 * A session-held bead as the cache projects it (UI-yrzu §4.1).
 *
 * @param {string} bead_id
 * @returns {Record<string, any>}
 */
function sessionItem(bead_id) {
  return {
    bead_id,
    title: `${bead_id} 제목`,
    status: 'in_progress',
    route: 'spec_backed',
    spec_id: 'docs/specs/thing.md',
    labels: [],
    created_at: null,
    updated_at: null,
    started_at: null,
    workflow: null,
    blocked: false,
    blocked_by: []
  };
}

/**
 * A bead cache warmed from `issues`, with the enrich stubbed to each issue's own
 * `workflow` so a route lands without a git probe and `bd` is never reached.
 *
 * @param {string} root_dir
 * @param {Array<Record<string, any>>} issues
 */
function warmCache(root_dir, issues) {
  const cache = createTitleCache({
    runJson: /** @type {any} */ (
      async () => ({
        ok: false,
        error: { code: 'bd_exit_error', message: 'x' }
      })
    ),
    enrichWorkflow: /** @type {any} */ (
      (/** @type {any} */ issue) => issue.workflow || null
    )
  });
  for (const issue of issues) {
    cache.refreshFromIssue(root_dir, issue);
  }
  return cache;
}

/**
 * @param {{
 *   workspaces?: string[],
 *   hidden?: string[],
 *   snapshots?: Record<string, any>,
 *   runnable?: Record<string, Array<Record<string, any>>>,
 *   sessionActive?: Record<string, Array<Record<string, any>>>,
 *   sessionExcludes?: Record<string, Set<string>>,
 *   fail?: string[],
 *   runnableFails?: string[],
 *   sessionActiveFails?: string[],
 *   titleCache?: any
 * }} input
 */
function build(input) {
  return buildMonitorPipeline({
    // 시드하지 않은 테스트는 차가운 캐시를 본다 — 프로세스 런타임을 건드리지
    // 않도록 seam은 항상 넘긴다.
    titleCache: () => input.titleCache || null,
    listWorkspaces: () => (input.workspaces || []).map((path) => ({ path })),
    listHidden: () => input.hidden || [],
    snapshotFor: (key) => {
      if ((input.fail || []).includes(key)) {
        throw new Error('snapshot boom');
      }
      return (input.snapshots || {})[key] || snapshot();
    },
    runnableFor: (key, exclude_ids) => {
      if ((input.runnableFails || []).includes(key)) {
        throw new Error('runnable boom');
      }
      const items = (input.runnable || {})[key] || [];
      return items.filter((item) => !exclude_ids.has(item.bead_id));
    },
    sessionActiveFor: (key, exclude_ids) => {
      if ((input.sessionActiveFails || []).includes(key)) {
        throw new Error('session boom');
      }
      if (input.sessionExcludes) {
        input.sessionExcludes[key] = exclude_ids;
      }
      const items = (input.sessionActive || {})[key] || [];
      return items.filter((item) => !exclude_ids.has(item.bead_id));
    }
  });
}

/**
 * @param {{ workspaces?: string[], hidden?: string[], queues?: Record<string, any>, issuePrefixes?: Record<string, string|null>, sessionDefaults?: Record<string, { values: Record<string, string>, warnings: string[] }>, runnable?: Record<string, Array<Record<string, any>>>, sessionActive?: Record<string, Array<Record<string, any>>> }} input
 */
function buildState(input) {
  return buildMonitorWorkspacesState({
    listWorkspaces: () => (input.workspaces || []).map((path) => ({ path })),
    listHidden: () => input.hidden || [],
    snapshotFor: (key) => (input.queues || {})[key] || snapshot(),
    issuePrefixFor: (key) => (input.issuePrefixes || {})[key] ?? null,
    sessionDefaultsFor: (key) =>
      (input.sessionDefaults || {})[key] || { values: {}, warnings: [] },
    runnableFor: (key, exclude_ids) =>
      ((input.runnable || {})[key] || []).filter(
        (item) => !exclude_ids.has(item.bead_id)
      ),
    sessionActiveFor: (key, exclude_ids) =>
      ((input.sessionActive || {})[key] || []).filter(
        (item) => !exclude_ids.has(item.bead_id)
      )
  });
}

describe('buildMonitorPipeline visibility (UI-nprg)', () => {
  test('includes every visible workspace with a live pipeline', () => {
    const out = build({
      workspaces: [WS_A, WS_B],
      snapshots: {
        [WS_A]: snapshot({ queue: [{ bead_id: 'A-1', added_at: NOW }] }),
        [WS_B]: snapshot({ pr_wait: [{ bead_id: 'B-1', added_at: NOW }] })
      }
    });

    expect(out.map((w) => w.root_dir)).toEqual([WS_A, WS_B]);
  });

  test('excludes a hidden workspace', () => {
    const out = build({
      workspaces: [WS_A, WS_B],
      hidden: [WS_B],
      snapshots: {
        [WS_A]: snapshot({ queue: [{ bead_id: 'A-1', added_at: NOW }] }),
        [WS_B]: snapshot({ queue: [{ bead_id: 'B-1', added_at: NOW }] })
      }
    });

    expect(out.map((w) => w.root_dir)).toEqual([WS_A]);
  });

  test('names each workspace by its path basename', () => {
    const out = build({
      workspaces: [WS_A],
      snapshots: {
        [WS_A]: snapshot({ queue: [{ bead_id: 'A-1', added_at: NOW }] })
      }
    });

    expect(out[0].name).toBe('repo-a');
  });

  test('carries attempt usage legs through the monitor snapshot', () => {
    const out = build({
      workspaces: [WS_A],
      snapshots: {
        [WS_A]: snapshot({
          attempts: {
            a1: {
              attempt_id: 'a1',
              bead_id: 'A-1',
              status: 'running',
              runner: 'claude',
              model: 'claude-opus',
              session_id: 'outer-session',
              usage_legs: [{ receipt_id: 'launch-1', role: 'implementation' }]
            }
          }
        })
      }
    });

    expect(/** @type {any} */ (out[0]).attempts.a1).toMatchObject({
      runner: 'claude',
      model: 'claude-opus',
      session_id: 'outer-session',
      usage_legs: [{ receipt_id: 'launch-1', role: 'implementation' }]
    });
  });
});

describe('buildMonitorPipeline done lane (UI-qrfo §7)', () => {
  // 기간 선택이 클라이언트로 갔으므로 서버가 오늘로 자르면 클라이언트는 더 넓은
  // 기간을 그릴 데이터 자체를 못 받는다.
  test('carries a done entry from an earlier day', () => {
    const out = build({
      workspaces: [WS_A],
      snapshots: {
        [WS_A]: snapshot({ done: [{ bead_id: 'A-1', added_at: YESTERDAY }] })
      }
    });

    expect(out[0].done).toEqual([{ bead_id: 'A-1', added_at: YESTERDAY }]);
  });

  test('keeps a workspace whose only history is an earlier day', () => {
    const out = build({
      workspaces: [WS_A],
      snapshots: {
        [WS_A]: snapshot({ done: [{ bead_id: 'A-1', added_at: YESTERDAY }] })
      }
    });

    expect(out.map((w) => w.root_dir)).toEqual([WS_A]);
  });

  test('leaves the source snapshot lane untouched', () => {
    const source = snapshot({
      done: [{ bead_id: 'A-1', added_at: YESTERDAY }]
    });

    build({ workspaces: [WS_A], snapshots: { [WS_A]: source } });

    expect(source.done).toHaveLength(1);
  });
});

describe('buildMonitorPipeline runnable lane (UI-qrfo §4)', () => {
  test('carries the runnable candidates of each workspace', () => {
    const out = build({
      workspaces: [WS_A, WS_B],
      snapshots: {
        [WS_A]: snapshot({ queue: [{ bead_id: 'A-1', added_at: NOW }] }),
        [WS_B]: snapshot({ queue: [{ bead_id: 'B-1', added_at: NOW }] })
      },
      runnable: { [WS_A]: [candidate('A-9')], [WS_B]: [candidate('B-9')] }
    });

    expect(out.map((w) => w.runnable)).toEqual([
      [candidate('A-9')],
      [candidate('B-9')]
    ]);
  });

  // hasPipeline()에서 runnable이 빠지면 "지금 막 실행하려는 바로 그 레포"가 집계에서
  // 통째로 사라진다.
  test('keeps a workspace whose only content is a runnable candidate', () => {
    const out = build({
      workspaces: [WS_A],
      runnable: { [WS_A]: [candidate('A-9')] }
    });

    expect(out.map((w) => w.root_dir)).toEqual([WS_A]);
  });

  test('requests expanded rows and keeps a readiness-only workspace', () => {
    const readiness_row = {
      ...candidate('A-draft'),
      admitted: false,
      spec_state: 'draft',
      has_description: true,
      awaiting_user: false,
      worker_ineligible: false
    };
    const runnableFor = vi.fn(
      (
        /** @type {string} */ _key,
        /** @type {Set<string>} */ _exclude_ids,
        /** @type {{ include_unadmitted?: boolean }} */ query = {}
      ) => (query.include_unadmitted === true ? [readiness_row] : [])
    );

    const out = buildMonitorPipeline({
      listWorkspaces: () => [{ path: WS_A }],
      listHidden: () => [],
      snapshotFor: () => snapshot(),
      runnableFor
    });

    expect(runnableFor).toHaveBeenCalledWith(WS_A, new Set(), {
      include_unadmitted: true
    });
    expect(out[0].runnable).toEqual([readiness_row]);
    expect(out.map((workspace) => workspace.root_dir)).toEqual([WS_A]);
  });

  test('excludes a candidate that already sits in a lane', () => {
    const out = build({
      workspaces: [WS_A],
      snapshots: {
        [WS_A]: snapshot({ done: [{ bead_id: 'A-9', added_at: YESTERDAY }] })
      },
      runnable: { [WS_A]: [candidate('A-9'), candidate('A-8')] }
    });

    expect(out[0].runnable).toEqual([candidate('A-8')]);
  });

  test('keeps the rest of a workspace when its runnable lookup throws', () => {
    const out = build({
      workspaces: [WS_A],
      snapshots: {
        [WS_A]: snapshot({ queue: [{ bead_id: 'A-1', added_at: NOW }] })
      },
      runnableFails: [WS_A]
    });

    expect(out[0].runnable).toEqual([]);
  });
});

describe('buildMonitorPipeline session_active lane (UI-yrzu §3)', () => {
  test('carries the session-held beads of each workspace', () => {
    const out = build({
      workspaces: [WS_A, WS_B],
      sessionActive: {
        [WS_A]: [sessionItem('A-s')],
        [WS_B]: [sessionItem('B-s')]
      }
    });

    expect(out.map((w) => w.session_active)).toEqual([
      [sessionItem('A-s')],
      [sessionItem('B-s')]
    ]);
  });

  // 세션 작업만 있는 레포도 데크에 나타나야 한다 (§4.2).
  test('keeps a workspace whose only content is a session-held bead', () => {
    const out = build({
      workspaces: [WS_A],
      sessionActive: { [WS_A]: [sessionItem('A-s')] }
    });

    expect(out.map((w) => w.root_dir)).toEqual([WS_A]);
  });

  test('excludes a bead an active worker attempt already draws', () => {
    const out = build({
      workspaces: [WS_A],
      snapshots: {
        [WS_A]: snapshot({
          attempts: {
            'att-1': {
              attempt_id: 'att-1',
              bead_id: 'A-run',
              status: 'running'
            }
          }
        })
      },
      sessionActive: { [WS_A]: [sessionItem('A-run'), sessionItem('A-s')] }
    });

    expect(out[0].session_active).toEqual([sessionItem('A-s')]);
  });

  test('excludes a queue, serial and pr_wait member', () => {
    const out = build({
      workspaces: [WS_A],
      snapshots: {
        [WS_A]: snapshot({
          queue: [{ bead_id: 'A-q', added_at: NOW }],
          serial_lanes: [{ id: 'lane-1', entries: [{ bead_id: 'A-serial' }] }],
          pr_wait: [{ bead_id: 'A-pr', added_at: NOW }]
        })
      },
      sessionActive: {
        [WS_A]: [
          sessionItem('A-q'),
          sessionItem('A-serial'),
          sessionItem('A-pr'),
          sessionItem('A-s')
        ]
      }
    });

    expect(out[0].session_active).toEqual([sessionItem('A-s')]);
  });

  // §3: 완료 이력이 있는 이슈를 세션이 다시 열면 지금 진행 중인 일이 사실이다.
  test('keeps a done-lane member the session reopened', () => {
    const out = build({
      workspaces: [WS_A],
      snapshots: {
        [WS_A]: snapshot({ done: [{ bead_id: 'A-done', added_at: YESTERDAY }] })
      },
      sessionActive: { [WS_A]: [sessionItem('A-done')] }
    });

    expect(out[0].session_active).toEqual([sessionItem('A-done')]);
  });

  test('leaves the done lane in the runnable exclusion set', () => {
    const out = build({
      workspaces: [WS_A],
      snapshots: {
        [WS_A]: snapshot({ done: [{ bead_id: 'A-done', added_at: YESTERDAY }] })
      },
      runnable: { [WS_A]: [candidate('A-done')] },
      sessionActive: { [WS_A]: [sessionItem('A-done')] }
    });

    expect(out[0].runnable).toEqual([]);
  });

  test('keeps a failure the done lane already resolved out of the exclusion set', () => {
    /** @type {Record<string, Set<string>>} */
    const sessionExcludes = {};
    build({
      workspaces: [WS_A],
      snapshots: {
        [WS_A]: snapshot({
          done: [{ bead_id: 'A-failed', added_at: NOW }],
          attempts: {
            'att-f': {
              attempt_id: 'att-f',
              bead_id: 'A-failed',
              status: 'failed',
              finished_at: NOW - 1000
            }
          }
        })
      },
      sessionActive: { [WS_A]: [sessionItem('A-failed')] },
      sessionExcludes
    });

    expect([...sessionExcludes[WS_A]]).toEqual([]);
  });

  test('keeps the rest of a workspace when its session lookup throws', () => {
    const out = build({
      workspaces: [WS_A],
      snapshots: {
        [WS_A]: snapshot({ queue: [{ bead_id: 'A-1', added_at: NOW }] })
      },
      sessionActiveFails: [WS_A]
    });

    expect(out[0].session_active).toEqual([]);
  });
});

describe('workspaces_state session_active count (UI-yrzu §4.2)', () => {
  test('counts the session-held beads beside the four lane counts', () => {
    const out = buildState({
      workspaces: [WS_A],
      queues: {
        [WS_A]: snapshot({
          queue: [{ bead_id: 'A-wait', added_at: NOW }],
          attempts: {
            'att-1': {
              attempt_id: 'att-1',
              bead_id: 'A-run',
              status: 'running'
            }
          }
        })
      },
      sessionActive: { [WS_A]: [sessionItem('A-s1'), sessionItem('A-s2')] }
    });

    expect(out[0].counts).toEqual({
      running: 1,
      pr_wait: 0,
      queue: 1,
      runnable: 0,
      session_active: 2
    });
  });

  // `running`은 Worker attempt 수 그대로다 — 세션은 그 다음 순위다.
  test('leaves running unchanged when a session holds the same bead', () => {
    const out = buildState({
      workspaces: [WS_A],
      queues: {
        [WS_A]: snapshot({
          attempts: {
            'att-1': {
              attempt_id: 'att-1',
              bead_id: 'A-run',
              status: 'running'
            }
          }
        })
      },
      sessionActive: { [WS_A]: [sessionItem('A-run')] }
    });

    expect(out[0].counts).toEqual({
      running: 1,
      pr_wait: 0,
      queue: 0,
      runnable: 0,
      session_active: 0
    });
  });

  test('counts a session-held bead the done lane also carries', () => {
    const out = buildState({
      workspaces: [WS_A],
      queues: {
        [WS_A]: snapshot({ done: [{ bead_id: 'A-done', added_at: YESTERDAY }] })
      },
      sessionActive: { [WS_A]: [sessionItem('A-done')] }
    });

    expect(out[0].counts).toEqual({
      running: 0,
      pr_wait: 0,
      queue: 0,
      runnable: 0,
      session_active: 1
    });
  });

  test('keeps counting the other lanes when the session lookup throws', () => {
    const out = buildMonitorWorkspacesState({
      listWorkspaces: () => [{ path: WS_A }],
      listHidden: () => [],
      snapshotFor: () =>
        snapshot({ queue: [{ bead_id: 'A-1', added_at: NOW }] }),
      issuePrefixFor: () => null,
      sessionDefaultsFor: () => ({ values: {}, warnings: [] }),
      runnableFor: () => [],
      sessionActiveFor: () => {
        throw new Error('session boom');
      }
    });

    expect(out[0].counts).toEqual({
      running: 0,
      pr_wait: 0,
      queue: 1,
      runnable: 0,
      session_active: 0
    });
  });
});

describe('buildMonitorPipeline serial lanes (UI-2gi1 §4)', () => {
  test('excludes a candidate that already sits in a serial lane', () => {
    const out = build({
      workspaces: [WS_A],
      snapshots: {
        [WS_A]: snapshot({
          serial_lanes: [
            { id: 's1', entries: [{ bead_id: 'A-9', added_at: NOW }] }
          ]
        })
      },
      runnable: { [WS_A]: [candidate('A-9'), candidate('A-8')] }
    });

    expect(out[0].runnable).toEqual([candidate('A-8')]);
  });

  test('keeps a workspace whose only content sits in a serial lane', () => {
    const out = build({
      workspaces: [WS_A],
      snapshots: {
        [WS_A]: snapshot({
          serial_lanes: [
            { id: 's1', entries: [{ bead_id: 'A-1', added_at: NOW }] }
          ]
        })
      }
    });

    expect(out.map((w) => w.root_dir)).toEqual([WS_A]);
  });

  test('preserves behavior when serial lanes are absent or malformed', () => {
    const legacy_or_malformed_snapshots = [
      snapshot(),
      snapshot({ serial_lanes: {} }),
      snapshot({ serial_lanes: [null, 's1', [], { entries: null }] }),
      snapshot({
        serial_lanes: [
          {
            entries: [null, 'A-9', [], {}, { bead_id: '' }, { bead_id: 9 }]
          }
        ]
      })
    ];

    for (const current_snapshot of legacy_or_malformed_snapshots) {
      const without_pipeline = build({
        workspaces: [WS_A],
        snapshots: { [WS_A]: current_snapshot }
      });
      const with_runnable = build({
        workspaces: [WS_A],
        snapshots: { [WS_A]: current_snapshot },
        runnable: { [WS_A]: [candidate('A-9')] }
      });

      expect(without_pipeline).toEqual([]);
      expect(with_runnable[0].runnable).toEqual([candidate('A-9')]);
    }
  });
});

describe('buildMonitorPipeline foreign blocker cleanup (UI-u6zf §3.2)', () => {
  // 정리는 `decorateQueue`가 스냅샷을 만들 때 이미 끝난다 — 이 집계에는 그
  // 후처리가 없다. 여기서 지키는 것은 이동의 회귀 조건 하나다: 받은 것을 그대로
  // 통과시킨다.
  test('passes a cleaned bead_blocked_by through unchanged', () => {
    const out = build({
      workspaces: [WS_A, WS_B],
      snapshots: {
        [WS_A]: snapshot({
          queue: [{ bead_id: 'UI-24ow' }],
          bead_blocked_by: { 'UI-24ow': ['UI-rewk'] }
        })
      }
    });

    expect(out[0].bead_blocked_by).toEqual({ 'UI-24ow': ['UI-rewk'] });
  });

  test('never prunes a blocker of its own', () => {
    const out = build({
      workspaces: [WS_A, WS_B],
      snapshots: {
        [WS_A]: snapshot({
          queue: [{ bead_id: 'UI-1' }],
          bead_blocked_by: { 'UI-1': ['dotfiles-a27g'] }
        })
      }
    });

    expect(out[0].bead_blocked_by).toEqual({ 'UI-1': ['dotfiles-a27g'] });
  });

  test('carries the blocker_workspaces projection through', () => {
    const out = build({
      workspaces: [WS_A],
      snapshots: {
        [WS_A]: snapshot({
          queue: [{ bead_id: 'UI-1' }],
          bead_blocked_by: { 'UI-1': ['dotfiles-a27g'] },
          blocker_workspaces: { 'dotfiles-a27g': WS_B }
        })
      }
    });

    expect(out[0].blocker_workspaces).toEqual({ 'dotfiles-a27g': WS_B });
  });
});

describe('buildMonitorPipeline empty-workspace omission (UI-nprg)', () => {
  test('includes a workspace whose only rows are deferred', () => {
    const root = '/tmp/deferred-only';
    const deferred = [{ bead_id: 'A-1', title: '보류 작업' }];

    const result = buildMonitorPipeline({
      listWorkspaces: () => [{ path: root }],
      listHidden: () => [],
      snapshotFor: () => snapshot(),
      titleCache: () => null,
      runnableFor: () => [],
      sessionActiveFor: () => [],
      deferredFor: () => deferred
    });

    expect(result).toMatchObject([{ root_dir: root, deferred }]);
  });

  test('omits a workspace whose lanes are all empty', () => {
    const out = build({ workspaces: [WS_A], snapshots: {} });

    expect(out).toEqual([]);
  });

  test('omits a workspace whose only activity is a running head review', () => {
    const out = build({
      workspaces: [WS_A],
      snapshots: {
        [WS_A]: snapshot({
          attempts: {
            r1: {
              attempt_id: 'r1',
              bead_id: 'A-1',
              status: 'running',
              kind: 'review_session',
              origin: 'auto'
            }
          }
        })
      }
    });

    expect(out).toEqual([]);
  });

  test('keeps a workspace whose only activity is a running attempt', () => {
    const out = build({
      workspaces: [WS_A],
      snapshots: {
        [WS_A]: snapshot({
          attempts: {
            a1: { attempt_id: 'a1', bead_id: 'A-1', status: 'running' }
          }
        })
      }
    });

    expect(out.map((w) => w.root_dir)).toEqual([WS_A]);
  });

  test('keeps a workspace whose only content is a failed repo operation', () => {
    const out = build({
      workspaces: [WS_A],
      snapshots: {
        [WS_A]: snapshot({
          repo_operations: [
            { operation_id: 'op-1', kind: 'deploy', state: 'failed' }
          ]
        })
      }
    });

    expect(out.map((w) => w.root_dir)).toEqual([WS_A]);
    expect(out[0].repo_operations).toHaveLength(1);
  });

  test('keeps a workspace whose only content is a stopped cleanup', () => {
    const out = build({
      workspaces: [WS_A],
      snapshots: {
        [WS_A]: snapshot({
          cleanup_failed: { 'A-1': { step: 'worktree', reason: 'busy' } }
        })
      }
    });

    expect(out.map((w) => w.root_dir)).toEqual([WS_A]);
    expect(Object.keys(/** @type {any} */ (out[0].cleanup_failed))).toEqual([
      'A-1'
    ]);
  });

  test('omits a workspace whose repo operation and cleanup keys are empty', () => {
    const out = build({
      workspaces: [WS_A],
      snapshots: {
        [WS_A]: snapshot({ repo_operations: [], cleanup_failed: {} })
      }
    });

    expect(out).toEqual([]);
  });
});

describe('buildMonitorPipeline fail-quiet (UI-nprg §에러 처리)', () => {
  test('keeps the other workspaces when one snapshot throws', () => {
    const out = build({
      workspaces: [WS_A, WS_B],
      fail: [WS_A],
      snapshots: {
        [WS_B]: snapshot({ queue: [{ bead_id: 'B-1', added_at: NOW }] })
      }
    });

    expect(out.map((w) => w.root_dir)).toEqual([WS_B]);
  });

  test('skips a registry entry with a blank path', () => {
    const out = buildMonitorPipeline({
      listWorkspaces: () => [{ path: '' }],
      listHidden: () => [],
      snapshotFor: () =>
        snapshot({ queue: [{ bead_id: 'X-1', added_at: NOW }] }),
      runnableFor: () => []
    });

    expect(out).toEqual([]);
  });

  test('returns an empty payload when the workspace list is unreadable', () => {
    const out = buildMonitorPipeline({
      listWorkspaces: () => {
        throw new Error('registry boom');
      },
      listHidden: () => [],
      runnableFor: () => []
    });

    expect(out).toEqual([]);
  });
});

describe('buildMonitorPipeline decorated contract (UI-nprg)', () => {
  test('carries the decorated snapshot fields through untouched', () => {
    const out = build({
      workspaces: [WS_A],
      snapshots: {
        [WS_A]: snapshot({
          queue: [{ bead_id: 'A-1', added_at: NOW }],
          pr_observations: { 'A-1': { pr: { number: 42 } } },
          bead_titles: { 'A-1': '제목' },
          bead_times: { 'A-1': { created_at: 1, updated_at: 2 } },
          workspace_info: { slots: 2 }
        })
      }
    });

    expect(out[0].pr_observations).toEqual({ 'A-1': { pr: { number: 42 } } });
    expect(out[0].bead_titles).toEqual({ 'A-1': '제목' });
    expect(out[0].bead_times).toEqual({
      'A-1': { created_at: 1, updated_at: 2 }
    });
    expect(out[0].workspace_info).toEqual({ slots: 2 });
  });
});

/**
 * The bead overlay of the first workspace in a pipeline result, typed for the
 * assertions below (`out[0]` is an untyped `Record<string, unknown>`).
 *
 * @param {Array<Record<string, unknown>>} out
 * @returns {Record<string, { route?: string, metadata?: Record<string, string> }>}
 */
function overlayOf(out) {
  return /** @type {any} */ (out[0].bead_overlay);
}

/**
 * Feed a server pipeline result into the Monitor's shared lane projection.
 *
 * @param {Array<Record<string, any>>} out
 * @param {Parameters<typeof buildLanes>[2]} [options]
 */
function lanesOf(out, options) {
  return buildLanes(
    out,
    out.map((workspace) => ({
      root_dir: workspace.root_dir,
      name: workspace.name,
      revision: workspace.revision,
      slots: 1,
      auto_advance: false,
      auto_merge: false
    })),
    options
  );
}

describe('buildMonitorPipeline bead overlay (UI-q1tg §3.1)', () => {
  test('carries a runnable candidate source owner in the overlay', () => {
    const cache = warmCache(WS_A, [
      {
        id: 'A-candidate',
        title: 'candidate',
        workflow: { worker_created_from: 'B-source' }
      }
    ]);
    cache.sourceOwnerFor = () => WS_B;
    const out = build({
      workspaces: [WS_A, WS_B],
      runnable: { [WS_A]: [candidate('A-candidate')] },
      titleCache: cache
    });

    expect(overlayOf(out)['A-candidate']).toMatchObject({
      worker_created_from: 'B-source',
      worker_created_from_root_dir: WS_B
    });
  });

  test('carries Worker provenance and its confirmed cross-workspace owner', () => {
    const cache = warmCache(WS_A, [
      {
        id: 'A-child',
        title: 'child',
        workflow: {
          route: 'quick_fix',
          worker_created_from: 'B-source'
        }
      }
    ]);
    cache.sourceOwnerFor = () => WS_B;
    const out = build({
      workspaces: [WS_A, WS_B],
      snapshots: {
        [WS_A]: snapshot({ queue: [{ bead_id: 'A-child', added_at: NOW }] }),
        [WS_B]: snapshot({ queue: [{ bead_id: 'B-source', added_at: NOW }] })
      },
      titleCache: cache
    });

    expect(overlayOf(out)['A-child']).toMatchObject({
      worker_created_from: 'B-source',
      worker_created_from_root_dir: WS_B
    });
  });

  test('projects provenance from a PR-only server row into buildLanes', () => {
    const cache = warmCache(WS_A, [
      {
        id: 'A-pr',
        title: 'PR child',
        workflow: { worker_created_from: 'B-source' }
      }
    ]);
    cache.sourceOwnerFor = () => WS_B;
    const out = build({
      workspaces: [WS_A, WS_B],
      snapshots: {
        [WS_A]: snapshot({ pr_wait: [{ bead_id: 'A-pr', added_at: NOW }] })
      },
      titleCache: cache
    });

    expect(lanesOf(out).pr_wait[0]).toMatchObject({
      worker_created_from: 'B-source',
      worker_created_from_root_dir: WS_B
    });
  });

  test('projects provenance from a manual-session-only server row into buildLanes', () => {
    const cache = warmCache(WS_A, [
      {
        id: 'A-session',
        title: 'session child',
        workflow: { worker_created_from: 'B-source' }
      }
    ]);
    cache.sourceOwnerFor = () => WS_B;
    const out = build({
      workspaces: [WS_A, WS_B],
      sessionActive: { [WS_A]: [sessionItem('A-session')] },
      titleCache: cache
    });

    expect(lanesOf(out).running[0]).toMatchObject({
      worker_created_from: 'B-source',
      worker_created_from_root_dir: WS_B
    });
  });

  test('carries the route of every lane member and done bead', () => {
    const out = build({
      workspaces: [WS_A],
      snapshots: {
        [WS_A]: snapshot({
          queue: [{ bead_id: 'A-q', added_at: NOW }],
          serial_lanes: [
            { id: 's1', entries: [{ bead_id: 'A-s', added_at: NOW }] }
          ],
          attempts: {
            'att-1': {
              attempt_id: 'att-1',
              bead_id: 'A-run',
              status: 'running'
            }
          },
          done: [{ bead_id: 'A-done', added_at: NOW }]
        })
      },
      titleCache: warmCache(WS_A, [
        { id: 'A-q', title: '대기', workflow: { route: 'quick_fix' } },
        { id: 'A-s', title: '직렬', workflow: { route: 'spec_backed' } },
        { id: 'A-run', title: '실행중', workflow: { route: 'full_plan' } },
        { id: 'A-done', title: '완료', workflow: { route: 'spec_backed' } }
      ])
    });

    expect(
      Object.fromEntries(
        Object.entries(overlayOf(out)).map(([id, entry]) => [id, entry.route])
      )
    ).toEqual({
      'A-q': 'quick_fix',
      'A-s': 'spec_backed',
      'A-run': 'full_plan',
      'A-done': 'spec_backed'
    });
  });

  test('carries the execution pin of a done bead (UI-refs §3.3)', () => {
    const out = build({
      workspaces: [WS_A],
      snapshots: {
        [WS_A]: snapshot({
          queue: [{ bead_id: 'A-q', added_at: NOW }],
          done: [{ bead_id: 'A-done', added_at: NOW }]
        })
      },
      titleCache: warmCache(WS_A, [
        {
          id: 'A-q',
          title: '대기',
          workflow: { route: 'quick_fix' },
          metadata: { impl_runtime: 'codex' }
        },
        {
          id: 'A-done',
          title: '완료',
          workflow: { route: 'quick_fix' },
          metadata: { impl_runtime: 'claude' }
        }
      ])
    });

    expect(overlayOf(out)['A-done']).toEqual({
      route: 'quick_fix',
      metadata: { impl_runtime: 'claude' }
    });
    expect(overlayOf(out)['A-q'].metadata).toEqual({
      impl_runtime: 'codex'
    });
  });

  test('carries the execution pin of PR-wait and session-active members (UI-refs §3.3)', () => {
    const out = build({
      workspaces: [WS_A],
      snapshots: {
        [WS_A]: snapshot({ pr_wait: [{ bead_id: 'A-pr', added_at: NOW }] })
      },
      sessionActive: { [WS_A]: [sessionItem('A-session')] },
      titleCache: warmCache(WS_A, [
        {
          id: 'A-pr',
          title: 'PR',
          metadata: { applied_exec_preset: 'preset-1' }
        },
        {
          id: 'A-session',
          title: '세션',
          metadata: { chip_preset_source: 'complex' }
        }
      ])
    });

    expect(overlayOf(out)['A-pr'].metadata).toEqual({
      applied_exec_preset: 'preset-1'
    });
    expect(overlayOf(out)['A-session'].metadata).toEqual({
      chip_preset_source: 'complex'
    });
  });

  test('carries exec_lane and the judged session_preferred_reason beside the pin (UI-refs §3.3)', () => {
    const out = build({
      workspaces: [WS_A],
      snapshots: {
        [WS_A]: snapshot({ done: [{ bead_id: 'A-done', added_at: NOW }] })
      },
      titleCache: warmCache(WS_A, [
        {
          id: 'A-done',
          title: '완료',
          labels: ['session-preferred'],
          metadata: {
            impl_runtime: 'codex',
            exec_lane: 'session',
            session_preferred_reason: 'user_feedback_loop'
          }
        }
      ])
    });

    expect(overlayOf(out)['A-done'].metadata).toEqual({
      impl_runtime: 'codex',
      exec_lane: 'session',
      session_preferred_reason: 'user_feedback_loop'
    });
  });

  test('keeps the pin object unchanged for a bead without attribute keys (UI-refs §4.7)', () => {
    const out = build({
      workspaces: [WS_A],
      snapshots: {
        [WS_A]: snapshot({ queue: [{ bead_id: 'A-q', added_at: NOW }] })
      },
      titleCache: warmCache(WS_A, [
        {
          id: 'A-q',
          title: '대기',
          labels: ['frontend'],
          metadata: { impl_runtime: 'codex', applied_exec_preset: 'p' }
        }
      ])
    });

    expect(overlayOf(out)['A-q'].metadata).toEqual({
      impl_runtime: 'codex',
      applied_exec_preset: 'p'
    });
  });

  test('spends one bd read per lane bead however many lanes carry the pin (UI-refs §4.7)', async () => {
    const runJson = vi.fn(async () => ({
      ok: false,
      error: { code: 'bd_exit_error', message: 'x' }
    }));
    const cache = createTitleCache({ runJson: /** @type {any} */ (runJson) });

    build({
      workspaces: [WS_A],
      snapshots: {
        [WS_A]: snapshot({
          queue: [{ bead_id: 'A-q', added_at: NOW }],
          pr_wait: [{ bead_id: 'A-pr', added_at: NOW }],
          done: [{ bead_id: 'A-done', added_at: NOW }]
        })
      },
      sessionActive: { [WS_A]: [sessionItem('A-session')] },
      titleCache: cache
    });
    // 채움 큐는 한 번에 하나씩 돈다 — 큐가 빌 때까지 넉넉히 넘긴다.
    for (let tick = 0; tick < 20; tick += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }

    expect(runJson).toHaveBeenCalledTimes(4);
  });

  test('trims the execution pin to the execution setting keys', () => {
    const out = build({
      workspaces: [WS_A],
      snapshots: {
        [WS_A]: snapshot({ queue: [{ bead_id: 'A-q', added_at: NOW }] })
      },
      titleCache: warmCache(WS_A, [
        {
          id: 'A-q',
          title: '대기',
          workflow: { route: 'spec_backed' },
          metadata: {
            impl_runtime: 'codex',
            impl_effort: 'high',
            impl_dispatch: 'worker',
            route: 'spec_backed',
            spec_id: 'docs/specs/thing.md',
            pr_url: 'https://example.test/pr/1'
          }
        }
      ])
    });

    expect(overlayOf(out)['A-q'].metadata).toEqual({
      impl_runtime: 'codex',
      impl_effort: 'high',
      impl_dispatch: 'worker'
    });
  });

  test('carries priority, from_id and the judged complex reason', () => {
    const out = build({
      workspaces: [WS_A],
      snapshots: {
        [WS_A]: snapshot({
          queue: [{ bead_id: 'A-q', added_at: NOW }],
          done: [{ bead_id: 'A-done', added_at: NOW }]
        })
      },
      titleCache: warmCache(WS_A, [
        {
          id: 'A-q',
          title: '대기',
          priority: 1,
          labels: ['complex'],
          workflow: { route: 'spec_backed' },
          metadata: {
            complex_reason: 'invariant_reasoning',
            applied_exec_preset: 'preset-1',
            chip_preset_source: 'complex'
          },
          dependencies: [{ id: 'A-src', dependency_type: 'discovered-from' }]
        },
        {
          id: 'A-done',
          title: '완료',
          priority: 3,
          labels: ['complex'],
          metadata: { complex_reason: 'hard_diagnosis' }
        }
      ])
    });

    expect(overlayOf(out)['A-q']).toMatchObject({
      priority: 1,
      from_id: 'A-src',
      metadata: {
        complex_reason: 'invariant_reasoning',
        applied_exec_preset: 'preset-1',
        chip_preset_source: 'complex'
      }
    });
    expect(overlayOf(out)['A-done']).toEqual({
      priority: 3,
      metadata: { complex_reason: 'hard_diagnosis' }
    });
  });

  test('carries priority and from_id of a runnable candidate', () => {
    const out = build({
      workspaces: [WS_A],
      runnable: { [WS_A]: [candidate('A-cand')] },
      titleCache: warmCache(WS_A, [
        {
          id: 'A-cand',
          title: '후보',
          priority: 0,
          dependencies: [{ id: 'A-src', dependency_type: 'discovered-from' }]
        }
      ])
    });

    expect(overlayOf(out)['A-cand']).toEqual({
      priority: 0,
      from_id: 'A-src'
    });
  });

  test('carries the issue type of a lane member into its overlay entry (UI-f2sy §6.1)', () => {
    const out = build({
      workspaces: [WS_A],
      snapshots: {
        [WS_A]: snapshot({ queue: [{ bead_id: 'A-q', added_at: NOW }] })
      },
      titleCache: warmCache(WS_A, [
        { id: 'A-q', title: '대기', priority: 1, issue_type: 'bug' }
      ])
    });

    expect(overlayOf(out)['A-q']).toMatchObject({
      priority: 1,
      issue_type: 'bug'
    });
  });

  test('dims a waiting row of another type through buildLanes (UI-f2sy §6.1)', () => {
    const out = build({
      workspaces: [WS_A],
      snapshots: {
        [WS_A]: snapshot({ queue: [{ bead_id: 'A-q', added_at: NOW }] })
      },
      titleCache: warmCache(WS_A, [
        { id: 'A-q', title: '대기', issue_type: 'bug' }
      ])
    });

    const lanes = lanesOf(out, {
      candidate_filter: /** @type {any} */ ({ type: 'feature' })
    });

    expect(lanes.queue[0].filter_match).toBe(false);
  });

  test('draws the complex chip material on a waiting row through buildLanes', () => {
    const out = build({
      workspaces: [WS_A],
      snapshots: {
        [WS_A]: snapshot({
          queue: [{ bead_id: 'A-q', added_at: NOW }],
          bead_labels: { 'A-q': ['complex', 'frontend'] }
        })
      },
      titleCache: warmCache(WS_A, [
        {
          id: 'A-q',
          title: '대기',
          priority: 0,
          labels: ['complex', 'frontend'],
          workflow: { route: 'spec_backed' },
          metadata: { complex_reason: 'hard_diagnosis' }
        }
      ])
    });

    expect(lanesOf(out).queue[0]).toMatchObject({
      id: 'A-q',
      priority: 0,
      labels: ['complex', 'frontend'],
      complex_reason: 'hard_diagnosis'
    });
  });

  test('omits a bead whose cache record has not landed', () => {
    const out = build({
      workspaces: [WS_A],
      snapshots: {
        [WS_A]: snapshot({
          queue: [
            { bead_id: 'A-warm', added_at: NOW },
            { bead_id: 'A-cold', added_at: NOW }
          ]
        })
      },
      titleCache: warmCache(WS_A, [
        { id: 'A-warm', title: '대기', workflow: { route: 'quick_fix' } }
      ])
    });

    expect(Object.keys(overlayOf(out))).toEqual(['A-warm']);
  });

  test('ships an empty overlay when no cache is reachable', () => {
    const out = build({
      workspaces: [WS_A],
      snapshots: {
        [WS_A]: snapshot({ queue: [{ bead_id: 'A-q', added_at: NOW }] })
      }
    });

    expect(overlayOf(out)).toEqual({});
  });
});

describe('buildMonitorPipeline overlay of a done bead (UI-ruwu §6)', () => {
  test('ships no carried_to on a done bead', () => {
    const out = build({
      workspaces: [WS_A],
      snapshots: {
        [WS_A]: snapshot({ done: [{ bead_id: 'A-done', added_at: NOW }] })
      },
      titleCache: warmCache(WS_A, [
        { id: 'A-done', title: '완료', workflow: { route: 'quick_fix' } }
      ])
    });

    expect(overlayOf(out)['A-done']).toEqual({
      route: 'quick_fix',
      metadata: {}
    });
  });
});

describe('buildMonitorWorkspacesState (UI-qrfo §4)', () => {
  test('keeps repo operation controls for an idle workspace', () => {
    const repo_ops = { repo_id: 'A', verify: { path: 'verify' } };
    const repo_ops_opt_out = { verify: true, deploy: false };
    const queues = {
      [WS_A]: snapshot({
        workspace_info: { repo_ops },
        repo_ops_opt_out,
        repo_ops_auto_resolve: true,
        conversation_auto_launch: false,
        revision: 9
      })
    };

    const [row] = buildState({ workspaces: [WS_A], queues });

    expect(row).toMatchObject({
      revision: 9,
      idle_repo_ops: {
        repo_ops,
        repo_ops_opt_out,
        repo_ops_auto_resolve: true,
        conversation_auto_launch: false
      }
    });
  });

  test('carries the spec window switch of an idle workspace', () => {
    const queues = {
      [WS_A]: snapshot({
        spec_authoring_auto_open: null,
        spec_authoring_auto_open_effective: true
      })
    };

    const [row] = buildState({ workspaces: [WS_A], queues });

    expect(row).toMatchObject({
      spec_authoring_auto_open: null,
      spec_authoring_auto_open_effective: true
    });
  });

  // 파이프라인이 빈 레포가 바로 자동 진행이 꺼져 있는 레포다 — 그 상태를 풀 제어가
  // payload에 없으면 모니터에서 손댈 방법이 사라진다.
  test('includes a workspace whose pipeline is empty', () => {
    const out = buildState({ workspaces: [WS_A, WS_B] });

    expect(out.map((w) => w.root_dir)).toEqual([WS_A, WS_B]);
  });

  test('projects the strategy beside the revision even for an empty workspace', () => {
    const queues = {
      [WS_A]: snapshot({ revision: 4, placement_strategy: 'conservative' })
    };

    const out = buildState({ workspaces: [WS_A], queues });

    expect(out[0]).toMatchObject({
      revision: 4,
      placement_strategy: 'conservative'
    });
  });

  test('carries the CAS revision of each workspace', () => {
    const out = buildState({
      workspaces: [WS_A],
      queues: { [WS_A]: snapshot({ revision: 7 }) }
    });

    expect(out[0].revision).toBe(7);
  });

  test('carries the cached issue prefix of each workspace', () => {
    const out = buildState({
      workspaces: [WS_A, WS_B],
      issuePrefixes: { [WS_A]: 'A', [WS_B]: 'B' }
    });

    expect(out.map((workspace) => workspace.issue_prefix)).toEqual(['A', 'B']);
  });

  test('fails quiet when an issue prefix lookup throws', () => {
    const out = buildMonitorWorkspacesState({
      listWorkspaces: () => [{ path: WS_A }],
      listHidden: () => [],
      snapshotFor: () => snapshot(),
      issuePrefixFor: () => {
        throw new Error('config boom');
      }
    });

    expect(out[0].issue_prefix).toBeNull();
  });

  test('carries no retired exec-defaults map', () => {
    const out = buildState({
      workspaces: [WS_A],
      queues: { [WS_A]: snapshot({ revision: 7 }) }
    });

    expect(Object.hasOwn(out[0], 'exec_defaults')).toBe(false);
  });

  test('decorates every workspace control state with the runtime catalog', () => {
    const runner_catalog = {
      runners: {
        codex: {
          models: {
            sol: {
              orchestration_efforts: ['low', 'max', 'ultra'],
              speed_tiers: ['default', 'fast']
            }
          }
        }
      }
    };

    const out = buildMonitorWorkspacesState({
      listWorkspaces: () => [{ path: WS_A }],
      listHidden: () => [],
      snapshotFor: () => snapshot(),
      runnerCatalog: () => runner_catalog
    });

    expect(out[0].runner_catalog).toBe(runner_catalog);
    const catalog = /** @type {any} */ (out[0].runner_catalog);
    expect(catalog).toEqual(runner_catalog);
    expect(catalog.runners.codex.models.sol).toMatchObject({
      orchestration_efforts: ['low', 'max', 'ultra'],
      speed_tiers: ['default', 'fast']
    });
    const wire_state = JSON.parse(JSON.stringify(out));
    expect(wire_state[0].runner_catalog.runners.codex.models.sol).toEqual(
      runner_catalog.runners.codex.models.sol
    );
  });

  test('carries the automation flags and slot count', () => {
    const out = buildState({
      workspaces: [WS_A],
      queues: {
        [WS_A]: snapshot({ auto_advance: true, auto_merge: true, slots: 3 })
      }
    });

    expect(out[0]).toMatchObject({
      name: 'repo-a',
      auto_advance: true,
      auto_advance_pause_reason: null,
      auto_merge: true,
      slots: 3
    });
  });

  test('carries the restart pause reason for the affected workspace', () => {
    const queues = {
      [WS_A]: snapshot({
        auto_advance: false,
        auto_advance_pause_reason: 'restart'
      }),
      [WS_B]: snapshot({ auto_advance: false })
    };

    const rows = buildState({ workspaces: [WS_A, WS_B], queues });

    expect(
      rows.map(({ auto_advance_pause_reason }) => auto_advance_pause_reason)
    ).toEqual(['restart', null]);
  });

  test('carries the stored per-runner limit policy verbatim (UI-8ncz §5)', () => {
    const provider_limit_policy = {
      claude: { mode: 'switch', accounts: ['a@example.com'], preempt_pct: 80 },
      codex: { mode: 'wait', accounts: [], preempt_pct: null }
    };

    const out = buildState({
      workspaces: [WS_A],
      queues: { [WS_A]: snapshot({ provider_limit_policy }) }
    });

    expect(out[0].provider_limit_policy).toEqual(provider_limit_policy);
  });

  test('leaves the other row fields unchanged beside the limit policy', () => {
    const queues = {
      [WS_A]: snapshot({
        revision: 7,
        auto_advance: true,
        auto_merge: true,
        slots: 3,
        provider_limit_policy: {
          claude: { mode: 'wait', accounts: [], preempt_pct: null },
          codex: { mode: 'wait', accounts: [], preempt_pct: null }
        }
      })
    };

    const out = buildState({ workspaces: [WS_A], queues });

    expect(out[0]).toMatchObject({
      root_dir: WS_A,
      name: 'repo-a',
      revision: 7,
      auto_advance: true,
      auto_merge: true,
      slots: 3
    });
  });

  test('excludes a hidden workspace', () => {
    const out = buildState({ workspaces: [WS_A, WS_B], hidden: [WS_B] });

    expect(out.map((w) => w.root_dir)).toEqual([WS_A]);
  });

  test('keeps the other workspaces when one queue is unreadable', () => {
    const out = buildMonitorWorkspacesState({
      listWorkspaces: () => [{ path: WS_A }, { path: WS_B }],
      listHidden: () => [],
      snapshotFor: (key) => {
        if (key === WS_A) {
          throw new Error('queue boom');
        }
        return snapshot();
      }
    });

    expect(out.map((w) => w.root_dir)).toEqual([WS_B]);
  });
});

describe('monitor pipeline envelope (UI-qrfo §4)', () => {
  test('pushes cancellation of restart intent to other subscribers while automation stays off', () => {
    const send = vi.fn();
    const subscriber = {
      ws: /** @type {any} */ ({ send, OPEN: 1, readyState: 1 }),
      client_id: 'monitor'
    };
    const pending = buildState({
      workspaces: [WS_A],
      queues: {
        [WS_A]: snapshot({
          auto_advance: false,
          auto_advance_pause_reason: 'restart'
        })
      }
    });
    const cancelled = buildState({
      workspaces: [WS_A],
      queues: { [WS_A]: snapshot({ revision: 2, auto_advance: false }) }
    });
    pushQueueFrames([subscriber], 'monitor-pipeline', {
      workspaces: [],
      workspaces_state: pending
    });

    pushQueueFrames([subscriber], 'monitor-pipeline', {
      workspaces: [],
      workspaces_state: cancelled
    });

    const frame = JSON.parse(send.mock.calls[1][0]);
    expect(frame.type).toBe('monitor-pipeline-patch');
    expect(frame.payload.set[`state/${WS_A}`]).toMatchObject({
      auto_advance: false,
      auto_advance_pause_reason: null,
      revision: 2
    });
  });

  test('serializes workspaces_state alongside the pipeline array', () => {
    /** @type {any[]} */
    const frames = [];
    const ws = {
      send: (/** @type {string} */ raw) => frames.push(JSON.parse(raw))
    };
    const state = [{ root_dir: WS_A, name: 'repo-a', revision: 7 }];

    emitMonitorPipelineSnapshot(/** @type {any} */ (ws), 'm1', [], state);

    expect(frames[0].payload.workspaces_state).toEqual(state);
  });

  test('sends an empty workspaces_state when the caller omits it', () => {
    /** @type {any[]} */
    const frames = [];
    const ws = {
      send: (/** @type {string} */ raw) => frames.push(JSON.parse(raw))
    };

    emitMonitorPipelineSnapshot(/** @type {any} */ (ws), 'm1', []);

    expect(frames[0].payload.workspaces_state).toEqual([]);
  });
});

describe('workspaces_state control fields (UI-eey2 §9.4)', () => {
  test('carries the repo panel fields beside the existing ones', () => {
    const out = buildState({
      workspaces: [WS_A],
      queues: {
        [WS_A]: snapshot({
          revision: 7,
          slots: 3,
          auto_advance: true,
          auto_merge: true,
          serial_lane_count: 2,
          orchestration_model: 'sol',
          orchestration_effort: 'high',
          orchestration_speed: 'priority'
        })
      },
      sessionDefaults: {
        [WS_A]: { values: { impl_runtime: 'codex' }, warnings: ['w1'] }
      }
    });

    expect(out[0]).toMatchObject({
      root_dir: WS_A,
      revision: 7,
      slots: 3,
      auto_advance: true,
      auto_merge: true,
      serial_lane_count: 2,
      orchestration_model: 'sol',
      orchestration_effort: 'high',
      orchestration_speed: 'priority',
      session_defaults: { impl_runtime: 'codex' },
      session_defaults_warnings: ['w1']
    });
    expect(out[0]).toHaveProperty('execution_defaults');
  });

  test('reads a legacy queue as one serial lane', () => {
    const out = buildState({
      workspaces: [WS_A],
      queues: { [WS_A]: snapshot() }
    });

    expect(out[0]).toMatchObject({
      serial_lane_count: 1,
      orchestration_model: null,
      orchestration_effort: null,
      orchestration_speed: null,
      session_defaults: {},
      session_defaults_warnings: []
    });
  });

  test('carries the quick_fix orchestration keys as the lane capability probe', () => {
    const out = buildState({
      workspaces: [WS_A],
      queues: { [WS_A]: snapshot() }
    });

    expect(out[0]).toHaveProperty('quick_fix_orchestration_model', null);
    expect(out[0]).toHaveProperty('quick_fix_orchestration_effort', null);
    expect(out[0]).toHaveProperty('quick_fix_orchestration_speed', null);
  });

  test('passes stored quick_fix orchestration values through unchanged', () => {
    const out = buildState({
      workspaces: [WS_A],
      queues: {
        [WS_A]: snapshot({
          orchestration_model: 'sol',
          quick_fix_orchestration_model: 'opus',
          quick_fix_orchestration_effort: 'low'
        })
      }
    });

    expect(out[0]).toMatchObject({
      orchestration_model: 'sol',
      quick_fix_orchestration_model: 'opus',
      quick_fix_orchestration_effort: 'low',
      quick_fix_orchestration_speed: null
    });
  });
});

describe('workspaces_state counts (UI-eey2 §9.4)', () => {
  test('partitions the visible PR rows even during conflict resolution', () => {
    const queue = snapshot({
      pr_wait: [{ bead_id: 'A-1' }, { bead_id: 'A-2', external: true }],
      attempts: {
        a: {
          attempt_id: 'a',
          bead_id: 'A-1',
          status: 'running',
          conflict_resolution: true
        }
      },
      merge_shelved: {
        'A-1': { at: NOW },
        'A-2': { at: NOW },
        stale: { at: NOW }
      }
    });
    const counts = () =>
      buildState({ workspaces: [WS_A], queues: { [WS_A]: queue } })[0]
        .pr_counts;

    const initial = counts();
    delete queue.merge_shelved['A-1'];
    const released = counts();
    queue.pr_wait = [];
    queue.done = [{ bead_id: 'A-1', added_at: NOW }];

    expect([initial, released, counts()]).toEqual([
      { total: 2, waiting: 0, shelved: 2 },
      { total: 2, waiting: 1, shelved: 1 },
      { total: 0, waiting: 0, shelved: 0 }
    ]);
  });

  test('counts each bead in exactly one lane by the client priority', () => {
    const out = buildState({
      workspaces: [WS_A],
      queues: {
        [WS_A]: snapshot({
          queue: [
            { bead_id: 'A-run', added_at: NOW },
            { bead_id: 'A-wait', added_at: NOW }
          ],
          serial_lanes: [
            { id: 'lane-1', entries: [{ bead_id: 'A-serial' }] },
            { id: 'lane-2', entries: [{ bead_id: 'A-run' }] }
          ],
          pr_wait: [{ bead_id: 'A-pr', added_at: NOW }],
          done: [{ bead_id: 'A-done', added_at: NOW }],
          attempts: {
            'att-1': {
              attempt_id: 'att-1',
              bead_id: 'A-run',
              status: 'running'
            },
            'att-2': {
              attempt_id: 'att-2',
              bead_id: 'A-old',
              status: 'done'
            }
          }
        })
      },
      runnable: { [WS_A]: [candidate('A-cand'), candidate('A-pr')] }
    });

    expect(out[0].counts).toEqual({
      running: 1,
      pr_wait: 1,
      queue: 2,
      runnable: 1,
      session_active: 0
    });
  });

  test('passes the ownership input to the monitor running count', () => {
    const attempts = {
      'att-1': {
        attempt_id: 'att-1',
        bead_id: 'A-yield',
        status: 'failed',
        cause: 'stale_work_unresolved',
        finished_at: NOW - 60 * 60 * 1000,
        bead_session_ref: ''
      }
    };
    const out = buildState({
      workspaces: [WS_A],
      queues: {
        [WS_A]: snapshot({
          queue: [{ bead_id: 'A-yield', added_at: NOW }],
          attempts,
          // The decoration `decorateQueue` ships (UI-68r5 §3.4): a newer
          // session's live wait on the failed bead.
          session_ownership: {
            'A-yield': {
              waits: [
                {
                  owner_kind: 'session',
                  owner_session_id: 'successor',
                  stage: 'hold',
                  registered_at: NOW
                }
              ],
              status: null,
              current_ref: null,
              conversation_session_ids: []
            }
          }
        })
      },
      sessionActive: {
        [WS_A]: [{ bead_id: 'A-yield', status: 'open', session_refs: [] }]
      }
    });

    expect(out[0].counts).toMatchObject({ running: 0, session_active: 1 });
  });

  test('counts a repo with nothing in flight as all zeros', () => {
    const out = buildState({ workspaces: [WS_A] });

    expect(out[0].counts).toEqual({
      running: 0,
      pr_wait: 0,
      queue: 0,
      runnable: 0,
      session_active: 0
    });
  });

  test('counts expanded readiness rows as runnable', () => {
    const readiness_row = {
      ...candidate('A-draft'),
      admitted: false,
      spec_state: 'draft'
    };
    const runnableFor = vi.fn(
      (
        /** @type {string} */ _key,
        /** @type {Set<string>} */ _exclude_ids,
        /** @type {{ include_unadmitted?: boolean }} */ query = {}
      ) => (query.include_unadmitted === true ? [readiness_row] : [])
    );

    const out = buildMonitorWorkspacesState({
      listWorkspaces: () => [{ path: WS_A }],
      listHidden: () => [],
      snapshotFor: () => snapshot(),
      issuePrefixFor: () => null,
      sessionDefaultsFor: () => ({ values: {}, warnings: [] }),
      runnableFor
    });

    expect(runnableFor).toHaveBeenCalledWith(WS_A, new Set(), {
      include_unadmitted: true
    });
    expect(out[0]).toMatchObject({ counts: { runnable: 1 } });
  });

  test('counts a paused and an unhandled failed bead as running', () => {
    const out = buildState({
      workspaces: [WS_A],
      queues: {
        [WS_A]: snapshot({
          queue: [{ bead_id: 'A-paused', added_at: NOW }],
          attempts: {
            'att-p': {
              attempt_id: 'att-p',
              bead_id: 'A-paused',
              status: 'paused',
              session_id: 's-1'
            },
            'att-f': {
              attempt_id: 'att-f',
              bead_id: 'A-failed',
              status: 'failed',
              finished_at: NOW
            }
          }
        })
      },
      runnable: { [WS_A]: [candidate('A-failed')] }
    });

    expect(out[0].counts).toEqual({
      running: 2,
      pr_wait: 0,
      queue: 0,
      runnable: 0,
      session_active: 0
    });
  });

  test('counts one bead once when it carries several running attempts', () => {
    const out = buildState({
      workspaces: [WS_A],
      queues: {
        [WS_A]: snapshot({
          attempts: {
            'att-1': {
              attempt_id: 'att-1',
              bead_id: 'A-run',
              status: 'running',
              started_at: NOW - 1000
            },
            'att-2': {
              attempt_id: 'att-2',
              bead_id: 'A-run',
              status: 'running',
              started_at: NOW
            }
          }
        })
      }
    });

    expect(out[0].counts).toEqual({
      running: 1,
      pr_wait: 0,
      queue: 0,
      runnable: 0,
      session_active: 0
    });
  });

  test('leaves a failure the done lane already resolved out of running', () => {
    const out = buildState({
      workspaces: [WS_A],
      queues: {
        [WS_A]: snapshot({
          done: [{ bead_id: 'A-failed', added_at: NOW }],
          attempts: {
            'att-f': {
              attempt_id: 'att-f',
              bead_id: 'A-failed',
              status: 'failed',
              finished_at: NOW - 1000
            }
          }
        })
      }
    });

    expect(out[0].counts).toEqual({
      running: 0,
      pr_wait: 0,
      queue: 0,
      runnable: 0,
      session_active: 0
    });
  });

  test('keeps counting the other lanes when the runnable lookup throws', () => {
    const out = buildMonitorWorkspacesState({
      listWorkspaces: () => [{ path: WS_A }],
      listHidden: () => [],
      snapshotFor: () =>
        snapshot({ queue: [{ bead_id: 'A-1', added_at: NOW }] }),
      issuePrefixFor: () => null,
      sessionDefaultsFor: () => ({ values: {}, warnings: [] }),
      runnableFor: () => {
        throw new Error('runnable boom');
      }
    });

    expect(out[0].counts).toEqual({
      running: 0,
      pr_wait: 0,
      queue: 1,
      runnable: 0,
      session_active: 0
    });
  });
});

/**
 * A scope cache reading from a blob map at a fixed base, so the pipeline sees
 * real cache states without touching git.
 *
 * @param {Record<string, string>} blobs
 */
function scopeCacheOver(blobs) {
  const gitRun = vi.fn(async (/** @type {string[]} */ args) => {
    const target = String(args[2] || '');
    const content = blobs[target.slice(target.indexOf(':') + 1)];
    return typeof content === 'string'
      ? { code: 0, stdout: content }
      : { code: 128, stdout: '' };
  });
  const resolveBase = vi.fn(
    async () =>
      /** @type {import('../worker/target-base.js').TargetBaseResult} */ ({
        ok: true,
        base: 'main',
        declared: true,
        remote: 'origin',
        remote_ref: 'refs/remotes/origin/main',
        base_oid: 'a'.repeat(40),
        local_only: false
      })
  );
  return createScopeCache({
    contextFor: () => ({ repo: WS_A, resolveBase, gitRun })
  });
}

/**
 * An artifact whose front matter declares `prefixes`.
 *
 * @param {string[]} prefixes
 * @returns {string}
 */
function scopeArtifact(prefixes) {
  return ['---', 'scope:', ...prefixes.map((p) => `  - ${p}`), '---', ''].join(
    '\n'
  );
}

/**
 * A 후보 row whose scope source is the resolved artifact. The source is named by
 * `scope_spec_id`, never by the admission `spec_id` (UI-f1qy §4.4).
 *
 * @param {string} bead_id
 * @param {Record<string, any>} [patch]
 * @returns {Record<string, any>}
 */
function artifactCandidate(bead_id, patch = {}) {
  return {
    ...candidate(bead_id),
    scope_spec_id: 'docs/specs/thing.md',
    ...patch
  };
}

/**
 * A 후보 row with no artifact, declaring `scope` in its description instead.
 *
 * @param {string} bead_id
 * @param {string[]|null} description_scope
 * @returns {Record<string, any>}
 */
function describedCandidate(bead_id, description_scope) {
  return {
    ...candidate(bead_id),
    route: 'quick_fix',
    spec_id: '',
    scope_spec_id: '',
    description_scope
  };
}

describe('buildMonitorPipeline runnable scope (UI-qm12 §4.4)', () => {
  afterEach(() => {
    __resetScopeCacheForTest();
  });

  test('attaches the declared scope to a runnable candidate on a cache hit', async () => {
    const cache = scopeCacheOver({
      'docs/specs/thing.md': scopeArtifact(['server/worker/'])
    });
    await cache.fill(WS_A, ['docs/specs/thing.md']);
    __setScopeCacheForTest(cache);

    const out = build({
      workspaces: [WS_A],
      runnable: { [WS_A]: [artifactCandidate('A-1')] }
    });

    expect(out[0].runnable).toEqual([
      { ...candidate('A-1'), scope: ['server/worker/'] }
    ]);
  });

  test('reads the plan artifact alongside the spec when the row pins one', async () => {
    const cache = scopeCacheOver({
      'docs/specs/thing.md': scopeArtifact(['server/']),
      'docs/plans/thing.md': scopeArtifact(['app/'])
    });
    await cache.fill(WS_A, ['docs/specs/thing.md', 'docs/plans/thing.md']);
    __setScopeCacheForTest(cache);

    const out = build({
      workspaces: [WS_A],
      runnable: {
        [WS_A]: [artifactCandidate('A-1', { plan_path: 'docs/plans/thing.md' })]
      }
    });

    expect(
      /** @type {any[]} */ (out[0].runnable).map((item) => item.scope)
    ).toEqual([['app/', 'server/']]);
  });

  test('omits the scope field while the read has not landed', () => {
    __setScopeCacheForTest(
      scopeCacheOver({ 'docs/specs/thing.md': scopeArtifact(['server/']) })
    );

    const out = build({
      workspaces: [WS_A],
      runnable: { [WS_A]: [artifactCandidate('A-1')] }
    });

    expect(
      Object.hasOwn(/** @type {any[]} */ (out[0].runnable)[0], 'scope')
    ).toBe(false);
  });

  test('omits the scope field when the artifacts cannot be read', async () => {
    const cache = scopeCacheOver({});
    await cache.fill(WS_A, ['docs/specs/thing.md']);
    __setScopeCacheForTest(cache);

    const out = build({
      workspaces: [WS_A],
      runnable: { [WS_A]: [artifactCandidate('A-1')] }
    });

    expect(
      Object.hasOwn(/** @type {any[]} */ (out[0].runnable)[0], 'scope')
    ).toBe(false);
  });

  test('leaves the cached runnable row itself unmodified', async () => {
    const cache = scopeCacheOver({
      'docs/specs/thing.md': scopeArtifact(['server/'])
    });
    await cache.fill(WS_A, ['docs/specs/thing.md']);
    __setScopeCacheForTest(cache);
    const cached_row = artifactCandidate('A-1');

    build({ workspaces: [WS_A], runnable: { [WS_A]: [cached_row] } });

    expect(Object.hasOwn(cached_row, 'scope')).toBe(false);
  });
});

describe('buildMonitorPipeline runnable description scope (UI-f1qy §4.4)', () => {
  afterEach(() => {
    __resetScopeCacheForTest();
  });

  test('projects the description declaration of a spec-less row', () => {
    __setScopeCacheForTest(scopeCacheOver({}));

    const out = build({
      workspaces: [WS_A],
      runnable: { [WS_A]: [describedCandidate('A-1', ['server/worker/'])] }
    });

    expect(/** @type {any[]} */ (out[0].runnable)[0].scope).toEqual([
      'server/worker/'
    ]);
  });

  test('keeps an empty description declaration as an empty scope', () => {
    __setScopeCacheForTest(scopeCacheOver({}));

    const out = build({
      workspaces: [WS_A],
      runnable: { [WS_A]: [describedCandidate('A-1', [])] }
    });

    expect(/** @type {any[]} */ (out[0].runnable)[0].scope).toEqual([]);
  });

  test('omits the scope field when the row declares nothing anywhere', () => {
    __setScopeCacheForTest(scopeCacheOver({}));

    const out = build({
      workspaces: [WS_A],
      runnable: { [WS_A]: [describedCandidate('A-1', null)] }
    });

    expect(
      Object.hasOwn(/** @type {any[]} */ (out[0].runnable)[0], 'scope')
    ).toBe(false);
  });

  test('ships neither internal source field on the wire', () => {
    __setScopeCacheForTest(scopeCacheOver({}));

    const out = build({
      workspaces: [WS_A],
      runnable: {
        [WS_A]: [
          describedCandidate('A-1', ['server/worker/']),
          artifactCandidate('A-2')
        ]
      }
    });

    for (const row of /** @type {any[]} */ (out[0].runnable)) {
      expect(Object.hasOwn(row, 'description_scope')).toBe(false);
      expect(Object.hasOwn(row, 'scope_spec_id')).toBe(false);
    }
  });

  test('ships neither internal source field when the scope attach throws', () => {
    __setScopeCacheForTest(
      /** @type {any} */ ({
        peek: () => {
          throw new Error('scope cache unavailable');
        }
      })
    );

    const out = build({
      workspaces: [WS_A],
      runnable: { [WS_A]: [artifactCandidate('A-2')] }
    });

    const row = /** @type {any[]} */ (out[0].runnable)[0];
    expect(Object.hasOwn(row, 'description_scope')).toBe(false);
    expect(Object.hasOwn(row, 'scope_spec_id')).toBe(false);
  });

  test('ships the plan_group of a runnable candidate unchanged', () => {
    __setScopeCacheForTest(scopeCacheOver({}));
    const plan_group = {
      plan_path: 'docs/superpowers/plans/2026-09-29-plan-issue-group.md',
      slug: 'plan-issue-group',
      index: 1,
      total: 2,
      members: [
        { id: 'A-1', anchor: 'Phase 1', status: 'open', blocked_by: [] },
        { id: 'A-2', anchor: 'Phase 2', status: 'open', blocked_by: ['A-1'] }
      ]
    };

    const out = build({
      workspaces: [WS_A],
      runnable: { [WS_A]: [artifactCandidate('A-1', { plan_group })] }
    });

    expect(/** @type {any[]} */ (out[0].runnable)[0].plan_group).toEqual(
      plan_group
    );
  });

  test('ships the plan_group even when the scope attach throws', () => {
    __setScopeCacheForTest(
      /** @type {any} */ ({
        peek: () => {
          throw new Error('scope cache unavailable');
        }
      })
    );
    const plan_group = { plan_path: 'p.md', slug: 'p', index: 1, total: 2 };

    const out = build({
      workspaces: [WS_A],
      runnable: { [WS_A]: [artifactCandidate('A-1', { plan_group })] }
    });

    expect(/** @type {any[]} */ (out[0].runnable)[0].plan_group).toEqual(
      plan_group
    );
  });

  test('prefers the resolved artifact of a quick_fix row over its description', async () => {
    const cache = scopeCacheOver({
      'docs/specs/thing.md': scopeArtifact(['server/worker/'])
    });
    await cache.fill(WS_A, ['docs/specs/thing.md']);
    __setScopeCacheForTest(cache);

    const out = build({
      workspaces: [WS_A],
      runnable: {
        [WS_A]: [
          {
            ...describedCandidate('A-1', ['app/views/']),
            scope_spec_id: 'docs/specs/thing.md'
          }
        ]
      }
    });

    expect(/** @type {any[]} */ (out[0].runnable)[0].scope).toEqual([
      'server/worker/'
    ]);
  });
});

describe('workspaces_state observation projection (UI-e1ta §8)', () => {
  /**
   * Build one row through the LIVE caches, so the lookup states under test are
   * the real ones rather than a seam's answer.
   *
   * @returns {Record<string, any>}
   */
  function liveRow() {
    return buildMonitorWorkspacesState({
      listWorkspaces: () => [{ path: WS_A }],
      listHidden: () => [],
      snapshotFor: () => snapshot(),
      issuePrefixFor: () => null,
      runnableFor: () => [],
      sessionActiveFor: () => []
    })[0];
  }

  afterEach(() => {
    __resetSessionDefaultsCacheForTest();
    __resetWorkspaceAccountsCacheForTest();
  });

  test('marks a cold session defaults cache as pending', () => {
    __resetSessionDefaultsCacheForTest();

    const row = liveRow();

    expect(row.session_defaults_state).toBe('pending');
    expect(row.session_defaults).toEqual({});
  });

  test('marks a filled session defaults cache as ready', async () => {
    __resetSessionDefaultsCacheForTest();

    await prewarmSessionDefaults(WS_A, {
      kvList: async () => ({
        ok: true,
        entries: {
          workflow_session_defaults: {
            ok: true,
            value: { impl_effort: 'high' }
          }
        }
      })
    });
    const row = liveRow();

    expect(row.session_defaults_state).toBe('ready');
    expect(row.session_defaults).toEqual({ impl_effort: 'high' });
  });

  test('marks a failed session defaults read as pending', async () => {
    __resetSessionDefaultsCacheForTest();

    await prewarmSessionDefaults(WS_A, {
      kvList: async () => ({ ok: false, error: 'bd kv list failed' })
    });
    const row = liveRow();

    expect(row.session_defaults_state).toBe('pending');
    expect(row.session_defaults).toEqual({});
  });

  test('keeps a read with normalization warnings ready', async () => {
    __resetSessionDefaultsCacheForTest();

    await prewarmSessionDefaults(WS_A, {
      kvList: async () => ({
        ok: true,
        entries: {
          workflow_session_defaults: {
            ok: true,
            value: { impl_effort: 'high', bogus_key: 'x' }
          }
        }
      })
    });
    const row = liveRow();

    expect(row.session_defaults_state).toBe('ready');
    expect(row.session_defaults).toEqual({ impl_effort: 'high' });
  });

  test('omits the account layer until its read lands', () => {
    __resetWorkspaceAccountsCacheForTest();

    const row = liveRow();

    expect(Object.hasOwn(row, 'workspace_accounts')).toBe(false);
  });

  test('carries the read account layer with its state', async () => {
    __resetWorkspaceAccountsCacheForTest();

    await prewarmWorkspaceAccounts(WS_A, {
      kvList: async () => ({
        ok: true,
        entries: {
          workspace_exec_accounts: {
            ok: true,
            value: { claude_account: 'work@example.com' }
          }
        }
      })
    });
    const row = liveRow();

    expect(row.workspace_accounts).toEqual({
      state: 'usable',
      values: { claude_account: 'work@example.com' },
      warnings: []
    });
  });

  test('omits the account layer again once its cache is invalidated', async () => {
    __resetWorkspaceAccountsCacheForTest();
    await prewarmWorkspaceAccounts(WS_A, {
      kvList: async () => ({
        ok: true,
        entries: {
          workspace_exec_accounts: { ok: true, value: { codex_account: 'k' } }
        }
      })
    });

    invalidateWorkspaceAccounts(WS_A);
    const row = liveRow();

    expect(Object.hasOwn(row, 'workspace_accounts')).toBe(false);
  });

  test('reads a failed account lookup as an unusable layer', async () => {
    __resetWorkspaceAccountsCacheForTest();

    await prewarmWorkspaceAccounts(WS_A, {
      kvList: async () => ({ ok: false, error: 'bd kv list failed' })
    });
    const row = liveRow();

    expect(/** @type {any} */ (row.workspace_accounts).state).toBe('unusable');
  });

  test('carries the queue applied preset record verbatim', () => {
    const applied = {
      id: 'p1',
      name: '페이블 기본',
      revision: 2,
      applied_at: 17
    };

    const out = buildState({
      workspaces: [WS_A],
      queues: { [WS_A]: snapshot({ applied_exec_preset: applied }) }
    });

    expect(out[0].applied_exec_preset).toEqual(applied);
  });

  test('carries a null applied preset when the queue holds none', () => {
    const out = buildState({
      workspaces: [WS_A],
      queues: { [WS_A]: snapshot() }
    });

    expect(out[0].applied_exec_preset).toBe(null);
  });

  test('carries both profile records as separate row fields', () => {
    const applied = {
      id: 'p1',
      name: '페이블 기본',
      revision: 2,
      applied_at: 17
    };
    const applied_quick_fix = { ...applied, id: 'q1', name: 'quick fix 기본' };

    const out = buildState({
      workspaces: [WS_A],
      queues: {
        [WS_A]: snapshot({
          applied_exec_preset: applied,
          applied_quick_fix_preset: applied_quick_fix
        })
      }
    });

    expect(out[0]).toMatchObject({
      applied_exec_preset: applied,
      applied_quick_fix_preset: applied_quick_fix
    });
  });

  test('carries a null quick_fix record for a queue written before the split', () => {
    const applied = {
      id: 'p1',
      name: '페이블 기본',
      revision: 2,
      applied_at: 17
    };

    const out = buildState({
      workspaces: [WS_A],
      queues: { [WS_A]: snapshot({ applied_exec_preset: applied }) }
    });

    expect(out[0].applied_quick_fix_preset).toBe(null);
  });
});

describe('prewarmWorkspaceKv (UI-j2h3 §4.3)', () => {
  /**
   * Build one row through the live caches.
   *
   * @returns {Record<string, any>}
   */
  function liveRow() {
    return buildMonitorWorkspacesState({
      listWorkspaces: () => [{ path: WS_A }],
      listHidden: () => [],
      snapshotFor: () => snapshot(),
      issuePrefixFor: () => null,
      runnableFor: () => [],
      sessionActiveFor: () => []
    })[0];
  }

  /**
   * Clear both kv-backed caches.
   */
  function resetKvCaches() {
    __resetSessionDefaultsCacheForTest();
    __resetWorkspaceAccountsCacheForTest();
  }

  beforeEach(resetKvCaches);
  afterEach(resetKvCaches);

  test('fills both caches from one kvList read', async () => {
    const kvList = vi.fn(
      async () =>
        /** @type {any} */ ({
          ok: true,
          entries: {
            workflow_session_defaults: {
              ok: true,
              value: { impl_effort: 'high' }
            },
            workspace_exec_accounts: {
              ok: true,
              value: { codex_account: 'k' }
            }
          }
        })
    );

    await prewarmWorkspaceKv(WS_A, { kvList });
    await prewarmSessionDefaults(WS_A, { kvList });
    await prewarmWorkspaceAccounts(WS_A, { kvList });
    const row = liveRow();

    expect(kvList).toHaveBeenCalledTimes(1);
    expect([row.session_defaults_state, row.workspace_accounts.state]).toEqual([
      'ready',
      'usable'
    ]);
  });

  test('ships no repo_health even when the kv holds a health record', async () => {
    const kvList = vi.fn(
      async () =>
        /** @type {any} */ ({
          ok: true,
          entries: {
            repo_health: {
              ok: true,
              value: { schema: 'repo-health-v1', status: 'ok' }
            }
          }
        })
    );

    await prewarmWorkspaceKv(WS_A, { kvList });
    const row = liveRow();

    expect(Object.hasOwn(row, 'repo_health')).toBe(false);
  });

  test('shares one in-flight read between concurrent prewarms', async () => {
    /** @type {(value: any) => void} */
    let resolve_list = () => {};
    const kvList = vi.fn(
      /** @returns {Promise<any>} */ () =>
        new Promise((resolve) => {
          resolve_list = resolve;
        })
    );

    const first = prewarmSessionDefaults(WS_A, { kvList });
    const second = prewarmWorkspaceAccounts(WS_A, { kvList });
    resolve_list({ ok: true, entries: {} });
    await Promise.all([first, second]);

    expect(kvList).toHaveBeenCalledTimes(1);
  });

  test('projects a failed read per cache into its retry window', async () => {
    const kvList = vi.fn(
      async () =>
        /** @type {any} */ ({
          ok: false,
          error: 'bd kv list failed'
        })
    );

    await prewarmWorkspaceKv(WS_A, { kvList });
    await prewarmWorkspaceKv(WS_A, { kvList });
    const row = liveRow();

    expect(kvList).toHaveBeenCalledTimes(1);
    expect([row.session_defaults_state, row.workspace_accounts.state]).toEqual([
      'pending',
      'unusable'
    ]);
  });

  test('reads absent keys as confirmed empty layers', async () => {
    const kvList = vi.fn(
      async () => /** @type {any} */ ({ ok: true, entries: {} })
    );

    await prewarmWorkspaceKv(WS_A, { kvList });
    const row = liveRow();

    expect([row.session_defaults_state, row.workspace_accounts.state]).toEqual([
      'ready',
      'absent'
    ]);
  });
});
